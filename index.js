/*
 * Memory Hub — SillyTavern UI extension
 *
 * One place for long-chat memory, built to spend as few tokens as possible:
 *   1. Every N messages, the oldest un-summarized chunk is turned into one
 *      "memory" (title, keys, bullet summary). The same call also refreshes a
 *      short "story so far". One model call per chunk, never per turn.
 *   2. Messages that are already summarized are dropped from the prompt (the
 *      chat file is untouched), so the raw history sent stays small.
 *   3. Each turn, only the memories that matter now are recalled: the newest
 *      one (continuity), pinned ones, and the best BM25 matches for the last
 *      few messages, all under a token budget. No vector setup; Thai text is
 *      split with the browser's word breaker (see lib.js).
 *   4. Long chats (2.0): every ~10 memories are folded into one arc (ภาค), the
 *      model choosing where the part of the story ends. Arcs are recalled like
 *      memories, and the story-so-far is written again from the arcs each time
 *      one is made, so it cannot drift over hundreds of rewrites.
 *   5. Cast registry (2.2): the same summary call notes what changed for each
 *      character (mem.cast); the registry is folded from those notes, and each
 *      turn only the cards of the characters being talked about are sent.
 *
 * Everything lives in the chat's metadata. SillyTavern copies metadata into
 * branches; reconcile() then drops the memories past the branch point and
 * restores the story-so-far that was current there. "Continue in a new chat"
 * carries the memories over and opens the new chat with the last reply.
 *
 * Summaries go to an ordered list of APIs (main API and/or Connection
 * Profiles); when one fails, times out or answers empty, the next is tried.
 */

import { ageTag, applyLore, arcBounds, blockKind, buildTimelinePrompt, carriedVariables, castCardText, castHasText, castKey, castLoreEntry, castStatus, castSuggestions, DEFAULT_CALENDAR, foldTimeline, formatElapsed, formatTimelineLine, parseCastBatch, parseElapsed, parseSeedLines, parseTimeBatch, pruneTimelineEdits, clampCut, placeMatch, cleanKeys, cleanText, estimateArcs, foldCast, loreIndex, matchCast, sceneCast, findGaps, hasSegmenter, isComplete, isHiddenStory, nextChunk, safeSlice, savedBlocks, shouldSkipReconcile, splitDays, stripLoneSurrogates, normalizeArcs, parseArc, parseMany, parseSummary, planArcStep, positionalIndex, promptIndex, rankMemories } from './lib.js';
import { installThemePalette } from './theme-palette.js';
import { buildCastBackfillPrompt, buildTimelineBackfillPrompt, allModules, BUILTIN_MODULES, buildArcPrompt, buildOverviewRule, buildPrompt, extraWords, modulesFromTags } from './modules.js';

const MODULE = 'memory_hub';
/** Source id: the main API, asked the way a chat turn is (preset, card, messages as turns). */
const PRESET_SRC = 'main-preset';
const isBuiltinSource = id => id === 'main' || id === PRESET_SRC;
const LOG = '[MemoryHub]';
const VERSION = '2.7.0'; // keep in sync with manifest.json (tests/version.test.mjs checks)
const KEY_OVERVIEW = 'memory_hub_overview';
const KEY_RECALL = 'memory_hub_recall';
const KEY_CAST = 'memory_hub_cast';
const KEY_TIMELINE = 'memory_hub_timeline';

// ---------------------------------------------------------------- prompts

const FORMAT = `Answer in exactly this format and nothing else:
<memory>
title: <short title>
keys: <comma separated>
summary:
- ...
</memory>{{overview_format}}`;

const OVERVIEW_FORMAT = '\n<overview>\n<updated overview>\n</overview>';

// v1.0.0 shipped one prompt; if a user edited it, keep theirs as "custom".
const PROMPT_V1 = `You are the memory keeper of an ongoing roleplay between {{user}} and {{char}}.
Read NEW MESSAGES and write one compact memory of them.

Rules:
- Write in the same language the story is written in.
- Keep only what will matter later: events, decisions, promises, secrets revealed, changes in relationships, feelings that shifted, injuries, items, places, unresolved threads. Skip flavour text, repeated description and status panels.
- Be concrete: names, places, objects, numbers. No commentary, no guessing.
- summary: short bullet points, at most {{memory_words}} words in total.
- keys: 3-8 distinctive words someone would say when this memory becomes relevant again (places, objects, events, nicknames). Never use a main character's name alone as a key.
{{overview_rule}}
Answer in exactly this format and nothing else:
<memory>
title: <short title>
keys: <comma separated>
summary:
- ...
</memory>{{overview_format}}`;

const PROMPT_OPTIMIZE = `You tidy up the long-term memories of an ongoing roleplay between {{user}} and {{char}}.
Each MEMORY below is one past event. Rewrite each one so it is compact but keeps every fact that could matter later (who, what, where, outcome, feelings, promises, items, numbers).

Rules:
- Write in the same language as the memory.
- summary: bullet points, at most {{memory_words}} words per memory. Remove repetition, flowery prose and meta text (like "Memory #12", dates of the summary, formatting notes).
- Always write names in full instead of "he/she".
- title: short and specific.
- keys: 3-8 distinctive words for when this memory becomes relevant again (places, objects, events, secondary characters). Never {{user}} or {{char}} alone.
- Keep the same id. Do not merge or drop memories.

Answer with one block per memory and nothing else:
<memory id="ID">
title: ...
keys: ...
summary:
- ...
</memory>`;

const PROMPT_REBUILD = `You keep the "story so far" of an ongoing roleplay between {{user}} and {{char}}.
Update PREVIOUS OVERVIEW with the MEMORIES below (they are in story order).
Write in the same language as the story.
{{overview_rule}}
Answer in exactly this format and nothing else:
<overview>
...
</overview>`;

const RECALL_TEMPLATE_V1 = '[Memories from earlier in the story that matter now]\n{{memories}}';
const CAST_HEADER = '[Characters in this scene: how this story has changed them so far. Where a line differs from the lorebook, the line is newer.]';
const RECALL_TEMPLATE = '[Memories from earlier in the story that matter now. Older ones may be outdated: when one conflicts with the story so far or a newer memory, the newer one wins.]\n{{memories}}';

const DEFAULTS = Object.freeze({
    enabled: true,
    mode: 'auto',           // auto | semi (ask first) | manual
    chunkSize: 20,          // messages per memory
    semiSnooze: 10,         // semi: ask again after this many more messages
    quotaBoost: 1,          // multiplies memory length and recall budget
    keepRaw: 12,            // newest messages that are never summarized yet
    trimSummarized: true,   // drop summarized messages from the prompt
    summarizeHidden: true,  // hidden messages (/hide, or hidden by another summary tool) are still story: summarize them
    foreignQuiet: false,    // add memories to other extensions' background (quiet) requests too
    overviewEnabled: true,
    overviewWords: 250,
    memoryWords: 120,
    responseLength: 800,
    topK: 3,
    recallBudget: 800,      // tokens for recalled memories (overview not counted)
    queryDepth: 4,          // last N messages used to decide what to recall
    includeLatest: true,
    arcSize: 10,            // memories per arc (ภาค); 0 = no arcs
    arcFlexible: true,      // the model picks where an arc ends, between half and 1.5x arcSize
    arcRecall: 1,           // arcs recalled per turn, on top of the memories
    arcWords: 250,          // arc length for 10 memories; grows with the arc and with the memory length
    arcBudget: 800,         // tokens per recalled arc of the standard size
    castEnabled: true,      // cast registry: notes per character, cards for the ones in the scene
    castBudget: 1200,       // tokens for the cards sent per turn (no limit on how many cards)
    castScene: true,        // also send the important characters at the place the story is now
    castArchive: 10,        // minor characters not seen for this many memories are archived (0 = never)
    noCastBots: {},         // 'group:<id>' -> true: no cast registry (characters use the memhub-nocast card tag)
    castLoreBooks: {},      // bot key -> the lorebook "send to lorebook" last wrote to (':chat' = the chat's own lorebook)
    castPlayerAka: {},      // persona name -> other names the story gives the player's character (never in the registry)
    timelineEnabled: true,  // Story Clock & append-only timeline (active only when the bot uses the `time` module)
    timelineEvery: 0,       // 0 = auto (major milestones on any chunk), 1..20 = ask for a timeline line every N chunks
    timelineBudget: 500,    // token budget for KEY_TIMELINE per turn
    timelineDaysPerMonth: 30,
    timelineDaysPerYear: 365,
    style: 'modules',       // modules | custom
    defaultModules: null,   // module ids for bots without a choice; null = relationship (solo) / ensemble+story (group)
    botModules: {},         // 'group:<id>' -> module ids (characters keep theirs as tags on the card)
    offBots: {},            // 'group:<id>' -> true: never summarize on its own (characters use the memhub-off card tag)
    customModules: [],      // user-made modules (same shape as BUILTIN_MODULES)
    autoWords: true,        // add the modules' extra words to the lengths below
    gentle: 'auto',         // intimate/violent scenes in memories: auto (plain only after a content filter) | always | off
    sources: null,          // ordered list: 'main', 'main-preset' or Connection Profile ids
    timeoutSec: 120,
    overviewPosition: 'prompt', // 'prompt' | 'chat'
    overviewDepth: 4,
    recallPosition: 'chat',
    recallDepth: 2,
    maxMessageChars: 3000,  // per message, in the summarizer's input
    prompt: '',             // used when style = custom
    overviewTemplate: '[Story so far]\n{{overview}}',
    recallTemplate: RECALL_TEMPLATE,
    notify: true,
    carrySummarizeRest: true,
    topbar: true,           // button + panel in the chat top bar (Top Info Bar extension)
    topbarFallback: true,   // our own slim bar when Top Info Bar is not installed
    icon: 'svg:heart',      // see ICONS
    badgeStyle: 'badge',    // badge | pill (no border) | replace (number instead of the icon) | replace-badge (badge instead of the icon) | none
    badgePos: 'br',         // br | tr | bl | center
    badgeColor: 'theme',    // theme | quote | em | underline | custom
    badgeFg: '#ffffff',     // custom colors
    badgeBg: '#444444',
    badgeBd: '#888888',
    badgeSize: 9,           // px
});

// ---------------------------------------------------------------- icons

const SVG_ICONS = {
    heart: ['ที่คั่นหนังสือหัวใจ', `<svg class="mh_svg" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6.2 2h11.6c.7 0 1.2.5 1.2 1.2v17.9c0 .5-.6.8-1 .5L12 17.4l-6 4.2c-.4.3-1-.0-1-.5V3.2C5 2.5 5.5 2 6.2 2z"/><path fill="var(--mh-accent, #ff8fab)" d="M12 13.2l-.55-.5C9.5 10.95 8.2 9.8 8.2 8.4c0-1.15.9-2.05 2.05-2.05.65 0 1.27.3 1.67.78.4-.48 1.02-.78 1.67-.78 1.15 0 2.05.9 2.05 2.05 0 1.4-1.3 2.55-3.25 4.3z"/></svg>`],
    star: ['ที่คั่นหนังสือดาว', `<svg class="mh_svg" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6.2 2h11.6c.7 0 1.2.5 1.2 1.2v17.9c0 .5-.6.8-1 .5L12 17.4l-6 4.2c-.4.3-1-.0-1-.5V3.2C5 2.5 5.5 2 6.2 2z"/><path fill="var(--mh-accent-star, #ffd166)" d="M12 5.6l1.25 2.55 2.8.4-2.03 1.98.48 2.8L12 12l-2.5 1.33.48-2.8-2.03-1.98 2.8-.4z"/></svg>`],
    moon: ['ที่คั่นหนังสือจันทร์', `<svg class="mh_svg" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6.2 2h11.6c.7 0 1.2.5 1.2 1.2v17.9c0 .5-.6.8-1 .5L12 17.4l-6 4.2c-.4.3-1-.0-1-.5V3.2C5 2.5 5.5 2 6.2 2z"/><path fill="var(--mh-accent-moon, #cdb4ff)" d="M13.6 5.8a3.9 3.9 0 1 0 1.9 6.3 3.2 3.2 0 0 1-1.9-6.3z"/></svg>`],
};
const ICONS = [
    'svg:heart', 'svg:star', 'svg:moon',
    'fa-solid fa-bookmark', 'fa-solid fa-book-bookmark', 'fa-solid fa-book-open', 'fa-solid fa-feather', 'fa-solid fa-scroll', 'fa-solid fa-brain',
    '🔖', '📖', '🌙', '✨', '🌸', '🍀', // slop-ok: user-picked icons
];

/** Inner HTML for an icon choice (Font Awesome class, built-in SVG, or an emoji). */
function iconHtml(spec) {
    if (String(spec).startsWith('svg:')) return (SVG_ICONS[spec.slice(4)] ?? SVG_ICONS.heart)[1];
    if (String(spec).startsWith('fa-')) return `<i class="${esc(spec)}"></i>`;
    return `<span class="mh_emoji">${esc(spec)}</span>`;
}
/** Draws the chosen icon into every slot (settings, manager, top bar) and marks it in the picker. */
function applyIcon(scope = document) {
    const spec = settings().icon;
    const html = iconHtml(spec);
    for (const el of scope.querySelectorAll('.mh_icon_slot')) if (el.dataset.icon !== spec) { el.innerHTML = html; el.dataset.icon = spec; }
    for (const el of scope.querySelectorAll('.mh_iconpick')) el.classList.toggle('mh_on', el.dataset.icon === spec);
}
const iconLabel = spec => String(spec).startsWith('svg:') ? (SVG_ICONS[spec.slice(4)]?.[0] ?? spec) : spec;

// ---------------------------------------------------------------- helpers

const ctx = () => SillyTavern.getContext();
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clampInt = (v, lo, hi, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const wait = ms => new Promise(r => setTimeout(r, ms));
const errText = e => [e?.message || String(e), e?.cause?.message].filter(Boolean).join(' — ');

const toast = {
    ok: m => globalThis.toastr?.success(m, 'Memory Hub'),
    info: (m, o) => globalThis.toastr?.info(m, 'Memory Hub', o),
    warn: (m, o) => globalThis.toastr?.warning(m, 'Memory Hub', o),
    err: (m, o) => globalThis.toastr?.error(m, 'Memory Hub', o),
};

function settings() {
    const ext = ctx().extensionSettings;
    ext[MODULE] ??= {};
    const s = ext[MODULE];
    // migrate 1.0.0
    if (s.sources == null) s.sources = s.source === 'profile' && s.profileId ? [s.profileId, 'main'] : ['main', PRESET_SRC];
    if (s.style == null && s.prompt != null) s.style = s.prompt.trim() === PROMPT_V1.trim() ? 'modules' : 'custom';
    if (s.prompt != null && s.prompt.trim() === PROMPT_V1.trim()) s.prompt = '';
    // migrate 1.1.0 styles to modules (1.1 raised the lengths for RPG by hand; modules now add them)
    if (s.style === 'single') { s.style = 'modules'; s.defaultModules = ['relationship']; }
    if (s.style === 'rpg') {
        s.style = 'modules'; s.defaultModules = ['ensemble', 'rpg'];
        if (s.memoryWords === 180) s.memoryWords = 120;
        if (s.overviewWords === 400) s.overviewWords = 250;
        if (s.responseLength === 1200) s.responseLength = 800;
    }
    if (s.style === 'auto') s.style = 'modules';
    // migrate 1.7.0: the plain-number badge was hard to read
    if (s.badgeStyle === 'plain') s.badgeStyle = 'badge';
    // 2.0.0: the untouched recall template also says that newer memories win
    if (s.recallTemplate === RECALL_TEMPLATE_V1) s.recallTemplate = RECALL_TEMPLATE;
    // migrate 1.5.x: the on/off switch became a mode
    if (s.mode == null && s.autoSummarize === false) s.mode = 'manual';
    delete s.autoSummarize;
    for (const [k, v] of Object.entries(DEFAULTS)) if (s[k] === undefined || (k === 'sources' && s[k] == null)) s[k] = v ?? ['main'];
    if (!Array.isArray(s.sources) || !s.sources.length) s.sources = ['main'];
    // 1.13.0: the untouched default gets the preset route as its fallback, once
    if (!s.presetSrcAdded) {
        if (s.sources.length === 1 && s.sources[0] === 'main') s.sources.push(PRESET_SRC);
        s.presetSrcAdded = true;
    }
    return s;
}
const saveSettings = () => ctx().saveSettingsDebounced();

/** @returns {{v:number, memories:any[], arcs:any[], overview:string, lastEnd:number, skips?:Array<[number, number]>, baseOverview?:string, chain?:string[]}|null} */
function state() {
    const c = ctx();
    if (!c.chatId) return null;
    const meta = c.chatMetadata;
    if (!meta) return null;
    meta[MODULE] ??= { v: 1, memories: [], overview: '', lastEnd: -1 };
    const st = meta[MODULE];
    st.memories ??= [];
    if (!Array.isArray(st.arcs)) st.arcs = [];
    st.overview ??= '';
    if (!Number.isInteger(st.lastEnd)) st.lastEnd = -1;
    return st;
}
const saveState = () => ctx().saveMetadataDebounced();
/**
 * Writes chat metadata to disk right away instead of waiting for ST's
 * debounced timer. On slow Termux / low-resource VPS setups, a debounced
 * save can be dropped before /newchat, reload, or background suspension.
 */
async function saveStateNow({ quiet = false } = {}) {
    const c = ctx();
    try {
        if (typeof c.saveMetadata === 'function') {
            await c.saveMetadata();
            return true;
        }
        c.saveMetadataDebounced?.();
        return true;
    } catch (err) {
        console.error(LOG, 'saveMetadata failed', err);
        if (!quiet) toast.err(`บันทึกความจำลงไฟล์แชทไม่สำเร็จ (${err?.message ?? err}) — ลองเช็คการเชื่อมต่อ/พื้นที่เซิร์ฟเวอร์ หรือสำรองความจำไว้ก่อน`, { timeOut: 12000 });
        return false;
    }
}

const tokenCache = new Map();
async function countTokens(text) {
    const s = String(text ?? '');
    if (!s) return 0;
    if (tokenCache.has(s)) return tokenCache.get(s);
    let n;
    try { n = await ctx().getTokenCountAsync(s); } catch { n = Math.ceil(s.length / 3); }
    if (tokenCache.size > 500) tokenCache.clear();
    tokenCache.set(s, n);
    return n;
}

const memoryBlock = m => `• ${m.title ? m.title + ': ' : ''}${String(m.text ?? '').trim()}`;
const isGroup = () => !!ctx().groupId;
const mainNames = () => {
    const c = ctx();
    const names = [c.name1, c.name2];
    if (c.groupId) {
        const g = c.groups?.find(x => x.id === c.groupId);
        for (const av of g?.members ?? []) names.push(c.characters?.find(ch => ch.avatar === av)?.name);
    }
    return names.filter(Boolean);
};

/** Newest memory: the last summarized chunk of this chat, else the last carried-over one. */
function latestOf(pool) {
    const autos = pool.filter(m => m.source === 'auto' && m.end >= 0).sort((a, b) => b.end - a.end);
    if (autos.length) return autos[0];
    return [...pool].reverse().find(m => m.source === 'carry') ?? null;
}

// ---------------------------------------------------------------- prompt modules

/** Identity of the bot the open chat belongs to (per character, or per group). */
function botKey() {
    const c = ctx();
    if (c.groupId) return `group:${c.groupId}`;
    const ch = c.characters?.[c.characterId];
    return ch ? `char:${ch.avatar}` : null;
}
function botName() {
    const c = ctx();
    if (c.groupId) return c.groups?.find(g => g.id === c.groupId)?.name ?? 'กลุ่ม';
    return c.characters?.[c.characterId]?.name ?? '';
}
const lc = t => String(t ?? '').trim().toLowerCase();
/** Marks a card whose owner chose no modules at all (otherwise no module tags = the default set). */
const BASIC_TAG = 'memhub-basic';
const currentChar = () => { const c = ctx(); return c.groupId ? null : (c.characters?.[c.characterId] ?? null); };
/** Tags saved inside the card file itself. */
const cardTags = ch => [...new Set([...(Array.isArray(ch?.tags) ? ch.tags : []), ...(Array.isArray(ch?.data?.tags) ? ch.data.tags : [])].map(String))];
/** SillyTavern's tags for this bot (this install only) plus the card's own tags (travel with the card file). */
function botTagNames() {
    const c = ctx();
    const key = c.groupId ?? c.characters?.[c.characterId]?.avatar;
    const mapped = (key ? (c.tagMap?.[key] ?? []) : []).map(id => c.tags?.find(t => t.id === id)?.name);
    const seen = new Set();
    return [...mapped, ...cardTags(currentChar())].filter(t => t && !seen.has(lc(t)) && seen.add(lc(t)));
}
const moduleList = () => allModules(settings().customModules);
const isModuleTag = (t, mods = moduleList()) => lc(t) === BASIC_TAG || mods.some(m => (m.tags ?? []).some(x => lc(x) === lc(t)));

/** @returns {{ids:string[], from:'bot'|'tags'|'default', tags?:string[]}} */
function resolveModules() {
    const s = settings();
    const mods = moduleList();
    const known = new Set(mods.map(m => m.id));
    const key = botKey();
    const own = key ? s.botModules?.[key] : null;
    if (Array.isArray(own)) return { ids: own.filter(id => known.has(id)), from: 'bot' };
    const tags = botTagNames().filter(t => isModuleTag(t, mods));
    const byTag = modulesFromTags(tags, mods);
    if (byTag.length || tags.length) return { ids: byTag, from: 'tags', tags };
    const def = Array.isArray(s.defaultModules) ? s.defaultModules : (isGroup() ? ['ensemble', 'story'] : ['relationship']);
    return { ids: def.filter(id => known.has(id)), from: 'default' };
}
/**
 * Sets this bot's modules. A character gets them as tags on its card, so the
 * same modules apply on every device and app that opens the card; a group
 * (no card) keeps them in this install's settings.
 */
function setBotModules(ids) {
    const key = botKey();
    if (!key) { toast.warn('เปิดแชทก่อน'); return false; }
    const want = new Set(ids);
    const list = moduleList().map(m => m.id).filter(id => want.has(id));
    const ch = currentChar();
    if (ch) {
        tagCard(ch, list);
        delete settings().botModules[key];
    } else {
        settings().botModules[key] = list;
    }
    saveSettings();
    return true;
}

/**
 * Makes the card's module tags match `ids` (null = remove them all, back to the default).
 * Updates SillyTavern's tag list right away and writes the card file in the background.
 */
function tagCard(ch, ids, { quiet = false } = {}) {
    const s = settings();
    const mods = moduleList();
    const wanted = ids ? mods.filter(m => ids.includes(m.id)) : [];
    const current = botTagNames();
    const keep = t => (ids && !wanted.length && lc(t) === BASIC_TAG) || wanted.some(m => (m.tags ?? []).some(x => lc(x) === lc(t)));
    const remove = current.filter(t => isModuleTag(t, mods) && !keep(t));
    const add = [];
    for (const m of wanted) {
        if (current.some(t => (m.tags ?? []).some(x => lc(x) === lc(t)))) continue;
        if (m.tags?.length) { add.push(m.tags[0]); continue; }
        // one of our own modules without tags: its name becomes its tag
        const own = s.customModules.find(x => x.id === m.id);
        if (own) own.tags = [m.name];
        add.push(m.name);
    }
    if (ids && !wanted.length && !current.some(t => lc(t) === BASIC_TAG)) add.push(BASIC_TAG);
    applyCardTags(ch, add, remove, { quiet });
}

/** Adds and removes tags on a character: SillyTavern's tag list right away, the card file in the background. */
function applyCardTags(ch, add, remove, { quiet = false } = {}) {
    if (!add.length && !remove.length) return;
    const c = ctx();

    // SillyTavern's tags (this install)
    const gone = new Set(remove.map(lc));
    const map = c.tagMap;
    const tags = c.tags;
    if (map && tags) {
        map[ch.avatar] = (map[ch.avatar] ?? []).filter(id => !gone.has(lc(tags.find(t => t.id === id)?.name)));
        for (const name of add) {
            let tag = tags.find(t => lc(t.name) === lc(name));
            if (!tag) {
                tag = {
                    id: globalThis.crypto?.randomUUID?.() ?? uid(), name,
                    folder_type: 'NONE', filter_state: 'UNDEFINED',
                    sort_order: Math.max(0, ...tags.map(t => t.sort_order ?? 0)) + 1,
                    is_hidden_on_character_card: false, color: '', color2: '', create_date: Date.now(),
                };
                tags.push(tag);
            }
            if (!map[ch.avatar].includes(tag.id)) map[ch.avatar].push(tag.id);
        }
        saveSettings();
    }

    // the card file (goes wherever the card goes)
    const before = cardTags(ch);
    const names = [...before.filter(t => !gone.has(lc(t))), ...add.filter(t => !before.some(x => lc(x) === lc(t)))];
    writeCardTags(ch, names).catch(e => toast.err(`บันทึกแท็กลงไฟล์การ์ดไม่สำเร็จ: ${errText(e)}\nแท็กยังอยู่ในเครื่องนี้ แต่จะไม่ติดการ์ดไปเครื่องอื่น`));
    if (!quiet) {
        const parts = [add.length ? `เพิ่ม ${add.join(', ')}` : '', remove.length ? `เอาออก ${remove.join(', ')}` : ''].filter(Boolean);
        toast.info(`แท็กของการ์ด ${ch.name}: ${parts.join(' · ')}`);
    }
}

async function writeCardTags(ch, names) {
    ch.tags = names;
    if (ch.data) ch.data.tags = names;
    if (ch.json_data) {
        try {
            const j = JSON.parse(ch.json_data);
            j.tags = names;
            if (j.data) j.data.tags = names;
            ch.json_data = JSON.stringify(j);
        } catch { /* keep what ST has */ }
    }
    const res = await fetch('/api/characters/merge-attributes', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ avatar: ch.avatar, tags: names, data: { tags: names } }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

/** 1.7.x kept a character's modules in this install's settings; move them onto the card. */
function migrateBotModules() {
    const s = settings();
    const ch = currentChar();
    const key = botKey();
    if (!ch || !key || !Array.isArray(s.botModules?.[key])) return;
    const ids = s.botModules[key];
    delete s.botModules[key];
    tagCard(ch, ids);
    saveSettings();
    toast.info(`ย้ายโมดูลที่เลือกไว้ของ ${ch.name} ไปเป็นแท็กบนการ์ดแล้ว เครื่องอื่นที่เปิดการ์ดนี้จะใช้โมดูลชุดเดียวกัน`);
}
// ---------------------------------------------------------------- "don't remember" (per chat / per bot)
//
// Some bots need no memory at all (a dice roller, a quote bot, a forum that starts a
// new story every turn). Summarizing them only burns API calls. A chat can be switched
// off on its own, a character by the card tag memhub-off (travels with the card, so a
// bot's author can ship it already off), a group in this install's settings.
// "Off" stops summarizing on its own (automatic), asking (semi-auto) and backlog warnings.
// Memories that already exist are still used, and "summarize now" still works.

const OFF_TAG = 'memhub-off';
function botOff() {
    const key = botKey();
    if (!key) return false;
    if (settings().offBots?.[key]) return true;
    return botTagNames().some(t => lc(t) === OFF_TAG);
}
/** Why nothing summarizes here on its own: 'chat', 'bot' or '' (remember as usual). */
function offReason(st = state()) {
    if (st?.off) return 'chat';
    return botOff() ? 'bot' : '';
}
const OFF_TH = { chat: 'ไม่จำแชทนี้', bot: 'ไม่จำบอทนี้' };

function setChatOff(on) {
    const st = state();
    if (!st) { toast.warn('เปิดแชทก่อน'); return false; }
    if (on) { st.off = true; delete st.remindAt; } else delete st.off;
    saveState();
    return true;
}
function setBotOff(on) {
    const key = botKey();
    if (!key) { toast.warn('เปิดแชทก่อน'); return false; }
    const s = settings();
    const ch = currentChar();
    if (ch) {
        const has = botTagNames().filter(t => lc(t) === OFF_TAG);
        if (on && !has.length) applyCardTags(ch, [OFF_TAG], [], { quiet: true });
        if (!on && has.length) applyCardTags(ch, [], has, { quiet: true });
    }
    if (on && !ch) s.offBots[key] = true; else delete s.offBots[key];
    saveSettings();
    return true;
}
/** Switches "don't remember" for this chat or this bot, says what it means, refreshes. */
function toggleOff(scope, on) {
    const ok = scope === 'bot' ? setBotOff(on) : setChatOff(on);
    if (!ok) return;
    const who = scope === 'bot' ? `บอท ${botName()} (ทุกแชท)` : 'แชทนี้';
    if (on) toast.info(`ไม่จำ${who}แล้ว: จะไม่สรุปเอง ไม่ถาม และไม่เตือน ความจำที่มีอยู่ยังใช้ได้ และกด "สรุปเดี๋ยวนี้" เองได้เสมอ`);
    else {
        const still = offReason();
        toast.info(still ? `กลับมาจำ${who}แล้ว แต่ยัง${OFF_TH[still]}อยู่ จึงยังไม่สรุปเอง` : `กลับมาจำ${who}แล้ว จะสรุปตามโหมดการสรุปตามปกติ`);
        if (!still) onMessageReceived(null, 'normal');
    }
    refreshUi();
}

// ---------------------------------------------------------------- cast registry (ทะเบียนตัวละคร)
//
// On by default. Off for one bot by the card tag memhub-nocast (travels with
// the card like memhub-off), for a group in this install's settings.

const NOCAST_TAG = 'memhub-nocast';
function botNoCast() {
    const key = botKey();
    if (!key) return false;
    if (settings().noCastBots?.[key]) return true;
    return botTagNames().some(t => lc(t) === NOCAST_TAG);
}
function setBotNoCast(on) {
    const key = botKey();
    if (!key) { toast.warn('เปิดแชทก่อน'); return false; }
    const s = settings();
    const ch = currentChar();
    if (ch) {
        const has = botTagNames().filter(t => lc(t) === NOCAST_TAG);
        if (on && !has.length) applyCardTags(ch, [NOCAST_TAG], [], { quiet: true });
        if (!on && has.length) applyCardTags(ch, [], has, { quiet: true });
    }
    if (on && !ch) s.noCastBots[key] = true; else delete s.noCastBots[key];
    saveSettings();
    return true;
}
/** Is the cast registry kept and sent in this chat? */
const castOn = () => !!settings().castEnabled && !botNoCast();
/** The built-in prompt asks for cast lines; a prompt written by hand does not. */
const castInPrompt = () => castOn() && !(settings().style === 'custom' && String(settings().prompt ?? '').trim());
/** A single-character bot already has its card; a group, a narrator or a world card lists everyone. */
const castSelf = () => !isGroup() && !activeModules().some(m => m.id === 'ensemble');
/**
 * Other names the story gives the player's character (the persona called "Ruifei"
 * in SillyTavern may be "รุ่ยเฟย" in the story). Kept per persona name, so every
 * chat with that persona leaves them out of the registry.
 */
function playerAka() {
    const c = ctx();
    const own = settings().castPlayerAka?.[c.name1] ?? [];
    return [...new Set(own.map(x => String(x).trim()).filter(x => x && castKey(x) !== castKey(c.name1)))];
}
function setPlayerAka(names) {
    const s = settings();
    const key = ctx().name1;
    if (!key) return;
    s.castPlayerAka ??= {};
    const list = [...new Set(names.map(x => String(x).trim()).filter(Boolean))];
    if (list.length) s.castPlayerAka[key] = list; else delete s.castPlayerAka[key];
    saveSettings();
}
const castExclude = () => { const c = ctx(); return [c.name1, ...playerAka(), castSelf() ? c.name2 : ''].filter(Boolean); };

// The lorebooks this chat uses (the card's, its extra books, the chat's, the global
// ones), as an index of the names they know. Refreshed on chat change, when a
// lorebook is saved, before each summary, and at most once a minute while chatting.
let lore = { chatId: null, index: null, version: 0, at: 0, dirty: true, books: [] };
let loreLoading = null;
let wiModule; // SillyTavern's world-info module, for extra and global books (null if it cannot be loaded)
async function worldInfoModule() {
    if (wiModule === undefined) { try { wiModule = await import('/scripts/world-info.js'); } catch { wiModule = null; } }
    return wiModule;
}
function chatCharacters() {
    const c = ctx();
    if (!c.groupId) return [c.characters?.[c.characterId]].filter(Boolean);
    const g = c.groups?.find(x => x.id === c.groupId);
    return (g?.members ?? []).map(av => c.characters?.find(ch => ch.avatar === av)).filter(Boolean);
}
async function activeBookNames() {
    const c = ctx();
    const names = new Set();
    const add = n => { if (typeof n === 'string' && n.trim()) names.add(n); };
    const wi = await worldInfoModule();
    for (const ch of chatCharacters()) {
        add(ch.data?.extensions?.world);
        const file = String(ch.avatar ?? '').replace(/\.[^.]+$/, '');
        for (const b of wi?.world_info?.charLore?.find(x => x.name === file)?.extraBooks ?? []) add(b);
    }
    add(c.chatMetadata?.world_info);
    for (const b of wi?.selected_world_info ?? []) add(b);
    return [...names];
}
async function refreshLore(force = false) {
    const chatId = ctx().chatId;
    if (!chatId || !castOn()) return null;
    if (!force && !lore.dirty && lore.chatId === chatId && Date.now() - lore.at < 60000) return lore.index;
    if (loreLoading) return loreLoading;
    loreLoading = (async () => {
        const books = [];
        for (const name of await activeBookNames()) {
            try {
                const data = await ctx().loadWorldInfo(name);
                if (data?.entries) books.push({ name, entries: Object.values(data.entries) });
            } catch { /* a missing book is simply not used */ }
        }
        if (ctx().chatId !== chatId) return lore.index;
        const index = loreIndex(books);
        // a new version only when what the books say changed, so the registry is not refolded each minute
        const sig = [...index.entries.values()].map(e => `${e.id}:${e.hash}`).join(',') + [...index.keys.keys()].join(',');
        const same = lore.chatId === chatId && lore.sig === sig;
        lore = { chatId, index, sig, version: same ? lore.version : lore.version + 1, at: Date.now(), dirty: false, books: books.map(b => b.name) };
        return index;
    })();
    try { return await loreLoading; } finally { loreLoading = null; }
}
const loreNow = () => (lore.chatId === ctx().chatId ? lore.index : null);

let castCache = { chatId: null, sig: '', reg: null };
/** The registry, folded from the memories' cast notes and linked to the lorebooks (kept until either changes). */
function castRegistry(st = state()) {
    if (!st) return null;
    const sig = `${castExclude().join('|')}#${lore.chatId === ctx().chatId ? lore.version : -1}#${st.memories.map(m => (m.cast ? `${m.id}:${m.ts}` : '')).join(',')}#${JSON.stringify(st.castEdits ?? {})}`;
    if (castCache.chatId === ctx().chatId && castCache.sig === sig) return castCache.reg;
    const reg = foldCast(st.memories, { exclude: castExclude(), merges: st.castEdits?.merges, edits: st.castEdits?.edits });
    applyLore(reg, loreNow());
    castCache = { chatId: ctx().chatId, sig, reg };
    return reg;
}
/** Where the story is now: the place the newest memory ended at. */
const castWhere = st => { for (let i = st.memories.length - 1; i >= 0; i--) if (st.memories[i].where) return st.memories[i].where; return ''; };

/**
 * For the summary call: the cards of the characters in `text` (in order of their
 * last mention), with the new lorebook text of those whose entry changed, and
 * the lorebook names in `text` that have no card yet.
 */
function castKnown(text, max = 40) {
    const reg = castRegistry();
    const idx = loreNow();
    const parts = [];
    if (reg?.cards.length) {
        const byId = new Map(reg.cards.map(c => [c.id, c]));
        const hits = [...matchCast(reg, text).entries()].sort((a, b) => b[1] - a[1]).slice(0, max);
        const lines = hits.map(([id]) => byId.get(id)).filter(Boolean).map(c => {
            const line = castCardText(c, { full: true });
            const e = c.loreState === 'stale' ? idx?.entries.get(c.lore.id) : null;
            return e ? `${line}\n  New lorebook text: ${cleanText(e.content, 600)}` : line;
        });
        if (lines.length) parts.push(`KNOWN CHARACTERS (use these exact names; write only what is new or changed):\n${lines.join('\n')}`);
    }
    if (idx?.keys.size) {
        const linked = new Set((reg?.cards ?? []).map(c => c.lore?.id).filter(Boolean));
        const seen = new Set();
        const names = [];
        for (const [id] of [...matchCast(idx, text).entries()].sort((a, b) => b[1] - a[1])) {
            if (linked.has(id) || seen.has(id)) continue;
            seen.add(id);
            const e = idx.entries.get(id);
            const name = e?.title && e.title.length <= 40 ? e.title : [...idx.keys].find(([, v]) => v === id)?.[0];
            if (name) names.push(name);
            if (names.length >= 20) break;
        }
        if (names.length) parts.push(`LOREBOOK NAMES in these messages (the lorebook already says who they are): ${names.join(', ')}`);
    }
    return parts.join('\n\n');
}

/** Each note about a lorebook character keeps the fingerprint of the entry it was written against. */
function castStamp(cast) {
    const idx = loreNow();
    const reg = castRegistry();
    if (!idx) return cast;
    for (const d of cast) {
        let id;
        for (const n of [d.name, d.was, ...(d.aka ?? [])].filter(Boolean)) {
            const k = castKey(n);
            const card = reg?.cards.find(c => c.id === reg.keys.get(k));
            id = card?.lore?.id ?? (idx.ambiguous.has(k) ? undefined : idx.keys.get(k));
            if (id) break;
        }
        const e = id ? idx.entries.get(id) : null;
        if (e) d.lh = e.hash;
    }
    return cast;
}

/**
 * A note about a character the chunk never names is dropped: a model asked for
 * the cast sometimes lists everyone it remembers. The exception is a newcomer
 * introduced with a role or a look: one without a name yet is labelled by a
 * description the text may word differently.
 */
function castKeep(cast, body) {
    const text = String(body ?? '').normalize('NFC').toLowerCase();
    const reg = castRegistry();
    const named = n => { const k = castKey(n); return k.length >= 2 && text.includes(k); };
    const hit = reg ? matchCast(reg, text) : new Map();
    return (cast ?? []).filter(d => {
        if (named(d.name) || (d.was && named(d.was)) || (d.aka ?? []).some(named)) return true;
        const id = reg?.keys.get(castKey(d.name)) ?? (d.was ? reg?.keys.get(castKey(d.was)) : undefined);
        return id !== undefined ? hit.has(id) : !!(d.role || d.look);
    });
}

/**
 * The cards to send this turn: characters named in the recent messages, newest
 * mention first. No limit on how many, only the token budget: everyone gets a
 * short line first, then the ones named in the last message get their full card
 * while the budget allows. Their names and aliases also widen memory recall.
 * @param {string[]} recent message texts, oldest first
 */
/** Memories since a character was last seen before their last memory is brought back when they are named. */
const REUNION_GAP = 5;
async function selectCast(st, recent) {
    const out = { text: '', tokens: 0, sent: [], skipped: [], aliases: [], reunion: [] };
    if (!castOn()) return out;
    await refreshLore();
    const reg = castRegistry(st);
    if (!reg?.cards.length) return out;
    const s = settings();
    const byId = new Map(reg.cards.map(c => [c.id, c]));
    const all = recent.join('\n');
    const hits = matchCast(reg, all);
    // important characters at the place the story is now, or at a place just named
    const scene = s.castScene ? sceneCast(reg, { where: castWhere(st), text: recent[recent.length - 1] ?? '', nowIdx: st.memories.length - 1, archiveAfter: s.castArchive }) : new Map();
    // pinned cards go every turn, in full, even over the budget
    const pinned = reg.cards.filter(c => c.pinned && !c.hidden);
    const pin = new Set(pinned.map(c => c.id));
    for (const id of [...hits.keys(), ...pin]) scene.delete(id);
    if (!hits.size && !scene.size && !pinned.length) return out;
    const inLast = matchCast(reg, recent[recent.length - 1] ?? '');
    const named = [...hits.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => byId.get(id)).filter(c => c && !c.hidden);
    const lower = all.normalize('NFC').toLowerCase();
    for (const c of named) for (const n of [c.name, ...c.aka]) if (!lower.includes(castKey(n))) out.aliases.push(n);
    // someone named in the last message and not seen for a while: the memory they were last in helps recall
    const nowIdx = st.memories.length - 1;
    out.reunion = named.filter(c => inLast.has(c.id) && c.last && nowIdx - (c.lastIdx ?? nowIdx) >= REUNION_GAP)
        .slice(0, 1).map(c => ({ memId: c.last, name: c.name }));
    const order = [...pinned, ...named.filter(c => !pin.has(c.id)), ...[...scene.keys()].map(id => byId.get(id)).filter(Boolean).sort((a, b) => b.lastIdx - a.lastIdx)];
    const why = c => (pin.has(c.id) ? 'ปักหมุด' : scene.has(c.id) ? `อยู่ที่ ${scene.get(c.id)}` : inLast.has(c.id) ? 'ถูกพูดถึงในข้อความล่าสุด' : 'ถูกพูดถึงในข้อความก่อนหน้า');

    const budget = s.castBudget;
    let used = await countTokens(CAST_HEADER);
    const items = [];
    for (const c of order.filter(castHasText)) {
        const short = castCardText(c, { full: false });
        const t = await countTokens(short);
        if (used + t > budget && !pin.has(c.id)) { out.skipped.push(c.name); continue; }
        used += t;
        items.push({ c, short, t, full: false, want: inLast.has(c.id) || pin.has(c.id), scene: scene.has(c.id), pin: pin.has(c.id) });
    }
    // full cards for the characters named in the last message, then for the rest, while there is room
    for (const pass of [true, false]) {
        for (const it of items) {
            if (it.full || it.scene || it.want !== pass) continue;
            const long = castCardText(it.c, { full: true });
            if (long === it.short) continue;
            const t = await countTokens(long);
            if (used - it.t + t > budget && !it.pin) continue;
            used += t - it.t;
            Object.assign(it, { short: long, t, full: true });
        }
    }
    if (!items.length) return out;
    out.text = `${CAST_HEADER}\n${items.map(it => it.short).join('\n')}`;
    out.tokens = used;
    out.sent = items.map(it => ({ id: it.c.id, name: it.c.name, full: it.full, why: why(it.c) }));
    return out;
}

// ---------------------------------------------------------------- story clock & timeline (นาฬิกาเรื่อง & ไทม์ไลน์)

const hasTimeModule = () => activeModules().some(m => m.id === 'time');
/** Story Clock & Timeline activate only when the bot has the built-in `time` module active. */
const timelineOn = () => !!settings().timelineEnabled && hasTimeModule();
const timelineInPrompt = () => timelineOn() && !(settings().style === 'custom' && String(settings().prompt ?? '').trim());

function timelineCalendar(st = state()) {
    const s = settings();
    return st?.timelineEdits?.calendar ?? {
        daysPerMonth: Number(s.timelineDaysPerMonth) || DEFAULT_CALENDAR.daysPerMonth,
        daysPerYear: Number(s.timelineDaysPerYear) || DEFAULT_CALENDAR.daysPerYear,
    };
}

function effectiveTimelineEdits(st = state()) {
    const base = st?.timelineEdits ?? {};
    return {
        ...base,
        calendar: timelineCalendar(st),
    };
}

function timelineEditsOf(st) {
    st.timelineEdits ??= {};
    return st.timelineEdits;
}

let timelineCache = { chatId: null, sig: '', folded: null };
/** Memoized Story Clock & Timeline folded from memories + st.timelineEdits. */
function timelineState(st = state()) {
    if (!st) return null;
    const s = settings();
    const units = arcUnits(st);
    const sig = `${s.timelineDaysPerMonth}:${s.timelineDaysPerYear}#${units.map(m => (m.time ? `${m.id}:${m.ts}:${m.time.elapsed}:${m.time.date}:${m.time.entry}` : m.id)).join(',')}#${JSON.stringify(st.timelineEdits ?? {})}`;
    if (timelineCache.chatId === ctx().chatId && timelineCache.sig === sig) return timelineCache.folded;
    const folded = foldTimeline(units, effectiveTimelineEdits(st));
    timelineCache = { chatId: ctx().chatId, sig, folded };
    return folded;
}

function timelineAskEntry(st, { start = -1, replaceId = null } = {}) {
    const every = Number(settings().timelineEvery) || 0;
    if (every <= 1) return true;
    const units = arcUnits(st);
    let idx = -1;
    if (replaceId) idx = units.findIndex(m => m.id === replaceId);
    if (idx < 0) idx = units.filter(m => m.source !== 'auto' || m.end < start).length;
    return ((idx + 1) % every) === 0;
}

function timelineWindowText(priorUnits, count) {
    const slice = priorUnits.slice(-Math.max(1, count));
    if (!slice.length) return '';
    return slice.map(m => {
        const bullets = String(m.text ?? '').trim().split('\n').slice(0, 2).join(' ');
        return `• ${m.title ? `${m.title}: ` : ''}${bullets}`;
    }).join('\n');
}

function mergeTimelineEdits(st, from, idMap) {
    if (!from || typeof from !== 'object') return;
    const te = timelineEditsOf(st);
    if (!te.calendar && from.calendar) te.calendar = copyOf(from.calendar);
    const hasSeed = !!(te.seed && ((te.seed.years || te.seed.months || te.seed.days) || te.seed.startDate || te.seed.currentDate || te.seed.entries?.length));
    if (!hasSeed && from.seed) te.seed = copyOf(from.seed);
    if (from.anchors && typeof from.anchors === 'object') {
        te.anchors ??= {};
        for (const [oldId, val] of Object.entries(from.anchors)) {
            const nid = idMap.get(oldId);
            if (nid && !(nid in te.anchors)) te.anchors[nid] = copyOf(val);
        }
    }
    if (from.overrides && typeof from.overrides === 'object') {
        te.overrides ??= {};
        for (const [oldId, val] of Object.entries(from.overrides)) {
            const nid = idMap.get(oldId);
            if (nid && !(nid in te.overrides)) te.overrides[nid] = copyOf(val);
        }
    }
    if (Array.isArray(from.manual) && from.manual.length) {
        te.manual ??= [];
        const seen = new Set(te.manual.map(u => `${u.date ?? ''}|${u.text ?? ''}`));
        for (const u of from.manual) {
            if (!u?.text) continue;
            const key = `${u.date ?? ''}|${u.text}`;
            if (seen.has(key)) continue;
            const mappedAfter = u.afterMemId ? (idMap.get(u.afterMemId) ?? null) : null;
            if (u.afterMemId && !mappedAfter) continue;
            te.manual.push({ ...copyOf(u), id: uid(), afterMemId: mappedAfter });
            seen.add(key);
        }
    }
}

/** Compact Thai clock line for headers and topbar, or '' when inactive/empty. */
function timelineClockLine(st = state()) {
    if (!timelineOn() || !st) return '';
    const folded = timelineState(st);
    if (!folded?.hasData) return '';
    const dur = formatElapsed(folded.totalDays, { lang: 'th', calendar: folded.calendar });
    return `${dur}${folded.currentDate ? ` · ${folded.currentDate}` : ''}`;
}

/** This chat already has a story summary from somewhere else: do not send ours too. */
function setWithOther(on) {
    const st = state();
    if (!st) { toast.warn('เปิดแชทก่อน'); return; }
    if (on) { st.withOther = true; st.otherAsked = true; } else delete st.withOther;
    saveState();
    toast.info(on
        ? 'แชทนี้จะไม่ส่งเรื่องย่อของ Memory Hub (ใช้สรุปจากที่อื่นแทน) ความจำที่ดึงตามความเกี่ยวข้องยังส่งตามปกติ'
        : 'แชทนี้กลับมาส่งเรื่องย่อของ Memory Hub แล้ว');
    refreshUi();
}

/**
 * A summary tool that keeps its summary in the card's main prompt rewrites that
 * prompt as the chat goes on. When it grows noticeably during a chat, offer once
 * to stop sending our story-so-far there. Fingerprints stay in memory only, so
 * opening a chat never writes to it.
 */
const cardPromptSeen = new Map(); // chatId -> { h, len }
function checkOtherSummary() {
    const c = ctx();
    const st = c.chatId ? state() : null;
    const ch = currentChar();
    if (!st || !ch || !settings().enabled || !settings().overviewEnabled) return;
    if (c.powerUserSettings && c.powerUserSettings.prefer_character_prompt === false) return; // the card's prompt is not sent
    const p = String(ch.data?.system_prompt ?? '');
    let h = 5381;
    for (let i = 0; i < p.length; i++) h = ((h * 33) ^ p.charCodeAt(i)) >>> 0;
    const seen = cardPromptSeen.get(c.chatId);
    cardPromptSeen.set(c.chatId, { h, len: p.length });
    if (!seen || seen.h === h || st.withOther || st.otherAsked) return;
    if (p.length - seen.len < 200) return;
    st.otherAsked = true;
    saveState();
    toast.info('prompt หลักของการ์ดยาวขึ้นระหว่างแชท อาจมีสรุปจากระบบอื่นเก็บอยู่ในนั้น\nแตะที่นี่ถ้าไม่อยากให้ส่งเรื่องย่อของ Memory Hub ซ้ำ (เปลี่ยนได้ที่ Extensions → Memory Hub)',
        { timeOut: 20000, onclick: () => setWithOther(true) });
}

const MOD_FROM_TH = { bot: 'เลือกเอง', tags: 'จากแท็กของการ์ด', default: 'ค่าเริ่มต้น' };
/** Tooltip text: what it remembers, which bots it suits, which tags switch it on. */
function moduleTip(m) {
    return [m.name, m.desc && `จำ: ${m.desc}`, m.fit && `เหมาะกับ: ${m.fit}`, m.tags?.length && `แท็กที่เปิดเอง: ${m.tags.join(', ')}`].filter(Boolean).join('\n');
}

function activeModules() {
    const ids = new Set(resolveModules().ids);
    return moduleList().filter(m => ids.has(m.id));
}
let rangeSize = null; // messages in a hand-picked range while it is being summarized
function wordBudget({ boost, size } = {}) {
    const s = settings();
    const extra = s.autoWords ? extraWords(activeModules()) : { memory: 0, overview: 0 };
    // more messages per memory need longer memories; the default chunk is the baseline
    const per = s.autoWords ? Math.max(1, (size ?? rangeSize ?? s.chunkSize) / DEFAULTS.chunkSize) : 1;
    const scale = per * (boost ?? (Number(s.quotaBoost) || 1));
    const memory = Math.round((s.memoryWords + extra.memory) * scale);
    const overview = s.overviewWords + extra.overview;
    // Thai runs 3-5 tokens a word and "thinking" models spend part of the budget
    // on reasoning; the limit only caps the answer, it costs nothing unused
    // cast lines: a few per memory, ~200 words in a crowded scene; timeline adds ~40 words
    const response = Math.max(s.responseLength, Math.ceil((memory + (s.overviewEnabled ? overview : 0) + (castInPrompt() ? 200 : 0) + (timelineInPrompt() ? 40 : 0)) * 5 + 400));
    // models cannot count Thai words, so the length is also given as a number of bullets
    const bullets = Math.min(Math.round(10 * Math.max(1, scale)), Math.max(4, Math.round(memory / 22)));
    // longer memories need a bigger recall budget to fit the same number of them
    const recall = Math.round(s.recallBudget * memory / Math.max(1, s.memoryWords));
    return { memory, overview, response, bullets, recall, per };
}

/**
 * Sizes and lengths of arcs for the current settings. An arc grows with the
 * number of memories in it, and with the memories themselves (modules, chunk
 * size, quota boost), the same way a memory grows with its messages.
 */
function arcPlan() {
    const s = settings();
    const w = wordBudget();
    const b = arcBounds(s.arcSize || DEFAULTS.arcSize);
    const perMem = (s.arcWords / 10) * (w.memory / Math.max(1, s.memoryWords));
    const wordsFor = n => Math.max(60, Math.round(perMem * n));
    const bulletsFor = n => Math.min(30, Math.max(4, Math.round(wordsFor(n) / 25)));
    const maxN = s.arcFlexible ? b.max : b.target;
    const responseFor = (n, withOverview) => Math.max(s.responseLength, Math.ceil((wordsFor(n) + (withOverview ? w.overview : 0)) * 5 + 400));
    // tokens for one recalled arc: arcBudget for the standard arc of 10, more for a bigger one
    const slot = Math.round(s.arcBudget * wordsFor(maxN) / Math.max(1, wordsFor(10)));
    return { ...b, maxN, wordsFor, bulletsFor, responseFor, slot, recall: slot * Math.max(0, s.arcRecall) };
}

// ---------------------------------------------------------------- model calls (with fallback chain)

let lastApi = null; // { ok:boolean, label:string, error?:string, at:number, fallback?:boolean }
/** What is running now, for the top bar: { label, done, total, range?, api?, attempt? } */
let job = null;
let queued = 0;       // summary runs waiting behind the current one
let lastJob = null;   // { ok:boolean, text:string, at:number }

function profiles() {
    try { return ctx().ConnectionManagerRequestService?.getSupportedProfiles?.() ?? []; } catch { return []; }
}
function sourceLabel(id) {
    if (id === 'main') return 'API หลัก';
    if (id === PRESET_SRC) return 'API หลัก (ผ่านพรีเซต)';
    const p = profiles().find(x => x.id === id);
    return p ? p.name : '(profile ที่ถูกลบ)';
}
function activeSources() {
    const known = new Set(profiles().map(p => p.id));
    const list = settings().sources.filter(id => isBuiltinSource(id) || known.has(id));
    return list.length ? list : ['main'];
}

/** Every request sent to a model, for the rescue's budget. */
let apiCalls = 0;
/** Set while the preset route runs: the interceptor keeps only these messages. */
let presetCall = null;

/**
 * The preset route: a quiet generation of the main API, so the request is
 * built like a chat turn (preset, card, chat messages as real turns) and
 * the summary instruction comes last. Only the messages being summarized
 * are kept (see intercept). Requests without a chat range go the plain way.
 */
async function callPreset(messages, maxTokens, timeoutMs, req) {
    const c = ctx();
    if (!req || typeof c.generateQuietPrompt !== 'function') return callOne('main', messages, maxTokens, timeoutMs);
    const quiet = [messages[0].content, req.context,
        `NEW MESSAGES (#${req.start}–#${req.end}) are the roleplay messages above.\nOOC: pause the roleplay. Answer only in the format above, in the story's language.`]
        .filter(Boolean).join('\n\n');
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`ไม่ตอบภายใน ${timeoutMs / 1000} วินาที`)), timeoutMs); });
    presetCall = { start: req.start, end: req.end };
    apiCalls++;
    try {
        return await Promise.race([c.generateQuietPrompt({ quietPrompt: quiet, skipWIAN: true, responseLength: maxTokens, removeReasoning: true }), timeout]);
    } finally { clearTimeout(timer); presetCall = null; }
}

async function callOne(src, messages, maxTokens, timeoutMs, req = null) {
    const c = ctx();
    apiCalls++;
    if (src === PRESET_SRC) { apiCalls--; return callPreset(messages, maxTokens, timeoutMs, req); }
    if (src === 'main') {
        let timer;
        const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`ไม่ตอบภายใน ${timeoutMs / 1000} วินาที`)), timeoutMs); });
        try {
            return await Promise.race([c.generateRaw({ prompt: structuredClone(messages), responseLength: maxTokens }), timeout]);
        } finally { clearTimeout(timer); }
    }
    const svc = c.ConnectionManagerRequestService;
    if (!svc) throw new Error('Connection Manager ไม่พร้อมใช้งาน');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
        const res = await svc.sendRequest(src, structuredClone(messages), maxTokens, { stream: false, signal: ac.signal, extractData: true, includePreset: true });
        return typeof res === 'string' ? res : String(res?.content ?? '');
    } catch (e) {
        if (ac.signal.aborted) throw new Error(`ไม่ตอบภายใน ${timeoutMs / 1000} วินาที`);
        throw e;
    } finally { clearTimeout(timer); }
}

/**
 * Tries each API in order. An API "fails" when it throws, times out, or
 * answers without anything `accept` can use.
 */
/** Set by callModel: the returned answer was cut off (every retry was, too). */
let lastCallPartial = false;

/**
 * Tries each API in order. An API "fails" when it throws, times out, or
 * answers without anything `accept` can use. `complete` tells a finished
 * answer from one cut off by the token limit: a cut-off answer is retried
 * once on the same API with twice the limit before moving on, and if every
 * API only gives cut-off answers, the longest one is used (flagged).
 */
/** The provider stopped at the token limit before any visible answer (thinking used it all). */
const OUT_OF_TOKENS = /MAX_TOKENS|output_truncated|finish_reason["':\s]*length|maximum (?:output )?tokens/i;

async function callModel(system, user, maxTokens, accept = out => !!String(out ?? '').trim(), complete = () => true, req = null, { partialNote = null } = {}) {
    const s = settings();
    const order = activeSources();
    const messages = [
        { role: 'system', content: stripLoneSurrogates(system) },
        { role: 'user', content: stripLoneSurrogates(user) },
    ];
    const cleanReq = req?.context ? { ...req, context: stripLoneSurrogates(req.context) } : req;
    const errors = [];
    let partial = null;
    lastCallPartial = false;
    for (let i = 0; i < order.length; i++) {
        const src = order[i];
        if (job) { job.api = sourceLabel(src); job.attempt = i + 1; job.attempts = order.length; renderTopbar(); }
        let limit = maxTokens;
        for (let round = 0; round < 2; round++) {
            try {
                let out;
                try {
                    out = await callOne(src, messages, limit, s.timeoutSec * 1000, cleanReq);
                } catch (e) {
                    // a thinking model that spent the whole limit on reasoning: once more with twice the limit
                    if (round === 0 && OUT_OF_TOKENS.test(errText(e))) { limit = Math.min(16000, limit * 2); console.warn(LOG, `no room left to answer, retrying with ${limit} tokens`); continue; }
                    throw e;
                }
                if (!String(out ?? '').trim()) {
                    // an empty answer is often the same thing (DeepSeek and others give no error, just no text)
                    if (round === 0 && limit < 16000) { limit = Math.min(16000, limit * 2); console.warn(LOG, `empty answer, retrying with ${limit} tokens`); continue; }
                    throw new Error('ได้คำตอบว่าง (อาจโดน safety filter โควต้าหมด หรือโมเดลใช้โทเคนไปกับการคิดจนหมด)');
                }
                if (!accept(out)) throw new Error('คำตอบไม่อยู่ในรูปแบบที่ต้องการ');
                if (!complete(out)) {
                    if (!partial || out.length > partial.length) partial = out;
                    if (round === 0) { limit = Math.min(16000, limit * 2); console.warn(LOG, `answer cut off, retrying with ${limit} tokens`); continue; }
                    throw new Error(`คำตอบถูกตัดกลางคัน แม้ขยายเป็น ${limit} โทเคนแล้ว (โมเดลอาจใช้โทเคนไปกับการคิด)`);
                }
                if (i > 0) toast.warn(`${errors.join(' · ')}\n→ ใช้ ${sourceLabel(src)} แทนแล้ว`, { timeOut: 8000 });
                lastApi = { ok: true, label: sourceLabel(src), fallback: i > 0, at: Date.now() };
                return out;
            } catch (e) {
                console.warn(LOG, `API ${sourceLabel(src)} failed`, e);
                errors.push(`${sourceLabel(src)}: ${errText(e)}`);
                break;
            }
        }
    }
    if (partial) {
        lastCallPartial = true;
        lastApi = { ok: true, label: `${sourceLabel(order[0])} (คำตอบไม่ครบ)`, at: Date.now() };
        toast.warn(`ทุก API ตอบไม่จบ ใช้คำตอบที่ได้ไปก่อน ${partialNote ?? 'ความจำก้อนนี้จะมีป้าย “ไม่ครบ” — ลองเพิ่ม Response length แล้วกดปุ่มลูกศรวน (สรุปใหม่)'}\n${errors.join(' · ')}`, { timeOut: 15000 });
        return partial;
    }
    lastApi = { ok: false, label: sourceLabel(order[0]), error: errors.join(' · '), at: Date.now() };
    const err = new Error(errors.join(' · '));
    const kinds = errors.map(blockKind);
    err.blocked = kinds.includes('prohibited') ? 'prohibited' : kinds.includes('filter') ? 'filter' : null;
    throw err;
}

/** Why a summary of `range` failed, in words a user can act on. */
function failText(e, range) {
    if (e?.blocked === 'prohibited') return `Gemini บล็อกเนื้อหาช่วง ${range} (PROHIBITED_CONTENT) ตัวกรองนี้ปิดไม่ได้แม้ตั้ง safety เป็น OFF — เพิ่ม API สำรองที่ไม่ใช่ Gemini (เช่น DeepSeek) หรือแก้ข้อความช่วงนั้น\n${errText(e)}`;
    if (e?.blocked) return `ช่วง ${range} อาจโดนตัวกรองเนื้อหาของผู้ให้บริการ — ลองเพิ่ม API สำรองจากผู้ให้บริการอื่น หรือแก้ข้อความช่วงนั้น\n${errText(e)}`;
    return errText(e);
}

// ---------------------------------------------------------------- summarizing

let busy = null;          // Promise of the running summarization
let cancelRequested = false;
let lastInjection = null; // what the last generation received (for the preview)
let marksFor = null;       // the lastInjection the library's "sent last" marks were drawn from
let autoPausedUntil = 0;  // chat length; auto-summary waits after a failure
let blockedChunk = null;  // { chatId, start, end }: the chunk a content filter keeps stopping

/** Part of the story for summarizing (sent or not). */
const isStory = m => !!m && (!m.is_system || (!!settings().summarizeHidden && isHiddenStory(m)));

function transcript(start, end) {
    const { chat } = ctx();
    const max = settings().maxMessageChars;
    const lines = [];
    for (let i = start; i <= end && i < chat.length; i++) {
        const m = chat[i];
        if (!isStory(m)) continue;
        const text = cleanText(m.mes, max);
        if (!text) continue;
        lines.push(`${m.name || (m.is_user ? '{{user}}' : '{{char}}')}: ${text}`);
    }
    return lines.join('\n\n');
}

function fill(template, withOverview) {
    const w = wordBudget();
    const p = String(template)
        .replaceAll('{{overview_rule}}', withOverview ? buildOverviewRule(activeModules(), { cast: castInPrompt(), timeline: timelineInPrompt() }) : '')
        .replaceAll('{{overview_format}}', withOverview ? OVERVIEW_FORMAT : '')
        .replaceAll('{{overview_words}}', String(w.overview))
        .replaceAll('{{memory_words}}', String(w.memory))
        .replaceAll('{{memory_bullets}}', String(w.bullets));
    return ctx().substituteParams(p);
}

function summaryTemplate({ askEntry = true } = {}) {
    const s = settings();
    if (s.style === 'custom' && String(s.prompt ?? '').trim()) return s.prompt;
    return buildPrompt(activeModules(), {
        group: isGroup(),
        cast: castInPrompt() ? { self: castSelf(), userAka: playerAka() } : null,
        timeline: timelineInPrompt() ? { askEntry, every: Number(s.timelineEvery) || 0 } : null,
    });
}

/**
 * Added to the summary prompt (built-in or custom) in "gentle" mode: intimate
 * and violent scenes become one plain line. The memory keeps what happened and
 * what it changed, and a later summary is not stopped by text it carries over.
 */
const GENTLE_RULE = `Content rule: write intimate, sexual or violent moments as one plain, non-graphic line that keeps only what happened and what it changed (e.g. "A and B slept together for the first time", "A was stabbed in the side and is recovering"). No body descriptions, no explicit words, no quotes from those scenes. The same goes for the overview.`;

/**
 * One summary call for chat[start..end]: one memory, plus the overview when
 * `context` is on. `context` = send PREVIOUS OVERVIEW and PREVIOUS MEMORY.
 */
async function summarizeOnce(start, end, { replaceId = null, updateOverview = true, gentle = false, context = true } = {}) {
    const s = settings();
    const st = state();
    if (!st) throw new Error('ยังไม่ได้เปิดแชท');
    const chatId = ctx().chatId;

    const body = transcript(start, end);
    if (!body.trim()) return null;

    const withOverview = s.overviewEnabled && updateOverview && context;
    const prev = context ? latestOf(st.memories.filter(m => (m.source !== 'auto' || m.end < start) && String(m.text ?? '').trim())) : null;
    const parts = [];
    if (withOverview) parts.push(`PREVIOUS OVERVIEW:\n${st.overview.trim() || '(none yet — this is the start of the story)'}`);
    if (prev) parts.push(`PREVIOUS MEMORY (for continuity, do not repeat it):\n${memoryBlock(prev)}`);
    const withCast = castInPrompt();
    if (withCast) {
        await refreshLore(true);
        const known = castKnown(body);
        if (known) parts.push(known);
    }
    const withTimeline = timelineInPrompt();
    const askEntry = withTimeline ? timelineAskEntry(st, { start, replaceId }) : false;
    if (withTimeline) {
        const priorUnits = arcUnits(st).filter(m => m.id !== replaceId && (m.source !== 'auto' || m.end < start));
        const priorFolded = foldTimeline(priorUnits, effectiveTimelineEdits(st));
        if (priorFolded.hasData) {
            const clk = `${formatElapsed(priorFolded.totalDays, { lang: 'en', calendar: priorFolded.calendar })} (Day ${priorFolded.dayNum})${priorFolded.currentDate ? ` · Current date: ${priorFolded.currentDate}` : ''}`;
            parts.push(`CURRENT STORY CLOCK (reference only; report only NEW time passed in NEW MESSAGES):\n${clk}`);
        }
        const every = Number(s.timelineEvery) || 0;
        if (every > 1 && askEntry && priorUnits.length) {
            const win = timelineWindowText(priorUnits, every - 1);
            if (win) parts.push(`TIMELINE WINDOW (earlier chunks since last timeline note — include key events in the timeline line):\n${win}`);
        }
    }
    // the preset route sends the messages as chat turns instead of this transcript;
    // hidden messages are not chat turns, so a range with any goes the plain way
    const hasHidden = ctx().chat.slice(start, end + 1).some(m => m?.is_system && isStory(m));
    const req = hasHidden ? null : { start, end, context: ctx().substituteParams(parts.join('\n\n')) };
    parts.push(`NEW MESSAGES (#${start}–#${end}):\n${body}`);

    let system = fill(summaryTemplate({ askEntry }), withOverview);
    if (gentle) system += `\n\n${GENTLE_RULE}`;
    const raw = await callModel(system, ctx().substituteParams(parts.join("\n\n")), wordBudget().response,
        out => !!parseSummary(out).text, out => isComplete(out, { overview: withOverview }), req);
    // flag the memory only when the memory part itself was cut (a missing overview just keeps the old one)
    const partial = lastCallPartial && !isComplete(raw);
    if (ctx().chatId !== chatId) throw new Error('เปลี่ยนแชทระหว่างสรุป ผลลัพธ์ถูกทิ้ง');

    const parsed = parseSummary(raw);
    const keys = cleanKeys(parsed.keys, mainNames());
    // the memory's cast notes ([] = asked, nothing new): the registry is folded from them
    const cast = withCast ? { cast: castStamp(castKeep(parsed.cast, body)), where: parsed.where || undefined } : {};
    const cur = state();
    let timeField = {};
    if (withTimeline && parsed.time) {
        const cal = timelineCalendar(cur);
        const elapsedDays = parsed.time.elapsed ? parseElapsed(parsed.time.elapsed, cal) : 0;
        timeField = {
            time: {
                elapsed: parsed.time.elapsed,
                ...(elapsedDays != null ? { elapsedDays } : {}),
                date: parsed.time.date,
                entry: parsed.time.entry,
            },
        };
    }
    let mem;
    if (replaceId) {
        mem = cur.memories.find(m => m.id === replaceId);
        if (mem) Object.assign(mem, { title: parsed.title || mem.title, keys: keys.length ? keys : mem.keys, text: parsed.text, ts: Date.now(), truncated: partial || undefined, blocked: undefined, gentle: gentle || undefined, ...cast, ...timeField });
    }
    if (!mem) {
        mem = { id: uid(), start, end, title: parsed.title || `#${start}–#${end}`, keys, text: parsed.text, pinned: false, source: 'auto', ts: Date.now(), ...(partial ? { truncated: true } : {}), ...(gentle ? { gentle: true } : {}), ...cast, ...timeField };
        cur.memories.push(mem);
        cur.memories.sort((a, b) => (a.start - b.start) || (a.ts - b.ts));
        cur.lastEnd = Math.max(cur.lastEnd, end);
    }
    if (withOverview && parsed.overview) cur.overview = parsed.overview;
    // lets a branch restore the story-so-far of its time; a chunk filled in
    // behind newer ones takes the one of the memory before it
    if (!replaceId) mem.overviewAfter = updateOverview ? cur.overview
        : (latestOf(cur.memories.filter(m => m.source === 'auto' && m.end < start))?.overviewAfter ?? cur.baseOverview ?? '');
    await saveStateNow();
    if (cast.cast?.length) warnLoreRole(mem);
    return mem;
}

/** Warned once per character: a character this memory noted may be taking a role the lorebook already gives someone. */
const loreRoleWarned = new Set();
function warnLoreRole(mem) {
    try {
        const st = state();
        const reg = castRegistry(st);
        const hits = castSuggestions(reg, { lore: loreNow(), notSame: st.castEdits?.notSame ?? [] })
            .filter(x => x.kind === 'lore' && x.card.memIds.includes(mem.id) && !loreRoleWarned.has(`${ctx().chatId}|${x.card.id}`));
        if (!hits.length) return;
        for (const x of hits) loreRoleWarned.add(`${ctx().chatId}|${x.card.id}`);
        const t = hits.slice(0, 3).map(x => `${x.card.name} อาจรับบทเดียวกับ ${x.entry.title || x.entry.names?.[0] || ''} ใน lorebook`).join(' · ');
        toast.info(`${t} — รวมหรือแยกได้ในคลังความจำ → ตัวละคร`);
    } catch (e) { console.warn('[MemoryHub] cast', e); }
}

/** Summarizes chat[start..end] into one memory (and refreshes the overview); a blocked range is rescued. */
async function summarizeRange(start, end, opt = {}) {
    const gentle = settings().gentle === 'always';
    try {
        const mem = await summarizeOnce(start, end, { ...opt, gentle });
        if (contextSuspect === ctx().chatId) contextSuspect = null;
        return mem;
    } catch (e) {
        if (!e?.blocked) throw e;
        return await rescueBlocked(start, end, opt, e);
    }
}

// ---------------------------------------------------------------- content-filter rescue

/** A range this small that is still blocked is left as an empty ⛔ memory. */
const RESCUE_LEAF = 3;
/** Most requests one rescue may send, over all APIs in the list (free tiers count requests). */
const RESCUE_CALLS = 16;
/** Split attempts that may fail before anything passes; then the whole range is probably the problem. */
const RESCUE_GIVE_UP = 3;
/** Chat whose overview or previous memory seems to be what the filter stops. */
let contextSuspect = null;
let gentleRescues = 0;

function blockedPlaceholder(a, b) {
    const st = state();
    const mem = { id: uid(), start: a, end: b, title: `#${a}–#${b} (ถูกบล็อก)`, keys: [], text: '', pinned: false, source: 'auto', blocked: true, ts: Date.now(), overviewAfter: st.overview };
    st.memories.push(mem);
    st.memories.sort((x, y) => (x.start - y.start) || (x.ts - y.ts));
    st.lastEnd = Math.max(st.lastEnd, b);
    saveState();
    return mem;
}

/**
 * A content filter stopped the summary of chat[start..end]. In order:
 *   1. the same range with GENTLE_RULE (unless the user turned it off or it was on already);
 *   2. without PREVIOUS OVERVIEW / PREVIOUS MEMORY: a text carried over from an
 *      earlier summary can stop every summary after it;
 *   3. halves, again and again, until only the few messages the filter stops
 *      are left; those become an empty ⛔ memory and the rest is summarized.
 * A re-summary of one memory (🔄) never splits it.
 */
async function rescueBlocked(start, end, opt, firstError) {
    const mode = settings().gentle ?? 'auto';
    const gentle = mode !== 'off';
    const chatId = ctx().chatId;
    const range = `#${start}–#${end}`;
    const callsAtStart = apiCalls;
    const spent = () => apiCalls - callsAtStart;
    const attempt = async (a, b, o) => {
        if (job) { job.range = `#${a}–#${b}`; renderTopbar(); }
        try { return { mem: await summarizeOnce(a, b, { ...opt, ...o }) }; } catch (e) {
            if (!e?.blocked) throw e;
            return { error: e };
        }
    };

    // was anything carried over from earlier summaries in that request?
    const carried = (settings().overviewEnabled && opt.updateOverview !== false)
        || state().memories.some(m => (m.source !== 'auto' || m.end < start) && String(m.text ?? '').trim());
    const tries = [];
    if (mode === 'auto' && (contextSuspect !== chatId || !carried)) tries.push({ gentle: true, context: true });
    if (carried) tries.push({ gentle, context: false });
    for (const t of tries) {
        const r = await attempt(start, end, t);
        if (r.error) continue;
        if (!t.context) {
            contextSuspect = chatId;
            toast.warn(`ช่วง ${range} ผ่านเมื่อไม่ส่งเรื่องย่อ/ความจำก่อนหน้าไปด้วย — เรื่องย่อหรือความจำก้อนก่อนอาจมีข้อความที่ตัวกรองไม่ชอบ ทำให้ก้อนถัดไปติดต่อกัน\nแตะเพื่อเปิดจัดการความจำ แล้วแก้เรื่องย่อหรือกดปุ่มลูกศรวน (สรุปใหม่)ที่ความจำก้อนก่อนหน้า`,
                { timeOut: 20000, extendedTimeOut: 10000, onclick: () => openManager() });
        } else {
            gentleRescues++;
            const offer = mode === 'auto' && gentleRescues >= 2;
            toast.info(`ช่วง ${range} ติดตัวกรองเนื้อหา สรุปใหม่แบบไม่ลงรายละเอียดฉากแรง/เลิฟซีนให้แล้ว${offer ? '\nติดบ่อย? แตะเพื่อเขียนแบบนี้ทุกครั้ง (ไม่ต้องเสียการเรียก API ซ้ำ)' : ''}`,
                { timeOut: offer ? 15000 : 8000, ...(offer ? { onclick: () => { settings().gentle = 'always'; saveSettings(); refreshUi(); toast.ok('ต่อไปจะเขียนฉากแรง/เลิฟซีนแบบไม่ลงรายละเอียดทุกครั้ง เปลี่ยนได้ในตั้งค่า → Prompt สรุป'); } } : {}) });
        }
        return r.mem;
    }
    if (opt.replaceId || end - start + 1 <= RESCUE_LEAF) throw firstError;

    // 3. split
    const holes = [];   // ⛔ memories made here; neighbours are merged into one
    let last = null;
    let made = 0;
    let fails = 0;
    const lastEndBefore = state().lastEnd;
    const prevSize = rangeSize;
    const GIVE_UP = Symbol('give up');
    const hole = (a, b) => {
        const h = holes.at(-1);
        if (h && h.end === a - 1 && state().memories.includes(h)) {
            Object.assign(h, { end: b, title: `#${h.start}–#${b} (ถูกบล็อก)` });
            state().lastEnd = Math.max(state().lastEnd, b);
            saveState();
        } else holes.push(blockedPlaceholder(a, b));
        last = holes.at(-1);
    };
    const walk = async (a, b) => {
        if (cancelRequested || ctx().chatId !== chatId) return;
        const n = b - a + 1;
        if (n <= RESCUE_LEAF || spent() >= RESCUE_CALLS) return hole(a, b);
        const mid = a + Math.floor(n / 2) - 1;
        for (const [x, y] of [[a, mid], [mid + 1, b]]) {
            if (cancelRequested || ctx().chatId !== chatId) return;
            if (spent() >= RESCUE_CALLS) { hole(x, y); continue; }
            if (prevSize) rangeSize = y - x + 1;
            const r = await attempt(x, y, { gentle, context: true });
            if (r.error) {
                if (!made && ++fails >= RESCUE_GIVE_UP) throw GIVE_UP;
                await walk(x, y);
            } else if (r.mem) { last = r.mem; made++; } else { const st = state(); if (st) { st.lastEnd = Math.max(st.lastEnd, y); saveState(); } }
        }
    };
    try { await walk(start, end); } catch (e) {
        if (e !== GIVE_UP) throw e;
        // nothing passes: leave the whole range to the user, as before
        const st = state();
        if (st && ctx().chatId === chatId) {
            st.memories = st.memories.filter(m => !holes.includes(m));
            st.lastEnd = lastEndBefore;
            saveState();
        }
        throw firstError;
    } finally { rangeSize = prevSize; }
    // stopped before anything was written: leave the range for the next run
    if (!last && (cancelRequested || ctx().chatId !== chatId)) throw new Error('หยุดระหว่างแบ่งช่วงที่ติดตัวกรอง');
    if (holes.length) {
        toast.warn(`ช่วง ${range} ติดตัวกรองเนื้อหา แบ่งสรุปให้แล้ว ${made} ก้อน ข้ามไว้ ${holes.map(h => `#${h.start}–#${h.end}`).join(', ')} (เป็นความจำว่างที่มีป้าย “ถูกบล็อก”)\nแตะเพื่อเปิดจัดการความจำและเขียนเอง`,
            { timeOut: 20000, extendedTimeOut: 10000, onclick: () => openManager() });
    }
    return last;
}

/**
 * Summarizes chunk after chunk until the chat is caught up.
 * @param {{force?:boolean, quiet?:boolean, keepRaw?:number}} opt force = also take a last partial chunk
 * @returns {Promise<{made:number, failed:boolean}>}
 */
/** How many chunks a run would take right now. */
function plannedChunks(force, keepRaw) {
    const st = state();
    if (!st) return 0;
    const s = settings();
    let n = 0;
    let end = st.lastEnd;
    for (let c = nextChunk(end, ctx().chat.length, s.chunkSize, keepRaw ?? s.keepRaw, force); c && n < 10000; c = nextChunk(end, ctx().chat.length, s.chunkSize, keepRaw ?? s.keepRaw, force)) { n++; end = c.end; }
    return n;
}

function runSummaries({ force = false, quiet = false, keepRaw = null } = {}) {
    if (busy) {
        queued++; renderTopbar();
        return busy.then(() => { queued = Math.max(0, queued - 1); return runSummaries({ force, quiet, keepRaw }); });
    }
    cancelRequested = false;
    busy = (async () => {
        let made = 0;
        let failed = false;
        let progress = null;
        let chunk = null;
        job = { kind: 'summary', label: 'สรุปข้อความ', done: 0, total: plannedChunks(force, keepRaw) };
        renderTopbar();
        try {
            for (;;) {
                if (cancelRequested) break;
                const st = state();
                if (!st) break;
                const s = settings();
                chunk = nextChunk(st.lastEnd, ctx().chat.length, s.chunkSize, keepRaw ?? s.keepRaw, force);
                if (!chunk) break;
                // the top bar panel already shows progress; no toast on top of it
                if ((!quiet || made > 0) && !barPanel?.classList.contains('mh_open')) {
                    if (progress) globalThis.toastr?.clear(progress);
                    progress = toast.info(`กำลังสรุปข้อความ #${chunk.start}–#${chunk.end}…`, { timeOut: 0, extendedTimeOut: 0 });
                }
                job.range = `#${chunk.start}–#${chunk.end}`;
                renderTopbar();
                const mem = await summarizeRange(chunk.start, chunk.end);
                job.done++;
                if (!mem) { state().lastEnd = chunk.end; saveState(); continue; }
                made++;
                refreshUi();
            }
        } catch (e) {
            failed = true;
            console.error(LOG, e);
            autoPausedUntil = ctx().chat.length + 4;
            const range = job?.range ?? '';
            lastJob = { ok: false, text: `สรุป ${range} ไม่สำเร็จ: ${failText(e, range)}`, at: Date.now() };
            if (e?.blocked && chunk) {
                blockedChunk = { chatId: ctx().chatId, start: chunk.start, end: chunk.end };
                toast.err(`สรุปไม่สำเร็จ ลองครบทุก API แล้ว:\n${failText(e, range)}\nแตะที่นี่เพื่อข้ามช่วงนี้ (สร้างความจำว่างไว้เขียนเอง)`,
                    { timeOut: 20000, extendedTimeOut: 10000, onclick: () => skipBlocked() });
            } else {
                toast.err(`สรุปไม่สำเร็จ ลองครบทุก API แล้ว:\n${errText(e)}`, { timeOut: 15000 });
            }
        } finally {
            if (progress) globalThis.toastr?.clear(progress);
            busy = null;
            job = null;
            if (made && !failed) lastJob = { ok: true, text: `สร้างความจำใหม่ ${made} ก้อน`, at: Date.now() };
            refreshUi();
        }
        if (made && (settings().notify || !quiet)) toast.ok(`สร้างความจำใหม่ ${made} ก้อน`);
        if (!made && !failed && !quiet && !cancelRequested) toast.info('ยังไม่มีข้อความที่ต้องสรุป (ข้อความล่าสุดจะถูกเก็บไว้แบบเต็มตามที่ตั้งไว้)');
        // after the caller's own follow-up (e.g. "continue in a new chat") had its turn
        if (made && !failed) setTimeout(maybeArcs, 0);
        return { made, failed };
    })();
    return busy;
}

/** The chunk a content filter stopped, if it is still the next one of this chat. */
function currentBlocked() {
    const st = state();
    const b = blockedChunk;
    if (!b || !st || b.chatId !== ctx().chatId || st.lastEnd + 1 !== b.start) return null;
    return b;
}

/**
 * Gives up on a chunk the filters keep stopping: an empty memory takes its
 * place so the chunks after it can be summarized. The memory is left for the
 * user to write (or 🔄 to retry later with another API).
 */
async function skipBlocked() {
    const b = currentBlocked();
    if (!b) return toast.info('ไม่มีช่วงที่ค้างเพราะถูกบล็อกแล้ว');
    if (busy) return toast.info('กำลังทำงานอยู่');
    const c = ctx();
    const ok = await c.callGenericPopup(`
      <h3>ข้ามช่วง #${b.start}–#${b.end}?</h3>
      <p>จะสร้างความจำว่างแทนช่วงนี้ แล้วสรุปช่วงถัดไปต่อ</p>
      <p>ข้อความช่วงนี้จะไม่ถูกส่งให้บอทอีก (เหมือนช่วงที่สรุปแล้ว) จนกว่าจะเขียนความจำก้อนนี้เอง บอทจะไม่รู้ว่าช่วงนี้เกิดอะไรขึ้น
      เปิด "จัดการความจำ" เพื่อเขียนเอง หรือกดปุ่มลูกศรวน (สรุปใหม่)ที่ความจำก้อนนั้นเพื่อลองใหม่ภายหลัง (เช่น หลังเพิ่ม API สำรอง)</p>`,
    c.POPUP_TYPE.CONFIRM, '', { okButton: 'ข้ามช่วงนี้', cancelButton: 'ยังก่อน' });
    if (!ok || busy || currentBlocked() !== b) return;
    const st = state();
    st.memories.push({ id: uid(), start: b.start, end: b.end, title: `#${b.start}–#${b.end} (ถูกบล็อก)`, keys: [], text: '', pinned: false, source: 'auto', blocked: true, ts: Date.now(), overviewAfter: st.overview });
    st.memories.sort((x, y) => (x.start - y.start) || (x.ts - y.ts));
    st.lastEnd = Math.max(st.lastEnd, b.end);
    saveState();
    blockedChunk = null;
    autoPausedUntil = 0;
    lastJob = { ok: true, text: `ข้าม #${b.start}–#${b.end} แล้ว (ความจำว่าง รอเขียนเอง)`, at: Date.now() };
    toast.info(`ข้าม #${b.start}–#${b.end} แล้ว แตะที่นี่เพื่อเปิดจัดการความจำและเขียนเอง`, { timeOut: 10000, onclick: () => openManager() });
    refreshUi();
    if (settings().mode === 'auto') onMessageReceived(null, 'normal');
}

function onMessageReceived(_id, type) {
    const s = settings();
    if (!s.enabled || type === 'quiet') return;
    const st = state();
    if (!st || offReason(st)) return;
    const len = ctx().chat.length;
    if (s.mode === 'manual') return warnBacklog(st, len);
    if (len < autoPausedUntil) return;
    if (!nextChunk(st.lastEnd, len, s.chunkSize, s.keepRaw)) { maybeArcs(); maybeCastBackfill(); return; }
    if (s.mode === 'semi') return askToSummarize(st, len);
    runSummaries({ quiet: true });
}

const MODE_TH = { auto: 'อัตโนมัติ', semi: 'กึ่งอัตโนมัติ', manual: 'สรุปเอง (Manual)' };
const pendingOf = (st, len) => Math.max(0, len - 1 - st.lastEnd);
/** Unsummarized messages worth a warning when nothing summarizes them on its own. */
const backlogAt = s => Math.max(40, s.chunkSize * 2);
function hasBacklog(s, st, len) {
    return s.enabled && s.mode !== 'auto' && pendingOf(st, len) >= backlogAt(s) && !offReason(st);
}

let backlogWarned = 0; // pending count at the last manual-mode warning
function warnBacklog(st, len) {
    const s = settings();
    const pending = pendingOf(st, len);
    if (pending < backlogWarned) backlogWarned = 0;
    if (!hasBacklog(s, st, len) || (backlogWarned && pending < backlogWarned + s.chunkSize)) return;
    backlogWarned = pending;
    toast.warn(`ยังไม่ได้สรุป ${pending} ข้อความ ข้อความเหล่านี้ถูกส่งเต็มทุกเทิร์น ยิ่งค้างยิ่งเปลืองโทเคน และถ้าเกิน context ข้อความเก่าสุดจะหลุดไปโดยยังไม่ถูกจำ\nแตะที่นี่เพื่อสรุปเลย`,
        { timeOut: 15000, onclick: () => summarizeNow() });
}

let asking = false;
/** Semi-auto: the chunk is due, ask before summarizing. */
async function askToSummarize(st, len) {
    if (asking || busy || len < (st.remindAt ?? 0)) return;
    asking = true;
    try {
        const s = settings();
        const c = ctx();
        const chatId = c.chatId;
        const box = document.createElement('div');
        box.className = 'mh_carry';
        box.innerHTML = `
          <h3>ถึงรอบสรุปแล้ว</h3>
          <p>ยังไม่สรุป <b>${pendingOf(st, len)}</b> ข้อความ สรุปตอนนี้จะได้ความจำ ${plannedChunks(false, null)} ก้อน (ก้อนละ ${s.chunkSize} ข้อความ) สรุปเลยไหม?</p>
          <label class="mh_row"><span>ถ้ายังไม่สรุป ถามอีกครั้งในอีก (ข้อความ)</span><input type="number" class="text_pole mh_snooze_in" min="1" max="200"></label>
          <small>ระหว่างที่ยังไม่สรุป ข้อความเหล่านี้ถูกส่งแบบเต็มทุกเทิร์น</small>
          <hr>
          <div><b>บอทนี้ไม่ต้องมีความจำ?</b> (เช่น บอททอยเต๋า บอทที่ขึ้นเรื่องใหม่ทุกเทิร์น)</div>
          <label class="checkbox_label"><input type="checkbox" class="mh_off_chat_in"> ไม่ต้องจำแชทนี้ (ไม่ถามอีก)</label>
          <label class="checkbox_label"><input type="checkbox" class="mh_off_bot_in"> ไม่ต้องจำบอท ${esc(botName())} ทุกแชท</label>
          <small>ติ๊กแล้วกดปุ่มไหนก็ได้ จะไม่สรุป เปลี่ยนกลับได้ที่แผงบนแถบด้านบน หรือ Extensions → Memory Hub</small>`;
        const input = box.querySelector('.mh_snooze_in');
        input.value = s.semiSnooze;
        const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'สรุปเลย', cancelButton: 'ยังก่อน' });
        if (ctx().chatId !== chatId) return;
        const offBot = box.querySelector('.mh_off_bot_in').checked;
        if (offBot || box.querySelector('.mh_off_chat_in').checked) return toggleOff(offBot ? 'bot' : 'chat', true);
        if (ok) {
            delete st.remindAt; saveState();
            await runSummaries({});
        } else {
            s.semiSnooze = clampInt(input.value, 1, 200, DEFAULTS.semiSnooze); saveSettings();
            st.remindAt = ctx().chat.length + s.semiSnooze; saveState();
            toast.info(`จะถามอีกครั้งในอีก ${s.semiSnooze} ข้อความ หรือกด "สรุปเดี๋ยวนี้" เมื่อไหร่ก็ได้`);
        }
    } finally {
        asking = false;
        refreshUi();
    }
}

/** Switching to manual: explain what piling up messages costs, offer a bigger quota. */
async function confirmManual() {
    const s = settings();
    const c = ctx();
    const opts = [1, 1.5, 2, 3].map(b => {
        const w = wordBudget({ boost: b });
        return `<label class="checkbox_label"><input type="radio" name="mh_boost_pick" value="${b}"${b === (Number(s.quotaBoost) || 1) ? ' checked' : ''}>
          ${b === 1 ? 'คงเดิม' : `เพิ่ม ×${b}`} — ความจำก้อนละ ≤ ${w.memory} คำ · งบความจำที่ดึง ${w.recall} โทเคน</label>`;
    }).join('');
    const box = document.createElement('div');
    box.className = 'mh_carry';
    box.innerHTML = `
      <h3>โหมดสรุปเอง (Manual)</h3>
      <p>Memory Hub จะไม่สรุปเอง ต้องกด "สรุปเดี๋ยวนี้" เอง ถ้าปล่อยให้ค้างทีละเยอะ ๆ จะมีผลแบบนี้</p>
      <ul>
        <li>ข้อความที่ยังไม่สรุปถูกส่งแบบเต็มทุกเทิร์น ยิ่งค้างมาก ยิ่งเปลืองโทเคนต่อเทิร์น</li>
        <li>ถ้าค้างจนเกิน context ของโมเดล SillyTavern จะตัดข้อความเก่าสุดออกจาก prompt บอทจะลืมช่วงนั้นไปจนกว่าจะสรุป</li>
        <li>กดสรุปทีเดียวหลายร้อยข้อความ จะเรียก API หลายรอบติดกัน (ก้อนละ ${s.chunkSize} ข้อความ) ใช้เวลานาน และอาจชนโควต้าของ API ฟรี</li>
        <li>ถ้าตั้งให้ความจำหนึ่งก้อนครอบคลุมข้อความเยอะ รายละเอียดเล็ก ๆ จะหายมากขึ้น</li>
      </ul>
      <p><b>จะเพิ่มโควต้าโทเคนไหม?</b> ความจำแต่ละก้อนจะยาวและละเอียดขึ้น และงบความจำที่ดึงขยายตาม (ดึงได้จำนวนก้อนเท่าเดิม) แต่ prompt ทุกเทิร์นจะยาวขึ้น</p>
      ${opts}
      <small>เมื่อค้างเกิน ${backlogAt(s)} ข้อความ จะมีแจ้งเตือน เปลี่ยนตัวคูณได้ภายหลังในหัวข้อ "จังหวะการสรุป"</small>`;
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'ใช้โหมด Manual', cancelButton: 'ยกเลิก' });
    if (!ok) return false;
    const pick = Number(box.querySelector('input[name=mh_boost_pick]:checked')?.value);
    if (pick) s.quotaBoost = pick;
    return true;
}

/**
 * Keeps memories consistent with the chat. After a branch (or deleting
 * messages at the end), memories covering messages that no longer exist are
 * removed, the story-so-far goes back to what it was at that point, and the
 * cut part will be summarized again from the branch's own messages.
 */
function reconcile({ announce = false } = {}) {
    const st = state();
    if (!st) return;
    const chat = ctx().chat;
    if (shouldSkipReconcile(chat)) return;
    const len = chat.length;
    let changed = false;
    const before = st.memories.length;
    st.memories = st.memories.filter(m => m.source !== 'auto' || m.end <= len - 1);
    const dropped = before - st.memories.length;
    if (dropped) {
        const last = latestOf(st.memories.filter(m => m.source === 'auto'));
        st.lastEnd = last ? last.end : -1;
        st.overview = last ? (last.overviewAfter ?? st.overview) : (st.baseOverview ?? '');
        changed = true;
        if (announce) toast.info(`แชทนี้สั้นกว่าที่ความจำครอบคลุม (เช่น แตกกิ่ง) — ถอดความจำหลังจุดนั้นออก ${dropped} ก้อน และย้อนเรื่องย่อกลับไปตามจุดนั้นแล้ว`, { timeOut: 8000 });
    }
    if (st.lastEnd > len - 1) { st.lastEnd = len - 1; changed = true; }
    // arcs past a branch point go; their memories that are left get folded again
    const arcsBefore = st.arcs.length;
    st.arcs = st.arcs.filter(a => !(a.end > len - 1));
    if (st.arcs.length !== arcsBefore) changed = true;
    if (syncArcs(st)) changed = true;
    if (st.skips?.length) {
        const kept = st.skips.filter(([, b]) => b <= len - 1);
        if (kept.length !== st.skips.length) { st.skips = kept; changed = true; }
    }
    if (st.timelineEdits) {
        const pruned = pruneTimelineEdits(st.timelineEdits, new Set(st.memories.map(m => m.id)));
        if (pruned.changed) { st.timelineEdits = pruned.edits; changed = true; }
    }
    // The newest memory was deleted: step back, so those messages are sent in
    // full again and the next summary picks them up.
    const tail = gapsOf(st).at(-1);
    if (tail && !coveredRanges(st).some(([a, b]) => b >= tail[0] && a <= st.lastEnd)) {
        const was = st.lastEnd;
        st.lastEnd = tail[0] - 1;
        const prev = latestOf(st.memories.filter(m => m.source === 'auto' && m.end >= 0 && m.end <= st.lastEnd));
        st.overview = prev ? (prev.overviewAfter ?? st.overview) : (st.baseOverview ?? '');
        changed = true;
        if (announce) toast.info(`ไม่มีความจำของข้อความ #${tail[0]}–#${was} แล้ว ถอยกลับไปเป็นสรุปถึง #${st.lastEnd} และย้อนเรื่องย่อตาม ข้อความช่วงนั้นจะถูกส่งแบบเต็มจนกว่าจะสรุปใหม่`, { timeOut: 8000 });
    }
    if (changed) { saveState(); refreshUi(); }
}

/** Message ranges a memory of this chat (or a deliberate skip) stands in for. */
function coveredRanges(st) {
    return [
        ...st.memories.filter(m => m.source === 'auto' && m.end >= 0).map(m => [m.start, m.end]),
        ...(st.skips ?? []),
    ];
}

/** Summarized-over messages that no memory covers any more (a memory was deleted). */
function gapsOf(st) {
    const chat = ctx().chat ?? [];
    const empty = i => { const m = chat[i]; return !isStory(m) || !cleanText(m.mes); };
    return findGaps(coveredRanges(st), Math.min(st.lastEnd, chat.length - 1), empty);
}
const gapLabel = ([a, b]) => a === b ? `#${a}` : `#${a}–#${b}`;

// ---------------------------------------------------------------- arcs (ภาค)
//
// Every ~arcSize memories become one arc. Arcs hold the oldest memories first and
// never overlap (lib.js planArcStep decides what is due). The memories stay as
// they are; an arc is one more thing that can be recalled, and making one also
// writes the story-so-far again from the arcs, so it cannot drift.

const arcsOn = () => (Number(settings().arcSize) || 0) >= 2;

/** Memories an arc may hold, in story order: carried ones from earlier chats, then this chat's chunks. */
function arcUnits(st) {
    const ok = m => String(m.text ?? '').trim();
    const carry = st.memories.filter(m => m.source === 'carry' && ok(m));
    const own = st.memories.filter(m => m.source === 'auto' && ok(m)).sort((a, b) => (a.start - b.start) || (a.ts - b.ts));
    return [...carry, ...own];
}

/** Message range of an arc (its own chunks), and whether it holds memories from an earlier chat. */
function fillArcRange(st, a, byId = new Map(st.memories.map(m => [m.id, m]))) {
    const ms = a.members.map(id => byId.get(id)).filter(Boolean);
    const own = ms.filter(m => m.source === 'auto' && m.end >= 0);
    a.start = own.length ? Math.min(...own.map(m => m.start)) : -1;
    a.end = own.length ? Math.max(...own.map(m => m.end)) : -1;
    a.source = own.length ? 'auto' : 'carry';
    if (ms.some(m => m.source === 'carry')) a.carried = true; else delete a.carried;
}

/** Drops members that are gone (the arc must be written again), puts everything in story order. */
function syncArcs(st) {
    const { arcs, changed } = normalizeArcs(arcUnits(st).map(m => m.id), st.arcs);
    if (!changed) return false;
    st.arcs = arcs;
    const byId = new Map(st.memories.map(m => [m.id, m]));
    for (const a of arcs) fillArcRange(st, a, byId);
    return true;
}

const arcOf = (st, memId) => st.arcs.find(a => a.members.includes(memId)) ?? null;
/** A memory inside an arc was summarized again: the arc must follow. */
function markArcStale(st, memId) {
    const a = arcOf(st, memId);
    if (a) { a.stale = true; delete a.edited; }
    return a;
}

function nextArcStep(st, force = false) {
    if (syncArcs(st)) saveState();
    const s = settings();
    return planArcStep({ units: arcUnits(st).map(m => m.id), arcs: st.arcs, target: s.arcSize, flexible: !!s.arcFlexible, force });
}

/** What is waiting: memories after the last arc, stale arcs, and roughly how many arcs a run would make. */
function arcBacklog(st, force = false) {
    const s = settings();
    const units = arcUnits(st);
    const held = new Set(st.arcs.flatMap(a => a.members));
    let waiting = 0;
    for (let i = units.length - 1; i >= 0 && !held.has(units[i].id); i--) waiting++;
    const stale = st.arcs.filter(a => a.stale).length;
    const step = arcsOn() ? nextArcStep(st, force) : null;
    const b = arcBounds(s.arcSize);
    const trigger = force ? b.min : s.arcFlexible ? b.max : b.target;
    const est = step && waiting >= trigger ? estimateArcs(waiting, s.arcSize) : [0, 0];
    return { step, waiting, stale, est, units: units.length };
}

/** Newer arcs whole, older ones shortened to title + first lines, within about `budget` tokens. */
async function compactArcs(arcs, budget = 6000) {
    const out = [];
    let used = 0;
    for (const a of [...arcs].reverse()) {
        const full = memoryBlock(a);
        const t = await countTokens(full);
        if (used + t <= budget || !out.length) { out.unshift(full); used += t; continue; }
        const short = `• ${a.title ? a.title + ': ' : ''}${String(a.text ?? '').trim().split('\n').slice(0, 2).join(' ')}`;
        out.unshift(short);
        used += await countTokens(short);
    }
    return out.join('\n');
}

const memRange = m => m.end >= 0 ? `(#${m.start}–#${m.end})` : m.source === 'carry' ? '(earlier chat)' : '';

function fillArc(template, { min, max, withOverview }) {
    const p = arcPlan();
    const span = (f, sep) => (min === max ? String(f(max)) : `${f(min)}${sep}${f(max)}`);
    const t = String(template)
        .replaceAll('{{arc_min}}', String(min))
        .replaceAll('{{arc_max}}', String(max))
        .replaceAll('{{arc_words}}', span(p.wordsFor, '–'))
        .replaceAll('{{arc_bullets}}', span(p.bulletsFor, '–'))
        .replaceAll('{{overview_rule}}', withOverview ? buildOverviewRule(activeModules(), { anchor: true, cast: castInPrompt(), timeline: timelineInPrompt() }) : '')
        .replaceAll('{{overview_format}}', withOverview ? OVERVIEW_FORMAT : '')
        .replaceAll('{{overview_words}}', String(wordBudget().overview));
    return ctx().substituteParams(t);
}

/**
 * Folds memories step.ids[0..cut-1] into one arc (or writes arc `arcId` again).
 * With `step.anchor`, the same call writes the story-so-far again from the arcs.
 * @returns {Promise<{arc:any, cut:number, anchored:boolean}>}
 */
async function makeArc(step, { arcId = null } = {}) {
    const s = settings();
    const st = state();
    if (!st) throw new Error('ยังไม่ได้เปิดแชท');
    const chatId = ctx().chatId;
    const byId = new Map(st.memories.map(m => [m.id, m]));
    const mems = step.ids.map(id => byId.get(id)).filter(Boolean);
    if (!mems.length) throw new Error('ไม่มีความจำให้รวม');
    const rest = (step.rest ?? []).map(id => byId.get(id)).filter(Boolean);
    const fixed = step.min === step.max;
    const withOverview = !!(s.overviewEnabled && step.anchor);
    const order = new Map(arcUnits(st).map((m, i) => [m.id, i]));
    const firstAt = order.get(step.ids[0]) ?? 0;
    const before = st.arcs.filter(a => a.id !== arcId && (order.get(a.members[0]) ?? 0) < firstAt);

    const parts = [];
    if (withOverview) {
        parts.push(`PREVIOUS OVERVIEW:\n${st.overview.trim() || '(none yet)'}`);
        if (before.length) parts.push(`EARLIER ARCS (story order):\n${await compactArcs(before)}`);
    } else if (before.length) {
        parts.push(`PREVIOUS ARC (for continuity, do not repeat it):\n${memoryBlock(before.at(-1))}`);
    }
    parts.push(`MEMORIES (story order):\n${mems.map((m, i) => `[${i + 1}] ${memRange(m)} ${memoryBlock(m).replace(/^• /, '')}`).join('\n\n')}`);
    if (withOverview && rest.length) parts.push(`LATER MEMORIES (newer than MEMORIES; for the overview only, never part of the arc):\n${rest.map(memoryBlock).join('\n')}`);
    const user = ctx().substituteParams(parts.join('\n\n'));

    const p = arcPlan();
    const ask = async gentle => {
        let system = fillArc(buildArcPrompt(activeModules(), { group: isGroup(), fixed }), { min: step.min, max: step.max, withOverview });
        if (gentle) system += `\n\n${GENTLE_RULE}`;
        return callModel(system, user, p.responseFor(step.max, withOverview),
            out => !!parseArc(out).text, out => isComplete(out, { memory: false, arc: true, overview: withOverview }));
    };
    let gentle = s.gentle === 'always';
    let raw;
    try { raw = await ask(gentle); } catch (e) {
        if (!e?.blocked || gentle || s.gentle === 'off') throw e;
        gentle = true;
        raw = await ask(true);
    }
    const partial = lastCallPartial && !isComplete(raw, { memory: false, arc: true });
    if (ctx().chatId !== chatId) throw Object.assign(new Error('เปลี่ยนแชทระหว่างรวมภาค ผลลัพธ์ถูกทิ้ง'), { chatChanged: true });

    const parsed = parseArc(raw);
    const fallback = Math.min(step.max, Math.max(step.min, p.target));
    const cut = fixed ? step.max : clampCut(parsed.cut, step.min, step.max, fallback);
    const members = step.ids.slice(0, cut);
    const cur = state();
    let keys = cleanKeys(parsed.keys, mainNames());
    if (!keys.length) {
        // the members' own keys, most frequent first
        const count = new Map();
        for (const id of members) for (const k of byId.get(id)?.keys ?? []) count.set(k, (count.get(k) ?? 0) + 1);
        keys = [...count].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k]) => k);
    }
    let arc = arcId ? cur.arcs.find(a => a.id === arcId) : null;
    const fields = {
        members, title: parsed.title || arc?.title || `ภาค ${cur.arcs.length + 1}`, keys, text: parsed.text, ts: Date.now(),
        cutBy: fixed ? 'fixed' : parsed.cut === cut ? 'ai' : 'auto',
    };
    if (arc) {
        Object.assign(arc, fields);
        for (const k of ['stale', 'edited', 'truncated', 'gentle']) delete arc[k];
    } else {
        arc = { id: uid(), pinned: false, ...fields };
        cur.arcs.push(arc);
    }
    if (partial) arc.truncated = true;
    if (gentle) arc.gentle = true;
    syncArcs(cur);
    fillArcRange(cur, arc);
    let anchored = false;
    if (withOverview && parsed.overview) {
        cur.overview = parsed.overview;
        // a branch made after this point gets this story-so-far back
        const last = latestOf(cur.memories.filter(m => m.source === 'auto'));
        if (last) last.overviewAfter = parsed.overview;
        anchored = true;
    }
    await saveStateNow();
    return { arc, cut, anchored };
}

const PROMPT_ANCHOR = `You keep the "story so far" of an ongoing roleplay between {{user}} and {{char}}.
Below are the arcs of the story and the memories after them, in story order.
Write in the same language as the story.
{{overview_rule}}
Answer in exactly this format and nothing else:
<overview>
...
</overview>`;

/** Writes the story-so-far again from all arcs and the memories after them (one call). */
async function anchorOverview() {
    const st = state();
    if (!st) return false;
    const chatId = ctx().chatId;
    const held = new Set(st.arcs.flatMap(a => a.members));
    const after = arcUnits(st).filter(m => !held.has(m.id));
    const parts = [`PREVIOUS OVERVIEW:\n${st.overview.trim() || '(none yet)'}`];
    if (st.arcs.length) parts.push(`EARLIER ARCS (story order):\n${await compactArcs(st.arcs)}`);
    if (after.length) parts.push(`MEMORIES (after the arcs, story order):\n${after.map(memoryBlock).join('\n')}`);
    const system = ctx().substituteParams(String(PROMPT_ANCHOR)
        .replaceAll('{{overview_rule}}', buildOverviewRule(activeModules(), { anchor: true, cast: castInPrompt(), timeline: timelineInPrompt() }))
        .replaceAll('{{overview_words}}', String(wordBudget().overview)));
    const raw = await callModel(system, ctx().substituteParams(parts.join('\n\n')), wordBudget().response,
        out => !!parseSummary(out).overview, out => isComplete(out, { memory: false, overview: true }));
    const overview = parseSummary(raw).overview;
    if (!overview || ctx().chatId !== chatId) return false;
    const cur = state();
    cur.overview = overview;
    const last = latestOf(cur.memories.filter(m => m.source === 'auto'));
    if (last) last.overviewAfter = overview;
    await saveStateNow();
    return true;
}

let arcPause = null; // { chatId, units }: arcs wait after a failure until more memories exist

/**
 * Makes and rewrites arcs until nothing is due.
 * @param {{force?:boolean, quiet?:boolean}} opt force = also fold the newest memories once half an arc waits
 */
function runArcs({ force = false, quiet = false } = {}) {
    if (!arcsOn()) {
        if (!quiet) toast.info('ปิดระบบภาคอยู่ (ตั้ง "รวมเป็นภาคทุก" เป็น 0) เปิดได้ที่ Extensions → Memory Hub → ภาค');
        return Promise.resolve({ made: 0, rebuilt: 0, failed: false });
    }
    if (busy) {
        queued++; renderTopbar();
        return busy.then(() => { queued = Math.max(0, queued - 1); return runArcs({ force, quiet }); });
    }
    const st0 = state();
    if (!st0) return Promise.resolve({ made: 0, rebuilt: 0, failed: false });
    cancelRequested = false;
    const chatId = ctx().chatId;
    const due = arcBacklog(st0, force);
    busy = (async () => {
        let made = 0, rebuilt = 0, failed = false, anchored = false, tailMade = false;
        let progress = null;
        job = { kind: 'arc', label: 'รวมเป็นภาค', done: 0, total: Math.max(1, due.stale + due.est[1]) };
        renderTopbar();
        try {
            for (let guard = 0; guard < 1000; guard++) {
                if (cancelRequested || ctx().chatId !== chatId) break;
                const st = state();
                if (!st) break;
                const step = nextArcStep(st, force);
                if (!step) break;
                if (step.type === 'attach') {
                    const a = st.arcs.find(x => x.id === step.arcId);
                    if (!a) break;
                    a.members.push(...step.ids);
                    a.stale = true;
                    syncArcs(st);
                    saveState();
                    continue;
                }
                job.total = Math.max(job.total, job.done + 1);
                let res;
                if (step.type === 'rebuild') {
                    const a = st.arcs.find(x => x.id === step.arcId);
                    job.label = 'สร้างภาคใหม่';
                    job.range = a?.title ?? '';
                    job.targetId = a?.id ?? null;
                    job.targetKind = a ? 'arc' : null;
                    renderTopbar();
                    res = await makeArc({ ids: a.members, min: a.members.length, max: a.members.length, tail: false, rest: [] }, { arcId: a.id });
                    rebuilt++;
                } else {
                    // the story-so-far is written in the same call when this is surely the last arc of the run
                    const s = settings();
                    const b = arcBounds(s.arcSize);
                    const waiting = step.ids.length + step.rest.length;
                    const trigger = force ? b.min : s.arcFlexible ? b.max : b.target;
                    step.anchor = step.tail && waiting - step.min < trigger;
                    job.label = 'รวมเป็นภาค';
                    job.range = `ความจำ ${step.ids.length} ก้อน`;
                    job.targetId = null;
                    job.targetKind = null;
                    renderTopbar();
                    res = await makeArc(step);
                    made++;
                    if (step.tail) { tailMade = true; anchored = res.anchored; }
                }
                job.done++;
                if (!quiet && !barPanel?.classList.contains('mh_open')) {
                    if (progress) globalThis.toastr?.clear(progress);
                    progress = toast.info(`${step.type === 'rebuild' ? 'สร้างภาคใหม่' : 'รวมเป็นภาค'} "${res.arc.title}" (${res.arc.members.length} ก้อน)…`, { timeOut: 0, extendedTimeOut: 0 });
                }
                refreshUi();
            }
            if (tailMade && !anchored && settings().overviewEnabled && !cancelRequested && ctx().chatId === chatId) {
                job.label = 'เขียนเรื่องย่อใหม่จากภาค'; job.range = ''; job.targetId = null; job.targetKind = null; renderTopbar();
                await anchorOverview();
            }
        } catch (e) {
            if (!e?.chatChanged) {
                failed = true;
                console.error(LOG, e);
                arcPause = { chatId, units: arcUnits(state() ?? { memories: [] }).length + 1 };
                lastJob = { ok: false, text: `รวมเป็นภาคไม่สำเร็จ: ${failText(e, 'นี้')}`, at: Date.now() };
                toast.err(`รวมเป็นภาคไม่สำเร็จ (ความจำทุกก้อนยังอยู่ครบ จะลองใหม่เมื่อมีความจำก้อนถัดไป หรือกด "รวมเป็นภาค" ในคลังความจำ):\n${errText(e)}`, { timeOut: 15000 });
            }
        } finally {
            if (progress) globalThis.toastr?.clear(progress);
            busy = null;
            job = null;
            if ((made || rebuilt) && !failed) lastJob = { ok: true, text: [made && `รวมเป็นภาคใหม่ ${made} ภาค`, rebuilt && `สร้างภาคใหม่ ${rebuilt} ภาค`].filter(Boolean).join(' · '), at: Date.now() };
            refreshUi();
        }
        if ((made || rebuilt) && (settings().notify || !quiet)) toast.ok([made && `รวมเป็นภาคใหม่ ${made} ภาค`, rebuilt && `สร้างภาคใหม่ ${rebuilt} ภาค`, (anchored || tailMade) && 'เขียนเรื่องย่อใหม่จากภาคแล้ว'].filter(Boolean).join(' · '));
        if (!made && !rebuilt && !failed && !quiet && !cancelRequested) {
            const b = arcBounds(settings().arcSize);
            toast.info(`ยังไม่มีอะไรต้องรวม ความจำที่ยังไม่เข้าภาคมี ${arcBacklog(state() ?? { memories: [], arcs: [] }).waiting} ก้อน (ต้องมีอย่างน้อย ${b.min} ก้อน)`);
        }
        return { made, rebuilt, failed };
    })();
    return busy;
}

let arcAsking = false;
/**
 * Called after summaries, on opening a chat and after edits: runs what is due.
 * Automatic mode does it quietly, unless it would make several arcs at once
 * (an old long chat): then it asks first, as semi-auto mode always does.
 */
function maybeArcs() {
    const s = settings();
    if (!s.enabled || !arcsOn() || busy || arcAsking || castAsking || s.mode === 'manual') return;
    const st = state();
    if (!st || offReason(st)) return;
    const due = arcBacklog(st);
    if (!due.step) return;
    if (arcPause?.chatId === ctx().chatId && due.units < arcPause.units) return;
    const big = due.stale + due.est[1] > 2;
    if (s.mode === 'auto' && !big) { runArcs({ quiet: true }); return; }
    if (due.units < (st.arcSnooze ?? 0)) return;
    askArcs(due);
}

async function askArcs(due) {
    arcAsking = true;
    try {
        const c = ctx();
        const chatId = c.chatId;
        const s = settings();
        const st = state();
        const b = arcBounds(s.arcSize);
        const [lo, hi] = due.est;
        const parts = [];
        if (due.est[1]) parts.push(`มีความจำที่ยังไม่อยู่ในภาค <b>${due.waiting}</b> ก้อน รวมเป็นภาคได้ประมาณ <b>${lo === hi ? lo : `${lo}–${hi}`}</b> ภาค`);
        if (due.stale) parts.push(`มีภาคที่ต้องสร้างใหม่ <b>${due.stale}</b> ภาค (ความจำข้างในถูกลบหรือสรุปใหม่)`);
        const box = document.createElement('div');
        box.className = 'mh_carry';
        box.innerHTML = `
          <h3>รวมความจำเป็นภาค</h3>
          <p>${parts.join('<br>') || 'มีภาคที่ถึงรอบต้องจัดการ'}</p>
          <p>ภาคละ ${s.arcFlexible ? `${b.min}–${b.max} ก้อน (AI เลือกจุดตัดตามเนื้อเรื่อง)` : `${b.target} ก้อน`} · เรียก API ประมาณ ${Math.max(1, hi + due.stale)} ครั้ง แล้วเขียนเรื่องย่อใหม่จากภาค
          ระหว่างนี้คุยต่อได้ตามปกติ ความจำทุกก้อนยังอยู่ครบ</p>
          <small>ภาคช่วยให้บอทจำเรื่องช่วงเก่า ๆ ได้ทั้งช่วง และกันเรื่องย่อเพี้ยนเมื่อแชทยาวมาก ถ้ายังไม่รวม จะถามอีกเมื่อมีความจำเพิ่มอีก ${b.target} ก้อน หรือกด "รวมเป็นภาค" ในคลังความจำเมื่อไหร่ก็ได้</small>`;
        const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'รวมเลย', cancelButton: 'ไว้ทีหลัง' });
        if (ctx().chatId !== chatId) return;
        if (ok) { delete st.arcSnooze; saveState(); arcAsking = false; await runArcs({}); return; }
        st.arcSnooze = due.units + b.target;
        saveState();
    } finally {
        arcAsking = false;
    }
}

// ---------------------------------------------------------------- cast registry: from older memories

/** Memories read per call when the registry is built from older memories. */
const CAST_BATCH = 10;
/** Memories written before the registry existed (no cast notes yet); lorebook imports stay as they are. */
const castPending = st => (st?.memories ?? []).filter(m => m.source !== 'import' && !m.blocked && !Array.isArray(m.cast) && String(m.text ?? '').trim());

/** One call: cast notes for up to CAST_BATCH older memories. @returns {Promise<number>} memories filled */
async function castBackfillBatch(batch) {
    const chatId = ctx().chatId;
    await refreshLore(true);
    const textOf = m => `${m.title ? `${m.title}\n` : ''}${String(m.text ?? '').trim()}`;
    const parts = [];
    const known = castKnown(batch.map(textOf).join('\n'));
    if (known) parts.push(known);
    parts.push(`MEMORIES:\n${batch.map((m, i) => `[${i + 1}] ${m.title ? `${m.title}: ` : ''}${String(m.text ?? '').trim()}`).join('\n\n')}`);
    const system = ctx().substituteParams(buildCastBackfillPrompt({ self: castSelf(), userAka: playerAka() }));
    // at least what a summary gets: thinking models spend much of it before answering
    const max = Math.max(wordBudget().response, batch.length * 400 + 800);
    const raw = await callModel(system, ctx().substituteParams(parts.join('\n\n')), max,
        out => parseCastBatch(out).size > 0,
        out => { const r = parseCastBatch(out); return r.size >= batch.length && [...r.values()].every(x => x.closed); },
        null, { partialNote: 'ความจำที่ AI ตอบไม่ทันจะถูกอ่านใหม่ในรอบถัดไป' });
    if (ctx().chatId !== chatId) return 0;
    const res = parseCastBatch(raw);
    const cur = state();
    let n = 0;
    batch.forEach((m, i) => {
        const r = res.get(i + 1);
        if (!r?.closed) return; // missing or cut off: left for the next run
        const mem = cur.memories.find(x => x.id === m.id);
        if (!mem || Array.isArray(mem.cast)) return;
        mem.cast = castStamp(castKeep(r.cast, textOf(mem)));
        if (r.where) mem.where = r.where;
        n++;
    });
    saveState();
    return n;
}

/** Fills the cast notes of every older memory, CAST_BATCH per call, oldest first. */
function runCastBackfill({ quiet = false } = {}) {
    if (!castOn() || !castInPrompt()) {
        if (!quiet) toast.info(!castOn() ? 'ทะเบียนตัวละครปิดอยู่ เปิดได้ที่ Extensions → Memory Hub → ทะเบียนตัวละคร' : 'ใช้ prompt ที่เขียนเองทั้งหมด จึงสร้างทะเบียนไม่ได้ (ใช้แบบโมดูล)');
        return Promise.resolve({ filled: 0, failed: false });
    }
    if (busy) {
        queued++; renderTopbar();
        return busy.then(() => { queued = Math.max(0, queued - 1); return runCastBackfill({ quiet }); });
    }
    const st0 = state();
    if (!st0) return Promise.resolve({ filled: 0, failed: false });
    cancelRequested = false;
    const chatId = ctx().chatId;
    const total = Math.ceil(castPending(st0).length / CAST_BATCH);
    busy = (async () => {
        let filled = 0, failed = false, calls = 0;
        const tried = new Set();
        let progress = null;
        job = { kind: 'cast', label: 'สร้างทะเบียนตัวละคร', done: 0, total: Math.max(1, total) };
        renderTopbar();
        try {
            for (let guard = 0; guard < 500; guard++) {
                if (cancelRequested || ctx().chatId !== chatId) break;
                const st = state();
                if (!st) break;
                const batch = castPending(st).filter(m => !tried.has(m.id)).slice(0, CAST_BATCH);
                if (!batch.length) break;
                for (const m of batch) tried.add(m.id);
                job.total = Math.max(job.total, job.done + 1);
                job.range = `ความจำ ${batch.length} ก้อน`;
                renderTopbar();
                filled += await castBackfillBatch(batch);
                calls++;
                job.done++;
                if (!quiet && !barPanel?.classList.contains('mh_open')) {
                    if (progress) globalThis.toastr?.clear(progress);
                    progress = toast.info(`สร้างทะเบียนตัวละคร ${job.done}/${job.total}…`, { timeOut: 0, extendedTimeOut: 0 });
                }
                refreshUi();
            }
        } catch (e) {
            if (!e?.chatChanged) {
                failed = true;
                console.error(LOG, e);
                lastJob = { ok: false, text: `สร้างทะเบียนตัวละครไม่สำเร็จ: ${e?.blocked ? 'ความจำบางก้อนอาจโดนตัวกรองเนื้อหา หรือโมเดลใช้โทเคนไปกับการคิดจนหมด (ลองเพิ่ม Response length) — ' : ''}${errText(e)}`, at: Date.now() };
                toast.err(`สร้างทะเบียนตัวละครไม่สำเร็จ (ที่ทำไปแล้วยังอยู่ กดสร้างต่อได้ในหน้าตัวละคร):\n${errText(e)}`, { timeOut: 15000 });
            }
        } finally {
            if (progress) globalThis.toastr?.clear(progress);
            busy = null;
            job = null;
            if (filled && !failed) lastJob = { ok: true, text: `สร้างทะเบียนตัวละครจากความจำ ${filled} ก้อน`, at: Date.now() };
            refreshUi();
        }
        if (calls && !failed && (settings().notify || !quiet)) {
            const cards = castRegistry(state() ?? { memories: [] })?.cards.length ?? 0;
            const left = castPending(state() ?? { memories: [] }).length;
            toast.ok(`สร้างทะเบียนตัวละครจากความจำ ${filled} ก้อนแล้ว · ทะเบียนมี ${cards} ตัว${left ? ` · เหลือ ${left} ก้อนที่ AI ตอบไม่ครบ กดสร้างต่อได้ในหน้าตัวละคร` : ''}`);
        }
        return { filled, failed };
    })();
    return busy;
}

let castAsking = false;
/**
 * On opening a chat and as the chat goes on: an older chat's memories have no
 * cast notes. One call's worth in automatic mode is done quietly; more is asked
 * first (always in semi-auto mode), and "later" asks again 10 memories on.
 */
function maybeCastBackfill() {
    const s = settings();
    if (!s.enabled || s.mode === 'manual' || busy || castAsking || arcAsking || !castOn() || !castInPrompt()) return;
    const st = state();
    if (!st || offReason(st)) return;
    const n = castPending(st).length;
    if (!n) return;
    const calls = Math.ceil(n / CAST_BATCH);
    if (s.mode === 'auto' && calls <= 1) { runCastBackfill({ quiet: true }); return; }
    if (st.memories.length < (st.castSnooze ?? 0)) return;
    askCastBackfill(n, calls);
}

async function askCastBackfill(n, calls) {
    castAsking = true;
    try {
        const c = ctx();
        const chatId = c.chatId;
        const st = state();
        const box = document.createElement('div');
        box.className = 'mh_carry';
        box.innerHTML = `
          <h3>สร้างทะเบียนตัวละครจากความจำเดิม</h3>
          <p>มีความจำ <b>${n}</b> ก้อนที่สรุปก่อนมีทะเบียนตัวละคร จึงยังไม่รู้ว่าใครเป็นใคร</p>
          <p>AI อ่านความจำทีละ ${CAST_BATCH} ก้อน · เรียก API ประมาณ <b>${calls}</b> ครั้ง ระหว่างนี้คุยต่อได้ตามปกติ ความจำไม่ถูกแก้</p>
          <small>ทะเบียนช่วยให้บอทจำหน้าตา วิธีพูด และความสัมพันธ์ของตัวละครที่ถูกพูดถึงได้ ถ้ายังไม่สร้าง จะถามอีกเมื่อมีความจำเพิ่มอีก ${CAST_BATCH} ก้อน หรือกด "สร้างจากความจำเดิม" ในหน้าตัวละครเมื่อไหร่ก็ได้</small>`;
        const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'สร้างเลย', cancelButton: 'ไว้ทีหลัง' });
        if (ctx().chatId !== chatId) return;
        if (ok) { delete st.castSnooze; saveState(); castAsking = false; await runCastBackfill({}); return; }
        st.castSnooze = st.memories.length + CAST_BATCH;
        saveState();
    } finally {
        castAsking = false;
    }
}

// ---------------------------------------------------------------- per-generation: trim + recall

function clearPrompts() {
    const c = ctx();
    c.setExtensionPrompt(KEY_OVERVIEW, '', 0, 0);
    c.setExtensionPrompt(KEY_RECALL, '', 0, 0);
    c.setExtensionPrompt(KEY_CAST, '', 0, 0);
    c.setExtensionPrompt(KEY_TIMELINE, '', 0, 0);
}

function place(key, value, where, depth) {
    const clean = stripLoneSurrogates(value);
    // 0 = IN_PROMPT (after the story string), 1 = IN_CHAT at depth
    if (where === 'chat') ctx().setExtensionPrompt(key, clean, 1, depth, false, 0);
    else ctx().setExtensionPrompt(key, clean, 0, 0, false, 0);
}

/** Recalled memories past this many get one more slot: more memories compete for the same few. */
const MANY_MEMORIES = 60;
const effectiveTopK = (s, n) => s.topK + (s.topK > 0 && n > MANY_MEMORIES ? 1 : 0);

async function selectRecall(st, queryText, { reunion = [] } = {}) {
    const s = settings();
    const pool = st.memories.filter(m => String(m.text ?? '').trim());
    const why = new Map();
    const result = { picked: [], arcs: [], arcSkipped: [], tokens: 0, why, pinnedTokens: 0, budget: wordBudget().recall };
    if (!pool.length) return result;

    const latest = latestOf(pool);
    const chosen = new Map();
    for (const m of pool) if (m.pinned) { chosen.set(m.id, m); why.set(m.id, ['ปักหมุด']); }
    if (s.includeLatest && latest && !chosen.has(latest.id)) { chosen.set(latest.id, latest); why.set(latest.id, ['ล่าสุด']); }

    // Words shared by every memory (main characters' names) only add a little
    // score each; the floor keeps small talk from pulling in random memories.
    const all = rankMemories(pool, queryText);
    const floor = Math.max(1, (all[0]?.score ?? 0) * 0.35);
    const topK = effectiveTopK(s, pool.length);
    let extra = 0;
    // a character back after a long absence: the memory they were last in takes one of the slots
    for (const r of reunion) {
        if (extra >= topK) break;
        const m = pool.find(x => x.id === r.memId);
        if (!m || chosen.has(m.id)) continue;
        chosen.set(m.id, m);
        why.set(m.id, [`ครั้งล่าสุดที่ ${r.name} ออกฉาก`]);
        extra++;
    }
    for (const r of all) {
        if (extra >= topK || r.score < floor) break;
        if (chosen.has(r.memory.id)) continue;
        chosen.set(r.memory.id, r.memory);
        why.set(r.memory.id, r.hits.slice(0, 6));
        extra++;
    }

    // budget: pinned first, then the latest, then by relevance;
    // pinned and the latest always go in, even over the budget
    const budget = result.budget;
    let tokens = 0;
    for (const m of chosen.values()) {
        const t = await countTokens(memoryBlock(m));
        const must = m.pinned || (s.includeLatest && m.id === latest?.id);
        if (!must && tokens + t > budget) continue;
        result.picked.push(m);
        tokens += t;
        if (m.pinned) result.pinnedTokens += t;
    }
    const order = new Map(st.memories.map((m, i) => [m.id, i]));
    result.picked.sort((a, b) => order.get(a.id) - order.get(b.id));

    // arcs: pinned ones, then the best matches, in their own budget
    if (arcsOn() && st.arcs.length) {
        const plan = arcPlan();
        const live = st.arcs.filter(a => String(a.text ?? '').trim());
        const pickA = new Map();
        for (const a of live) if (a.pinned) { pickA.set(a.id, a); why.set(a.id, ['ปักหมุด']); }
        if (s.arcRecall > 0) {
            const ranked = rankMemories(live, queryText);
            const aFloor = Math.max(1, (ranked[0]?.score ?? 0) * 0.35);
            let n = 0;
            for (const r of ranked) {
                if (n >= s.arcRecall || r.score < aFloor) break;
                if (pickA.has(r.memory.id)) continue;
                pickA.set(r.memory.id, r.memory);
                why.set(r.memory.id, r.hits.slice(0, 6));
                n++;
            }
        }
        // Thai runs 3-5 tokens a word, so an arc the model wrote a little long can pass
        // its slot: the best match still goes in up to twice its slot (it would otherwise
        // never be recalled at all); the rest must fit, and what is left out is reported
        let arcTokens = 0;
        let best = true;
        for (const a of pickA.values()) {
            const t = await countTokens(memoryBlock(a));
            const room = best && !a.pinned ? Math.max(plan.recall, 2 * plan.slot) : plan.recall;
            if (!a.pinned) best = false;
            if (!a.pinned && arcTokens + t > room) {
                result.arcSkipped.push({ id: a.id, title: a.title, tokens: t, room: Math.max(0, room - arcTokens) });
                continue;
            }
            result.arcs.push(a);
            arcTokens += t;
            if (a.pinned) result.pinnedTokens += t;
        }
        const aOrder = new Map(st.arcs.map((a, i) => [a.id, i]));
        result.arcs.sort((x, y) => aOrder.get(x.id) - aOrder.get(y.id));
        result.budget += plan.recall;
        tokens += arcTokens;
    }
    result.tokens = tokens;
    return result;
}

/**
 * The recalled arcs and memories as prompt lines, each with where it sits in
 * the story ("[Memory 8/58 · #140–#159 · ~900 messages ago]"), so the model can
 * tell an old fact from the current one. Arcs (the big picture) come first.
 */
function recallLines(st, picked, arcs) {
    const len = ctx().chat.length;
    const units = arcUnits(st);
    const at = new Map(units.map((m, i) => [m.id, i]));
    const folded = timelineOn() ? timelineState(st) : null;
    const storyTimeOf = memId => {
        if (!folded?.hasData || !memId) return null;
        const info = folded.byMem.get(memId);
        if (!info) return null;
        return { ...info, deltaDays: Math.max(0, folded.totalDays - info.totalDays), calendar: folded.calendar };
    };
    const arcStoryTime = a => {
        if (!folded?.hasData || !Array.isArray(a.members)) return null;
        for (let i = a.members.length - 1; i >= 0; i--) {
            const stInfo = storyTimeOf(a.members[i]);
            if (stInfo) return stInfo;
        }
        return null;
    };
    const line = (m, tag) => `• ${tag ? `${tag} ` : ''}${m.title ? m.title + ': ' : ''}${String(m.text ?? '').trim()}`;
    return [
        ...arcs.map(a => line(a, ageTag({ kind: 'arc', index: st.arcs.indexOf(a) + 1, total: st.arcs.length, start: a.start, end: a.end, chatLength: len, earlier: a.end < 0, storyTime: arcStoryTime(a) }))),
        ...picked.map(m => line(m, at.has(m.id)
            ? ageTag({ kind: 'memory', index: at.get(m.id) + 1, total: units.length, start: m.start, end: m.end, chatLength: len, earlier: m.source === 'carry', storyTime: storyTimeOf(m.id) })
            : '')),
    ].join('\n');
}

// Size of the messages we stopped sending, for the "sent last" view. Counted in
// blocks of 50 messages, each kept once counted: a new memory only recounts the
// last block, so a 10,000-message chat costs no more than a short one.
const savedBlockCache = new Map(); // `${chatId}|${block key}` -> tokens
let savedCache = { chatId: null, key: '', tokens: 0 };
const savedKey = (lastEnd, gaps) => `${lastEnd}|${gaps.join(';')}`;
/** Already known for this summarized range? (no counting) */
function savedTokensKnown(lastEnd, gaps = []) {
    const c = ctx();
    return savedCache.chatId === c.chatId && savedCache.key === savedKey(lastEnd, gaps) ? savedCache.tokens : null;
}
async function savedTokens(lastEnd, gaps = []) {
    const c = ctx();
    const chatId = c.chatId;
    const key = savedKey(lastEnd, gaps);
    const known = savedTokensKnown(lastEnd, gaps);
    if (known !== null) return known;
    if (savedBlockCache.size > 2000) savedBlockCache.clear();
    let tokens = 0;
    for (const blk of savedBlocks(c.chat, lastEnd, gaps)) {
        const k = `${chatId}|${blk.key}`;
        let n = savedBlockCache.get(k);
        if (n === undefined) {
            try { n = await c.getTokenCountAsync(blk.text); } catch { n = Math.ceil(blk.text.length / 3); }
            if (ctx().chatId !== chatId) return 0;
            savedBlockCache.set(k, n);
        }
        tokens += n;
    }
    savedCache = { chatId, key, tokens };
    return tokens;
}

async function intercept(chat, _contextSize, _abort, type) {
    const s = settings();
    clearPrompts();
    // our own summary via the preset route: only the messages being summarized
    if (presetCall && type === 'quiet') {
        const { start, end } = presetCall;
        const full = ctx().chat;
        const want = full.slice(start, end + 1).filter(m => m && !m.is_system).length;
        let at = promptIndex(full);
        if (chat.filter(pm => { const i = at(pm); return i >= start && i <= end; }).length < want) at = positionalIndex(full, chat) ?? at;
        for (let k = chat.length - 1; k >= 0; k--) {
            const i = at(chat[k]);
            if (!(i >= start && i <= end)) chat.splice(k, 1);
        }
        return;
    }
    if (!s.enabled) { lastInjection = null; return; }
    // Another extension's background request (its own summary, a tracker, ...):
    // let it see the chat as if Memory Hub were not installed.
    if (type === 'quiet' && !s.foreignQuiet) return;

    // A chunk may be summarizing right now: let it land first, so this prompt
    // already benefits from it. Arcs, cast and timeline backfills are not worth the wait.
    if (busy && job?.kind !== 'arc' && job?.kind !== 'cast' && job?.kind !== 'timeline') await Promise.race([busy, wait(s.timeoutSec * 1000 * Math.max(1, activeSources().length))]);

    const st = state();
    if (!st) return;
    reconcile();

    const full = ctx().chat;

    // 1. drop messages already covered by memories (prompt only; the chat is untouched)
    let trimmed = 0;
    const gaps = gapsOf(st);
    if (s.trimSummarized && st.lastEnd >= 0 && st.memories.some(m => m.source === 'auto')) {
        // messages whose memory was deleted stay, so nothing is lost until it is redone
        const inGap = i => gaps.some(([a, b]) => i >= a && i <= b);
        let at = promptIndex(full);
        if (!chat.some(pm => at(pm) >= 0)) at = positionalIndex(full, chat) ?? at;
        // always leave the newest keepRaw messages, even if messages were deleted
        // in the middle and the summarized range no longer lines up
        const cap = Math.max(0, chat.length - Math.max(2, s.keepRaw));
        for (let k = cap - 1; k >= 0; k--) {
            const i = at(chat[k]);
            if (i >= 0 && i <= st.lastEnd && !inGap(i)) { chat.splice(k, 1); trimmed++; }
        }
    }

    // 2. overview
    let overviewText = '';
    if (s.overviewEnabled && !st.withOther && st.overview.trim()) {
        overviewText = String(s.overviewTemplate || '{{overview}}').replaceAll('{{overview}}', st.overview.trim());
        place(KEY_OVERVIEW, overviewText, s.overviewPosition, s.overviewDepth);
    }

    // 3. recall
    const recent = full.filter(m => !m.is_system).slice(-Math.max(1, s.queryDepth));
    const recentText = recent.map(m => cleanText(m.mes, 4000));
    let query = recentText.join('\n');

    // 3a. cast: cards of the characters being talked about; their other names widen recall
    const cast = await selectCast(st, recentText);
    if (cast.text) place(KEY_CAST, cast.text, s.recallPosition, s.recallDepth);
    if (cast.aliases.length) query += `\n${cast.aliases.join(' ')}`;

    // 3b. story clock & append-only timeline (active only when bot uses the `time` module)
    let tlInfo = { text: '', tokens: 0, sentIds: [], sentCount: 0, totalCount: 0, omitted: 0, clockLine: '' };
    if (timelineOn()) {
        const folded = timelineState(st);
        if (folded?.hasData) {
            const costs = new Map();
            for (const e of folded.entries) {
                costs.set(e.id, await countTokens(formatTimelineLine(e)));
            }
            const tl = buildTimelinePrompt(folded, { query, tokenBudget: s.timelineBudget, costs });
            if (tl.text) place(KEY_TIMELINE, tl.text, s.recallPosition, s.recallDepth);
            tlInfo = {
                text: tl.text,
                tokens: tl.text ? await countTokens(tl.text) : 0,
                sentIds: tl.sentIds,
                sentCount: tl.sentIds.length,
                totalCount: folded.entries.length,
                omitted: tl.omitted,
                clockLine: timelineClockLine(st),
            };
        }
    }

    const { picked, arcs, arcSkipped, why, pinnedTokens, budget } = await selectRecall(st, query, { reunion: cast.reunion });
    let recallText = '';
    if (picked.length || arcs.length) {
        recallText = String(s.recallTemplate || '{{memories}}').replaceAll('{{memories}}', recallLines(st, picked, arcs));
        place(KEY_RECALL, recallText, s.recallPosition, s.recallDepth);
    }

    lastInjection = {
        at: Date.now(),
        type,
        trimmed,
        // counted off the send path: a long chat's first count must not hold up the reply
        trimmedTokens: trimmed ? savedTokensKnown(st.lastEnd, gaps) : 0,
        overviewText,
        overviewTokens: await countTokens(overviewText),
        recallText,
        recallTokens: await countTokens(recallText),
        recallBudget: budget,
        pinnedTokens,
        picked: [
            ...arcs.map(a => ({ id: a.id, title: a.title, why: why.get(a.id) ?? [], arc: true })),
            ...picked.map(m => ({ id: m.id, title: m.title, why: why.get(m.id) ?? [] })),
        ],
        // arcs that matched but did not fit their budget (shown in the library and "sent last")
        arcSkipped: arcSkipped.map(a => ({ ...a, why: why.get(a.id) ?? [] })),
        cast: { text: cast.text, tokens: cast.tokens, sent: cast.sent, skipped: cast.skipped, aliases: cast.aliases },
        timeline: tlInfo,
    };
    if (lastInjection.trimmedTokens === null) {
        const li = lastInjection;
        savedTokens(st.lastEnd, gaps).then(n => { li.trimmedTokens = n; if (lastInjection === li) refreshUi(); }, () => {});
    }
    refreshUi();
}
globalThis.memoryHub_intercept = intercept;

// ---------------------------------------------------------------- continue in a new chat

async function continueInNewChat() {
    const c = ctx();
    const st = state();
    if (!st) return toast.warn('เปิดแชทก่อน');
    const s = settings();

    const box = document.createElement('div');
    box.className = 'mh_carry';
    box.innerHTML = `
      <h3>เริ่มแชทใหม่ต่อเรื่องเดิม</h3>
      <p>สร้างแชทใหม่กับตัวละครนี้ โดยพกความจำทั้งหมด (${st.memories.length} ก้อน${st.arcs.length ? ` ${st.arcs.length} ภาค` : ''}) และเรื่องย่อไปด้วย
      แล้วใช้ <b>ข้อความล่าสุดของบอท</b> ในแชทนี้เป็นข้อความแรกของแชทใหม่</p>
      <label class="checkbox_label"><input type="checkbox" class="mh_carry_rest"> สรุปข้อความที่ยังไม่ได้สรุปให้หมดก่อน (แนะนำ ไม่งั้นข้อความ ${Math.max(0, c.chat.length - 1 - st.lastEnd)} ข้อความล่าสุดจะไม่ถูกจำ)</label>
      <small>แชทเดิมไม่ถูกแก้ไข เปิดกลับไปได้ตามปกติ</small>`;
    const restBox = box.querySelector('.mh_carry_rest');
    restBox.checked = !!s.carrySummarizeRest;
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'เริ่มแชทใหม่', cancelButton: 'ยกเลิก' });
    if (!ok) return;
    s.carrySummarizeRest = restBox.checked; saveSettings();

    if (restBox.checked) {
        const res = await runSummaries({ force: true, keepRaw: 0 });
        if (res?.failed) {
            const go = await c.callGenericPopup('สรุปข้อความที่เหลือไม่สำเร็จ ยังจะเริ่มแชทใหม่ต่อไหม? (ข้อความที่ยังไม่สรุปจะไม่ถูกพกไป)', c.POPUP_TYPE.CONFIRM);
            if (!go) return;
        }
    }

    const oldId = c.getCurrentChatId();
    const old = structuredClone(state());
    const lastBot = [...c.chat].reverse().find(m => !m.is_user && !m.is_system && String(m.mes ?? '').trim());

    // Flush any pending debounced metadata save to disk before /newchat swaps
    // chat_metadata, so memories in the old chat are never lost on switch.
    const savedOld = await saveStateNow();
    if (!savedOld) {
        const go = await c.callGenericPopup('บันทึกความจำของแชทเดิมลงไฟล์ไม่สำเร็จ หากเริ่มแชทใหม่ตอนนี้ความจำที่เพิ่งสรุปอาจหายจากแชทเดิม ยังจะเริ่มแชทใหม่ต่อไหม?', c.POPUP_TYPE.CONFIRM);
        if (!go) return;
    }

    const isNewChat = () => {
        const id = ctx().getCurrentChatId();
        return !!id && id !== oldId;
    };
    await c.executeSlashCommandsWithOptions('/newchat');
    for (let i = 0; i < 60 && !isNewChat(); i++) await wait(200);
    if (!isNewChat()) return toast.err('สร้างแชทใหม่ไม่สำเร็จ');
    // Wait for the new chat's greeting/messages to land (slow Termux/VPS/Tailscale can take > 600ms)
    for (let i = 0; i < 25 && !(ctx().chat?.length > 0); i++) await wait(200);
    await wait(400);
    if (!isNewChat()) return toast.err('แชทใหม่ยังไม่พร้อม ยกเลิกการเขียนเพื่อไม่ให้กระทบแชทเดิม');

    const carriedState = {
        v: 1,
        overview: old.overview,
        baseOverview: old.overview,
        lastEnd: -1,
        chain: [...(old.chain ?? []), oldId],
        ...(old.off ? { off: true } : {}),
        ...(old.withOther ? { withOther: true, otherAsked: true } : {}),
        // hand edits to the registry & timeline: the memories keep their ids, so they still point right
        ...(old.castEdits ? { castEdits: old.castEdits } : {}),
        ...(old.timelineEdits ? { timelineEdits: structuredClone(old.timelineEdits) } : {}),
        memories: old.memories.map(m => {
            const { overviewAfter: _drop, ...rest } = m;
            return {
                ...rest,
                source: m.source === 'auto' ? 'carry' : m.source,
                origin: m.origin ?? (m.end >= 0 ? { chat: oldId, start: m.start, end: m.end } : undefined),
                start: -1,
                end: -1,
            };
        }),
        arcs: (old.arcs ?? []).map(a => ({
            ...a,
            source: 'carry',
            origin: a.origin ?? (a.end >= 0 ? { chat: oldId, start: a.start, end: a.end } : undefined),
            start: -1,
            end: -1,
        })),
    };

    const applyCarried = () => {
        const n = ctx();
        n.chatMetadata[MODULE] = structuredClone(carriedState);
        if (lastBot) {
            const base = n.chat[0] && !n.chat[0].is_user ? n.chat[0] : { is_user: false, is_system: false };
            const msg = {
                ...base,
                name: lastBot.name,
                is_user: false,
                is_system: false,
                mes: lastBot.mes,
                swipes: [lastBot.mes],
                swipe_id: 0,
                send_date: n.humanizedDateTime?.() ?? base.send_date,
                extra: {},
            };
            delete msg.swipe_info;
            // the bot's per-message state (Tavern Helper / MVU) travels with the text; the greeting's would be stale
            const vars = carriedVariables(lastBot);
            if (vars) msg.variables = vars; else delete msg.variables;
            if (lastBot.original_avatar) msg.original_avatar = lastBot.original_avatar;
            if (lastBot.force_avatar) msg.force_avatar = lastBot.force_avatar;
            n.chat.splice(0, n.chat.length, msg);
        }
        return n;
    };

    let n = applyCarried();
    try {
        await n.saveChat();
    } catch (err) {
        console.error(LOG, 'continueInNewChat saveChat failed', err);
        return toast.err(`บันทึกแชทใหม่ไม่สำเร็จ (${err?.message ?? err}) — ลองเช็คการเชื่อมต่อ/พื้นที่เซิร์ฟเวอร์ (ความจำยังอยู่ในแชทเดิม)`, { timeOut: 15000 });
    }
    await n.reloadCurrentChat();

    // Verify the carried memories actually survived the reload (slow Termux/VPS race)
    if (old.memories.length > 0 && (ctx().chatMetadata?.[MODULE]?.memories?.length ?? 0) < old.memories.length) {
        n = applyCarried();
        try {
            await n.saveChat();
            await n.reloadCurrentChat();
        } catch (err) {
            console.error(LOG, 'continueInNewChat retry saveChat failed', err);
        }
        if ((ctx().chatMetadata?.[MODULE]?.memories?.length ?? 0) < old.memories.length) {
            return toast.err('สร้างแชทใหม่แล้ว แต่บันทึกความจำลงแชทใหม่ไม่สำเร็จ — กลับไปเปิดแชทเดิมเพื่อตรวจสอบหรือสำรองความจำไว้ก่อน', { timeOut: 15000 });
        }
    }
    toast.ok(`เริ่มแชทใหม่แล้ว พกความจำมา ${old.memories.length} ก้อน${old.arcs?.length ? ` ${old.arcs.length} ภาค` : ''}`);
}

// ---------------------------------------------------------------- import + optimize

async function listOtherChats() {
    const c = ctx();
    if (c.groupId) {
        const g = c.groups?.find(x => x.id === c.groupId);
        return (g?.chats ?? []).filter(id => id !== c.getCurrentChatId()).map(id => ({ id, label: id }));
    }
    const ch = c.characters?.[c.characterId];
    if (!ch) return [];
    const res = await fetch('/api/characters/chats', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ avatar_url: ch.avatar, simple: true }) });
    if (!res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    return data.map(x => String(x.file_id ?? x.file_name ?? '').replace(/\.jsonl$/, ''))
        .filter(id => id && id !== c.getCurrentChatId())
        .sort().reverse()
        .map(id => ({ id, label: id }));
}

async function readChatState(id) {
    return (await readChatFile(id)).state;
}

/** Memory Hub's state of another chat of this bot, plus its message count. */
async function readChatFile(id) {
    const c = ctx();
    let res;
    if (c.groupId) {
        res = await fetch('/api/chats/group/get', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ id }) });
    } else {
        const ch = c.characters?.[c.characterId];
        res = await fetch('/api/chats/get', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ ch_name: ch.name, file_name: id, avatar_url: ch.avatar }) });
    }
    if (!res.ok) throw new Error(`โหลดแชทไม่ได้ (${res.status})`);
    const data = await res.json();
    const head = Array.isArray(data) ? data[0] : null;
    return { state: head?.chat_metadata?.[MODULE] ?? null, messages: Array.isArray(data) ? Math.max(0, data.length - 1) : 0 };
}

async function importFromChat(id) {
    const other = await readChatState(id);
    if (!other?.memories?.length && !other?.overview) return toast.warn('แชทนั้นไม่มีความจำของ Memory Hub');
    mergeForeign(other, id);
}

/** Adds another chat's (or an export file's) memories before this chat's own ones. */
function mergeForeign(other, id) {
    const st = state();
    const seen = new Set(st.memories.map(m => m.text));
    let n = 0;
    const newId = new Map();
    const incoming = (other.memories ?? []).filter(m => m?.text && !seen.has(m.text)).map(m => {
        const { overviewAfter: _drop, stats: _stats, sourceMessages: _src, ...rest } = m;
        n++;
        const nid = uid() + n;
        if (m.id) newId.set(m.id, nid);
        return { ...rest, id: nid, source: m.source === 'auto' ? 'carry' : m.source, origin: m.origin ?? (m.end >= 0 ? { chat: id, start: m.start, end: m.end } : undefined), start: -1, end: -1 };
    });
    // carried memories come before this chat's own ones
    const firstOwn = st.memories.findIndex(m => m.source === 'auto');
    st.memories.splice(firstOwn < 0 ? st.memories.length : firstOwn, 0, ...incoming);
    // their arcs come along, pointing at the new ids
    const arcsIn = (Array.isArray(other.arcs) ? other.arcs : []).map(a => {
        const { overviewAfter: _o, stats: _s, ...rest } = a;
        return {
            ...rest, id: uid() + 'a', source: 'carry',
            members: (a.members ?? []).map(x => newId.get(x)).filter(Boolean),
            origin: a.origin ?? (a.end >= 0 ? { chat: id, start: a.start, end: a.end } : undefined), start: -1, end: -1,
        };
    }).filter(a => a.members.length && String(a.text ?? '').trim());
    if (arcsIn.length) { st.arcs = [...arcsIn, ...st.arcs]; syncArcs(st); }
    if (other.castEdits) mergeCastEdits(st, other.castEdits, newId);
    if (other.timelineEdits) mergeTimelineEdits(st, other.timelineEdits, newId);
    if (!st.overview.trim() && other.overview) { st.overview = other.overview; st.baseOverview = other.overview; }
    st.chain = [...new Set([...(other.chain ?? []), id, ...(st.chain ?? [])])];
    saveState();
    toast.ok(`นำเข้า ${n} ก้อน${arcsIn.length ? ` ${arcsIn.length} ภาค` : ''}จาก ${id}`);
    refreshUi();
}

async function importFromBook(name, skipOff) {
    const c = ctx();
    const data = await c.loadWorldInfo(name);
    const entries = Object.values(data?.entries ?? {}).filter(x => String(x.content ?? '').trim() && !(skipOff && x.disable));
    const st = state();
    const seen = new Set(st.memories.map(m => m.text));
    const names = mainNames();
    let n = 0;
    const incoming = [];
    for (const x of entries.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.uid - b.uid))) {
        const text = cleanText(x.content);
        if (!text || seen.has(text)) continue;
        seen.add(text);
        const title = safeSlice(stripLoneSurrogates(x.comment || (x.key ?? []).join(', ') || `#${x.uid}`).replace(/\s+/g, ' ').trim(), 120);
        incoming.push({ id: uid(), start: -1, end: -1, title, keys: cleanKeys((x.key ?? []).map(String), names), text, pinned: !!x.constant, source: 'import', ts: Date.now() + n });
        n++;
    }
    const firstOwn = st.memories.findIndex(m => m.source === 'auto');
    st.memories.splice(firstOwn < 0 ? st.memories.length : firstOwn, 0, ...incoming);
    saveState();
    refreshUi();
    return { n, skipped: entries.length - n };
}

/** Rewrites long imported memories into the compact format, a few per call. */
async function optimizeImported({ onlyLong = true } = {}) {
    const s = settings();
    const st = state();
    if (!st) return;
    const limit = wordBudget().memory * 3; // tokens; Thai runs ~2-3 tokens per word
    const targets = [];
    for (const m of st.memories.filter(x => x.source === 'import' && !x.optimized)) {
        if (!onlyLong || await countTokens(m.text) > limit) targets.push(m);
        else m.optimized = true;
    }
    if (!targets.length) { saveState(); return toast.info('ไม่มีความจำที่นำเข้าที่ยาวเกินไป'); }

    const batches = [];
    let cur = [];
    let size = 0;
    for (const m of targets) {
        const t = await countTokens(m.text);
        if (cur.length && (cur.length >= 6 || size + t > 5000)) { batches.push(cur); cur = []; size = 0; }
        cur.push(m); size += t;
    }
    if (cur.length) batches.push(cur);

    const system = fill(PROMPT_OPTIMIZE, false);
    let done = 0;
    let progress = null;
    cancelRequested = false;
    job = { kind: 'optimize', label: 'จัดระเบียบที่นำเข้า', done: 0, total: batches.length };
    busy = (async () => {
        try {
            for (const [bi, batch] of batches.entries()) {
                if (cancelRequested) break;
                job.done = bi; job.range = `ชุด ${bi + 1}`; renderTopbar();
                if (progress) globalThis.toastr?.clear(progress);
                progress = toast.info(`จัดระเบียบความจำที่นำเข้า ชุด ${bi + 1}/${batches.length}…`, { timeOut: 0, extendedTimeOut: 0 });
                const user = batch.map((m, i) => `MEMORY id="${i}":\ntitle: ${m.title}\nkeys: ${(m.keys ?? []).join(', ')}\n${cleanText(m.text, 12000)}`).join('\n\n');
                const raw = await callModel(system, ctx().substituteParams(user), Math.min(4000, 350 * batch.length + 200), out => parseMany(out).size > 0, out => parseMany(out).size >= batch.length);
                const got = parseMany(raw);
                batch.forEach((m, i) => {
                    const r = got.get(String(i));
                    if (!r) return;
                    m.title = r.title || m.title;
                    m.keys = cleanKeys(r.keys.length ? r.keys : m.keys, mainNames());
                    m.text = r.text;
                    m.optimized = true;
                    done++;
                });
                saveState();
            }
        } catch (e) {
            toast.err(`จัดระเบียบไม่สำเร็จ: ${errText(e)}`, { timeOut: 15000 });
            lastJob = { ok: false, text: `จัดระเบียบไม่สำเร็จ: ${errText(e)}`, at: Date.now() };
        } finally {
            if (progress) globalThis.toastr?.clear(progress);
            busy = null;
            job = null;
            renderTopbar();
        }
    })();
    await busy;
    refreshUi();
    if (done) toast.ok(`ย่อความจำที่นำเข้าแล้ว ${done}/${targets.length} ก้อน`);
    if (done && !state()?.overview.trim()) await rebuildOverview();
}

/** Writes the story-so-far from all memories, folding a batch at a time. */
async function rebuildOverview() {
    const s = settings();
    const st = state();
    if (!st?.memories.length) return toast.info('ยังไม่มีความจำ');
    // with arcs, the arcs stand in for the memories they hold: far fewer tokens, the same story
    const held = new Set(arcsOn() ? st.arcs.flatMap(a => a.members) : []);
    const items = [...(arcsOn() ? st.arcs.filter(a => String(a.text ?? '').trim()) : []), ...st.memories.filter(m => !held.has(m.id))];
    const batches = [];
    let cur = [];
    let size = 0;
    for (const m of items) {
        const t = await countTokens(memoryBlock(m));
        if (cur.length && size + t > 6000) { batches.push(cur); cur = []; size = 0; }
        cur.push(m); size += t;
    }
    if (cur.length) batches.push(cur);
    let overview = '';
    let progress = null;
    job = { kind: 'overview', label: 'สร้างเรื่องย่อใหม่', done: 0, total: batches.length };
    busy = (async () => {
        try {
            for (const [bi, batch] of batches.entries()) {
                job.done = bi; job.range = `ชุด ${bi + 1}`; renderTopbar();
                if (progress) globalThis.toastr?.clear(progress);
                progress = toast.info(`สร้างเรื่องย่อใหม่ ${bi + 1}/${batches.length}…`, { timeOut: 0, extendedTimeOut: 0 });
                const user = `PREVIOUS OVERVIEW:\n${overview || '(none yet)'}\n\nMEMORIES:\n${batch.map(memoryBlock).join('\n')}`;
                const raw = await callModel(fill(PROMPT_REBUILD, true), ctx().substituteParams(user), wordBudget().response, out => !!parseSummary(out).overview, out => isComplete(out, { memory: false, overview: true }));
                overview = parseSummary(raw).overview || overview;
            }
            const now = state();
            now.overview = overview;
            if (!now.memories.some(m => m.source === 'auto')) now.baseOverview = overview;
            saveState();
            toast.ok('สร้างเรื่องย่อใหม่แล้ว');
        } catch (e) {
            toast.err(`สร้างเรื่องย่อไม่สำเร็จ: ${errText(e)}`, { timeOut: 15000 });
            lastJob = { ok: false, text: `สร้างเรื่องย่อไม่สำเร็จ: ${errText(e)}`, at: Date.now() };
        } finally {
            if (progress) globalThis.toastr?.clear(progress);
            busy = null;
            job = null;
            renderTopbar();
        }
    })();
    await busy;
    refreshUi();
}

// ---------------------------------------------------------------- export

function download(name, text, type) {
    const blob = new Blob([text], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
const fileSafe = s => safeSlice(stripLoneSurrogates(s).replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim(), 80) || 'chat';

/**
 * Everything needed to judge the summary prompt: the memories with how many
 * tokens of chat each one replaced, the prompt and settings that made them,
 * and (optionally) the original messages next to each memory.
 */
async function buildExport({ withSource = false } = {}) {
    const c = ctx();
    const s = settings();
    const st = state();
    const r = resolveModules();
    const w = wordBudget();
    const memories = [];
    let srcTotal = 0;
    let memTotal = 0;
    for (const m of st.memories) {
        const memTokens = await countTokens(memoryBlock(m));
        let srcTokens = null;
        let sourceMessages;
        if (m.source === 'auto' && m.end >= 0) {
            const msgs = c.chat.slice(m.start, m.end + 1).filter(isStory);
            srcTokens = await countTokens(msgs.map(x => cleanText(x.mes, s.maxMessageChars)).join('\n'));
            srcTotal += srcTokens;
            memTotal += memTokens;
            if (withSource) sourceMessages = msgs.map(x => ({ name: x.name, is_user: !!x.is_user, mes: cleanText(x.mes, s.maxMessageChars) }));
        }
        const { overviewAfter: _o, ...rest } = m;
        memories.push({ ...rest, stats: { memTokens, srcTokens, ratio: srcTokens ? +(memTokens / srcTokens).toFixed(3) : null }, ...(sourceMessages ? { sourceMessages } : {}) });
    }
    const arcs = [];
    for (const a of st.arcs) arcs.push({ ...a, stats: { tokens: await countTokens(memoryBlock(a)), memories: a.members.length } });
    const foldedTl = timelineState(st);
    const timelineSummary = foldedTl?.hasData ? {
        elapsed: foldedTl.elapsed,
        totalDays: foldedTl.totalDays,
        dayNum: foldedTl.dayNum,
        startDate: foldedTl.startDate,
        currentDate: foldedTl.currentDate,
        calendar: foldedTl.calendar,
        entries: foldedTl.entries,
    } : null;
    return {
        format: 'memory-hub-export',
        version: VERSION,
        exportedAt: new Date().toISOString(),
        chat: c.getCurrentChatId(),
        bot: botName(),
        messages: c.chat.length,
        summarizedUpTo: st.lastEnd,
        chain: st.chain ?? [],
        prompt: {
            style: s.style,
            modules: activeModules().map(m => ({ id: m.id, name: m.name })),
            modulesFrom: r.from,
            memoryWords: w.memory,
            overviewWords: w.overview,
            responseLength: w.response,
            chunkSize: s.chunkSize,
            keepRaw: s.keepRaw,
            arcSize: s.arcSize,
            arcFlexible: s.arcFlexible,
            mode: s.mode,
            quotaBoost: s.quotaBoost,
            gentle: s.gentle,
            text: fill(summaryTemplate(), s.overviewEnabled) + (s.gentle === 'always' ? `\n\n${GENTLE_RULE}` : ''),
        },
        recall: { topK: s.topK, budget: wordBudget().recall, arcRecall: s.arcRecall, arcBudget: arcsOn() ? arcPlan().recall : 0, queryDepth: s.queryDepth, lastInjection },
        stats: {
            memories: st.memories.length,
            arcs: st.arcs.length,
            summarizedSourceTokens: srcTotal,
            summarizedMemoryTokens: memTotal,
            compression: srcTotal ? +(memTotal / srcTotal).toFixed(3) : null,
            overviewTokens: await countTokens(st.overview),
        },
        overview: st.overview,
        ...(st.timelineEdits ? { timelineEdits: copyOf(st.timelineEdits) } : {}),
        ...(timelineSummary ? { timelineSummary } : {}),
        arcs,
        memories,
    };
}

function exportMarkdown(x) {
    const pct = v => (v == null ? '—' : `${Math.round(v * 100)}%`);
    const lines = [
        `# Memory Hub — ${x.bot}`,
        '',
        `- แชท: ${x.chat}`,
        `- ส่งออกเมื่อ: ${new Date(x.exportedAt).toLocaleString()} · Memory Hub v${x.version}`,
        `- ข้อความทั้งหมด ${x.messages} · สรุปแล้วถึง #${x.summarizedUpTo} · ความจำ ${x.stats.memories} ก้อน${x.stats.arcs ? ` · ${x.stats.arcs} ภาค` : ''}`,
        `- prompt: ${x.prompt.style === 'custom' ? 'เขียนเองทั้งหมด' : `โมดูล ${x.prompt.modules.map(m => m.name).join(', ') || '(พื้นฐาน)'} (${{ bot: 'เลือกเอง', tags: 'จากแท็ก', default: 'ค่าเริ่มต้น' }[x.prompt.modulesFrom] ?? x.prompt.modulesFrom})`} · ความจำ ≤ ${x.prompt.memoryWords} คำ · เรื่องย่อ ≤ ${x.prompt.overviewWords} คำ · สรุปทีละ ${x.prompt.chunkSize} ข้อความ`,
        `- ย่อข้อความ ${x.stats.summarizedSourceTokens} โทเคน เหลือ ${x.stats.summarizedMemoryTokens} โทเคน (${pct(x.stats.compression)}) · เรื่องย่อ ${x.stats.overviewTokens} โทเคน`,
        '',
        '## เรื่องย่อจนถึงตอนนี้',
        '',
        x.overview || '_(ยังไม่มี)_',
        '',
    ];
    if (x.timelineSummary) {
        const ts = x.timelineSummary;
        lines.push('## นาฬิกาเรื่องและไทม์ไลน์', '');
        lines.push(`- เวลาที่ผ่านไป: ${formatElapsed(ts.totalDays, { lang: 'th', calendar: ts.calendar })} (วันที่ ${ts.dayNum})`);
        if (ts.currentDate) lines.push(`- วันที่ในเรื่องปัจจุบัน: ${ts.currentDate}`);
        if (ts.startDate) lines.push(`- เริ่มเรื่อง: ${ts.startDate}`);
        if (ts.entries?.length) {
            lines.push('');
            for (const e of ts.entries) {
                const tag = e.kind === 'seed' && e.atDays == null ? 'ก่อนเริ่มบันทึก' : `ปี ${e.yearNum} วันที่ ${e.dayNum}`;
                lines.push(`- **[${tag}${e.date ? ` · ${e.date}` : ''}]** ${e.text}`);
            }
        }
        lines.push('');
    }
    if (x.arcs?.length) {
        const title = new Map(x.memories.map((m, i) => [m.id, i + 1]));
        lines.push(`## ภาค (${x.arcs.length})`, '');
        x.arcs.forEach((a, i) => {
            const where = a.end >= 0 ? `#${a.start}–#${a.end}` : 'จากแชทก่อน';
            const nums = a.members.map(id => title.get(id)).filter(Boolean);
            lines.push(`### ภาค ${i + 1}. ${a.title || '(ไม่มีชื่อ)'}${a.pinned ? ' 📌' : ''}${a.stale ? ' ⏳ รอสร้างใหม่' : ''}`, '', // slop-ok: Markdown export text
                `_${where} · ${a.members.length} ก้อน${nums.length ? ` (ความจำข้อ ${nums[0]}–${nums.at(-1)})` : ''} · ${a.stats.tokens} โทเคน · จุดตัด: ${{ ai: 'AI เลือก', fixed: 'คงที่', auto: 'ค่ามาตรฐาน' }[a.cutBy] ?? '—'}_  `,
                `คีย์: ${(a.keys ?? []).join(', ') || '—'}`, '', String(a.text ?? '').trim(), '');
        });
    }
    lines.push(`## ความจำ (${x.memories.length})`, '');
    x.memories.forEach((m, i) => {
        const where = m.end >= 0 ? `#${m.start}–#${m.end}` : m.source === 'carry' ? 'จากแชทก่อน' : m.source === 'import' ? 'นำเข้า' : 'เพิ่มเอง';
        const st = m.stats.srcTokens ? ` · ต้นฉบับ ${m.stats.srcTokens} → ${m.stats.memTokens} โทเคน (${pct(m.stats.ratio)})` : ` · ${m.stats.memTokens} โทเคน`;
        lines.push(`### ${i + 1}. ${m.title || '(ไม่มีชื่อ)'}${m.pinned ? ' 📌' : ''}${m.truncated ? ' ⚠ คำตอบถูกตัด' : ''}${m.blocked && !String(m.text ?? '').trim() ? ' ⛔ ถูกบล็อก (ยังไม่ได้เขียน)' : ''}`, '', `_${where}${st}_  `, `คีย์: ${(m.keys ?? []).join(', ') || '—'}`, '', String(m.text ?? '').trim(), ''); // slop-ok: Markdown export text
        if (m.sourceMessages?.length) {
            lines.push('<details><summary>ข้อความต้นฉบับ</summary>', '');
            for (const s of m.sourceMessages) lines.push(`> **${s.name}:** ${s.mes.replace(/\n+/g, ' ')}`, '>');
            lines.push('', '</details>', '');
        }
    });
    lines.push('## Prompt สรุปที่ใช้อยู่ตอนนี้', '', '```', x.prompt.text, '```', '');
    return lines.join('\n');
}

async function exportDialog() {
    if (!state()) return toast.warn('เปิดแชทก่อน');
    const c = ctx();
    const box = document.createElement('div');
    box.className = 'mh_export';
    box.innerHTML = `
      <h3>ส่งออกคลังความจำ</h3>
      <p>ได้ทั้งความจำ เรื่องย่อ prompt สรุปที่ใช้ และสถิติว่าแต่ละก้อนย่อข้อความจากกี่โทเคนเหลือกี่โทเคน ใช้เช็กว่า prompt ทำงานดีแค่ไหน</p>
      <label class="checkbox_label"><input type="checkbox" class="mh_ex_src"> แนบข้อความต้นฉบับไว้ใต้ความจำแต่ละก้อน (ไฟล์ใหญ่ขึ้น แต่เทียบได้ว่าสรุปตกหล่นอะไร)</label>
      <div class="mh_btns">
        <div class="menu_button mh_ex_md"><i class="fa-brands fa-markdown"></i> Markdown (อ่านง่าย)</div>
        <div class="menu_button mh_ex_json"><i class="fa-solid fa-file-code"></i> JSON (นำเข้ากลับได้)</div>
      </div>
      <hr>
      <h3>ไฟล์สำรอง</h3>
      <p>เก็บทุกอย่างของ Memory Hub แบบครบ (ความจำ เรื่องย่อ เรื่องย่อย้อนหลังที่ใช้ตอนแตกกิ่ง ช่วงที่ข้ามไว้ สรุปถึงข้อความไหน และโมดูลที่สร้างเอง)
      กู้คืนได้ที่ <b>นำเข้า → จากไฟล์</b> ข้อความแชทไม่ได้อยู่ในไฟล์นี้ (สำรองแชทด้วยฟีเจอร์ของ SillyTavern)</p>
      <div class="mh_btns">
        <div class="menu_button mh_ex_bk_one"><i class="fa-solid fa-floppy-disk"></i> สำรองแชทนี้</div>
        <div class="menu_button mh_ex_bk_all"><i class="fa-solid fa-box-archive"></i> สำรองทุกแชทของ${isGroup() ? 'กลุ่ม' : 'บอท'}นี้</div>
      </div>`;
    box.addEventListener('click', async e => {
        const t = e.target;
        if (!(t instanceof Element)) return;
        if (t.closest('.mh_ex_bk_one')) return saveBackup({ all: false });
        if (t.closest('.mh_ex_bk_all')) return saveBackup({ all: true });
        const md = t.closest('.mh_ex_md');
        const js = t.closest('.mh_ex_json');
        if (!md && !js) return;
        const x = await buildExport({ withSource: box.querySelector('.mh_ex_src').checked });
        const base = `memory-hub - ${fileSafe(x.chat)}`;
        if (md) download(`${base}.md`, exportMarkdown(x), 'text/markdown;charset=utf-8');
        else download(`${base}.json`, JSON.stringify(x, null, 2), 'application/json');
        toast.ok('ส่งออกแล้ว');
    });
    await new c.Popup(box, c.POPUP_TYPE.TEXT, '', { okButton: 'ปิด' }).show();
}

// ---------------------------------------------------------------- backup + restore

const BACKUP_FORMAT = 'memory-hub-backup';
const copyOf = x => JSON.parse(JSON.stringify(x ?? null));

/** Full Memory Hub state of this chat, or of every chat of this bot, as one file. */
async function buildBackup({ all = false } = {}) {
    const c = ctx();
    const st = state();
    const current = c.getCurrentChatId();
    const chats = [{ chat: current, messages: c.chat.length, state: copyOf(st) }];
    const failed = [];
    if (all) {
        const others = await listOtherChats();
        let done = 0;
        const progress = toast.info(`กำลังอ่านแชท 0/${others.length}…`, { timeOut: 0, extendedTimeOut: 0 });
        try {
            for (const { id } of others) {
                try {
                    const f = await readChatFile(id);
                    if (f.state?.memories?.length || f.state?.overview) chats.push({ chat: id, messages: f.messages, state: copyOf(f.state) });
                } catch (e) { console.warn(LOG, e); failed.push(id); }
                done++;
                if (progress?.find) progress.find('.toast-message').text(`กำลังอ่านแชท ${done}/${others.length}…`);
            }
        } finally { if (progress && window.toastr) window.toastr.clear(progress); }
    }
    const s = settings();
    return {
        backup: {
            format: BACKUP_FORMAT,
            version: VERSION,
            exportedAt: new Date().toISOString(),
            bot: botName(),
            botKey: botKey(),
            scope: all ? 'bot' : 'chat',
            chats,
            customModules: copyOf(s.customModules ?? []),
        },
        failed,
    };
}

async function saveBackup({ all }) {
    if (!state()) return toast.warn('เปิดแชทก่อน');
    try {
        const { backup, failed } = await buildBackup({ all });
        const day = backup.exportedAt.slice(0, 10);
        const name = all ? `memory-hub backup - ${fileSafe(backup.bot)} - ${day}.json` : `memory-hub backup - ${fileSafe(backup.chats[0].chat)}.json`;
        download(name, JSON.stringify(backup, null, 2), 'application/json');
        const n = backup.chats.reduce((a, x) => a + (x.state?.memories?.length ?? 0), 0);
        const k = backup.chats.reduce((a, x) => a + (x.state?.arcs?.length ?? 0), 0);
        toast.ok(`สำรองแล้ว ${backup.chats.length} แชท ความจำรวม ${n} ก้อน${k ? ` ${k} ภาค` : ''}`);
        if (failed.length) toast.warn(`อ่านแชทเหล่านี้ไม่ได้ จึงไม่อยู่ในไฟล์: ${failed.join(', ')}`, { timeOut: 10000 });
    } catch (e) { toast.err(`สำรองไม่สำเร็จ: ${errText(e)}`); }
}

/** Adds the backup's custom modules this install does not have yet (never overwrites). */
function restoreCustomModules(list) {
    const s = settings();
    const have = new Set((s.customModules ?? []).map(m => m.id));
    const add = (Array.isArray(list) ? list : []).filter(m => m?.id && !have.has(m.id));
    if (!add.length) return 0;
    s.customModules = [...(s.customModules ?? []), ...copyOf(add)];
    saveSettings();
    return add.length;
}

/** Replaces this chat's Memory Hub state with one from a backup. */
function restoreState(entry) {
    const c = ctx();
    const next = copyOf(entry.state);
    next.memories = Array.isArray(next.memories) ? next.memories.filter(m => m && typeof m.text === 'string') : [];
    next.arcs = Array.isArray(next.arcs) ? next.arcs.filter(a => a && Array.isArray(a.members)) : [];
    next.overview = String(next.overview ?? '');
    for (const m of next.memories) m.id ??= uid();
    c.chatMetadata[MODULE] = next;
    saveState();
    reconcile({ announce: true });
    refreshUi();
}

/** Lets the user pick a chat from a backup file and restore or append it here. */
async function restoreDialog(data) {
    const c = ctx();
    const st = state();
    if (!st) return toast.warn('เปิดแชทก่อน');
    const chats = (Array.isArray(data.chats) ? data.chats : []).filter(x => x?.state && Array.isArray(x.state.memories));
    if (!chats.length) return toast.warn('ไฟล์สำรองนี้ไม่มีความจำ');
    const current = c.getCurrentChatId();
    const pick = Math.max(0, chats.findIndex(x => x.chat === current));
    const box = document.createElement('div');
    box.className = 'mh_restore';
    box.innerHTML = `
      <h3>กู้คืนจากไฟล์สำรอง</h3>
      <p>ไฟล์ของ <b>${esc(data.bot ?? '')}</b> สำรองเมื่อ ${esc(String(data.exportedAt ?? '').replace('T', ' ').slice(0, 16))} (${chats.length} แชท)</p>
      <select class="text_pole mh_rs_chat">${chats.map((x, i) => `<option value="${i}" ${i === pick ? 'selected' : ''}>${esc(x.chat)}${x.chat === current ? ' (แชทนี้)' : ''} — ${x.state.memories.length} ก้อน, ${x.messages ?? '?'} ข้อความ</option>`).join('')}</select>
      <div class="mh_rs_hint mh_hint"></div>
      <div class="mh_btns">
        <div class="menu_button mh_rs_replace"><i class="fa-solid fa-clock-rotate-left"></i> กู้คืน (แทนที่ความจำของแชทนี้)</div>
        <div class="menu_button mh_rs_merge"><i class="fa-solid fa-forward"></i> นำมาต่อ (เป็นความจำจากแชทก่อน)</div>
      </div>
      <small><b>กู้คืน</b> ใช้กับแชทเดียวกับที่สำรองไว้ ได้กลับมาเหมือนตอนสำรองทุกอย่าง
      <b>นำมาต่อ</b> ใช้กับแชทใหม่ที่ต่อเรื่องจากแชทนั้น ความจำของแชทนี้ยังอยู่ครบ</small>`;
    const sel = box.querySelector('.mh_rs_chat');
    const hint = box.querySelector('.mh_rs_hint');
    const chosen = () => chats[Number(sel.value)] ?? chats[0];
    const showHint = () => {
        const x = chosen();
        const same = x.chat === current;
        const shorter = (x.messages ?? 0) > c.chat.length;
        const otherBot = data.botKey && botKey() && data.botKey !== botKey() ? '<i class="fa-solid fa-triangle-exclamation"></i> ไฟล์นี้เป็นของบอท/กลุ่มอื่น ' : '';
        hint.innerHTML = otherBot + (same
            ? (shorter ? `<i class="fa-solid fa-triangle-exclamation"></i> แชทนี้มี ${c.chat.length} ข้อความ น้อยกว่าตอนสำรอง (${x.messages}) ความจำที่เกินจะถูกถอดออก` : 'แชทเดียวกับในไฟล์ — แนะนำ "กู้คืน"')
            : `แชทในไฟล์ไม่ใช่แชทนี้ — แนะนำ "นำมาต่อ"${st.memories.length ? '' : ' (หรือ "กู้คืน" ถ้าแชทนี้คือแชทเดิมที่ถูกเปลี่ยนชื่อ)'}`);
    };
    sel.addEventListener('change', showHint);
    showHint();
    const popup = new c.Popup(box, c.POPUP_TYPE.TEXT, '', { okButton: 'ปิด' });
    box.addEventListener('click', async e => {
        const t = e.target;
        if (!(t instanceof Element)) return;
        const x = chosen();
        if (t.closest('.mh_rs_replace')) {
            if (x.chat !== current || st.memories.length) {
                const warn = x.chat !== current
                    ? `แชทในไฟล์ (${esc(x.chat)}) ไม่ใช่แชทนี้ ช่วงข้อความของความจำอาจไม่ตรงกับแชทนี้`
                    : '';
                const ok = await c.callGenericPopup(`ความจำ ${st.memories.length} ก้อนและเรื่องย่อของแชทนี้จะถูกแทนที่ด้วยของในไฟล์ ${warn} ทำต่อไหม?`, c.POPUP_TYPE.CONFIRM);
                if (!ok) return;
            }
            restoreState(x);
            const mods = restoreCustomModules(data.customModules);
            toast.ok(`กู้คืนแล้ว ${state().memories.length} ก้อน${mods ? ` และโมดูลที่สร้างเอง ${mods} โมดูล` : ''}`);
            await popup.complete(c.POPUP_RESULT?.AFFIRMATIVE ?? 1);
        } else if (t.closest('.mh_rs_merge')) {
            if (x.chat === current) return toast.warn('นี่คือแชทเดียวกับในไฟล์ ใช้ "กู้คืน" แทน');
            mergeForeign(x.state, x.chat);
            const mods = restoreCustomModules(data.customModules);
            if (mods) toast.ok(`เพิ่มโมดูลที่สร้างเอง ${mods} โมดูล`);
            await popup.complete(c.POPUP_RESULT?.AFFIRMATIVE ?? 1);
        }
    });
    await popup.show();
}

// ---------------------------------------------------------------- settings panel

function numberRow(id, label, hint, min, max) {
    return `<label class="mh_row" title="${esc(hint)}"><span>${label}</span><input type="number" class="text_pole" id="${id}" min="${min}" max="${max}"></label>`;
}

function renderSettings() {
    const html = `
    <div class="memory-hub-settings">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>Memory Hub <small class="mh_version">v${VERSION}</small></b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          ${versionLineHtml()}
          <div id="mh_status" class="mh_status"></div>
          <div class="mh_btns">
            <div class="menu_button" id="mh_open"><span class="mh_icon_slot"></span> เปิดคลังความจำ</div>
            <div class="menu_button" id="mh_now"><i class="fa-solid fa-wand-magic-sparkles"></i> สรุปตอนนี้</div>
            <div class="menu_button" id="mh_range"><i class="fa-solid fa-arrows-left-right-to-line"></i> สรุปช่วงที่เลือก</div>
            <div class="menu_button" id="mh_last"><i class="fa-solid fa-eye"></i> ดูสิ่งที่ส่งล่าสุด</div>
            <div class="menu_button" id="mh_carry"><i class="fa-solid fa-forward"></i> เริ่มแชทใหม่ต่อเรื่อง</div>
          </div>
          <div id="mh_warn" class="mh_warn"></div>

          <label class="checkbox_label"><input type="checkbox" id="mh_enabled"> เปิดใช้งาน</label>
          <label class="mh_row"><span>การสรุป</span>
            <select id="mh_mode" class="text_pole">
              <option value="auto">อัตโนมัติ (Automatic)</option>
              <option value="semi">กึ่งอัตโนมัติ (Semi-auto) — ถามก่อน</option>
              <option value="manual">สรุปเอง (Manual)</option>
            </select></label>
          <small id="mh_mode_hint" class="mh_hint"></small>
          <div id="mh_offbox" title="สำหรับบอทที่ไม่ต้องมีความจำ เช่น บอททอยเต๋า บอทคำคม บอทที่ขึ้นเรื่องใหม่ทุกเทิร์น: ไม่สรุปเอง ไม่ถาม และไม่เตือน ความจำที่มีอยู่ยังใช้ได้ และกด &quot;สรุปตอนนี้&quot; เองได้เสมอ">
            <label class="checkbox_label"><input type="checkbox" id="mh_off_chat"> ไม่ต้องจำแชทนี้</label>
            <label class="checkbox_label"><input type="checkbox" id="mh_off_bot"> ไม่ต้องจำบอทนี้ทุกแชท <small id="mh_off_botname" class="mh_hint"></small></label>
          </div>
          <label class="checkbox_label" title="ข้อความที่สรุปแล้วจะไม่ถูกส่งซ้ำ ประหยัดที่สุด แชทจริงไม่ถูกลบหรือซ่อน"><input type="checkbox" id="mh_trim"> ไม่ส่งข้อความที่สรุปแล้ว (ประหยัดโทเคนมากที่สุด)</label>
          <label class="checkbox_label"><input type="checkbox" id="mh_overview"> มี "เรื่องย่อจนถึงตอนนี้" หนึ่งก้อน</label>
          <div id="mh_otherbox" title="ใช้ร่วมกับระบบสรุปอื่นได้ เช่น Summarize ของ SillyTavern, สรุปที่เก็บใน prompt ของการ์ด หรือ lorebook">
            <b>ใช้ร่วมกับระบบสรุปอื่น</b>
            <label class="checkbox_label" title="เมื่อแชทนี้มีสรุปภาพรวมจากที่อื่นอยู่แล้ว (เช่น ใน prompt ของการ์ด) จะไม่ส่งเรื่องย่อของ Memory Hub ซ้ำ ความจำที่ดึงตามความเกี่ยวข้องยังส่งตามปกติ และเรื่องย่อยังถูกอัปเดตไว้ เผื่อเปิดกลับ"><input type="checkbox" id="mh_other_chat"> แชทนี้มีสรุปจากที่อื่นแล้ว: ไม่ส่งเรื่องย่อซ้ำ</label>
            <label class="checkbox_label" title="ข้อความที่ถูกซ่อน (คำสั่ง /hide) ไม่ถูกส่งให้โมเดลอยู่แล้ว แต่ยังเป็นเนื้อเรื่อง ถ้าระบบอื่นซ่อนข้อความที่มันสรุปไว้ Memory Hub ก็ยังจำได้ครบ ปิดถ้าคุณซ่อนข้อความที่ไม่อยากให้จำ เช่น OOC"><input type="checkbox" id="mh_sumhidden"> สรุปข้อความที่ถูกซ่อนด้วย</label>
            <label class="checkbox_label" title="ส่วนขยายอื่นบางตัวเรียกโมเดลเบื้องหลัง (เช่น ตอนสรุปของมันเอง) ปกติ Memory Hub ไม่ยุ่งกับคำขอพวกนั้น ให้มันเห็นแชทเหมือนไม่มี Memory Hub ติ๊กถ้าอยากให้คำขอเบื้องหลังได้ความจำและถูกตัดข้อความที่สรุปแล้วด้วย"><input type="checkbox" id="mh_foreignquiet"> ใส่ความจำในคำขอเบื้องหลังของส่วนขยายอื่นด้วย</label>
          </div>
          <label class="checkbox_label"><input type="checkbox" id="mh_latest"> ใส่ความจำก้อนล่าสุดเสมอ (ต่อเนื่องกับข้อความดิบ)</label>
          <label class="checkbox_label"><input type="checkbox" id="mh_notify"> แจ้งเตือนเมื่อสร้างความจำใหม่</label>
          <label class="checkbox_label" title="ปุ่มสมองบนแถบด้านบนของแชท: ดูคิวที่กำลังสรุป สรุปถึงข้อความไหนแล้ว และปุ่มสรุปทันที / สรุปแล้วขึ้นแชทใหม่"><input type="checkbox" id="mh_topbar"> ปุ่มบนแถบด้านบนของแชท (ใช้ร่วมกับ Top Info Bar)</label>
          <label class="checkbox_label mh_sub" title="ถ้าไม่ได้ติดตั้ง Top Info Bar จะสร้างแถบบาง ๆ ของ Memory Hub เองเหนือแชท"><input type="checkbox" id="mh_topbar_fb"> ถ้าไม่มี Top Info Bar ให้สร้างแถบเอง</label>
          <div class="mh_sub mh_iconrow"><span>ไอคอน</span><div id="mh_icons" class="mh_icons"></div></div>
          <div class="mh_sub">
            <label class="mh_row"><span>ป้ายตัวเลข</span>
              <select id="mh_bstyle" class="text_pole">
                <option value="badge">ป้ายมีขอบ</option>
                <option value="pill">ป้ายไม่มีขอบ</option>
                <option value="replace">ตัวเลขแทนไอคอน</option>
                <option value="replace-badge">ป้ายแทนไอคอน</option>
                <option value="none">ไม่แสดง</option>
              </select></label>
            <label class="mh_row"><span>ตำแหน่งป้าย</span>
              <select id="mh_bpos" class="text_pole">
                <option value="br">ขวาล่าง</option>
                <option value="tr">ขวาบน</option>
                <option value="bl">ซ้ายล่าง</option>
                <option value="center">ตรงกลาง (ทับไอคอน)</option>
              </select></label>
            <label class="mh_row"><span>สีป้าย</span>
              <select id="mh_bcolor" class="text_pole">
                <option value="theme">ตามธีม (สีตัวหนังสือหลัก)</option>
                <option value="quote">ตามธีม: สีคำพูด (Quote)</option>
                <option value="em">ตามธีม: สีตัวเอียง (Em)</option>
                <option value="underline">ตามธีม: สีขีดเส้นใต้</option>
                <option value="custom">เลือกเอง</option>
              </select></label>
            <div class="mh_row" id="mh_bcustom"><span>สีตัวเลข / พื้น / ขอบ</span>
              <span class="mh_colors"><input type="color" id="mh_bfg" title="สีตัวเลข"><input type="color" id="mh_bbg" title="สีพื้นป้าย"><input type="color" id="mh_bbd" title="สีขอบป้าย"></span></div>
            <label class="mh_row"><span>ขนาดตัวเลข</span>
              <select id="mh_bsize" class="text_pole"><option value="9">เล็ก</option><option value="11">กลาง</option><option value="13">ใหญ่</option></select></label>
          </div>

          <h4>Prompt สรุป</h4>
          <label class="mh_row"><span>แบบ</span>
            <select id="mh_style" class="text_pole">
              <option value="modules">ประกอบจากโมดูลตามบอท (แนะนำ)</option>
              <option value="custom">เขียนเองทั้งหมด</option>
            </select></label>
          <label class="mh_row" title="ฉากเลิฟซีนหรือความรุนแรงในความจำ: เขียนละเอียดตามปกติ หรือเขียนสั้น ๆ บรรทัดเดียวแบบไม่ลงรายละเอียด (ช่วยให้ไม่ติดตัวกรองเนื้อหา เช่น PROHIBITED_CONTENT ของ Gemini)"><span>ฉากแรง / เลิฟซีนในความจำ</span>
            <select id="mh_gentle" class="text_pole">
              <option value="auto">ปกติ · เบาเมื่อติดตัวกรอง</option>
              <option value="always">เบาเสมอ (Lite)</option>
              <option value="off">ละเอียดเสมอ</option>
            </select></label>
          <small class="mh_hint">แบบเบา = เขียนฉากเลิฟซีน/ความรุนแรงสั้น ๆ บรรทัดเดียว ไม่ลงรายละเอียด ช่วยให้ไม่ติดตัวกรองเนื้อหา ค่าแนะนำคือ "ปกติ · เบาเมื่อติดตัวกรอง"</small>
          <div id="mh_modbox" class="mh_modbox">
            <div class="mh_modhead"><b>โมดูลของบอทนี้:</b> <span id="mh_botname"></span></div>
            <small id="mh_modsrc" class="mh_hint"></small>
            <div id="mh_mods" class="mh_mods"></div>
            <div id="mh_modinfo" class="mh_modinfo">ชี้หรือแตะที่โมดูลเพื่อดูว่าเหมาะกับแนวไหน</div>
            <div class="mh_btns">
              <div class="menu_button" id="mh_mod_reset" title="เอาแท็กโมดูลออกจากการ์ด (แชทกลุ่ม: เลิกใช้ที่เลือกไว้) แล้วกลับไปใช้ค่าเริ่มต้น"><i class="fa-solid fa-rotate-left"></i> กลับไปใช้ค่าเริ่มต้น</div>
              <div class="menu_button" id="mh_mod_setdef" title="บอทที่ยังไม่ได้เลือกและไม่มีแท็กที่ตรง จะใช้ชุดนี้"><i class="fa-solid fa-star"></i> ตั้งชุดนี้เป็นค่าเริ่มต้น</div>
              <div class="menu_button" id="mh_mod_preview"><i class="fa-solid fa-eye"></i> ดู prompt ที่ประกอบแล้ว</div>
              <div class="menu_button" id="mh_mod_manage"><i class="fa-solid fa-puzzle-piece"></i> จัดการโมดูล / สร้างเอง</div>
            </div>
            <label class="checkbox_label"><input type="checkbox" id="mh_autowords"> ขยายความยาวความจำ เรื่องย่อ และงบความจำที่ดึง ตามโมดูลและจำนวนข้อความต่อก้อนอัตโนมัติ</label>
            <small id="mh_words_now" class="mh_hint"></small>
          </div>

          <h4>จังหวะการสรุป</h4>
          ${numberRow('mh_chunk', 'สรุปทุก ๆ (ข้อความ)', 'ข้อความต่อความจำหนึ่งก้อน ยิ่งมากยิ่งเรียก API น้อย ความจำแต่ละก้อนยาวขึ้นตาม', 4, 200)}
          ${numberRow('mh_snooze', 'ถ้ายังไม่สรุป ถามอีกครั้งในอีก (ข้อความ)', 'ค่าเริ่มต้นในหน้าต่างที่ถามก่อนสรุป', 1, 200)}
          <label class="mh_row" title="คูณความยาวความจำแต่ละก้อนและงบความจำที่ดึง ใช้เมื่อความจำก้อนหนึ่งครอบคลุมข้อความเยอะ หรืออยากได้ละเอียดขึ้น"><span>ตัวคูณโควต้าความจำ</span>
            <select id="mh_boost" class="text_pole"><option value="1">ปกติ ×1</option><option value="1.5">×1.5</option><option value="2">×2</option><option value="3">×3</option></select></label>
          ${numberRow('mh_keep', 'เก็บข้อความล่าสุดแบบเต็ม', 'ข้อความใหม่สุดกี่ข้อความที่จะยังไม่ถูกสรุป และส่งแบบเต็มเสมอ', 2, 200)}
          ${numberRow('mh_memwords', 'ความยาวความจำ (คำ)', 'ความยาวสูงสุดของความจำแต่ละก้อน', 30, 600)}
          ${numberRow('mh_ovwords', 'ความยาวเรื่องย่อ (คำ)', 'ความยาวสูงสุดของเรื่องย่อจนถึงตอนนี้', 50, 1500)}
          ${numberRow('mh_resp', 'Response length ตอนสรุป (โทเคน)', 'เพดานคำตอบของโมเดลตอนสรุป', 200, 8000)}

          <h4>ภาค (สำหรับแชทยาว)</h4>
          <small class="mh_hint">ทุก ๆ ราว 10 ก้อน ความจำจะถูกรวมเป็น 1 ภาค (ช่วงใหญ่ของเรื่อง) บอทดึงภาคมาได้เมื่อเรื่องวนกลับไปช่วงนั้น และเรื่องย่อถูกเขียนใหม่จากภาคทุกครั้ง จึงไม่เพี้ยนเมื่อแชทยาวมาก ความจำทุกก้อนยังอยู่ครบ</small>
          ${numberRow('mh_arcsize', 'รวมเป็นภาคทุก (ก้อน)', 'จำนวนความจำมาตรฐานต่อหนึ่งภาค 0 = ไม่ใช้ภาค (เรื่องย่อถูกเขียนทับต่อกันไปแบบเดิม)', 0, 50)}
          <div id="mh_arcbox">
            <label class="checkbox_label" title="AI อ่านความจำแล้วเลือกจุดจบภาคตรงที่เรื่องเปลี่ยนช่วง เช่น ข้ามเวลา ย้ายที่ ปมหลักคลี่คลาย ภาคสั้นหรือยาวได้ตามเนื้อเรื่อง ปิด = ตัดทุก N ก้อนพอดี"><input type="checkbox" id="mh_arcflex"> ให้ AI เลือกจุดตัดภาคเอง <small id="mh_arcflex_range" class="mh_hint_inline"></small></label>
            ${numberRow('mh_arcwords', 'ความยาวภาค (คำ ต่อ 10 ก้อน)', 'ภาคที่มีความจำมากกว่านี้ยาวขึ้นตามสัดส่วน และยาวขึ้นตามความยาวความจำ (โมดูล ตัวคูณโควต้า)', 50, 1500)}
            ${numberRow('mh_arcrecall', 'ดึงภาคที่เกี่ยวข้องสูงสุด (ภาค)', 'ต่อเทิร์น นอกเหนือจากความจำ ภาคที่ปักหมุดใส่เสมอ 0 = ไม่ดึงภาค (ยังใช้ภาคเขียนเรื่องย่อ)', 0, 5)}
            ${numberRow('mh_arcbudget', 'งบโทเคนต่อภาคที่ดึง', 'สำหรับภาคมาตรฐาน 10 ก้อน ภาคที่ใหญ่กว่าหรือยาวกว่าได้งบเพิ่มตามสัดส่วนเอง', 100, 8000)}
          </div>
          <small id="mh_arc_now" class="mh_hint"></small>

          <h4>การดึงความจำ</h4>
          ${numberRow('mh_topk', 'ดึงความจำที่เกี่ยวข้องสูงสุด (ก้อน)', 'ไม่นับก้อนล่าสุดและก้อนที่ปักหมุด เมื่อมีความจำเกิน 60 ก้อน จะดึงเพิ่มให้อีก 1 ก้อนเอง', 0, 20)}
          ${numberRow('mh_budget', 'งบโทเคนของความจำที่ดึง', 'รวมทุกก้อนที่ดึงมา (ไม่นับเรื่องย่อ) ขยายตามโมดูลถ้าเปิดไว้ ก้อนที่ปักหมุดและก้อนล่าสุดใส่เสมอแม้เกินงบ', 100, 8000)}
          ${numberRow('mh_qdepth', 'ดูบริบทจากข้อความล่าสุด (ข้อความ)', 'ใช้ข้อความล่าสุดกี่ข้อความเป็นตัวตัดสินว่าอะไรเกี่ยวข้อง', 1, 20)}

          <h4>ทะเบียนตัวละคร</h4>
          <small class="mh_hint">ตอนสรุป AI จดว่าตัวละครแต่ละตัวเป็นใคร และตอนนี้เป็นยังไง ทุกเทิร์นส่งการ์ดเฉพาะตัวที่ถูกพูดถึง และใช้ชื่อเรียกอื่นช่วยดึงความจำ ไม่เรียก API เพิ่ม</small>
          <label class="checkbox_label"><input type="checkbox" id="mh_cast"> ใช้ทะเบียนตัวละคร</label>
          <label class="checkbox_label" title="แปะแท็ก memhub-nocast ให้การ์ด (ติดไปกับไฟล์การ์ด)"><input type="checkbox" id="mh_nocast_bot"> ไม่ใช้กับบอทนี้</label>
          <label class="checkbox_label" title="ส่งการ์ดสั้นของตัวสำคัญที่อยู่ที่เดียวกับฉากตอนนี้ หรือที่สถานที่ที่เพิ่งถูกพูดถึง แม้ยังไม่มีใครเอ่ยชื่อ เช่น กลับไปที่โรงเตี๊ยมแล้วเจ้าของร้านคนเดิมยังอยู่"><input type="checkbox" id="mh_castscene"> ส่งตัวสำคัญที่อยู่ในสถานที่เดียวกับฉากด้วย</label>
          ${numberRow('mh_castarchive', 'เก็บตัวประกอบเข้ากรุหลังไม่เห็น (ก้อน)', 'ตัวประกอบที่ไม่ได้ออกฉากนานเท่านี้ถูกซ่อนจากรายการและไม่ถูกส่งตามสถานที่ ยังถูกส่งเมื่อมีคนพูดถึงชื่อ 0 = ไม่เก็บ', 0, 200)}
          ${numberRow('mh_castbudget', 'งบโทเคนการ์ดตัวละคร', 'ต่อเทิร์น ไม่จำกัดจำนวนการ์ด ทุกตัวที่ถูกพูดถึงได้อย่างน้อยหนึ่งบรรทัดก่อน แล้วตัวที่ถูกพูดถึงในข้อความล่าสุดได้การ์ดเต็ม', 200, 8000)}

          <h4>นาฬิกาเรื่อง &amp; ไทม์ไลน์</h4>
          <small class="mh_hint">ทำงานเฉพาะบอทที่เปิดโมดูล “เวลาในเรื่อง” เท่านั้น — นับวัน/เดือน/ปีสะสมด้วยโค้ด (ไม่ให้ AI บวกเลขเอง) และจดไทม์ไลน์แบบต่อท้ายไม่ทับของเก่า ไม่เรียก API เพิ่ม</small>
          <label class="checkbox_label"><input type="checkbox" id="mh_tl"> เปิดนาฬิกาเรื่องและไทม์ไลน์ (เมื่อใช้โมดูลเวลาในเรื่อง)</label>
          <label class="mh_row" title="เลือกว่าจะให้ AI จดบรรทัดไทม์ไลน์อัตโนมัติเมื่อมีเหตุการณ์สำคัญ หรือจดทุก ๆ กี่ก้อนความจำ"><span>จังหวะจดไทม์ไลน์</span>
            <select id="mh_tlevery" class="text_pole">
              <option value="0">อัตโนมัติ (จุดสำคัญ)</option>
              <option value="1">ทุกก้อนความจำ</option>
              <option value="2">ทุก 2 ก้อน</option>
              <option value="3">ทุก 3 ก้อน</option>
              <option value="5">ทุก 5 ก้อน</option>
              <option value="10">ทุก 10 ก้อน</option>
            </select></label>
          <small id="mh_tlevery_hint" class="mh_hint"></small>
          ${numberRow('mh_tlbudget', 'งบโทเคนไทม์ไลน์ต่อเทิร์น', 'งบโทเคนสำหรับนาฬิกาเรื่องและรายการไทม์ไลน์ที่ส่งทุกเทิร์น (ปักหมุด → ล่าสุด → ดึงตามบริบท)', 100, 4000)}
          <div class="mh_tl_calrow">
            ${numberRow('mh_tldpm', 'วันต่อเดือน', 'จำนวนวันต่อ 1 เดือน (ค่าเริ่มต้น 30)', 1, 1000)}
            ${numberRow('mh_tldpy', 'วันต่อปี', 'จำนวนวันต่อ 1 ปี (ค่าเริ่มต้น 365)', 1, 100000)}
          </div>
          <small class="mh_hint">ปรับได้สำหรับโลกแฟนตาซี/ปฏิทินพิเศษ (แก้เฉพาะแชทนี้ได้ในหน้าไทม์ไลน์)</small>

          <h4>API ที่ใช้สรุป (เรียงตามลำดับ ตัวแรกพังจะใช้ตัวถัดไป)</h4>
          <div id="mh_sources" class="mh_sources"></div>
          <div class="mh_btns"><div class="menu_button" id="mh_src_add"><i class="fa-solid fa-plus"></i> เพิ่ม API สำรอง</div></div>
          ${numberRow('mh_timeout', 'รอคำตอบนานสุด (วินาที)', 'เกินนี้ถือว่าพัง แล้วไปใช้ตัวถัดไป', 15, 600)}
          <small class="mh_hint">API สำรองคือ Connection Profile — สร้างที่แท็บ API Connections → Connection Profile (เช่น Google AI Studio หนึ่งอัน, DeepSeek หนึ่งอัน)<br>
          "ผ่านพรีเซต" = ส่งคำขอสรุปหน้าตาเหมือนแชทปกติ (พรีเซต การ์ด และข้อความเป็นเทิร์น ๆ) ผ่านตัวกรองได้ดีกว่าเมื่อแชทผ่านแต่สรุปไม่ผ่าน แต่ใช้โทเคนมากกว่า เหมาะเป็นตัวสำรอง</small>

          <div class="inline-drawer mh_adv">
            <div class="inline-drawer-toggle inline-drawer-header"><span>ขั้นสูง: ตำแหน่งและข้อความ prompt</span><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
            <div class="inline-drawer-content">
              <label class="mh_row"><span>ตำแหน่งเรื่องย่อ</span>
                <select id="mh_ovpos" class="text_pole"><option value="prompt">ต่อจาก Story string / Char (แนะนำ)</option><option value="chat">ในแชทที่ depth</option></select></label>
              ${numberRow('mh_ovdepth', 'depth ของเรื่องย่อ', 'ใช้เมื่อเลือกตำแหน่งในแชท', 0, 50)}
              <label class="mh_row"><span>ตำแหน่งความจำที่ดึง</span>
                <select id="mh_recpos" class="text_pole"><option value="chat">ในแชทที่ depth (แนะนำ ถ้าใช้ prompt caching)</option><option value="prompt">ต่อจาก Story string / Char</option></select></label>
              ${numberRow('mh_recdepth', 'depth ของความจำที่ดึง', '0 = ท้ายสุด, 2 = ก่อนข้อความล่าสุด 2 ข้อความ', 0, 50)}
              ${numberRow('mh_maxchars', 'ตัดข้อความยาวเกิน (ตัวอักษร) ตอนส่งไปสรุป', 'กันข้อความที่มี status panel ยาว ๆ กินโทเคน', 500, 50000)}
              <label>แม่แบบเรื่องย่อ <small>(ใช้ {{overview}})</small></label>
              <textarea id="mh_ovtpl" class="text_pole" rows="2"></textarea>
              <label>แม่แบบความจำที่ดึง <small>(ใช้ {{memories}})</small></label>
              <textarea id="mh_rectpl" class="text_pole" rows="2"></textarea>
              <div id="mh_prompt_box">
                <label>Prompt ที่ใช้สรุป (แบบ "เขียนเองทั้งหมด" — ใช้กับทุกบอท)</label>
                <textarea id="mh_prompt" class="text_pole" rows="12"></textarea>
                <div class="mh_btns">
                  <div class="menu_button" id="mh_prompt_from_mods">เริ่มใหม่จากโมดูลของบอทนี้</div>
                </div>
                <small class="mh_hint">ใช้ได้: {{memory_words}} {{overview_words}} {{overview_rule}} {{overview_format}} {{char}} {{user}} — ต้องคงรูปแบบคำตอบ &lt;memory&gt; ไว้</small>
              </div>
            </div>
          </div>
          <small class="mh_note">คำสั่ง <code>/memhub</code> เปิดคลังความจำ · <code>/memhub-now</code> สรุปทันที · <code>/memhub-continue</code> เริ่มแชทใหม่ต่อเรื่อง — ใช้ทำปุ่มใน Quick Dock ได้</small>
        </div>
      </div>
    </div>`;
    $('#extensions_settings2').append(html);

    const s = settings();
    const bindCheck = (id, key) => $(id).prop('checked', !!s[key]).on('change', function () { s[key] = this.checked; saveSettings(); refreshUi(); });
    const bindNum = (id, key, lo, hi) => $(id).val(s[key]).on('change', function () { s[key] = clampInt(this.value, lo, hi, DEFAULTS[key]); this.value = s[key]; saveSettings(); refreshUi(); });
    const bindVal = (id, key) => $(id).val(s[key]).on('change input', function () { s[key] = this.value; saveSettings(); refreshUi(); });

    bindCheck('#mh_enabled', 'enabled');
    $('#mh_mode').val(s.mode).on('change', async function () {
        const mode = this.value;
        if (mode === 'manual' && s.mode !== 'manual' && !(await confirmManual())) { this.value = s.mode; return; }
        s.mode = mode;
        saveSettings(); refreshUi();
    });
    $('#mh_off_chat').on('change', function () { toggleOff('chat', this.checked); });
    $('#mh_off_bot').on('change', function () { toggleOff('bot', this.checked); });
    $('#mh_boost').val(String(s.quotaBoost)).on('change', function () { s.quotaBoost = Number(this.value) || 1; saveSettings(); refreshUi(); });
    bindCheck('#mh_trim', 'trimSummarized');
    bindCheck('#mh_overview', 'overviewEnabled');
    bindCheck('#mh_sumhidden', 'summarizeHidden');
    bindCheck('#mh_foreignquiet', 'foreignQuiet');
    $('#mh_other_chat').on('change', function () { setWithOther(this.checked); });
    bindCheck('#mh_latest', 'includeLatest');
    bindCheck('#mh_notify', 'notify');
    bindCheck('#mh_topbar', 'topbar');
    bindCheck('#mh_topbar_fb', 'topbarFallback');
    $('#mh_icons').html(ICONS.map(ic => `<div class="mh_iconpick" data-icon="${esc(ic)}" title="${esc(iconLabel(ic))}" tabindex="0">${iconHtml(ic)}</div>`).join(''))
        .on('click', '.mh_iconpick', function () { s.icon = this.dataset.icon; saveSettings(); applyIcon(); announceStatus(); });
    const bindLook = (id, key, num) => $(id).val(String(s[key])).on('change input', function () { s[key] = num ? Number(this.value) || DEFAULTS[key] : this.value; saveSettings(); refreshUi(); });
    bindLook('#mh_bstyle', 'badgeStyle');
    bindLook('#mh_bpos', 'badgePos');
    bindLook('#mh_bcolor', 'badgeColor');
    bindLook('#mh_bfg', 'badgeFg');
    bindLook('#mh_bbg', 'badgeBg');
    bindLook('#mh_bbd', 'badgeBd');
    bindLook('#mh_bsize', 'badgeSize', true);
    bindNum('#mh_chunk', 'chunkSize', 4, 200);
    bindNum('#mh_keep', 'keepRaw', 2, 200);
    bindNum('#mh_snooze', 'semiSnooze', 1, 200);
    bindNum('#mh_memwords', 'memoryWords', 30, 600);
    bindNum('#mh_ovwords', 'overviewWords', 50, 1500);
    bindNum('#mh_resp', 'responseLength', 200, 8000);
    bindNum('#mh_topk', 'topK', 0, 20);
    $('#mh_arcsize').val(s.arcSize).on('change', function () {
        let v = clampInt(this.value, 0, 50, DEFAULTS.arcSize);
        if (v === 1) v = 2;
        s.arcSize = v; this.value = v; saveSettings(); refreshUi();
        if (v) maybeArcs();
    });
    bindCheck('#mh_arcflex', 'arcFlexible');
    bindNum('#mh_arcwords', 'arcWords', 50, 1500);
    bindNum('#mh_arcrecall', 'arcRecall', 0, 5);
    bindNum('#mh_arcbudget', 'arcBudget', 100, 8000);
    bindNum('#mh_budget', 'recallBudget', 100, 8000);
    bindCheck('#mh_cast', 'castEnabled');
    bindNum('#mh_castbudget', 'castBudget', 200, 8000);
    bindCheck('#mh_castscene', 'castScene');
    bindNum('#mh_castarchive', 'castArchive', 0, 200);
    $('#mh_nocast_bot').on('change', function () { if (setBotNoCast(this.checked)) toast.info(this.checked ? `ไม่ใช้ทะเบียนตัวละครกับ ${botName()} แล้ว` : `ใช้ทะเบียนตัวละครกับ ${botName()} แล้ว`); refreshUi(); });
    bindCheck('#mh_tl', 'timelineEnabled');
    $('#mh_tlevery').val(String(s.timelineEvery)).on('change', function () { s.timelineEvery = clampInt(this.value, 0, 20, DEFAULTS.timelineEvery); saveSettings(); refreshUi(); });
    bindNum('#mh_tlbudget', 'timelineBudget', 100, 4000);
    bindNum('#mh_tldpm', 'timelineDaysPerMonth', 1, 1000);
    bindNum('#mh_tldpy', 'timelineDaysPerYear', 1, 100000);
    bindNum('#mh_qdepth', 'queryDepth', 1, 20);
    bindNum('#mh_timeout', 'timeoutSec', 15, 600);
    bindNum('#mh_ovdepth', 'overviewDepth', 0, 50);
    bindNum('#mh_recdepth', 'recallDepth', 0, 50);
    bindNum('#mh_maxchars', 'maxMessageChars', 500, 50000);
    bindVal('#mh_ovpos', 'overviewPosition');
    bindVal('#mh_gentle', 'gentle');
    bindVal('#mh_recpos', 'recallPosition');
    bindVal('#mh_ovtpl', 'overviewTemplate');
    bindVal('#mh_rectpl', 'recallTemplate');
    bindVal('#mh_prompt', 'prompt');

    $('#mh_style').val(s.style).on('change', function () {
        s.style = this.value;
        // start the custom prompt from what this bot uses now
        if (s.style === 'custom' && !String(s.prompt ?? '').trim()) { s.prompt = buildPrompt(activeModules(), { group: isGroup() }); $('#mh_prompt').val(s.prompt); }
        saveSettings(); refreshUi();
    });
    $('#mh_prompt_from_mods').on('click', () => { s.prompt = buildPrompt(activeModules(), { group: isGroup() }); $('#mh_prompt').val(s.prompt); saveSettings(); });
    bindCheck('#mh_autowords', 'autoWords');
    $('#mh_mods').on('change', 'input[type=checkbox]', function () {
        const ids = new Set(resolveModules().ids);
        if (this.checked) ids.add(this.value); else ids.delete(this.value);
        setBotModules(ids);
        showModuleInfo(this.value);
        refreshUi();
    }).on('pointerenter focusin', '.mh_mod', function () {
        showModuleInfo(this.querySelector('input')?.value);
    });
    $('#mh_mod_reset').on('click', async () => {
        const key = botKey();
        if (!key) return;
        const ch = currentChar();
        if (ch) {
            const tags = resolveModules().tags ?? [];
            if (!tags.length) return;
            const ok = await ctx().callGenericPopup(`เอาแท็ก ${tags.join(', ')} ออกจากการ์ด ${ch.name}? บอทนี้จะกลับไปใช้โมดูลค่าเริ่มต้น`, ctx().POPUP_TYPE.CONFIRM);
            if (!ok) return;
            tagCard(ch, null);
        } else delete s.botModules[key];
        saveSettings(); refreshUi();
    });
    $('#mh_mod_setdef').on('click', () => { s.defaultModules = [...resolveModules().ids]; saveSettings(); refreshUi(); toast.ok('ตั้งเป็นค่าเริ่มต้นแล้ว'); });
    $('#mh_mod_preview').on('click', previewPrompt);
    $('#mh_mod_manage').on('click', manageModules);

    $('#mh_src_add').on('click', () => {
        const used = new Set(s.sources);
        const next = profiles().find(p => !used.has(p.id))?.id ?? ['main', PRESET_SRC].find(id => !used.has(id)) ?? null;
        if (!next) return toast.info('ไม่มี Connection Profile ที่ยังไม่ได้ใช้ สร้างเพิ่มที่แท็บ API Connections ก่อน');
        s.sources.push(next); saveSettings(); renderSources();
    });
    $('#mh_sources').on('change', 'select', function () {
        s.sources[Number(this.dataset.i)] = this.value; saveSettings(); refreshUi();
    }).on('click', '.mh_src_up, .mh_src_del', function () {
        const i = Number(this.dataset.i);
        if (this.classList.contains('mh_src_up') && i > 0) [s.sources[i - 1], s.sources[i]] = [s.sources[i], s.sources[i - 1]];
        if (this.classList.contains('mh_src_del') && s.sources.length > 1) s.sources.splice(i, 1);
        saveSettings(); renderSources(); refreshUi();
    }).on('focus mousedown', 'select', renderSourcesOptionsOnly);

    $('#mh_open').on('click', openManager);
    $('#mh_now').on('click', summarizeNow);
    $('#mh_range').on('click', chooseRangeDialog);
    $('#mh_last').on('click', showLastInjection);
    $('#mh_carry').on('click', continueInNewChat);
    renderSources();
    refreshUi();
}

function sourceOptions(selected) {
    const opts = [['main', 'API หลักที่ใช้แชทอยู่'], [PRESET_SRC, 'API หลัก ผ่านพรีเซต'], ...profiles().map(p => [p.id, `Profile: ${p.name}`])];
    if (selected && !opts.some(o => o[0] === selected)) opts.push([selected, '(profile ที่ถูกลบ — จะถูกข้าม)']);
    return opts.map(([v, l]) => `<option value="${esc(v)}"${v === selected ? ' selected' : ''}>${esc(l)}</option>`).join('');
}
function renderSources() {
    const s = settings();
    $('#mh_sources').html(s.sources.map((id, i) => `
      <div class="mh_src">
        <span class="mh_src_n">${i + 1}.</span>
        <select class="text_pole" data-i="${i}">${sourceOptions(id)}</select>
        <i class="fa-solid fa-arrow-up mh_icon mh_src_up${i === 0 ? ' mh_off' : ''}" data-i="${i}" title="เลื่อนขึ้น"></i>
        <i class="fa-solid fa-xmark mh_icon mh_src_del${s.sources.length < 2 ? ' mh_off' : ''}" data-i="${i}" title="ลบ"></i>
      </div>`).join(''));
}
function renderSourcesOptionsOnly() {
    // profiles may have been created since the panel was drawn
    const sel = this;
    const i = Number(sel.dataset.i);
    const val = settings().sources[i];
    if (sel.options.length !== profiles().length + 2 + (!isBuiltinSource(val) && !profiles().some(p => p.id === val) ? 1 : 0)) sel.innerHTML = sourceOptions(val);
}

function renderModulePicker() {
    const s = settings();
    $('#mh_modbox').toggle(s.style !== 'custom');
    const key = botKey();
    $('#mh_botname').text(key ? botName() : '(ยังไม่ได้เปิดแชท)');
    const r = resolveModules();
    const src = r.from === 'bot' ? 'เลือกเองสำหรับกลุ่มนี้ (เก็บในเครื่องนี้)'
        : r.from === 'tags' ? `จากแท็กของการ์ด: ${r.tags.join(', ')} — ติ๊กเพื่อเปลี่ยน แท็กบนการ์ดจะเปลี่ยนตาม`
            : `ค่าเริ่มต้น${Array.isArray(s.defaultModules) ? '' : (isGroup() ? ' (แชทกลุ่ม)' : ' (แชทเดี่ยว)')} — ${isGroup() ? 'ติ๊กเพื่อเลือกให้กลุ่มนี้' : 'ติ๊กเพื่อเลือก แล้ว Memory Hub จะแปะแท็กให้การ์ด ใช้ได้ทุกเครื่องที่เปิดการ์ดนี้'}`;
    $('#mh_modsrc').text(src);
    const on = new Set(r.ids);
    $('#mh_mods').html(moduleList().map(m => `
      <label class="mh_mod${on.has(m.id) ? ' mh_on' : ''}" title="${esc(moduleTip(m))}">
        <input type="checkbox" value="${esc(m.id)}"${on.has(m.id) ? ' checked' : ''}${key ? '' : ' disabled'}>
        <span>${esc(m.name)}${m.custom ? ' <i class="fa-solid fa-pen-nib" title="โมดูลของเรา"></i>' : ''}</span>
      </label>`).join(''));
    $('#mh_mod_reset').toggleClass('disabled', r.from === 'default');
    const w = wordBudget();
    $('#mh_words_now').text(`บอทนี้ (ก้อนละ ${settings().chunkSize} ข้อความ): ความจำ ≤ ${w.memory} คำ · เรื่องย่อ ≤ ${w.overview} คำ · response ${w.response} โทเคน · งบความจำที่ดึง ${w.recall} โทเคน`);
}

/** The line under the module chips: works on phones, where tooltips do not. */
function showModuleInfo(id) {
    const m = moduleList().find(x => x.id === id);
    const el = document.getElementById('mh_modinfo');
    if (!el) return;
    if (!m) { el.innerHTML = 'ชี้หรือแตะที่โมดูลเพื่อดูว่าเหมาะกับแนวไหน'; return; }
    el.innerHTML = `<b>${esc(m.name)}</b>${m.desc ? `<br>จำ: ${esc(m.desc)}` : ''}${m.fit ? `<br>เหมาะกับ: ${esc(m.fit)}` : ''}${m.tags?.length ? `<br><span class="mh_tp_dim">แท็กที่เปิดเอง: ${esc(m.tags.slice(0, 8).join(', '))}${m.tags.length > 8 ? ' …' : ''}</span>` : ''}`;
}

async function previewPrompt() {
    const s = settings();
    const { Popup, POPUP_TYPE } = ctx();
    const r = resolveModules();
    const names = activeModules().map(m => m.name).join(', ') || '(ไม่มี — ใช้แค่พื้นฐาน)';
    const text = fill(summaryTemplate(), s.overviewEnabled) + (s.gentle === 'always' ? `\n\n${GENTLE_RULE}` : '');
    const html = `<div class="mh_preview">
      <h3>Prompt สรุปของ ${esc(botName() || 'บอทนี้')}</h3>
      <p>${s.style === 'custom' ? 'แบบเขียนเองทั้งหมด' : `โมดูล: <b>${esc(names)}</b> (${r.from === 'bot' ? 'เลือกเอง' : r.from === 'tags' ? 'จากแท็ก' : 'ค่าเริ่มต้น'})`} · ${await countTokens(text)} โทเคน</p>
      <pre>${esc(text)}</pre></div>`;
    await new Popup(html, POPUP_TYPE.TEXT, '', { wide: true, allowVerticalScrolling: true }).show();
}

const linesOf = v => String(v ?? '').split('\n').map(x => x.replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean);

async function manageModules() {
    const s = settings();
    const { Popup, POPUP_TYPE } = ctx();
    const root = document.createElement('div');
    root.className = 'mh_modmgr';
    const draw = () => {
        const customIds = new Set(s.customModules.map(m => m.id));
        root.innerHTML = `
          <h3><i class="fa-solid fa-puzzle-piece"></i> โมดูล prompt สรุป</h3>
          <p class="mh_hint">แต่ละโมดูลเพิ่มสิ่งที่ต้องจำเข้าไปใน prompt สรุป บอทจะได้โมดูลจาก (1) ที่เลือกเองในแผงตั้งค่า (2) แท็กของบอทใน SillyTavern ที่ตรงกับ "แท็ก" ของโมดูล (3) ค่าเริ่มต้น
          เขียนสิ่งที่ต้องจำเป็นภาษาอังกฤษจะได้ผลเสถียรที่สุด แต่ภาษาไทยก็ใช้ได้</p>
          <div class="mh_btns"><div class="menu_button mh_mod_new"><i class="fa-solid fa-plus"></i> สร้างโมดูลใหม่</div></div>
          ${s.customModules.map(m => moduleEditor(m, true)).join('')}
          <h4>โมดูลในตัว</h4>
          ${BUILTIN_MODULES.filter(m => !customIds.has(m.id)).map(m => moduleEditor(m, false)).join('')}`;
    };
    draw();
    const findCustom = el => s.customModules.find(m => m.id === el.closest('.mh_modcard')?.dataset.id);
    root.addEventListener('input', e => {
        const t = e.target;
        const m = findCustom(t);
        if (!m || !t.dataset.f) return;
        const f = t.dataset.f;
        if (f === 'keep' || f === 'skip') m[f] = linesOf(t.value);
        else if (f === 'tags') m.tags = t.value.split(/[,，]/).map(x => x.trim()).filter(Boolean);
        else if (f === 'words' || f === 'overviewWords') m[f] = clampInt(t.value, 0, 1000, 0);
        else m[f] = t.value;
        saveSettings();
    });
    root.addEventListener('click', e => {
        const t = e.target;
        if (!(t instanceof Element)) return;
        if (t.closest('.mh_mod_new')) {
            s.customModules.unshift({ id: `c_${uid()}`, name: 'โมดูลใหม่', desc: '', tags: [], keep: [], skip: [], keys: '', overview: '', words: 20, overviewWords: 40 });
            saveSettings(); draw(); refreshUi();
        } else if (t.closest('.mh_mod_copy')) {
            const id = t.closest('.mh_modcard').dataset.id;
            const b = moduleList().find(m => m.id === id);
            if (b) { s.customModules.unshift({ ...structuredClone(b), custom: undefined }); saveSettings(); draw(); refreshUi(); }
        } else if (t.closest('.mh_mod_del')) {
            const id = t.closest('.mh_modcard').dataset.id;
            s.customModules = s.customModules.filter(m => m.id !== id);
            saveSettings(); draw(); refreshUi();
        }
    });
    await new Popup(root, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: 'ปิด' }).show();
    refreshUi();
}

function moduleEditor(m, editable) {
    const ro = editable ? '' : ' readonly';
    const builtinOverride = editable && !m.id.startsWith('c_');
    return `<div class="mh_modcard${editable ? ' mh_editable' : ''}" data-id="${esc(m.id)}">
      <div class="mh_card_head">
        <input class="text_pole mh_title" data-f="name" value="${esc(m.name)}"${ro}>
        ${editable
            ? `<i class="fa-solid fa-trash mh_icon mh_mod_del" title="${builtinOverride ? 'ลบฉบับที่แก้ แล้วกลับไปใช้ของในตัว' : 'ลบโมดูล'}"></i>`
            : '<div class="menu_button mh_mod_copy" title="ทำสำเนามาแก้ ฉบับของเราจะใช้แทนของในตัว">แก้ไข</div>'}
      </div>
      ${builtinOverride ? '<small class="mh_hint">ฉบับแก้ของโมดูลในตัว (ลบเพื่อกลับไปใช้ของเดิม)</small>' : ''}
      <label>จำอะไร (คำอธิบายสั้น ๆ)</label><input class="text_pole" data-f="desc" value="${esc(m.desc ?? '')}"${ro}>
      <label>เหมาะกับบอทแนวไหน</label><input class="text_pole" data-f="fit" value="${esc(m.fit ?? '')}"${ro}>
      <label>แท็กที่เปิดโมดูลนี้ (คั่นด้วย ,)</label><input class="text_pole" data-f="tags" value="${esc((m.tags ?? []).join(', '))}"${ro}>
      <label>สิ่งที่ต้องจำ (บรรทัดละข้อ)</label><textarea class="text_pole" data-f="keep" rows="3"${ro}>${esc((m.keep ?? []).join('\n'))}</textarea>
      <label>สิ่งที่ไม่ต้องจำ (บรรทัดละข้อ)</label><textarea class="text_pole" data-f="skip" rows="1"${ro}>${esc((m.skip ?? []).join('\n'))}</textarea>
      <label>คำแบบไหนควรเป็นคีย์</label><input class="text_pole" data-f="keys" value="${esc(m.keys ?? '')}"${ro}>
      <label>หัวข้อในเรื่องย่อ (เว้นว่างได้) เช่น <code>Clues: what is known and by whom</code></label><input class="text_pole" data-f="overview" value="${esc(m.overview ?? '')}"${ro}>
      <div class="mh_row"><span>คำเพิ่มต่อความจำ / เรื่องย่อ</span>
        <input type="number" class="text_pole" data-f="words" value="${Number(m.words) || 0}"${ro}>
        <input type="number" class="text_pole" data-f="overviewWords" value="${Number(m.overviewWords) || 0}"${ro}></div>
    </div>`;
}

function refreshUi() {
    const s = settings();
    const st = state();
    $('#mh_ovdepth').closest('.mh_row').toggle(s.overviewPosition === 'chat');
    $('#mh_recdepth').closest('.mh_row').toggle(s.recallPosition === 'chat');
    $('#mh_prompt_box').toggle(s.style === 'custom');
    $('#mh_mode').val(s.mode);
    $('#mh_boost').val(String(s.quotaBoost));
    $('#mh_mode_hint').text({
        auto: `สรุปเองทุก ๆ ${s.chunkSize} ข้อความ`,
        semi: `ทุก ๆ ${s.chunkSize} ข้อความจะขึ้นหน้าต่างถามก่อนสรุป`,
        manual: 'ไม่สรุปเอง กด "สรุปตอนนี้" เมื่อต้องการ (จะเตือนเมื่อค้างเยอะ)',
    }[s.mode] ?? '');
    const off = st ? offReason(st) : '';
    if (off) $('#mh_mode_hint').text(`${OFF_TH[off]}: ไม่สรุปเอง ไม่ถาม และไม่เตือน (กด "สรุปตอนนี้" เองได้)`);
    $('#mh_off_chat').prop({ checked: !!st?.off, disabled: !st });
    $('#mh_cast').prop('checked', !!s.castEnabled);
    $('#mh_nocast_bot').prop({ checked: !!st && botNoCast(), disabled: !st || !s.castEnabled });
    $('#mh_tl').prop('checked', !!s.timelineEnabled);
    $('#mh_tlevery').val(String(s.timelineEvery));
    $('#mh_tlevery_hint').text(
        s.timelineEvery <= 0
            ? 'อัตโนมัติ: AI จดเฉพาะตอนมีเหตุการณ์สำคัญ จุดเปลี่ยน หรือข้ามเวลา · เกาะรอบสรุปเดิม ไม่เรียก API เพิ่ม'
            : s.timelineEvery === 1
                ? `ทุกก้อนความจำ ≈ ทุก ${s.chunkSize} ข้อความ · เกาะรอบสรุปเดิม ไม่เรียก API เพิ่ม`
                : `ทุก ${s.timelineEvery} ก้อน ≈ ทุก ${s.timelineEvery * s.chunkSize} ข้อความ · เกาะรอบสรุปเดิม ไม่เรียก API เพิ่ม`,
    );
    $('#mh_other_chat').prop({ checked: !!st?.withOther, disabled: !st });
    $('#mh_off_bot').prop({ checked: !!st && botOff(), disabled: !st });
    $('#mh_off_botname').text(st ? `(${botName()}${currentChar() ? ' · เป็นแท็ก memhub-off บนการ์ด' : ''})` : '');
    $('#mh_chunk').siblings('span').text(s.mode === 'manual' ? 'ข้อความต่อความจำหนึ่งก้อน' : s.mode === 'semi' ? 'ถามทุก ๆ (ข้อความ)' : 'สรุปทุก ๆ (ข้อความ)');
    $('#mh_snooze').closest('.mh_row').toggle(s.mode === 'semi');
    $('#mh_bpos').closest('.mh_row').toggle(!['replace', 'replace-badge', 'none'].includes(s.badgeStyle));
    // a plain number has no background or border to colour
    $('#mh_bbg, #mh_bbd').toggle(s.badgeStyle !== 'replace');
    $('#mh_bcolor, #mh_bsize').closest('.mh_row').toggle(s.badgeStyle !== 'none');
    $('#mh_bcustom').toggle(s.badgeStyle !== 'none' && s.badgeColor === 'custom');
    renderModulePicker();
    $('#mh_arcbox').toggle(arcsOn());
    if (arcsOn()) {
        const ap = arcPlan();
        $('#mh_arcflex_range').text(`(${ap.min}–${ap.max} ก้อน)`);
        const fmt = n => n.toLocaleString();
        $('#mh_arc_now').text(`ภาค: ${s.arcFlexible ? `${ap.min}–${ap.max}` : ap.target} ก้อน · ยาว ~${fmt(ap.wordsFor(ap.target))} คำที่ ${ap.target} ก้อน${s.arcFlexible ? ` (ถึง ~${fmt(ap.wordsFor(ap.max))} คำที่ ${ap.max} ก้อน)` : ''} · งบดึงภาค ~${fmt(ap.recall)} โทเคน`);
    } else {
        $('#mh_arc_now').text('ปิดระบบภาคอยู่: ความจำไม่ถูกรวมเป็นภาค และเรื่องย่อถูกเขียนทับต่อกันไปแบบเดิม');
    }

    let status;
    if (!st) status = 'ยังไม่ได้เปิดแชท';
    else {
        const len = ctx().chat.length;
        const pending = Math.max(0, len - 1 - st.lastEnd);
        status = `ความจำ <b>${st.memories.length}</b> ก้อน${st.arcs.length ? ` · <b>${st.arcs.length}</b> ภาค` : ''} · สรุปแล้วถึงข้อความ <b>#${st.lastEnd}</b> · ยังไม่สรุป <b>${pending}</b> ข้อความ`;
        if (st.chain?.length) status += ` · ต่อมาจาก ${st.chain.length} แชทก่อนหน้า`;
        if (off) status += ` · <b>${OFF_TH[off]}</b>`;
        if (busy) status += ' · <i class="fa-solid fa-spinner mh_spin"></i> กำลังทำงาน';
        if (lastInjection) {
            const nArc = lastInjection.picked.filter(p => p.arc).length;
            const nSkip = lastInjection.arcSkipped?.length ?? 0;
            status += `<br>ครั้งล่าสุด: ส่งเรื่องย่อ ${lastInjection.overviewTokens} + ${nArc ? `ภาค ${nArc} + ` : ''}ความจำ ${lastInjection.picked.length - nArc} ก้อน ${lastInjection.recallTokens} โทเคน${nSkip ? ` · ภาคที่เกี่ยวข้องแต่ยาวเกินงบ ${nSkip} ภาค (ดูใน "ส่งล่าสุด")` : ''}`;
            if (lastInjection.trimmed) status += ` · ไม่ส่งข้อความเก่า ${lastInjection.trimmed} ข้อความ (ประหยัด ${lastInjection.trimmedTokens === null ? 'กำลังนับ…' : `~${lastInjection.trimmedTokens}`} โทเคน)`;
        }
        if (lastApi) {
            status += lastApi.ok
                ? `<br><span class="mh_ok"><i class="fa-solid fa-check"></i> สรุปล่าสุดด้วย ${esc(lastApi.label)}${lastApi.fallback ? ' (สำรอง)' : ''}</span>`
                : `<br><span class="mh_bad"><i class="fa-solid fa-xmark"></i> สรุปล่าสุดล้มเหลว: ${esc(lastApi.error)}</span>`;
        }
    }
    $('#mh_status').html(status);
    $('#mh_now, #mh_range').toggleClass('disabled', !!busy);

    const warns = [];
    const c = ctx();
    if (c.extensionPrompts?.['1_memory']?.value?.trim()) warns.push('Summarize ในตัวของ SillyTavern ยังส่งบทสรุปอยู่ ถ้าใช้ Memory Hub แทน ให้ปิดตัวนั้น (Summarize → Pause หรือปิดส่วนขยาย) ไม่งั้นจะเสียโทเคนซ้ำสองทาง');
    if (!hasSegmenter()) warns.push('เบราว์เซอร์นี้ไม่มีตัวตัดคำ (Intl.Segmenter) จะใช้วิธีสำรองซึ่งแม่นน้อยกว่า');
    const missing = s.sources.filter(id => !isBuiltinSource(id) && !profiles().some(p => p.id === id));
    if (missing.length) warns.push(`มี Connection Profile ในรายการ API ที่หาไม่เจอ ${missing.length} อัน (จะถูกข้าม)`);
    const gaps = st ? gapsOf(st) : [];
    if (gaps.length) warns.push(gapWarning(gaps));
    if (lastInjection && lastInjection.pinnedTokens > 2 * (lastInjection.recallBudget || Infinity)) warns.push(`ความจำและภาคที่ปักหมุดรวม ~${lastInjection.pinnedTokens} โทเคน เกินงบความจำที่ดึง (${lastInjection.recallBudget}) กว่า 2 เท่า ทุกก้อนที่ปักหมุดถูกส่งทุกเทิร์นแม้เกินงบ ลองเอาหมุดออกจากก้อนที่ไม่จำเป็นแล้ว (ในคลังความจำ)`);
    if (st && arcsOn() && s.mode === 'manual' && st.arcs.some(a => a.stale)) warns.push(`มี ${st.arcs.filter(a => a.stale).length} ภาคที่ต้องสร้างใหม่ (ความจำข้างในถูกลบหรือสรุปใหม่) กด "รวมเป็นภาค" ในคลังความจำ`);
    if (st && hasBacklog(s, st, c.chat.length)) warns.push(`ยังไม่สรุป ${pendingOf(st, c.chat.length)} ข้อความ (โหมด${MODE_TH[s.mode]}) ข้อความเหล่านี้ถูกส่งเต็มทุกเทิร์น กด "สรุปตอนนี้" เพื่อประหยัดโทเคนและไม่ให้ข้อความเก่าหลุดจาก context`);
    $('#mh_warn').html(warns.map(w => `<div><i class="fa-solid fa-triangle-exclamation"></i> ${esc(w)}</div>`).join(''));

    if (managerEl?.isConnected) { renderManagerHeader(); refreshRecallMarks(); }
    renderTopbar();
    applyIcon();
}

/**
 * The library stays open while the chat goes on: after a send, redraw it so the
 * "sent last" marks follow, unless the user is typing in it (the redraw would
 * drop the cursor; the marks catch up on the next send or when it is reopened).
 */
function refreshRecallMarks() {
    if (!lastInjection || marksFor === lastInjection) return;
    const list = managerEl?.querySelector('.mh_list');
    if (!list) return;
    const ae = document.activeElement;
    if (ae && managerEl.contains(ae) && ae.matches('textarea, input')) return;
    marksFor = lastInjection;
    renderManagerList();
}

// ---------------------------------------------------------------- actions

const gapWarning = gaps => `ข้อความ ${gaps.map(gapLabel).join(', ')} ไม่มีความจำ (ความจำถูกลบ) ข้อความช่วงนี้ถูกส่งแบบเต็มทุกเทิร์น ใช้ "สรุปช่วง…" เพื่อสรุปใหม่`;

/** Lets the messages of every gap go unremembered, as the user asked. */
async function skipGaps() {
    const st = state();
    const gaps = st ? gapsOf(st) : [];
    if (!gaps.length) return;
    const c = ctx();
    const ok = await c.callGenericPopup(`<h3>ไม่ต้องจำ ${esc(gaps.map(gapLabel).join(', '))}?</h3>
      <p>ข้อความช่วงนี้จะไม่ถูกส่งให้บอทอีก (เหมือนช่วงที่สรุปแล้ว) และไม่มีความจำแทน บอทจะไม่รู้ว่าช่วงนี้เกิดอะไรขึ้น</p>`,
    c.POPUP_TYPE.CONFIRM, '', { okButton: 'ไม่ต้องจำ', cancelButton: 'ยกเลิก' });
    if (!ok) return;
    const cur = state();
    cur.skips = [...(cur.skips ?? []), ...gapsOf(cur)];
    saveState();
    refreshUi();
}

/** Checks a hand-picked range against the chat and what is summarized already. */
function checkRange(from, to) {
    const st = state();
    const len = ctx().chat.length;
    if (!st) return { error: 'เปิดแชทก่อน' };
    if (!Number.isInteger(from) || !Number.isInteger(to)) return { error: 'ใส่เลขข้อความให้ครบ' };
    if (from > to) return { error: 'ข้อความแรกต้องไม่มากกว่าข้อความสุดท้าย' };
    if (to > len - 1) return { error: `แชทนี้มีถึงข้อความ #${len - 1}` };
    if (from <= st.lastEnd) {
        // a stretch whose memory was deleted can be summarized again on its own
        const gaps = gapsOf(st);
        if (gaps.some(([a, b]) => from >= a && to <= b)) return { n: to - from + 1, skip: null, fill: true, words: wordBudget({ size: to - from + 1 }).memory };
        const hint = gaps.length ? ` หรือช่วงที่ไม่มีความจำ: ${gaps.map(gapLabel).join(', ')}` : '';
        return { error: `ข้อความถึง #${st.lastEnd} สรุปไปแล้ว เริ่มได้ตั้งแต่ #${st.lastEnd + 1}${hint} (ถ้าจะสรุปก้อนเดิมใหม่ ใช้ปุ่มลูกศรวน (สรุปใหม่)ในคลังความจำ)` };
    }
    const skip = from > st.lastEnd + 1 ? [st.lastEnd + 1, from - 1] : null;
    return { n: to - from + 1, skip, words: wordBudget({ size: to - from + 1 }).memory };
}

/** Summarizes exactly chat[from..to] into one memory, for people who set the rhythm themselves. */
async function summarizeChosenRange(from, to) {
    const chk = checkRange(from, to);
    if (chk.error) return toast.warn(chk.error);
    if (busy) return toast.info('กำลังทำงานอยู่');
    busy = (async () => {
        job = { kind: 'range', label: 'สรุปช่วงที่เลือก', done: 0, total: 1, range: `#${from}–#${to}` };
        rangeSize = chk.n;
        renderTopbar();
        try {
            const mem = await summarizeRange(from, to, { updateOverview: !chk.fill });
            // messages skipped on purpose are covered too, so they stop being sent
            const st = state();
            if (st && chk.skip) st.skips = [...(st.skips ?? []), chk.skip];
            if (st && st.lastEnd < to) st.lastEnd = to;
            if (st) saveState();
            lastJob = { ok: true, text: `สรุป #${from}–#${to} เป็นความจำ 1 ก้อน`, at: Date.now() };
            toast.ok(mem ? `สร้างความจำ #${from}–#${to} แล้ว` : `ช่วง #${from}–#${to} ไม่มีข้อความให้สรุป`);
            if (mem) setTimeout(maybeArcs, 0);
        } catch (e) {
            console.error(LOG, e);
            lastJob = { ok: false, text: `สรุป #${from}–#${to} ไม่สำเร็จ: ${failText(e, `#${from}–#${to}`)}`, at: Date.now() };
            toast.err(`สรุปช่วงที่เลือกไม่สำเร็จ:\n${failText(e, `#${from}–#${to}`)}`, { timeOut: 15000 });
        } finally {
            rangeSize = null;
            busy = null;
            job = null;
            refreshUi();
        }
    })();
    return busy;
}

async function chooseRangeDialog() {
    const st = state();
    if (!st) return toast.warn('เปิดแชทก่อน');
    if (busy) return toast.info('กำลังทำงานอยู่');
    const s = settings();
    const c = ctx();
    const last = c.chat.length - 1;
    const box = document.createElement('div');
    box.className = 'mh_carry';
    box.innerHTML = `
      <h3>สรุปช่วงที่เลือก</h3>
      <p>สรุปข้อความตั้งแต่ข้อความไหนถึงข้อความไหน เป็นความจำ 1 ก้อน สรุปแล้วถึง #${st.lastEnd} · ล่าสุดคือ #${last}</p>
      <label class="mh_row"><span>ตั้งแต่ข้อความ #</span><input type="number" class="text_pole mh_rg_from" min="0" max="${last}"></label>
      <label class="mh_row"><span>ถึงข้อความ #</span><input type="number" class="text_pole mh_rg_to" min="0" max="${last}"></label>
      <div class="mh_rg_info mh_hint"></div>`;
    const fromIn = box.querySelector('.mh_rg_from');
    const toIn = box.querySelector('.mh_rg_to');
    const info = box.querySelector('.mh_rg_info');
    const gap = gapsOf(st)[0];
    fromIn.value = gap ? gap[0] : Math.min(st.lastEnd + 1, last);
    toIn.value = gap ? gap[1] : Math.min(last, st.lastEnd + s.chunkSize);
    const show = () => {
        const chk = checkRange(parseInt(fromIn.value, 10), parseInt(toIn.value, 10));
        if (chk.error) { info.innerHTML = `<span class="mh_bad">${esc(chk.error)}</span>`; return; }
        const lines = [`${chk.n} ข้อความ → ความจำ 1 ก้อน ยาวไม่เกิน ~${chk.words} คำ`];
        if (chk.skip) lines.push(`<span class="mh_bad"><i class="fa-solid fa-triangle-exclamation"></i> ข้อความ #${chk.skip[0]}–#${chk.skip[1]} จะถูกข้าม: ไม่ถูกจำ และไม่ถูกส่งให้บอทอีก</span>`);
        if (chk.n > s.chunkSize * 3) lines.push('ช่วงยาวมาก รายละเอียดเล็ก ๆ จะหายมากขึ้น ถ้าอยากละเอียดให้แบ่งเป็นหลายช่วง หรือเพิ่มตัวคูณโควต้าความจำ');
        info.innerHTML = lines.join('<br>');
    };
    fromIn.addEventListener('input', show);
    toIn.addEventListener('input', show);
    show();
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'สรุปช่วงนี้', cancelButton: 'ยกเลิก' });
    if (!ok) return;
    await summarizeChosenRange(parseInt(fromIn.value, 10), parseInt(toIn.value, 10));
}

async function summarizeNow() {
    if (!state()) return toast.warn('เปิดแชทก่อน');
    if (busy) return toast.info('กำลังทำงานอยู่');
    autoPausedUntil = 0;
    await runSummaries({ force: true });
}

async function showLastInjection() {
    const li = lastInjection;
    const { Popup, POPUP_TYPE } = ctx();
    if (!li) return toast.info('ยังไม่มีการส่งข้อความตั้งแต่เปิดแชทนี้ ลองส่งหรือ swipe หนึ่งครั้ง');
    const rows = li.picked.map(p => `<li>${p.arc ? '<i class="fa-solid fa-book"></i> ภาค: ' : ''}<b>${esc(p.title)}</b> <small>${esc(p.why.join(' · '))}</small></li>`).join('')
        + (li.arcSkipped ?? []).map(a => `<li class="mh_skip"><i class="fa-solid fa-book"></i> ภาค: <b>${esc(a.title)}</b> <small>เกี่ยวข้อง (${esc(a.why.join(' · '))}) แต่ยาว ~${a.tokens} โทเคน เกินงบดึงภาคที่เหลือ ~${a.room} จึงไม่ได้ส่ง</small></li>`).join('');
    const cs = li.cast ?? { sent: [], skipped: [], aliases: [] };
    const castRows = cs.sent.length || cs.skipped.length ? `<h4>การ์ดตัวละครที่ส่ง (${cs.sent.length})</h4><ul>
        ${cs.sent.map(x => `<li><b>${esc(x.name)}</b> <small>${x.full ? 'การ์ดเต็ม' : 'บรรทัดเดียว'} · ${esc(x.why)}</small></li>`).join('')}
        ${cs.skipped.length ? `<li class="mh_skip">เกินงบ ไม่ได้ส่ง: ${esc(cs.skipped.join(', '))} <small>(เพิ่ม "งบโทเคนการ์ดตัวละคร" ในการตั้งค่า)</small></li>` : ''}
      </ul>${cs.aliases.length ? `<small>ใช้ชื่อเรียกอื่นช่วยค้นความจำ: ${esc(cs.aliases.join(', '))}</small>` : ''}` : '';
    const html = `<div class="mh_preview">
      <h3>สิ่งที่ Memory Hub ใส่ใน prompt ล่าสุด</h3>
      <p>ไม่ส่งข้อความที่สรุปแล้ว <b>${li.trimmed}</b> ข้อความ (${li.trimmedTokens === null ? 'กำลังนับโทเคน…' : `~${li.trimmedTokens} โทเคน`}) ·
         เรื่องย่อ <b>${li.overviewTokens}</b> โทเคน · ความจำที่ดึง <b>${li.recallTokens}</b> โทเคน${li.cast?.text ? ` · การ์ดตัวละคร <b>${li.cast.tokens}</b> โทเคน` : ''}${li.timeline?.text ? ` · ไทม์ไลน์ <b>${li.timeline.tokens}</b> โทเคน` : ''}</p>
      ${rows ? `<h4>ความจำและภาคที่ถูกเลือก (เหตุผล)</h4><ul>${rows}</ul>` : ''}
      ${castRows}
      ${li.overviewText ? `<h4>เรื่องย่อ</h4><pre>${esc(li.overviewText)}</pre>` : ''}
      ${li.recallText ? `<h4>ความจำ</h4><pre>${esc(li.recallText)}</pre>` : ''}
      ${li.cast?.text ? `<h4>การ์ดตัวละคร</h4><pre>${esc(li.cast.text)}</pre>` : ''}
      ${li.timeline?.text ? `<h4>นาฬิกาเรื่อง &amp; ไทม์ไลน์</h4><pre>${esc(li.timeline.text)}</pre>` : ''}
    </div>`;
    await new Popup(html, POPUP_TYPE.TEXT, '', { wide: true, allowVerticalScrolling: true }).show();
}

// ---------------------------------------------------------------- cast registry: edits by hand

/** The chat's hand edits to the registry, created on first use. */
function castEditsOf(st) {
    st.castEdits ??= {};
    st.castEdits.edits ??= {};
    st.castEdits.merges ??= {};
    st.castEdits.notSame ??= [];
    return st.castEdits;
}
/** Newest memory: a story field edited now holds until a memory after it notes that field again. */
const castNowId = st => st.memories[st.memories.length - 1]?.id;

function castEdit(st, id, patch) {
    const ce = castEditsOf(st);
    const e = { ...(ce.edits[id] ?? {}), ...patch };
    for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
    ce.edits[id] = e;
    saveState();
}
/** A new name for a card: the old one stays as an alias, and notes under either name find it. */
function castRename(st, card, name) {
    name = String(name ?? '').trim();
    if (!name || castKey(name) === castKey(card.name)) return;
    const ce = castEditsOf(st);
    ce.merges[castKey(name)] = card.id;
    castEdit(st, card.id, { name, aka: [...new Set([...card.aka, card.name])].filter(x => castKey(x) !== castKey(name)) });
}
/** Every name of `from` points at `into` from now on; undone with castUnmerge. */
function castMerge(st, from, into) {
    if (!from || !into || from.id === into.id) return;
    const ce = castEditsOf(st);
    const keys = [...new Set([from.id, castKey(from.name), ...from.aka.map(castKey),
        ...Object.entries(ce.merges).filter(([, v]) => v === from.id).map(([k]) => k)])].filter(Boolean);
    for (const k of keys) ce.merges[k] = into.id;
    const prev = ce.edits[into.id]?.mergedFrom ?? [];
    castEdit(st, into.id, { name: into.name, mergedFrom: [...prev, { name: from.name, keys }] });
}
function castUnmerge(st, card, i) {
    const ce = castEditsOf(st);
    const m = ce.edits[card.id]?.mergedFrom?.[i];
    if (!m) return;
    for (const k of m.keys) if (ce.merges[k] === card.id) delete ce.merges[k];
    const rest = ce.edits[card.id].mergedFrom.filter((_, j) => j !== i);
    castEdit(st, card.id, { mergedFrom: rest.length ? rest : undefined });
}
const castPair = (a, b) => [a, b].sort().join('|');

/** The card is the player's character under another name: its names leave the registry, here and in every chat with this persona. */
function markPlayer(card) {
    setPlayerAka([...playerAka(), card.name, ...(card.aka ?? [])]);
    toast.ok(`${card.name} คือตัวผู้เล่น (${ctx().name1}) แล้ว ไม่อยู่ในทะเบียนและจะไม่ถูกจด (เอาออกได้ที่ด้านบนของหน้าตัวละคร)`);
}
/** A card whose name the persona description uses: likely the player's character. The one named first. */
function personaSuggestion(cards, notSame = []) {
    const desc = castKey(ctx().powerUserSettings?.persona_description ?? '');
    if (!desc) return null;
    const no = new Set(notSame);
    let best = null;
    for (const c of cards) {
        if (no.has(castPair(c.id, 'player'))) continue;
        let at = -1;
        for (const n of [c.name, ...(c.aka ?? [])]) {
            const k = castKey(n);
            if ([...k].length < 2) continue;
            const i = desc.indexOf(k);
            if (i >= 0 && (at < 0 || i < at)) at = i;
        }
        if (at >= 0 && (!best || at < best.at)) best = { kind: 'player', card: c, at };
    }
    return best;
}

/** Hand edits from another chat's registry: this chat's own edit of a card wins; memory ids are mapped to the imported copies. */
function mergeCastEdits(st, from, idMap) {
    const ce = castEditsOf(st);
    for (const [id, e] of Object.entries(from?.edits ?? {})) {
        if (ce.edits[id] || !e) continue;
        const c = structuredClone(e);
        // an edit whose memory did not come along holds until a later note
        for (const f of ['at', 'resetAt']) if (c[f]) { if (idMap.has(c[f])) c[f] = idMap.get(c[f]); else delete c[f]; }
        ce.edits[id] = c;
    }
    for (const [k, v] of Object.entries(from?.merges ?? {})) ce.merges[k] ??= v;
    ce.notSame = [...new Set([...ce.notSame, ...(from?.notSame ?? [])])];
}

// ---------------------------------------------------------------- cast registry: lorebook entries

const NEW_CHAT_BOOK = '::new-chat-book';
const CHAT_BOOK = ':chat';
const BOOK_KIND_TH = {
    char: ['ของการ์ด', 'ทุกแชทของบอทนี้ใช้เล่มนี้ร่วมกัน เริ่มรูทใหม่ก็ยังเห็น NPC เหล่านี้'],
    extra: ['เสริมของการ์ด', 'ทุกแชทของบอทนี้ใช้เล่มนี้ร่วมกัน เริ่มรูทใหม่ก็ยังเห็น NPC เหล่านี้'],
    chat: ['ของแชทนี้', 'ใช้ได้เฉพาะแชทนี้ ถ้าเริ่มรูทใหม่ด้วยแชทใหม่ แชทนั้นจะไม่มีเล่มนี้'],
    global: ['เปิดทั้งเครื่อง', 'ทุกแชทของทุกบอทเห็นเล่มนี้'],
    off: ['ไม่ได้เปิดกับแชทนี้', 'เล่มนี้ไม่ได้เปิดกับแชทนี้ บอทจะไม่เห็นเอนทรีจนกว่าจะเปิดเล่มนี้ (ผูกกับการ์ด กับแชท หรือเปิดทั้งเครื่อง)'],
    new: ['สร้างใหม่', 'สร้าง lorebook ว่างแล้วผูกกับแชทนี้ (เหมือนปุ่ม lorebook ของแชทในเมนูแชท) ใช้ได้เฉพาะแชทนี้'],
};

/**
 * Every lorebook there is, each with how it reaches this chat: the card's own,
 * the card's additional ones, the chat's own, the global ones, then the rest.
 * Without a chat lorebook, making one is offered too. `first` is the one this
 * bot last wrote to, else the card's own, else the chat's.
 */
async function loreBookChoices() {
    const c = ctx();
    const wi = await worldInfoModule();
    const kind = new Map();
    const put = (n, k) => { if (typeof n === 'string' && n.trim() && !kind.has(n)) kind.set(n, k); };
    for (const ch of chatCharacters()) put(ch.data?.extensions?.world, 'char');
    for (const ch of chatCharacters()) {
        const file = String(ch.avatar ?? '').replace(/\.[^.]+$/, '');
        for (const b of wi?.world_info?.charLore?.find(x => x.name === file)?.extraBooks ?? []) put(b, 'extra');
    }
    const chatBook = c.chatMetadata?.world_info;
    put(chatBook, 'chat');
    for (const b of wi?.selected_world_info ?? []) put(b, 'global');
    const rest = (Array.isArray(wi?.world_names) ? wi.world_names : []).filter(b => !kind.has(b)).sort((a, b) => a.localeCompare(b));
    for (const b of rest) put(b, 'off');
    const list = [...kind].map(([name, k]) => ({ name, kind: k }));
    if (!chatBook && c.chatId) list.push({ name: NEW_CHAT_BOOK, kind: 'new' });
    const has = n => list.some(x => x.name === n);
    const last = settings().castLoreBooks?.[botKey()];
    const first = (last === CHAT_BOOK ? (chatBook || (has(NEW_CHAT_BOOK) ? NEW_CHAT_BOOK : '')) : has(last) ? last : '')
        || list.find(x => x.kind === 'char')?.name || chatBook || list[0]?.name || '';
    return { list, first };
}

function bookPickerHtml({ list, first }) {
    const label = x => x.kind === 'new' ? '+ สร้าง lorebook ของแชทนี้' : `${x.name} (${BOOK_KIND_TH[x.kind][0]})`;
    const kindOf = n => list.find(x => x.name === n)?.kind ?? 'off';
    return `<label>lorebook <select class="text_pole mh_lore_book">${list.map(x => `<option value="${esc(x.name)}"${x.name === first ? ' selected' : ''}>${esc(label(x))}</option>`).join('')}</select></label>
      <small class="mh_lore_book_hint">${esc(BOOK_KIND_TH[kindOf(first)][1])}</small>`;
}
function wireBookPicker(box, { list }) {
    const sel = box.querySelector('.mh_lore_book');
    const hint = box.querySelector('.mh_lore_book_hint');
    sel?.addEventListener('change', () => { hint.textContent = BOOK_KIND_TH[list.find(x => x.name === sel.value)?.kind ?? 'off'][1]; });
}

/** Makes an empty lorebook and binds it to this chat, as SillyTavern's chat lorebook button does. */
async function createChatBook() {
    const c = ctx();
    const wi = await worldInfoModule();
    const taken = new Set(Array.isArray(wi?.world_names) ? wi.world_names : []);
    const base = `Chat Book ${c.chatId ?? Date.now()}`.replace(/[^a-z0-9]/gi, '_').replace(/_{2,}/g, '_').substring(0, 60);
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}_${i}`;
    if (typeof wi?.createNewWorldInfo === 'function') await wi.createNewWorldInfo(name, { interactive: false });
    else {
        const save = c.saveWorldInfo ?? wi?.saveWorldInfo;
        if (typeof save !== 'function') throw new Error('SillyTavern เวอร์ชันนี้สร้าง lorebook จากส่วนขยายไม่ได้');
        await save(name, { entries: {} }, true);
        await wi?.updateWorldInfoList?.();
    }
    c.chatMetadata.world_info = name;
    await (c.saveMetadata?.() ?? saveState());
    try { globalThis.$?.('.chat_lorebook_button').addClass('world_set'); } catch { /* only the button's look */ }
    lore.dirty = true;
    return name;
}

/** The lorebook picked in a dialog (made first if it is a new chat lorebook); remembered for this bot. */
async function pickedBook(box, { list }) {
    let book = box.querySelector('.mh_lore_book')?.value ?? '';
    const kind = list.find(x => x.name === book)?.kind;
    if (book === NEW_CHAT_BOOK) {
        book = await createChatBook();
        toast.ok(`สร้าง lorebook "${book}" และผูกกับแชทนี้แล้ว`);
    }
    const key = botKey();
    if (key && book) {
        const s = settings();
        s.castLoreBooks ??= {};
        s.castLoreBooks[key] = kind === 'chat' || kind === 'new' ? CHAT_BOOK : book;
        ctx().saveSettingsDebounced();
    }
    return book;
}

/** A blank entry with SillyTavern's usual defaults, for when its own maker cannot be loaded. */
function blankLoreEntry(data) {
    const uid = Math.max(-1, ...Object.keys(data.entries ?? {}).map(Number).filter(Number.isFinite)) + 1;
    const e = {
        uid, key: [], keysecondary: [], comment: '', content: '', constant: false, vectorized: false, selective: true, selectiveLogic: 0,
        addMemo: true, order: 100, position: 0, disable: false, excludeRecursion: false, preventRecursion: false, delayUntilRecursion: false,
        probability: 100, useProbability: true, depth: 4, group: '', groupOverride: false, groupWeight: 100, scanDepth: null,
        caseSensitive: null, matchWholeWords: null, useGroupScoring: null, automationId: '', role: null, sticky: 0, cooldown: 0, delay: 0, displayIndex: uid,
    };
    data.entries ??= {};
    data.entries[uid] = e;
    return e;
}

/**
 * Writes the entries into `book`: an entry that already names the character is
 * updated, otherwise a new one is made. @param {Array<{name:string, keys:string[], content:string}>} items
 * @returns {Promise<{made:number, updated:number}>}
 */
async function saveToLorebook(book, items) {
    const c = ctx();
    const wi = await worldInfoModule();
    const data = await c.loadWorldInfo(book);
    if (!data) throw new Error(`เปิด lorebook "${book}" ไม่ได้`);
    data.entries ??= {};
    let made = 0, updated = 0;
    for (const it of items) {
        const k = castKey(it.name);
        let e = Object.values(data.entries).find(x => castKey(x?.comment) === k || (Array.isArray(x?.key) && x.key.some(y => castKey(y) === k)));
        if (e) updated++;
        else {
            e = typeof wi?.createWorldInfoEntry === 'function' ? wi.createWorldInfoEntry(book, data) : null;
            if (!e) e = blankLoreEntry(data);
            made++;
        }
        Object.assign(e, { comment: it.name, key: it.keys, content: it.content, disable: false });
    }
    const save = c.saveWorldInfo ?? wi?.saveWorldInfo;
    if (typeof save !== 'function') throw new Error('SillyTavern เวอร์ชันนี้ไม่มีคำสั่งบันทึก lorebook');
    await save(book, data, true);
    try { (c.reloadWorldInfoEditor ?? wi?.reloadEditor)?.(book); } catch { /* the editor refreshes itself when opened */ }
    lore.dirty = true;
    return { made, updated };
}

/** One card to the lorebook, with its keys and text shown for editing first. */
async function castToLoreDialog(card) {
    const c = ctx();
    const books = await loreBookChoices();
    if (!books.list.length) return toast.warn('ยังไม่มี lorebook ให้บันทึก สร้าง lorebook ใน World Info ก่อน');
    const entry = castLoreEntry(card);
    const box = document.createElement('div');
    box.className = 'mh_carry';
    box.innerHTML = `<h3>ส่ง ${esc(card.name)} ไป lorebook</h3>
      <p>คีย์มีสถานที่และบทบาท เอนทรีจึงถูกส่งเมื่อเรื่องไปถึงที่นั้นแม้ยังไม่มีใครเรียกชื่อ เนื้อหาไม่มีสถานะของรูทนี้ (ตอนนี้ ความสัมพันธ์) เก็บใน lorebook ของการ์ดเพื่อใช้ข้ามรูท หรือของแชทนี้ถ้าอยากเก็บไว้แค่รูทนี้</p>
      ${bookPickerHtml(books)}
      <label>คีย์ (คั่นด้วย ,) <input class="text_pole mh_lore_keys" value="${esc(entry.keys.join(', '))}"></label>
      <label>เนื้อหา <textarea class="text_pole mh_lore_content" rows="6">${esc(entry.content)}</textarea></label>
      <small>ถ้า lorebook เล่มนี้มีเอนทรีชื่อนี้อยู่แล้ว จะอัปเดตเอนทรีเดิมแทนการสร้างใหม่</small>`;
    wireBookPicker(box, books);
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'บันทึกลง lorebook', cancelButton: 'ยกเลิก' });
    if (!ok) return false;
    const keys = box.querySelector('.mh_lore_keys').value.split(/[,，\n]/).map(x => x.trim()).filter(Boolean);
    try {
        const book = await pickedBook(box, books);
        const r = await saveToLorebook(book, [{ name: card.name, keys: keys.length ? keys : [card.name], content: box.querySelector('.mh_lore_content').value }]);
        toast.ok(`${r.updated ? 'อัปเดต' : 'เพิ่ม'} ${card.name} ใน lorebook "${book}" แล้ว`);
        return true;
    } catch (e) { toast.err(`บันทึกลง lorebook ไม่ได้: ${errText(e)}`); return false; }
}

/** Several characters the story invented, to one lorebook at once. */
async function castManyToLoreDialog(cards, nowIdx) {
    const c = ctx();
    const pick = cards.filter(x => !x.lore && !x.hidden && x.origin === 'new' && (x.role || x.look || x.voice));
    if (!pick.length) return toast.info('ไม่มีตัวละครที่สร้างในเรื่องนี้ที่ยังไม่อยู่ใน lorebook');
    const books = await loreBookChoices();
    if (!books.list.length) return toast.warn('ยังไม่มี lorebook ให้บันทึก สร้าง lorebook ใน World Info ก่อน');
    const box = document.createElement('div');
    box.className = 'mh_carry';
    box.innerHTML = `<h3>ส่ง NPC ที่สร้างในเรื่องนี้ไป lorebook</h3>
      <p>แต่ละตัวได้เอนทรีที่คีย์มีชื่อ ชื่อเรียกอื่น สถานที่ และบทบาท เนื้อหามีแค่บทบาท สถานที่ หน้าตา และวิธีพูด (ไม่มีสถานะของรูทนี้) ตัวสำคัญถูกเลือกไว้ให้แล้ว</p>
      ${bookPickerHtml(books)}
      <div class="mh_lore_pick">${pick.map((x, i) => `<label class="checkbox_label"><input type="checkbox" data-i="${i}"${castStatus(x, nowIdx, settings().castArchive).major ? ' checked' : ''}> <b>${esc(x.name)}</b> <small>${esc([x.role, x.place].filter(Boolean).join(' · '))}</small></label>`).join('')}</div>`;
    wireBookPicker(box, books);
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'บันทึกลง lorebook', cancelButton: 'ยกเลิก', allowVerticalScrolling: true });
    if (!ok) return false;
    const chosen = [...box.querySelectorAll('.mh_lore_pick input:checked')].map(el => pick[Number(el.dataset.i)]).filter(Boolean);
    if (!chosen.length) return false;
    try {
        const book = await pickedBook(box, books);
        const r = await saveToLorebook(book, chosen.map(x => { const e = castLoreEntry(x); return { name: x.name, keys: e.keys, content: e.content }; }));
        toast.ok(`lorebook "${book}": เพิ่ม ${r.made} ตัว${r.updated ? ` อัปเดต ${r.updated} ตัว` : ''}`);
        return true;
    } catch (e) { toast.err(`บันทึกลง lorebook ไม่ได้: ${errText(e)}`); return false; }
}

/** Which card should `card` be merged into? */
async function askMergeInto(card, cards) {
    const c = ctx();
    const others = cards.filter(x => x.id !== card.id).sort((a, b) => a.name.localeCompare(b.name, 'th'));
    if (!others.length) return null;
    const box = document.createElement('div');
    box.className = 'mh_carry';
    box.innerHTML = `<h3>รวม ${esc(card.name)} กับ…</h3>
      <p>ทุกชื่อของ ${esc(card.name)} จะชี้ไปที่ตัวที่เลือก และกลายเป็นชื่อเรียกอื่นของตัวนั้น แยกคืนได้ทีหลัง</p>
      <select class="text_pole mh_merge_to">${others.map(x => `<option value="${esc(x.id)}">${esc(x.name)}${x.role ? ` — ${esc(x.role)}` : ''}</option>`).join('')}</select>`;
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'รวม', cancelButton: 'ยกเลิก' });
    return ok ? others.find(x => x.id === box.querySelector('.mh_merge_to').value) ?? null : null;
}

// ---------------------------------------------------------------- cast registry view

const CAST_PAGE = 60;
const CAST_FIELDS_TH = [['role', 'บทบาท'], ['look', 'หน้าตา'], ['voice', 'วิธีพูด'], ['place', 'อยู่ที่'], ['now', 'ตอนนี้'], ['ties', 'ความสัมพันธ์']];
const LORE_TH = {
    stale: ['lorebook อัปเดตแล้ว', 'เอนทรีของตัวนี้ใน lorebook ถูกแก้หลังจากที่จดไว้ ตอนส่งให้บอทจะบอกว่าถ้าขัดกันให้เชื่อ lorebook และการสรุปครั้งถัดไปที่ตัวนี้ออกฉากจะจดใหม่โดยนับจาก lorebook ฉบับใหม่ หรือกด "เริ่มนับใหม่จาก lorebook"'],
    moved: ['ย้ายไป lorebook แล้ว', 'ตัวละครที่เรื่องนี้สร้างขึ้น และตอนนี้มีเอนทรีใน lorebook แล้ว จึงไม่ส่งหน้าตาและวิธีพูดซ้ำ ส่งแค่สิ่งที่เปลี่ยนในเรื่อง'],
    lost: ['เอนทรี lorebook หายไป', 'เคยมีเอนทรีใน lorebook แต่ตอนนี้ถูกลบ ปิด หรือ lorebook ไม่ได้เปิดกับแชทนี้ จึงส่งการ์ดเต็มจากที่ทะเบียนจดไว้แทน'],
};
const CAST_FILTERS = [
    ['', 'ทั้งหมด (ไม่รวมที่เก็บเข้ากรุและที่ซ่อน)'], ['sent', 'ส่งในเทิร์นล่าสุด'], ['pinned', 'ปักหมุด'], ['major', 'ตัวสำคัญ'], ['minor', 'ตัวประกอบ'],
    ['new', 'สร้างในเรื่องนี้'], ['lore', 'มีใน lorebook'], ['stale', 'lorebook อัปเดตแล้ว'], ['archived', 'เก็บเข้ากรุ'], ['gone', 'เสียชีวิต / ออกจากเรื่อง'], ['hidden', 'ซ่อนไว้'],
];

function castEditForm(c) {
    const row = (f, th, v) => `<label class="mh_cast_edit_row"><span>${th}</span><input class="text_pole" data-f="${f}" value="${esc(v ?? '')}"></label>`;
    return `<div class="mh_cast_edit">
      ${row('name', 'ชื่อ', c.name)}
      ${row('aka', 'ชื่อเรียกอื่น (คั่นด้วย ,)', c.aka.join(', '))}
      ${CAST_FIELDS_TH.map(([f, th]) => row(f, th, c[f])).join('')}
      <label class="mh_cast_edit_row"><span>สถานะ</span><select class="text_pole" data-f="gone">
        <option value=""${!c.gone ? ' selected' : ''}>ยังอยู่ในเรื่อง</option><option value="dead"${c.gone === 'dead' ? ' selected' : ''}>เสียชีวิตแล้ว</option><option value="left"${c.gone === 'left' ? ' selected' : ''}>ออกจากเรื่องแล้ว</option></select></label>
      <label class="mh_cast_edit_row"><span>ระดับ</span><select class="text_pole" data-f="tier">
        <option value=""${!c.tier ? ' selected' : ''}>ตามที่ AI จด</option><option value="major"${c.tier === 'major' ? ' selected' : ''}>ตัวสำคัญ</option><option value="minor"${c.tier === 'minor' ? ' selected' : ''}>ตัวประกอบ</option></select></label>
      <small class="mh_cast_aka">ค่าที่แก้ใช้จนกว่าความจำก้อนหลังจากนี้จะจดช่องนั้นใหม่ (เรื่องเดินต่อ)</small>
      <div class="mh_btns"><div class="menu_button mh_cast_save"><i class="fa-solid fa-check"></i> บันทึก</div><div class="menu_button mh_cast_cancel">ยกเลิก</div></div>
    </div>`;
}

function castCardHtml(c, { sent, byMem, status, open }) {
    const where = id => { const m = byMem.get(id); return !m ? '' : m.end >= 0 ? `#${m.start}–#${m.end}` : m.title; };
    const badge = (text, title = '', warn = false) => `<span class="mh_trunc${warn ? '' : ' mh_soft'}"${title ? ` title="${esc(title)}"` : ''}>${esc(text)}</span>`;
    const badges = [
        c.pinned ? badge('ปักหมุด', 'ส่งการ์ดเต็มทุกเทิร์น') : '',
        c.hidden ? badge('ซ่อนไว้', 'ไม่ส่งให้บอท') : '',
        c.lore ? badge('lorebook', `${c.lore.book}${c.lore.title ? ` · ${c.lore.title}` : ''}`) : c.origin === 'new' ? badge('สร้างในเรื่องนี้') : c.origin === 'canon' ? badge('ตามต้นฉบับ') : '',
        c.loreState && LORE_TH[c.loreState] ? badge(LORE_TH[c.loreState][0], LORE_TH[c.loreState][1], c.loreState === 'stale') : '',
        badge(status.major ? 'ตัวสำคัญ' : 'ตัวประกอบ', status.major ? '' : 'ส่งเมื่อถูกพูดถึงเท่านั้น'),
        status.archived ? badge('เก็บเข้ากรุ', `ไม่ได้ออกฉากมา ${settings().castArchive} ก้อนขึ้นไป ยังถูกส่งเมื่อมีคนพูดถึง`) : '',
        c.gone === 'dead' ? badge('เสียชีวิตแล้ว') : c.gone === 'left' ? badge('ออกจากเรื่องแล้ว') : '',
    ].filter(Boolean).join(' ');
    const merged = (c.mergedFrom ?? []).map((m, i) => `<span class="mh_cast_merged">${esc(m.name)} <a href="#" class="mh_cast_unmerge" data-i="${i}" title="แยกกลับเป็นอีกตัว">แยก</a></span>`).join(' ');
    // a lorebook character's role/look/voice are not sent (the lorebook says who they are)
    const rows = CAST_FIELDS_TH.filter(([f]) => c[f]).map(([f, th]) => `<div class="mh_cast_row${c.lore && ['role', 'look', 'voice'].includes(f) ? ' mh_cast_aka' : ''}"><span class="mh_cast_label">${th}</span> ${esc(c[f])}</div>`).join('');
    const seen = c.seen > 1 ? `ออกฉาก ${c.seen} ก้อน · ครั้งแรก ${esc(where(c.first))} · ล่าสุด ${esc(where(c.last))}` : `ออกฉากที่ ${esc(where(c.first))}`;
    const icon = (cls, fa, title, on = false) => `<i class="fa-solid ${fa} mh_icon ${cls}${on ? ' mh_on' : ''}" title="${esc(title)}" tabindex="0" role="button"></i>`;
    return `<div class="mh_card mh_cast${sent ? ' mh_recalled' : ''}${c.pinned ? ' mh_pinned' : ''}" data-cast="${esc(c.id)}">
      <div class="mh_card_head"><span class="mh_cast_name">${esc(c.name)}</span> ${badges}</div>
      <div class="mh_cast_actions">
        ${icon('mh_cast_edit_btn', 'fa-pen', 'แก้การ์ด')}
        ${icon('mh_cast_pin', 'fa-thumbtack', c.pinned ? 'เลิกปักหมุด' : 'ปักหมุด: ส่งการ์ดเต็มทุกเทิร์น', c.pinned)}
        ${icon('mh_cast_hide', c.hidden ? 'fa-eye' : 'fa-eye-slash', c.hidden ? 'เลิกซ่อน' : 'ซ่อน: ไม่ส่งให้บอท', c.hidden)}
        ${icon('mh_cast_merge', 'fa-object-group', 'รวมกับตัวอื่น (เป็นคนเดียวกัน)')}
        ${c.lore ? '' : icon('mh_cast_tolore', 'fa-book', 'ส่งไป lorebook (ใช้ข้ามรูทได้)')}
        ${icon('mh_cast_mems', 'fa-list', 'ดูความจำที่ตัวนี้อยู่', open.mems)}
        ${icon('mh_cast_player', 'fa-user', 'นี่คือตัวผู้เล่น ({{user}}): เอาออกจากทะเบียน')}
      </div>
      ${c.aka.length ? `<div class="mh_cast_aka">ชื่อเรียกอื่น: ${esc(c.aka.join(', '))}</div>` : ''}
      ${merged ? `<div class="mh_cast_aka">รวมมาจาก: ${merged}</div>` : ''}
      ${open.edit ? castEditForm(c) : rows || `<div class="mh_cast_row mh_cast_aka">${c.lore ? 'เรื่องยังไม่เปลี่ยนอะไรจาก lorebook' : 'ยังไม่มีรายละเอียด'}</div>`}
      <div class="mh_arc_meta">${seen}</div>
      ${open.mems ? `<ul class="mh_cast_memlist">${c.memIds.map(id => byMem.get(id)).filter(Boolean).map(m => `<li><b>${esc(m.title)}</b> <small>${esc(where(m.id))}</small></li>`).join('')}</ul>` : ''}
      ${c.loreState === 'stale' ? '<div class="mh_btns"><div class="menu_button mh_cast_reset" title="ไม่นับสิ่งที่จดไว้ก่อนหน้า เริ่มจาก lorebook ฉบับใหม่ (ไม่เสีย API)"><i class="fa-solid fa-rotate-left"></i> เริ่มนับใหม่จาก lorebook</div></div>' : ''}
      ${sent ? `<small class="mh_tag">ถูกส่งในเทิร์นล่าสุด (${sent.full ? 'การ์ดเต็ม' : 'บรรทัดเดียว'} · ${esc(sent.why)})</small>` : ''}
    </div>`;
}

function castSuggestHtml(list) {
    if (!list.length) return '';
    const rows = list.map((x, i) => x.kind === 'player'
        ? `<li data-i="${i}"><b>${esc(x.card.name)}</b> อาจเป็นตัวผู้เล่น <small>(ชื่ออยู่ในคำอธิบาย persona "${esc(ctx().name1)}")</small>
           <span class="mh_btns"><span class="menu_button mh_sug_player">ใช่ ตัวผู้เล่น</span><span class="menu_button mh_sug_no">ไม่ใช่</span></span></li>`
        : x.kind === 'similar'
        ? `<li data-i="${i}"><b>${esc(x.a.name)}</b> กับ <b>${esc(x.b.name)}</b> อาจเป็นตัวเดียวกัน <small>(ชื่อคล้ายกัน และ${placeMatch(x.a.place, x.b.place) ? 'อยู่ที่เดียวกัน' : 'บทบาทคล้ายกัน'})</small>
           <span class="mh_btns"><span class="menu_button mh_sug_into" data-to="a">รวมเป็น ${esc(x.a.name)}</span><span class="menu_button mh_sug_into" data-to="b">รวมเป็น ${esc(x.b.name)}</span><span class="menu_button mh_sug_no">คนละคน</span></span></li>`
        : `<li data-i="${i}"><b>${esc(x.card.name)}</b> อาจรับบทเดียวกับ <b>${esc(x.entry.title || x.entry.names?.[0] || '')}</b> ใน lorebook "${esc(x.entry.book)}" <small>(บทบาทและสถานที่ตรงกัน)</small>
           <span class="mh_btns"><span class="menu_button mh_sug_lore">รวมเป็น ${esc(x.entry.title || x.entry.names?.[0] || '')}</span><span class="menu_button mh_sug_no">คนละคน</span></span></li>`).join('');
    return `<div class="mh_cast_suggest"><b>อาจเป็นตัวเดียวกัน</b><ul>${rows}</ul></div>`;
}

/** The registry: who is who, how they are now, how they stand with the lorebook; edit, merge, pin, send to a lorebook. */
async function openCast() {
    const st0 = state();
    if (!st0) return toast.warn('เปิดแชทก่อน');
    const { Popup, POPUP_TYPE } = ctx();
    await refreshLore(true);
    const root = document.createElement('div');
    root.className = 'mh_manager mh_castmgr';
    root.innerHTML = `
      <h3><i class="fa-solid fa-users"></i> ตัวละครในแชทนี้</h3>
      <div class="mh_mgr_status"></div>
      <div class="mh_btns"><div class="menu_button mh_cast_backfill mh_hidden" title="ให้ AI อ่านความจำที่สรุปก่อนมีทะเบียน แล้วจดว่าใครเป็นใคร (เรียก API ทีละ ${CAST_BATCH} ก้อน)"><i class="fa-solid fa-user-plus"></i> <span>สร้างจากความจำเดิม</span></div><div class="menu_button mh_cast_tolore_all" title="สร้างเอนทรี lorebook ให้ NPC ที่เรื่องนี้สร้างขึ้น เพื่อใช้ในรูทถัดไป"><i class="fa-solid fa-book"></i> ส่ง NPC ไป lorebook</div></div>
      <div class="mh_suggest_box"></div>
      <div class="mh_list_head"><input class="text_pole mh_search" placeholder="ค้นหาชื่อ ชื่อเรียกอื่น บทบาท…"></div>
      <select class="text_pole mh_cast_filter">${CAST_FILTERS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>
      <div class="mh_list"></div>`;
    const sent = new Map((lastInjection?.cast?.sent ?? []).map(x => [x.id, x]));
    let shown = CAST_PAGE;
    let filter = '';
    let kind = '';
    const editing = new Set();
    const memsOpen = new Set();
    let suggestions = [];
    const list = root.querySelector('.mh_list');
    const head = root.querySelector('.mh_mgr_status');
    const cur = () => state();
    const cardsNow = () => castRegistry(cur())?.cards ?? [];
    const cardOf = el => cardsNow().find(c => c.id === el.closest('.mh_cast')?.dataset.cast);
    const draw = () => {
        const st = cur();
        if (!st) return;
        const reg = castRegistry(st);
        const cards = reg?.cards ?? [];
        const byMem = new Map(st.memories.map(m => [m.id, m]));
        const nowIdx = st.memories.length - 1;
        const stat = new Map(cards.map(c => [c.id, castStatus(c, nowIdx, settings().castArchive)]));
        const noted = st.memories.filter(m => Array.isArray(m.cast)).length;
        const older = castPending(st).length;
        const archived = cards.filter(c => stat.get(c.id).archived).length;
        const stale = cards.filter(c => c.loreState === 'stale').length;
        const off = !castOn()
            ? `<div class="mh_bad">ทะเบียนตัวละครปิดอยู่${botNoCast() ? ' สำหรับบอทนี้' : ''} (เปิดได้ที่ Extensions → Memory Hub → ทะเบียนตัวละคร)</div>`
            : !castInPrompt() ? '<div class="mh_bad">ใช้ prompt ที่เขียนเองทั้งหมด จึงไม่มีการจดตัวละครเพิ่ม (ใช้แบบโมดูลเพื่อให้จด)</div>' : '';
        const shared = [...(reg?.ambiguous ?? [])].slice(0, 12);
        const bf = root.querySelector('.mh_cast_backfill');
        bf.classList.toggle('mh_hidden', !older || !castOn() || !castInPrompt());
        bf.querySelector('span').textContent = `สร้างจากความจำเดิม (${older} ก้อน · ~${Math.ceil(older / CAST_BATCH)} ครั้ง)`;
        head.innerHTML = `${cards.length} ตัว${archived ? ` (เก็บเข้ากรุ ${archived})` : ''} · จากความจำ ${noted} ก้อน${older ? ` · ความจำ ${older} ก้อนที่สรุปก่อนมีทะเบียนยังไม่มีข้อมูลตัวละคร` : ''}`
            + (stale ? `<div class="mh_bad">lorebook ถูกแก้หลังจากที่จดไว้ ${stale} ตัว</div>` : '')
            + (lore.chatId === ctx().chatId && lore.books.length ? `<div>เทียบกับ lorebook: ${esc(lore.books.join(', '))}</div>` : '')
            + (shared.length ? `<div class="mh_cast_aka">ชื่อเรียกที่หลายตัวใช้ร่วมกัน จึงไม่ใช้จับชื่อ: ${esc(shared.join(', '))}</div>` : '')
            + (playerAka().length ? `<div class="mh_cast_aka">ตัวผู้เล่น (${esc(ctx().name1)}) ในเรื่องถูกเรียกว่า: ${playerAka().map(n => `<span class="mh_cast_merged">${esc(n)} <a href="#" class="mh_player_del" data-n="${esc(n)}" title="ไม่ใช่ตัวผู้เล่น: กลับเข้าทะเบียน">เอาออก</a></span>`).join(' ')}</div>` : '') + off;
        suggestions = castSuggestions(reg, { lore: loreNow(), notSame: castEditsOf(st).notSame });
        const me = personaSuggestion(cards, castEditsOf(st).notSame);
        if (me) suggestions.unshift(me);
        root.querySelector('.mh_suggest_box').innerHTML = castSuggestHtml(suggestions);
        const f = castKey(filter);
        const is = {
            '': c => !stat.get(c.id).archived && !c.hidden, sent: c => sent.has(c.id), pinned: c => !!c.pinned, major: c => stat.get(c.id).major, minor: c => !stat.get(c.id).major,
            new: c => c.origin === 'new' && !c.lore, lore: c => !!c.lore, stale: c => c.loreState === 'stale', archived: c => stat.get(c.id).archived, gone: c => !!c.gone, hidden: c => !!c.hidden,
        }[kind] ?? (() => true);
        const match = c => is(c) && (!f || [c.name, ...c.aka, c.role, c.now, c.place].some(x => castKey(x).includes(f)));
        // pinned, then sent last turn, then the most recently seen
        const rows = cards.filter(match).sort((a, b) => (!!b.pinned - !!a.pinned) || (sent.has(b.id) - sent.has(a.id)) || (b.lastIdx - a.lastIdx));
        list.innerHTML = rows.slice(0, shown).map(c => castCardHtml(c, { sent: sent.get(c.id), byMem, status: stat.get(c.id), open: { edit: editing.has(c.id), mems: memsOpen.has(c.id) } })).join('')
            + (rows.length > shown ? `<div class="menu_button mh_more">แสดงเพิ่มอีก ${Math.min(CAST_PAGE, rows.length - shown)} (เหลือ ${rows.length - shown})</div>` : '')
            || `<div class="mh_empty">${f || kind ? 'ไม่พบ' : 'ยังไม่มีตัวละครในทะเบียน ทะเบียนจะเติมเองทุกครั้งที่สรุปความจำก้อนใหม่'}</div>`;
    };
    draw();
    root.querySelector('.mh_search').addEventListener('input', e => { filter = e.target.value; shown = CAST_PAGE; draw(); });
    root.querySelector('.mh_cast_filter').addEventListener('change', e => { kind = e.target.value; shown = CAST_PAGE; draw(); });
    root.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof Element && e.target.matches('.mh_cast_actions .mh_icon')) { e.preventDefault(); e.target.click(); } });
    root.addEventListener('click', async e => {
        const t = e.target;
        if (!(t instanceof Element)) return;
        const st = cur();
        if (!st) return;
        if (t.closest('.mh_more')) { shown += CAST_PAGE; draw(); return; }
        if (t.closest('.mh_cast_backfill')) {
            if (busy) { toast.info('กำลังทำงานอยู่ จะสร้างทะเบียนต่อเมื่อเสร็จ'); }
            const btn = t.closest('.mh_cast_backfill');
            btn.classList.add('disabled');
            try { await runCastBackfill({}); } finally { btn.classList.remove('disabled'); }
            await refreshLore(true);
            draw();
            return;
        }
        if (t.closest('.mh_cast_tolore_all')) { if (await castManyToLoreDialog(cardsNow(), st.memories.length - 1)) { await refreshLore(true); draw(); } return; }
        if (t.closest('.mh_player_del')) {
            e.preventDefault();
            const n = t.closest('.mh_player_del').dataset.n;
            setPlayerAka(playerAka().filter(x => x !== n));
            toast.info(`${n} กลับเข้าทะเบียนแล้ว`);
            draw();
            return;
        }
        const sug = t.closest('.mh_cast_suggest li');
        if (sug) {
            const x = suggestions[Number(sug.dataset.i)];
            if (!x) return;
            const ce = castEditsOf(st);
            if (t.closest('.mh_sug_no')) { ce.notSame.push(x.kind === 'similar' ? castPair(x.a.id, x.b.id) : x.kind === 'player' ? castPair(x.card.id, 'player') : castPair(x.card.id, `lore:${x.entry.id}`)); saveState(); }
            else if (t.closest('.mh_sug_player')) markPlayer(x.card);
            else if (t.closest('.mh_sug_into')) { const into = t.closest('.mh_sug_into').dataset.to === 'a' ? x.a : x.b; castMerge(st, into === x.a ? x.b : x.a, into); toast.ok(`รวมเป็น ${into.name} แล้ว`); }
            else if (t.closest('.mh_sug_lore')) {
                // the card takes the lorebook character's name and is linked to its entry from now on
                const name = x.entry.title && x.entry.title.length <= 40 ? x.entry.title : x.entry.names?.[0];
                if (!name) return;
                castRename(st, x.card, name);
                castEdit(st, x.card.id, { lh: x.entry.hash });
                toast.ok(`${x.card.name} เป็น ${name} แล้ว (${x.card.name} เป็นชื่อเรียกอื่น)`);
            } else return;
            draw();
            return;
        }
        const card = cardOf(t);
        if (!card) return;
        if (t.closest('.mh_cast_edit_btn')) { if (editing.has(card.id)) editing.delete(card.id); else editing.add(card.id); draw(); return; }
        if (t.closest('.mh_cast_cancel')) { editing.delete(card.id); draw(); return; }
        if (t.closest('.mh_cast_save')) {
            const form = t.closest('.mh_cast_edit');
            const val = f => form.querySelector(`[data-f="${f}"]`)?.value.trim() ?? '';
            const patch = { at: castNowId(st) };
            for (const [f] of CAST_FIELDS_TH) if (val(f) !== (card[f] ?? '')) patch[f] = val(f) || null;
            if (val('gone') !== (card.gone ?? '')) patch.gone = val('gone') || null;
            if (val('tier') !== (card.tier ?? '')) patch.tier = val('tier') || null;
            const aka = val('aka').split(/[,，]/).map(x => x.trim()).filter(Boolean);
            if (aka.join('|') !== card.aka.join('|')) patch.aka = aka;
            castEdit(st, card.id, patch);
            if (val('name') && castKey(val('name')) !== castKey(card.name)) castRename(st, castRegistry(st).cards.find(c => c.id === card.id) ?? card, val('name'));
            editing.delete(card.id);
            draw();
            return;
        }
        if (t.closest('.mh_cast_pin')) { castEdit(st, card.id, { pinned: card.pinned ? undefined : true }); draw(); return; }
        if (t.closest('.mh_cast_hide')) { castEdit(st, card.id, { hidden: card.hidden ? undefined : true }); draw(); return; }
        if (t.closest('.mh_cast_player')) { markPlayer(card); draw(); return; }
        if (t.closest('.mh_cast_mems')) { if (memsOpen.has(card.id)) memsOpen.delete(card.id); else memsOpen.add(card.id); draw(); return; }
        if (t.closest('.mh_cast_merge')) {
            const into = await askMergeInto(card, cardsNow());
            if (into) { castMerge(state(), card, into); toast.ok(`รวม ${card.name} เข้ากับ ${into.name} แล้ว`); draw(); }
            return;
        }
        if (t.closest('.mh_cast_unmerge')) { e.preventDefault(); castUnmerge(st, card, Number(t.closest('.mh_cast_unmerge').dataset.i)); draw(); return; }
        if (t.closest('.mh_cast_tolore')) { if (await castToLoreDialog(card)) { await refreshLore(true); draw(); } return; }
        if (t.closest('.mh_cast_reset')) {
            if (!card.lore) return;
            // notes up to the last one no longer count; the card starts from the lorebook text of now
            castEdit(st, card.id, { resetAt: card.last, lh: card.lore.hash });
            toast.ok(`${card.name}: เริ่มนับใหม่จาก lorebook แล้ว`);
            draw();
        }
    });
    await new Popup(root, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: 'ปิด' }).show();
}

// ---------------------------------------------------------------- story clock & timeline: backfill + manager UI

const TL_BATCH = 10;
const TL_PAGE = 60;

const timelinePendingMemories = st => arcUnits(st).filter(m => !m.blocked && m.time == null);
const timelinePendingArcs = st => (st?.arcs ?? []).filter(a => {
    if (!String(a.text ?? '').trim() || !a.members?.length) return false;
    return !a.members.some(id => st.memories.find(m => m.id === id)?.time != null);
});

async function timelineBackfillBatch(batch, { fromArcs = false } = {}) {
    const chatId = ctx().chatId;
    const label = fromArcs ? 'ARCS' : 'MEMORIES';
    const promptBody = `${label}:\n${batch.map((x, i) => `[${i + 1}] ${x.title ? `${x.title}: ` : ''}${String(x.text ?? '').trim()}`).join('\n\n')}`;
    const system = ctx().substituteParams(buildTimelineBackfillPrompt({ fromArcs }));
    const max = Math.max(wordBudget().response, batch.length * 250 + 600);
    const raw = await callModel(system, ctx().substituteParams(promptBody), max,
        out => parseTimeBatch(out).size > 0,
        out => { const r = parseTimeBatch(out); return r.size >= batch.length && [...r.values()].every(x => x.closed); },
        null, { partialNote: 'รายการที่ AI ตอบไม่ทันจะถูกอ่านใหม่ในรอบถัดไป' });
    if (ctx().chatId !== chatId) return 0;
    const res = parseTimeBatch(raw);
    const cur = state();
    const cal = timelineCalendar(cur);
    let n = 0;
    batch.forEach((item, i) => {
        const r = res.get(i + 1);
        if (!r?.closed) return;
        const elapsedDays = r.elapsed ? parseElapsed(r.elapsed, cal) : 0;
        const timeObj = {
            elapsed: r.elapsed,
            ...(elapsedDays != null ? { elapsedDays } : {}),
            date: r.date,
            entry: r.entry,
        };
        if (fromArcs) {
            const members = (item.members ?? []).map(id => cur.memories.find(x => x.id === id)).filter(Boolean);
            if (!members.length) return;
            const last = members[members.length - 1];
            last.time = timeObj;
            for (let j = 0; j < members.length - 1; j++) {
                if (members[j].time == null) members[j].time = { elapsed: '0d', elapsedDays: 0, date: '', entry: '' };
            }
            n++;
        } else {
            const mem = cur.memories.find(x => x.id === item.id);
            if (!mem || mem.time != null) return;
            mem.time = timeObj;
            n++;
        }
    });
    saveState();
    return n;
}

function runTimelineBackfill({ fromArcs = false } = {}) {
    if (!timelineOn() || !timelineInPrompt()) {
        toast.info(!hasTimeModule() ? 'บอทนี้ยังไม่ได้เปิดโมดูล “เวลาในเรื่อง”' : 'นาฬิกาเรื่องปิดอยู่หรือใช้ prompt เขียนเองทั้งหมด');
        return Promise.resolve({ filled: 0, failed: false });
    }
    if (busy) {
        queued++; renderTopbar();
        return busy.then(() => { queued = Math.max(0, queued - 1); return runTimelineBackfill({ fromArcs }); });
    }
    const st0 = state();
    if (!st0) return Promise.resolve({ filled: 0, failed: false });
    cancelRequested = false;
    const chatId = ctx().chatId;
    const pendingList = () => (fromArcs ? timelinePendingArcs(state()) : timelinePendingMemories(state()));
    const total = Math.ceil(pendingList().length / TL_BATCH);
    busy = (async () => {
        let filled = 0, failed = false, calls = 0;
        const tried = new Set();
        let progress = null;
        job = { kind: 'timeline', label: 'สร้างไทม์ไลน์ย้อนหลัง', done: 0, total: Math.max(1, total) };
        renderTopbar();
        try {
            for (let guard = 0; guard < 500; guard++) {
                if (cancelRequested || ctx().chatId !== chatId) break;
                const batch = pendingList().filter(x => !tried.has(x.id)).slice(0, TL_BATCH);
                if (!batch.length) break;
                for (const x of batch) tried.add(x.id);
                job.total = Math.max(job.total, job.done + 1);
                job.range = `${fromArcs ? 'ภาค' : 'ความจำ'} ${batch.length} รายการ`;
                renderTopbar();
                filled += await timelineBackfillBatch(batch, { fromArcs });
                calls++;
                job.done++;
                if (!barPanel?.classList.contains('mh_open')) {
                    if (progress) globalThis.toastr?.clear(progress);
                    progress = toast.info(`สร้างไทม์ไลน์ย้อนหลัง ${job.done}/${job.total}…`, { timeOut: 0, extendedTimeOut: 0 });
                }
                refreshUi();
            }
        } catch (e) {
            if (!e?.chatChanged) {
                failed = true;
                console.error(LOG, e);
                lastJob = { ok: false, text: `สร้างไทม์ไลน์ย้อนหลังไม่สำเร็จ: ${errText(e)}`, at: Date.now() };
                toast.err(`สร้างไทม์ไลน์ย้อนหลังไม่สำเร็จ (ที่ทำไปแล้วยังอยู่):\n${errText(e)}`, { timeOut: 15000 });
            }
        } finally {
            if (progress) globalThis.toastr?.clear(progress);
            busy = null;
            job = null;
            if (filled && !failed) lastJob = { ok: true, text: `สร้างไทม์ไลน์ย้อนหลัง ${filled} ${fromArcs ? 'ภาค' : 'ก้อน'}`, at: Date.now() };
            refreshUi();
        }
        if (calls && !failed) {
            toast.ok(`สร้างไทม์ไลน์ย้อนหลังแล้ว ${filled} ${fromArcs ? 'ภาค' : 'ก้อน'}`);
        }
        return { filled, failed };
    })();
    return busy;
}

const TL_FILTERS = [
    ['all', 'ทั้งหมด'],
    ['pinned', 'ปักหมุด'],
    ['sent', 'ส่งในเทิร์นล่าสุด'],
    ['custom', 'เพิ่มเอง / ตั้งต้น'],
];

async function openTimeline() {
    const st0 = state();
    if (!st0) return toast.warn('เปิดแชทก่อน');
    const { Popup, POPUP_TYPE } = ctx();
    const root = document.createElement('div');
    root.className = 'mh_manager mh_tlmgr';
    root.innerHTML = `
      <h3><i class="fa-solid fa-clock"></i> นาฬิกาเรื่อง &amp; ไทม์ไลน์</h3>
      <div class="mh_tl_notice"></div>
      <div class="mh_tl_clock"></div>
      <div class="mh_btns mh_tl_toolbar">
        <div class="menu_button mh_tl_seed_btn"><i class="fa-solid fa-file-import"></i> ตั้งจุดตั้งต้น / วางของเดิม</div>
        <div class="menu_button mh_tl_add_btn"><i class="fa-solid fa-plus"></i> เพิ่มเหตุการณ์</div>
        <div class="menu_button mh_tl_backfill_btn mh_hidden"><i class="fa-solid fa-layer-group"></i> <span>สร้างจากความจำ/ภาคเดิม (ใช้ API)</span></div>
      </div>
      <div class="mh_tl_panel"></div>
      <div class="mh_list_head mh_tl_controls">
        <input class="text_pole mh_search" placeholder="ค้นหาเหตุการณ์หรือวันที่…">
        <select class="text_pole mh_tl_filter">${TL_FILTERS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>
      </div>
      <div class="mh_tl_hidden_bar"></div>
      <div class="mh_list"></div>`;

    const sentIds = new Set(lastInjection?.timeline?.sentIds ?? []);
    let filterText = '';
    let filterKind = 'all';
    let shown = TL_PAGE;
    let panelMode = ''; // '' | 'seed' | 'add'
    let editingId = null;
    let anchoringId = null;
    const collapsedYears = new Set();
    let initializedYears = false;

    const noticeEl = root.querySelector('.mh_tl_notice');
    const clockEl = root.querySelector('.mh_tl_clock');
    const panelEl = root.querySelector('.mh_tl_panel');
    const hiddenBarEl = root.querySelector('.mh_tl_hidden_bar');
    const listEl = root.querySelector('.mh_list');
    const bfBtn = root.querySelector('.mh_tl_backfill_btn');

    const renderSeedForm = st => {
        const te = st.timelineEdits ?? {};
        const seed = te.seed ?? {};
        const cal = timelineCalendar(st);
        return `<div class="mh_card mh_tl_form">
          <h4><i class="fa-solid fa-file-import"></i> ตั้งจุดตั้งต้น / วางไทม์ไลน์เดิม (ไม่เสีย API)</h4>
          <small class="mh_hint">เหมาะกับแชทที่เล่นมาก่อนแล้ว: ระบุเวลาที่ผ่านไปก่อนเริ่มบันทึก และวางบรรทัดไทม์ไลน์เดิม (เช่น จาก As you command หรือโน้ต) รองรับรูปแบบ <code>[วันที่] ข้อความ</code> หรือ <code>วันที่ | ข้อความ</code></small>
          <div class="mh_tl_grid3">
            <label><span>ปีที่ผ่านไปแล้ว</span><input type="number" class="text_pole mh_tl_sy" min="0" max="9999" value="${Number(seed.years) || 0}"></label>
            <label><span>เดือน</span><input type="number" class="text_pole mh_tl_sm" min="0" max="999" value="${Number(seed.months) || 0}"></label>
            <label><span>วัน</span><input type="number" class="text_pole mh_tl_sd" min="0" max="9999" value="${Number(seed.days) || 0}"></label>
          </div>
          <div class="mh_tl_grid2">
            <label><span>วันที่เริ่มเรื่อง (ไม่บังคับ)</span><input type="text" class="text_pole mh_tl_sstart" value="${esc(seed.startDate ?? '')}" placeholder="เช่น ปี 1 ฤดูใบไม้ผลิ"></label>
            <label><span>วันที่ตอนจบช่วงตั้งต้น (ไม่บังคับ)</span><input type="text" class="text_pole mh_tl_scur" value="${esc(seed.currentDate ?? '')}" placeholder="เช่น ปี 2 ฤดูหนาว"></label>
          </div>
          <div class="mh_tl_grid2">
            <label><span>ปฏิทินแชทนี้: วันต่อเดือน</span><input type="number" class="text_pole mh_tl_cdpm" min="1" max="1000" value="${cal.daysPerMonth}"></label>
            <label><span>วันต่อปี</span><input type="number" class="text_pole mh_tl_cdpy" min="1" max="100000" value="${cal.daysPerYear}"></label>
          </div>
          <label><span>วางบรรทัดไทม์ไลน์เดิม (1 บรรทัดต่อเหตุการณ์)</span>
            <textarea class="text_pole mh_tl_slines" rows="4" placeholder="- [ปี 1 ฤดูใบไม้ผลิ] เดินทางออกจากหมู่บ้าน&#10;- ปี 1 ฤดูร้อน | เข้าสำนักดาบ"></textarea>
          </label>
          <label class="checkbox_label"><input type="checkbox" class="mh_tl_sreplace"> แทนที่รายการตั้งต้นเดิมทั้งหมด (ถ้าไม่ติ๊ก จะต่อท้ายรายการตั้งต้นเดิม)</label>
          <div class="mh_btns">
            <div class="menu_button mh_tl_seed_save"><i class="fa-solid fa-check"></i> บันทึก</div>
            <div class="menu_button mh_tl_panel_cancel"><i class="fa-solid fa-xmark"></i> ยกเลิก</div>
          </div>
        </div>`;
    };

    const renderAddForm = st => {
        const units = arcUnits(st);
        const opts = `<option value="">ท้ายไทม์ไลน์ (ล่าสุด)</option>`
            + units.slice().reverse().slice(0, 60).map(m => {
                const label = safeSlice(m.title || (m.end >= 0 ? `#${m.start}–#${m.end}` : 'ความจำ'), 26);
                return `<option value="${esc(m.id)}">หลัง: ${esc(label)}</option>`;
            }).join('');
        return `<div class="mh_card mh_tl_form">
          <h4><i class="fa-solid fa-plus"></i> เพิ่มเหตุการณ์ในไทม์ไลน์</h4>
          <div class="mh_tl_grid2">
            <label><span>วันที่/ช่วงเวลาในเรื่อง (ไม่บังคับ)</span><input type="text" class="text_pole mh_tl_adate" placeholder="เช่น ปี 2 ฤดูใบไม้ร่วง"></label>
            <label><span>ตำแหน่ง</span><select class="text_pole mh_tl_aafter">${opts}</select></label>
          </div>
          <label><span>รายละเอียดเหตุการณ์ (1 ประโยคกระชับ)</span><input type="text" class="text_pole mh_tl_atext" placeholder="เช่น ทำสัญญาพันธมิตรกับตระกูลหลิน"></label>
          <label class="checkbox_label"><input type="checkbox" class="mh_tl_apin"> ปักหมุด (ส่งทุกเทิร์น)</label>
          <div class="mh_btns">
            <div class="menu_button mh_tl_add_save"><i class="fa-solid fa-check"></i> เพิ่ม</div>
            <div class="menu_button mh_tl_panel_cancel"><i class="fa-solid fa-xmark"></i> ยกเลิก</div>
          </div>
        </div>`;
    };

    const entryCardHtml = (e, folded) => {
        const isSent = sentIds.has(e.id);
        const tag = e.kind === 'seed' && e.atDays == null ? 'ก่อนเริ่มบันทึก' : `ปี ${e.yearNum} · วันที่ ${e.dayNum}`;
        const srcTag = e.kind === 'seed' ? 'ตั้งต้น'
            : e.kind === 'manual' ? 'เพิ่มเอง'
                : (e.end >= 0 ? `#${e.start}–#${e.end}` : 'จากแชทก่อน');
        const badges = [
            `<span class="mh_tl_badge">${esc(tag)}</span>`,
            e.date ? `<span class="mh_tl_date">${esc(e.date)}</span>` : '',
            `<span class="mh_tl_src">${esc(srcTag)}</span>`,
            e.pinned ? '<span class="mh_tl_tag"><i class="fa-solid fa-thumbtack"></i> ปักหมุด</span>' : '',
            e.anchored ? '<span class="mh_tl_tag"><i class="fa-solid fa-anchor"></i> หมุดเวลา</span>' : '',
            isSent ? '<span class="mh_tl_tag mh_tl_sent">ส่งในเทิร์นล่าสุด</span>' : '',
        ].filter(Boolean).join(' ');

        let body = `<div class="mh_tl_text">${esc(e.text)}</div>`;
        if (editingId === e.id) {
            body = `<div class="mh_tl_inline_edit">
              <label><span>เหตุการณ์</span><input type="text" class="text_pole mh_tl_etext" value="${esc(e.text)}"></label>
              <div class="mh_tl_grid2">
                <label><span>วันที่ในเรื่อง</span><input type="text" class="text_pole mh_tl_edate" value="${esc(e.date ?? '')}"></label>
                ${e.kind === 'auto' ? `<label><span>เวลาผ่านไปในก้อนนี้ (วัน)</span><input type="number" step="0.25" min="0" class="text_pole mh_tl_edelta" value="${Number(e.deltaDays) || 0}"></label>` : '<div></div>'}
              </div>
              <div class="mh_btns">
                <div class="menu_button mh_tl_edit_save"><i class="fa-solid fa-check"></i> บันทึก</div>
                <div class="menu_button mh_tl_edit_cancel"><i class="fa-solid fa-xmark"></i> ยกเลิก</div>
              </div>
            </div>`;
        } else if (anchoringId === e.id && e.kind === 'auto') {
            const sp = splitDays(e.atDays ?? 0, folded.calendar);
            body += `<div class="mh_tl_inline_edit">
              <small class="mh_hint">ตั้งเวลาสะสม ณ ก้อนนี้ใหม่เพื่อแก้เวลาคลาดเคลื่อน (ไม่กระทบรายการก่อนหน้า ก้อนถัดไปจะบวกต่อจากจุดนี้)</small>
              <div class="mh_tl_grid3">
                <label><span>ปีสะสม</span><input type="number" min="0" max="9999" class="text_pole mh_tl_ay" value="${sp.years}"></label>
                <label><span>เดือน</span><input type="number" min="0" max="999" class="text_pole mh_tl_am" value="${sp.months}"></label>
                <label><span>วัน</span><input type="number" min="0" max="9999" class="text_pole mh_tl_ad" value="${sp.days}"></label>
              </div>
              <label><span>วันที่ในเรื่อง ณ จุดนี้ (ไม่บังคับ)</span><input type="text" class="text_pole mh_tl_adate_anc" value="${esc(e.date ?? '')}"></label>
              <div class="mh_btns">
                <div class="menu_button mh_tl_anc_save"><i class="fa-solid fa-check"></i> บันทึก</div>
                ${e.anchored ? '<div class="menu_button mh_tl_anc_clear"><i class="fa-solid fa-rotate-left"></i> ล้างหมุดเวลา</div>' : ''}
                <div class="menu_button mh_tl_anc_cancel"><i class="fa-solid fa-xmark"></i> ยกเลิก</div>
              </div>
            </div>`;
        }

        return `<div class="mh_card mh_tl_item${e.pinned ? ' mh_pinned' : ''}" data-id="${esc(e.id)}" data-kind="${esc(e.kind)}">
          <div class="mh_tl_head">
            <div class="mh_tl_meta">${badges}</div>
            <div class="mh_tl_actions">
              <i class="fa-solid fa-thumbtack mh_icon mh_tl_pin${e.pinned ? ' mh_on' : ''}" title="${e.pinned ? 'เอาหมุดออก' : 'ปักหมุด'}"></i>
              <i class="fa-solid fa-pen mh_icon mh_tl_edit" title="แก้ไข"></i>
              ${e.kind === 'auto' ? `<i class="fa-solid fa-anchor mh_icon mh_tl_anchor${e.anchored ? ' mh_on' : ''}" title="ตั้งหมุดเวลา ณ จุดนี้"></i>` : ''}
              <i class="fa-solid fa-trash mh_icon mh_tl_del" title="${e.kind === 'auto' ? 'ซ่อน' : 'ลบ'}"></i>
            </div>
          </div>
          ${body}
        </div>`;
    };

    const draw = () => {
        const st = state();
        if (!st) return;
        const hasMod = hasTimeModule();
        const enabled = !!settings().timelineEnabled;
        const inPrompt = timelineInPrompt();

        const notices = [];
        if (!hasMod) {
            notices.push(`<div class="mh_bad mh_tl_offbox">
              <div><i class="fa-solid fa-circle-info"></i> บอทนี้ยังไม่ได้เปิดโมดูล “เวลาในเรื่อง”</div>
              <div class="menu_button mh_tl_enable_mod"><i class="fa-solid fa-plus"></i> เปิดโมดูลเวลาในเรื่องให้บอทนี้</div>
            </div>`);
        } else if (!enabled) {
            notices.push(`<div class="mh_bad mh_tl_offbox">
              <div><i class="fa-solid fa-circle-info"></i> นาฬิกาเรื่องและไทม์ไลน์ปิดอยู่ในการตั้งค่า</div>
              <div class="menu_button mh_tl_enable_global"><i class="fa-solid fa-power-off"></i> เปิดใช้งาน</div>
            </div>`);
        } else if (!inPrompt) {
            notices.push('<div class="mh_bad"><i class="fa-solid fa-circle-info"></i> ใช้ prompt ที่เขียนเองทั้งหมด จึงไม่มีการจดเวลาเพิ่มอัตโนมัติ (ยังดูและเพิ่มรายการเองได้)</div>');
        }
        noticeEl.innerHTML = notices.join('');

        const folded = timelineState(st);
        const cal = folded.calendar;
        const customCal = cal.daysPerMonth !== DEFAULT_CALENDAR.daysPerMonth || cal.daysPerYear !== DEFAULT_CALENDAR.daysPerYear;
        clockEl.innerHTML = `<div class="mh_card mh_tl_summary">
          <div class="mh_tl_clock_main">
            <div><span class="mh_tp_dim">เวลาที่ผ่านไปตั้งแต่เริ่มเรื่อง:</span> <b>${esc(formatElapsed(folded.totalDays, { lang: 'th', calendar: cal }))}</b> <span class="mh_tp_dim">(วันที่ ${folded.dayNum})</span></div>
            <div><span class="mh_tp_dim">วันที่/ช่วงเวลาในเรื่องปัจจุบัน:</span> <b>${esc(folded.currentDate || 'ยังไม่ระบุ')}</b>${folded.startDate ? ` <span class="mh_tp_dim">· เริ่ม: ${esc(folded.startDate)}</span>` : ''}</div>
            ${customCal ? `<div class="mh_tp_dim">ปฏิทิน: ${cal.daysPerMonth} วัน/เดือน · ${cal.daysPerYear} วัน/ปี</div>` : ''}
          </div>
        </div>`;

        const pendM = timelinePendingMemories(st).length;
        const pendA = timelinePendingArcs(st).length;
        const canBf = hasMod && enabled && inPrompt && (pendM > 0 || pendA > 0);
        bfBtn.classList.toggle('mh_hidden', !canBf);
        if (canBf) {
            const calls = pendA > 0 ? Math.ceil(pendA / TL_BATCH) : Math.ceil(pendM / TL_BATCH);
            bfBtn.querySelector('span').textContent = `สร้างจากความจำ/ภาคเดิม (~${calls} ครั้ง)`;
        }

        panelEl.innerHTML = panelMode === 'seed' ? renderSeedForm(st) : panelMode === 'add' ? renderAddForm(st) : '';

        const hiddenAuto = Object.entries(st.timelineEdits?.overrides ?? {}).filter(([, v]) => v?.hidden).length;
        hiddenBarEl.innerHTML = hiddenAuto
            ? `<div class="mh_tp_dim mh_tl_hidden_note">มีเหตุการณ์ที่ซ่อนไว้ ${hiddenAuto} รายการ <a href="#" class="mh_tl_unhide_all">คืนค่าทั้งหมด</a></div>`
            : '';

        const q = filterText.trim().toLowerCase();
        const filtered = folded.entries.filter(e => {
            if (filterKind === 'pinned' && !e.pinned) return false;
            if (filterKind === 'sent' && !sentIds.has(e.id)) return false;
            if (filterKind === 'custom' && e.kind === 'auto') return false;
            if (q && !`${e.date ?? ''} ${e.text ?? ''}`.toLowerCase().includes(q)) return false;
            return true;
        });

        if (!filtered.length) {
            listEl.innerHTML = `<div class="mh_empty">${
                q || filterKind !== 'all'
                    ? 'ไม่พบเหตุการณ์ที่ตรงกับเงื่อนไข'
                    : hasMod
                        ? 'ยังไม่มีข้อมูลไทม์ไลน์ — คุยต่อเพื่อให้ระบบจดอัตโนมัติในรอบสรุปถัดไป หรือกด “ตั้งจุดตั้งต้น / วางของเดิม” เพื่อนำเข้าข้อมูลเดิมโดยไม่เสีย API'
                        : 'เปิดโมดูล “เวลาในเรื่อง” ด้านบนเพื่อเริ่มเก็บนาฬิกาเรื่องและไทม์ไลน์อัตโนมัติ'
            }</div>`;
            return;
        }

        // Group by yearNum (newest year on top; seed/year 0 at bottom)
        const groups = new Map();
        for (const e of filtered) {
            const y = e.yearNum || 0;
            if (!groups.has(y)) groups.set(y, []);
            groups.get(y).push(e);
        }
        const yearsDesc = [...groups.keys()].sort((a, b) => b - a);
        if (!initializedYears) {
            initializedYears = true;
            yearsDesc.slice(1).forEach(y => collapsedYears.add(y));
        }

        let remaining = shown;
        const blocks = [];
        for (const y of yearsDesc) {
            const arr = groups.get(y);
            const label = y === 0 ? `ก่อนเริ่มบันทึก (${arr.length} เหตุการณ์)` : `ปีที่ ${y} (${arr.length} เหตุการณ์)`;
            const isCollapsed = collapsedYears.has(y) && !q;
            const take = isCollapsed ? [] : arr.slice(0, Math.max(0, remaining));
            if (!isCollapsed) remaining -= take.length;
            blocks.push(`<div class="mh_tl_year" data-year="${y}">
              <div class="mh_tl_year_head" role="button" tabindex="0">
                <i class="fa-solid fa-chevron-${isCollapsed ? 'right' : 'down'}"></i>
                <b>${esc(label)}</b>
              </div>
              ${isCollapsed ? '' : `<div class="mh_tl_year_body">${take.map(e => entryCardHtml(e, folded)).join('')}</div>`}
            </div>`);
        }
        const visibleCount = filtered.length - Math.max(0, remaining === 0 ? filtered.filter(e => !collapsedYears.has(e.yearNum || 0)).length - shown : 0);
        const totalOpen = filtered.filter(e => q || !collapsedYears.has(e.yearNum || 0)).length;
        listEl.innerHTML = blocks.join('')
            + (totalOpen > shown ? `<div class="menu_button mh_more">แสดงเพิ่มอีก ${Math.min(TL_PAGE, totalOpen - shown)} (เหลือ ${totalOpen - shown})</div>` : '');
        void visibleCount;
    };

    draw();
    root.querySelector('.mh_search').addEventListener('input', e => { filterText = e.target.value; shown = TL_PAGE; draw(); });
    root.querySelector('.mh_tl_filter').addEventListener('change', e => { filterKind = e.target.value; shown = TL_PAGE; draw(); });

    root.addEventListener('click', async e => {
        const t = e.target;
        if (!(t instanceof Element)) return;
        const st = state();
        if (!st) return;

        if (t.closest('.mh_tl_enable_mod')) {
            if (setBotModules([...resolveModules().ids, 'time'])) { refreshUi(); draw(); }
            return;
        }
        if (t.closest('.mh_tl_enable_global')) {
            settings().timelineEnabled = true; saveSettings(); refreshUi(); draw();
            return;
        }
        if (t.closest('.mh_tl_seed_btn')) {
            panelMode = panelMode === 'seed' ? '' : 'seed';
            draw();
            return;
        }
        if (t.closest('.mh_tl_add_btn')) {
            panelMode = panelMode === 'add' ? '' : 'add';
            draw();
            return;
        }
        if (t.closest('.mh_tl_panel_cancel')) {
            panelMode = '';
            draw();
            return;
        }
        if (t.closest('.mh_tl_seed_save')) {
            const te = timelineEditsOf(st);
            const dpm = clampInt(panelEl.querySelector('.mh_tl_cdpm')?.value, 1, 1000, DEFAULT_CALENDAR.daysPerMonth);
            const dpy = clampInt(panelEl.querySelector('.mh_tl_cdpy')?.value, dpm, 100000, DEFAULT_CALENDAR.daysPerYear);
            te.calendar = { daysPerMonth: dpm, daysPerYear: dpy };
            const prevEntries = Array.isArray(te.seed?.entries) ? te.seed.entries : [];
            const rawLines = panelEl.querySelector('.mh_tl_slines')?.value ?? '';
            const replace = !!panelEl.querySelector('.mh_tl_sreplace')?.checked;
            const parsedLines = parseSeedLines(rawLines).map(x => ({ id: uid(), date: x.date, text: x.text, pinned: false }));
            te.seed = {
                years: clampInt(panelEl.querySelector('.mh_tl_sy')?.value, 0, 9999, 0),
                months: clampInt(panelEl.querySelector('.mh_tl_sm')?.value, 0, 999, 0),
                days: clampInt(panelEl.querySelector('.mh_tl_sd')?.value, 0, 9999, 0),
                startDate: String(panelEl.querySelector('.mh_tl_sstart')?.value ?? '').trim(),
                currentDate: String(panelEl.querySelector('.mh_tl_scur')?.value ?? '').trim(),
                entries: replace ? parsedLines : [...prevEntries, ...parsedLines],
            };
            panelMode = '';
            saveState(); refreshUi(); draw();
            toast.ok('บันทึกจุดตั้งต้นไทม์ไลน์แล้ว');
            return;
        }
        if (t.closest('.mh_tl_add_save')) {
            const text = String(panelEl.querySelector('.mh_tl_atext')?.value ?? '').trim();
            if (!text) return toast.warn('กรุณาใส่รายละเอียดเหตุการณ์');
            const te = timelineEditsOf(st);
            te.manual ??= [];
            te.manual.push({
                id: uid(),
                afterMemId: panelEl.querySelector('.mh_tl_aafter')?.value || null,
                date: String(panelEl.querySelector('.mh_tl_adate')?.value ?? '').trim(),
                text: safeSlice(text, 220),
                pinned: !!panelEl.querySelector('.mh_tl_apin')?.checked,
            });
            panelMode = '';
            saveState(); refreshUi(); draw();
            toast.ok('เพิ่มเหตุการณ์ในไทม์ไลน์แล้ว');
            return;
        }
        if (t.closest('.mh_tl_backfill_btn')) {
            const pendA = timelinePendingArcs(st).length;
            const pendM = timelinePendingMemories(st).length;
            if (!pendA && !pendM) return;
            const box = document.createElement('div');
            box.className = 'mh_carry';
            const arcCalls = Math.ceil(pendA / TL_BATCH);
            const memCalls = Math.ceil(pendM / TL_BATCH);
            box.innerHTML = `
              <h3>สร้างไทม์ไลน์จากข้อมูลเดิม (ใช้ API)</h3>
              <p>ระบบจะอ่านข้อมูลเก่าชุดละ ${TL_BATCH} รายการเพื่อเก็บเวลาที่ผ่านไปและเหตุการณ์สำคัญ (ไม่แก้ความจำเดิม)</p>
              ${pendA > 0 ? `<label class="checkbox_label"><input type="radio" name="mh_tl_bf_src" value="arcs" checked> จากภาค (${pendA} ภาค · เรียก API ประมาณ ${arcCalls} ครั้ง — แนะนำ ประหยัดกว่า)</label>` : ''}
              ${pendM > 0 ? `<label class="checkbox_label"><input type="radio" name="mh_tl_bf_src" value="mems" ${pendA > 0 ? '' : 'checked'}> จากความจำรายก้อน (${pendM} ก้อน · เรียก API ประมาณ ${memCalls} ครั้ง)</label>` : ''}
              <small>ถ้าไม่อยากเสีย API สามารถใช้ปุ่ม “ตั้งจุดตั้งต้น / วางของเดิม” แทนได้</small>`;
            const ok = await ctx().callGenericPopup(box, POPUP_TYPE.CONFIRM, '', { okButton: 'เริ่มสร้าง', cancelButton: 'ยกเลิก' });
            if (!ok) return;
            const src = box.querySelector('input[name="mh_tl_bf_src"]:checked')?.value === 'arcs';
            bfBtn.classList.add('disabled');
            try { await runTimelineBackfill({ fromArcs: src }); } finally { bfBtn.classList.remove('disabled'); }
            draw();
            return;
        }
        if (t.closest('.mh_tl_unhide_all')) {
            e.preventDefault();
            const ovs = st.timelineEdits?.overrides ?? {};
            for (const v of Object.values(ovs)) if (v) delete v.hidden;
            saveState(); refreshUi(); draw();
            return;
        }
        if (t.closest('.mh_more')) { shown += TL_PAGE; draw(); return; }
        const yh = t.closest('.mh_tl_year_head');
        if (yh) {
            const y = Number(yh.closest('.mh_tl_year')?.dataset.year);
            if (collapsedYears.has(y)) collapsedYears.delete(y); else collapsedYears.add(y);
            draw();
            return;
        }

        const itemEl = t.closest('.mh_tl_item');
        if (!itemEl) return;
        const id = itemEl.dataset.id;
        const kind = itemEl.dataset.kind;
        const te = timelineEditsOf(st);

        if (t.closest('.mh_tl_pin')) {
            if (kind === 'auto') {
                te.overrides ??= {};
                te.overrides[id] = { ...(te.overrides[id] ?? {}), pinned: !te.overrides[id]?.pinned };
            } else if (kind === 'manual') {
                const u = (te.manual ?? []).find(x => x.id === id);
                if (u) u.pinned = !u.pinned;
            } else if (kind === 'seed') {
                const u = (te.seed?.entries ?? []).find(x => x.id === id);
                if (u) u.pinned = !u.pinned;
            }
            saveState(); refreshUi(); draw();
            return;
        }
        if (t.closest('.mh_tl_edit')) {
            editingId = editingId === id ? null : id;
            anchoringId = null;
            draw();
            return;
        }
        if (t.closest('.mh_tl_edit_cancel')) { editingId = null; draw(); return; }
        if (t.closest('.mh_tl_edit_save')) {
            const text = String(itemEl.querySelector('.mh_tl_etext')?.value ?? '').trim();
            const date = String(itemEl.querySelector('.mh_tl_edate')?.value ?? '').trim();
            if (kind === 'auto') {
                const delta = Number(itemEl.querySelector('.mh_tl_edelta')?.value);
                te.overrides ??= {};
                te.overrides[id] = {
                    ...(te.overrides[id] ?? {}),
                    text: safeSlice(text, 220),
                    ...(date ? { date: safeSlice(date, 120) } : {}),
                    ...(Number.isFinite(delta) && delta >= 0 ? { elapsedDays: delta } : {}),
                };
            } else if (kind === 'manual') {
                const u = (te.manual ?? []).find(x => x.id === id);
                if (u) { u.text = safeSlice(text, 220); u.date = safeSlice(date, 120); }
            } else if (kind === 'seed') {
                const u = (te.seed?.entries ?? []).find(x => x.id === id);
                if (u) { u.text = safeSlice(text, 220); u.date = safeSlice(date, 120); }
            }
            editingId = null;
            saveState(); refreshUi(); draw();
            return;
        }
        if (t.closest('.mh_tl_anchor') && kind === 'auto') {
            anchoringId = anchoringId === id ? null : id;
            editingId = null;
            draw();
            return;
        }
        if (t.closest('.mh_tl_anc_cancel')) { anchoringId = null; draw(); return; }
        if (t.closest('.mh_tl_anc_clear') && kind === 'auto') {
            if (te.anchors) delete te.anchors[id];
            anchoringId = null;
            saveState(); refreshUi(); draw();
            toast.ok('ล้างหมุดเวลาแล้ว');
            return;
        }
        if (t.closest('.mh_tl_anc_save') && kind === 'auto') {
            const cal = timelineCalendar(st);
            const ay = clampInt(itemEl.querySelector('.mh_tl_ay')?.value, 0, 9999, 0);
            const am = clampInt(itemEl.querySelector('.mh_tl_am')?.value, 0, 999, 0);
            const ad = clampInt(itemEl.querySelector('.mh_tl_ad')?.value, 0, 9999, 0);
            const adate = String(itemEl.querySelector('.mh_tl_adate_anc')?.value ?? '').trim();
            te.anchors ??= {};
            te.anchors[id] = {
                totalDays: ay * cal.daysPerYear + am * cal.daysPerMonth + ad,
                ...(adate ? { date: safeSlice(adate, 120) } : {}),
            };
            anchoringId = null;
            saveState(); refreshUi(); draw();
            toast.ok('ตั้งหมุดเวลาสะสมแล้ว');
            return;
        }
        if (t.closest('.mh_tl_del')) {
            if (kind === 'auto') {
                te.overrides ??= {};
                te.overrides[id] = { ...(te.overrides[id] ?? {}), hidden: true };
                toast.info('ซ่อนเหตุการณ์นี้แล้ว (กด “คืนค่าทั้งหมด” ด้านบนเพื่อนำกลับมาได้)');
            } else if (kind === 'manual') {
                te.manual = (te.manual ?? []).filter(x => x.id !== id);
            } else if (kind === 'seed' && te.seed?.entries) {
                te.seed.entries = te.seed.entries.filter(x => x.id !== id);
            }
            saveState(); refreshUi(); draw();
        }
    });

    await new Popup(root, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: 'ปิด' }).show();
}

// ---------------------------------------------------------------- memory manager

let managerEl = null;
let managerFilter = '';

function renderManagerHeader() {
    const st = state();
    const el = managerEl?.querySelector('.mh_mgr_status');
    if (!el || !st) return;
    const len = ctx().chat.length;
    const imported = st.memories.filter(m => m.source === 'import').length;
    const carried = st.memories.filter(m => m.source === 'carry').length;
    const gaps = gapsOf(st);
    const held = new Set(st.arcs.flatMap(a => a.members));
    const loose = arcUnits(st).filter(m => !held.has(m.id)).length;
    const arcLine = st.arcs.length ? ` · <b>${st.arcs.length}</b> ภาค (ยังไม่เข้าภาค ${loose} ก้อน)` : '';
    const clock = timelineClockLine(st);
    el.innerHTML = `ความจำ <b>${st.memories.length}</b> ก้อน${carried ? ` (จากแชทก่อน ${carried})` : ''}${imported ? ` (นำเข้า ${imported})` : ''}${arcLine} · สรุปแล้วถึง #${st.lastEnd} จาก ${len} ข้อความ${busy ? ' · <i class="fa-solid fa-spinner mh_spin"></i> กำลังทำงาน <a href="#" class="mh_cancel">หยุด</a>' : ''}`
        + (clock ? `<div class="mh_tl_hdr"><i class="fa-solid fa-clock"></i> เวลาในเรื่อง: <b>${esc(clock)}</b></div>` : '')
        + (gaps.length ? `<div class="mh_bad"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(gapWarning(gaps))} <a href="#" class="mh_gap_fill">สรุปช่วงนี้</a> · <a href="#" class="mh_gap_skip">ไม่ต้องจำ</a></div>` : '');
    el.querySelector('.mh_gap_fill')?.addEventListener('click', async e => { e.preventDefault(); await chooseRangeDialog(); renderManagerList(); renderManagerHeader(); });
    el.querySelector('.mh_gap_skip')?.addEventListener('click', async e => { e.preventDefault(); await skipGaps(); renderManagerHeader(); });
    el.querySelector('.mh_cancel')?.addEventListener('click', e => { e.preventDefault(); cancelRequested = true; toast.info('จะหยุดหลังก้อนนี้เสร็จ'); });
}

/** Inline progress strip shown inside the memory or arc card currently being rewritten. */
function cardBusyHtml() {
    if (!busy || !job) return '';
    const api = job.api ? ` <span class="mh_tp_dim">(${esc(job.api)}${job.attempts > 1 ? ` · ${job.attempt}/${job.attempts}` : ''})</span>` : '';
    return `<i class="fa-solid fa-spinner mh_spin"></i><span>กำลัง${esc(job.label)}…${api}</span>`;
}

/** Updates the working state on cards inside the open manager popup without rebuilding the list. */
function renderManagerBusy() {
    if (!managerEl?.isConnected) return;
    const tid = busy && job?.targetId ? job.targetId : null;
    const tkind = tid ? job.targetKind : null;
    const html = tid ? cardBusyHtml() : '';
    for (const card of managerEl.querySelectorAll('.mh_card')) {
        const isArc = card.classList.contains('mh_arc');
        const active = !!tid && (isArc ? (tkind === 'arc' && card.dataset.arc === tid) : (tkind === 'memory' && card.dataset.id === tid));
        card.classList.toggle('mh_working', active);
        const icon = card.querySelector(isArc ? ':scope > .mh_card_head > .mh_arc_re' : ':scope > .mh_card_head > .mh_resum');
        if (icon) icon.classList.toggle('mh_spin', active);
        let strip = card.querySelector(':scope > .mh_card_busy');
        if (active) {
            if (!strip) {
                strip = document.createElement('div');
                strip.className = 'mh_card_busy';
                card.querySelector(':scope > .mh_card_head')?.after(strip);
            }
            strip.innerHTML = html;
        } else if (strip) {
            strip.remove();
        }
    }
}

function memoryCard(m, recalled) {
    const range = m.end >= 0 ? `#${m.start}–#${m.end}`
        : m.source === 'carry' ? `จากแชทก่อน${m.origin ? ` #${m.origin.start}–#${m.origin.end}` : ''}`
            : m.source === 'import' ? `นำเข้า${m.optimized ? ' ✓' : ''}` : 'เพิ่มเอง';
    const working = !!(busy && job?.targetKind === 'memory' && job.targetId === m.id);
    return `<div class="mh_card${m.pinned ? ' mh_pinned' : ''}${recalled ? ' mh_recalled' : ''}${working ? ' mh_working' : ''}" data-id="${esc(m.id)}">
      <div class="mh_card_head">
        <input class="text_pole mh_title" value="${esc(m.title)}" placeholder="ชื่อ">
        <span class="mh_range" title="${esc(m.origin?.chat ?? '')}">${esc(range)}</span>
        ${m.blocked && !String(m.text ?? '').trim() ? '<span class="mh_trunc" title="ช่วงนี้ถูกตัวกรองเนื้อหาของผู้ให้บริการบล็อก จึงข้ามไว้ — เขียนความจำเองในช่องด้านล่าง หรือกดปุ่มลูกศรวน (สรุปใหม่)เพื่อลองใหม่"><i class="fa-solid fa-ban"></i> ถูกบล็อก</span>' : ''}
        ${m.gentle ? '<span class="mh_trunc mh_soft" title="ช่วงนี้ติดตัวกรองเนื้อหา จึงเขียนฉากแรง/เลิฟซีนแบบไม่ลงรายละเอียด แก้เพิ่มเองได้ในช่องด้านล่าง"><i class="fa-solid fa-dove"></i> แบบเบา</span>' : ''}
        ${m.truncated ? '<span class="mh_trunc" title="คำตอบของโมเดลถูกตัดกลางคัน ความจำนี้อาจไม่ครบ — เพิ่ม Response length แล้วกดปุ่มลูกศรวน (สรุปใหม่)"><i class="fa-solid fa-triangle-exclamation"></i> ไม่ครบ</span>' : ''}
        <i class="fa-solid fa-thumbtack mh_icon mh_pin" title="ปักหมุด: ใส่ใน prompt ทุกครั้ง"></i>
        ${m.end >= 0 && m.source === 'auto' ? `<i class="fa-solid fa-rotate mh_icon mh_resum${working ? ' mh_spin' : ''}" title="สรุปช่วงนี้ใหม่ (เช่น หลังแก้ข้อความ)"></i>` : ''}
        <i class="fa-solid fa-trash mh_icon mh_del" title="ลบ"></i>
      </div>
      ${working ? `<div class="mh_card_busy">${cardBusyHtml()}</div>` : ''}
      <textarea class="text_pole mh_keys" rows="1" placeholder="คีย์ (คั่นด้วย , หรือขึ้นบรรทัดใหม่)">${esc((m.keys ?? []).join(', '))}</textarea>
      <textarea class="text_pole mh_text" rows="4">${esc(m.text)}</textarea>
      ${recalled ? '<small class="mh_tag">ถูกใส่ใน prompt ล่าสุด</small>' : ''}
    </div>`;
}

/** Grows a keys box to show every key, so long ones need no scrolling sideways. */
function fitKeys(el) {
    if (!el.isConnected) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
}
const fitAllKeys = () => requestAnimationFrame(() => managerEl?.querySelectorAll('.mh_keys').forEach(fitKeys));

/** Loose memories shown before "show more" (a phone slows down with hundreds of text boxes). */
const PAGE = 40;
let managerShown = PAGE;
const expandedArcs = new Set();

function arcCard(st, a, recalled, byId) {
    const i = st.arcs.indexOf(a);
    const last = i === st.arcs.length - 1;
    const where = a.end >= 0 ? `#${a.start}–#${a.end}${a.carried ? ' + จากแชทก่อน' : ''}`
        : `จากแชทก่อน${a.origin ? ` #${a.origin.start}–#${a.origin.end}` : ''}`;
    const open = expandedArcs.has(a.id);
    const members = open ? a.members.map(id => byId.get(id)).filter(Boolean) : [];
    const cut = { ai: 'AI เลือกจุดตัด', fixed: 'ตัดตามจำนวน', auto: 'ใช้จำนวนมาตรฐาน' }[a.cutBy];
    // what the last prompt took from this arc: the arc itself, memories inside it, or nothing
    const self = recalled.has(a.id);
    const inside = a.members.filter(id => recalled.has(id)).length;
    const skipped = lastInjection?.arcSkipped?.find(x => x.id === a.id);
    const sent = [
        self ? 'ภาคนี้ (สรุปทั้งภาค)' : '',
        inside ? `ความจำข้างใน ${inside} ก้อน${open ? '' : ' (กด "ดูความจำในภาคนี้" เพื่อดูว่าก้อนไหน)'}` : '',
    ].filter(Boolean).join(' + ');
    const working = !!(busy && job?.targetKind === 'arc' && job.targetId === a.id);
    return `<div class="mh_card mh_arc${a.pinned ? ' mh_pinned' : ''}${self ? ' mh_recalled' : inside ? ' mh_recalled_in' : ''}${working ? ' mh_working' : ''}" data-arc="${esc(a.id)}">
      <div class="mh_card_head">
        <span class="mh_arc_no">ภาค ${i + 1}</span>
        <input class="text_pole mh_title" value="${esc(a.title)}" placeholder="ชื่อภาค">
        <i class="fa-solid fa-thumbtack mh_icon mh_pin" title="ปักหมุด: ใส่ใน prompt ทุกครั้ง"></i>
        <i class="fa-solid fa-rotate mh_icon mh_arc_re${working ? ' mh_spin' : ''}" title="สร้างภาคนี้ใหม่จากความจำข้างใน"></i>
        ${a.members.length > 1 ? '<i class="fa-solid fa-scissors mh_icon mh_arc_split" title="แยกเป็นสองภาค"></i>' : ''}
        ${last ? '<i class="fa-solid fa-trash mh_icon mh_arc_del" title="ยุบภาคนี้ (ความจำข้างในยังอยู่ครบ)"></i>' : '<i class="fa-solid fa-object-group mh_icon mh_arc_merge" title="รวมกับภาคถัดไป"></i>'}
      </div>
      ${working ? `<div class="mh_card_busy">${cardBusyHtml()}</div>` : ''}
      <div class="mh_arc_meta">${a.members.length} ก้อน · ${esc(where)}${cut ? ` · ${cut}` : ''}
        ${a.stale ? ' <span class="mh_trunc" title="ความจำข้างในถูกลบ เพิ่ม หรือสรุปใหม่ ภาคนี้จะถูกเขียนใหม่รอบถัดไป หรือกดปุ่มลูกศรวน (สรุปใหม่)"><i class="fa-solid fa-hourglass-half"></i> รอสร้างใหม่</span>' : ''}
        ${a.edited ? ' <span class="mh_trunc mh_soft mh_edited" title="มีความจำข้างในที่ถูกแก้เอง ภาคยังเป็นข้อความเดิม กดปุ่มลูกศรวน (สรุปใหม่)เพื่อเขียนภาคใหม่ หรือแก้ข้อความภาคเอง">✎ ความจำข้างในถูกแก้</span>' : ''}
        ${a.gentle ? ' <span class="mh_trunc mh_soft"><i class="fa-solid fa-dove"></i> แบบเบา</span>' : ''}
        ${a.truncated ? ' <span class="mh_trunc" title="คำตอบของโมเดลถูกตัดกลางคัน ภาคนี้อาจไม่ครบ — เพิ่ม Response length แล้วกดปุ่มลูกศรวน (สรุปใหม่)"><i class="fa-solid fa-triangle-exclamation"></i> ไม่ครบ</span>' : ''}</div>
      <textarea class="text_pole mh_keys" rows="1" placeholder="คีย์ (คั่นด้วย , หรือขึ้นบรรทัดใหม่)">${esc((a.keys ?? []).join(', '))}</textarea>
      <textarea class="text_pole mh_text" rows="5">${esc(a.text)}</textarea>
      ${sent ? `<small class="mh_tag">ถูกใส่ใน prompt ล่าสุด: ${esc(sent)}</small>` : ''}
      ${skipped ? `<small class="mh_tag mh_tag_skip" title="ตั้งงบได้ที่ Extensions → Memory Hub → ภาค → งบโทเคนต่อภาคที่ดึง">ภาคนี้เกี่ยวข้องกับเทิร์นล่าสุด แต่ยาว ~${skipped.tokens} โทเคน เกินงบดึงภาค (~${skipped.room}) จึงไม่ได้ส่ง</small>` : ''}
      <div class="mh_arc_toggle" tabindex="0" role="button"><i class="fa-solid fa-caret-${open ? 'down' : 'right'}"></i> ${open ? 'ซ่อน' : 'ดู'}ความจำในภาคนี้ (${a.members.length})</div>
      ${open ? `<div class="mh_arc_members">${members.map(m => memoryCard(m, recalled.has(m.id))).join('')}</div>` : ''}
    </div>`;
}

function renderManagerList() {
    marksFor = lastInjection;
    const st = state();
    const list = managerEl?.querySelector('.mh_list');
    if (!list || !st) return;
    if (syncArcs(st)) saveState();
    const f = managerFilter.trim().toLowerCase();
    const recalled = new Set(lastInjection?.picked.map(p => p.id) ?? []);
    const byId = new Map(st.memories.map(m => [m.id, m]));
    const match = m => `${m.title} ${(m.keys ?? []).join(' ')} ${m.text}`.toLowerCase().includes(f);
    let html = '';
    if (f) {
        // search looks everywhere, arcs and the memories inside them
        const arcs = [...st.arcs].reverse().filter(match);
        const mems = [...st.memories].reverse().filter(match);
        html = arcs.map(a => arcCard(st, a, recalled, byId)).join('') + mems.map(m => memoryCard(m, recalled.has(m.id))).join('');
        if (!html) html = '<div class="mh_empty">ไม่พบ</div>';
    } else {
        // pinned and hand-written memories stay on top: new chunks would push them down the list
        const mine = m => m.pinned || m.source === 'manual';
        const top = [...st.memories].reverse().filter(mine);
        const topArcs = [...st.arcs].reverse().filter(a => a.pinned);
        if (top.length || topArcs.length) {
            html += `<div class="mh_sub_head">ปักหมุด / เพิ่มเอง (${top.length + topArcs.length}) <small>อยู่บนสุดเสมอ</small></div>`;
            html += topArcs.map(a => arcCard(st, a, recalled, byId)).join('') + top.map(m => memoryCard(m, recalled.has(m.id))).join('');
        }
        const held = new Set(st.arcs.flatMap(a => a.members));
        const loose = [...st.memories].reverse().filter(m => !held.has(m.id) && !mine(m));
        if ((st.arcs.length || top.length || topArcs.length) && loose.length) html += `<div class="mh_sub_head">${st.arcs.length ? 'ยังไม่เข้าภาค' : 'ความจำ'} (${loose.length})</div>`;
        html += loose.slice(0, managerShown).map(m => memoryCard(m, recalled.has(m.id))).join('');
        if (loose.length > managerShown) html += `<div class="menu_button mh_more">แสดงเพิ่มอีก ${Math.min(PAGE, loose.length - managerShown)} (เหลือ ${loose.length - managerShown})</div>`;
        const restArcs = st.arcs.filter(a => !a.pinned).length;
        if (restArcs) {
            html += `<div class="mh_sub_head">ภาค (${restArcs}) <small>ความจำที่รวมเป็นภาคแล้ว ใหม่สุดอยู่บน</small></div>`;
            html += [...st.arcs].reverse().filter(a => !a.pinned).map(a => arcCard(st, a, recalled, byId)).join('');
        }
        if (!html) html = '<div class="mh_empty">ยังไม่มีความจำ กด "สรุปตอนนี้" หรือคุยต่อไปจนครบรอบ</div>';
    }
    list.innerHTML = html;
    fitAllKeys();
    const hasImports = st.memories.some(m => m.source === 'import' && !m.optimized);
    managerEl.querySelector('.mh_do_optimize')?.classList.toggle('mh_hidden', !hasImports);
    managerEl.querySelector('.mh_do_arcs')?.classList.toggle('mh_hidden', !arcsOn());
}

/** Asks after which memory an arc should be split. @returns {Promise<number|null>} how many stay in the first part */
async function askSplit(st, a) {
    const c = ctx();
    const byId = new Map(st.memories.map(m => [m.id, m]));
    const box = document.createElement('div');
    box.className = 'mh_carry';
    const opts = a.members.slice(0, -1).map((id, i) => {
        const m = byId.get(id);
        return `<option value="${i + 1}"${i + 1 === Math.ceil(a.members.length / 2) ? ' selected' : ''}>${i + 1}. ${esc(m?.title ?? '')} ${m?.end >= 0 ? `(#${m.start}–#${m.end})` : ''}</option>`;
    }).join('');
    box.innerHTML = `<h3>แยกภาค "${esc(a.title)}"</h3>
      <p>ภาคแรกจบที่ความจำก้อนไหน? ที่เหลือจะเป็นภาคใหม่ แล้วเขียนทั้งสองภาคใหม่ (เรียก API 2 ครั้ง)</p>
      <select class="text_pole mh_split_at">${opts}</select>`;
    const ok = await c.callGenericPopup(box, c.POPUP_TYPE.CONFIRM, '', { okButton: 'แยกภาค', cancelButton: 'ยกเลิก' });
    if (!ok) return null;
    return Number(box.querySelector('.mh_split_at').value) || null;
}

async function openManager() {
    const st = state();
    if (!st) return toast.warn('เปิดแชทก่อน');
    const { Popup, POPUP_TYPE } = ctx();

    const root = document.createElement('div');
    root.className = 'mh_manager';
    root.innerHTML = `
      <h3><span class="mh_icon_slot"></span> คลังความจำของแชทนี้</h3>
      <div class="mh_mgr_status"></div>
      <div class="mh_btns">
        <div class="menu_button mh_do_now"><i class="fa-solid fa-wand-magic-sparkles"></i> สรุปตอนนี้ / ย้อนหลัง</div>
        <div class="menu_button mh_do_add"><i class="fa-solid fa-plus"></i> เพิ่มความจำเอง</div>
        <div class="menu_button mh_do_import"><i class="fa-solid fa-file-import"></i> นำเข้า</div>
        <div class="menu_button mh_do_optimize"><i class="fa-solid fa-broom"></i> จัดระเบียบที่นำเข้า (AI)</div>
        <div class="menu_button mh_do_arcs" title="รวมความจำที่ยังไม่เข้าภาคเป็นภาค (ต้องมีอย่างน้อยครึ่งภาค) และสร้างภาคที่ค้างใหม่"><i class="fa-solid fa-layer-group"></i> รวมเป็นภาค</div>
        <div class="menu_button mh_do_cast" title="ทะเบียนตัวละคร: ใครเป็นใคร ตอนนี้เป็นยังไง สร้างจากความจำ"><i class="fa-solid fa-users"></i> ตัวละคร</div>
        <div class="menu_button mh_do_timeline" title="นาฬิกาเรื่องและไทม์ไลน์แบบต่อท้าย"><i class="fa-solid fa-clock"></i> ไทม์ไลน์</div>
        <div class="menu_button mh_do_rebuild"><i class="fa-solid fa-book-open"></i> สร้างเรื่องย่อใหม่</div>
        <div class="menu_button mh_do_carry"><i class="fa-solid fa-forward"></i> เริ่มแชทใหม่ต่อเรื่อง</div>
        <div class="menu_button mh_do_export"><i class="fa-solid fa-file-export"></i> ส่งออก</div>
        <div class="menu_button mh_do_reset"><i class="fa-solid fa-eraser"></i> ล้างทั้งหมด</div>
      </div>
      <label><b>เรื่องย่อจนถึงตอนนี้</b> <small>(แก้ได้ · ถูกเขียนทับเมื่อสรุปก้อนถัดไป)</small></label>
      <textarea class="text_pole mh_overview_edit" rows="6" placeholder="ยังไม่มี"></textarea>
      <div class="mh_list_head"><b>ความจำ</b> <input class="text_pole mh_search" placeholder="ค้นหา…"></div>
      <div class="mh_list"></div>`;
    managerEl = root;
    managerShown = PAGE;
    renderManagerHeader();
    renderManagerList();
    applyIcon(root);

    const ov = root.querySelector('.mh_overview_edit');
    const syncOverview = () => { ov.value = state()?.overview ?? ''; };
    syncOverview();
    ov.addEventListener('input', () => { state().overview = ov.value; saveState(); });

    root.querySelector('.mh_search').addEventListener('input', e => { managerFilter = e.target.value; renderManagerList(); });

    // a card is a memory (data-id) or an arc (data-arc); memory cards can sit inside an arc card
    const find = el => {
        const id = el.closest('.mh_card')?.dataset.id;
        return id ? state().memories.find(m => m.id === id) : undefined;
    };
    const findArc = el => {
        const id = el.closest('.mh_card')?.dataset.arc;
        return id ? state().arcs.find(a => a.id === id) : undefined;
    };
    root.addEventListener('input', e => {
        const t = e.target;
        if (!t.closest?.('.mh_card')) return;
        const m = find(t) ?? findArc(t);
        if (!m) return;
        if (t.classList.contains('mh_title')) m.title = t.value;
        else if (t.classList.contains('mh_keys')) { m.keys = t.value.split(/[,，\n]/).map(x => x.trim()).filter(Boolean); fitKeys(t); }
        else if (t.classList.contains('mh_text')) m.text = t.value;
        else return;
        // an arc does not change when one of its memories is edited by hand: say so on the arc
        if (!m.members) { const a = arcOf(state(), m.id); if (a && !a.edited) { a.edited = true; const meta = t.closest('.mh_arc')?.querySelector('.mh_arc_meta'); if (meta && !meta.querySelector('.mh_edited')) meta.insertAdjacentHTML('beforeend', ' <span class="mh_trunc mh_soft mh_edited">✎ ความจำข้างในถูกแก้</span>'); } }
        saveState();
    });
    let popup;
    root.addEventListener('click', async e => {
        const t = e.target;
        if (!(t instanceof Element)) return;
        const guardBusy = () => { if (busy) { toast.info('กำลังทำงานอยู่'); return true; } return false; };
        if (t.closest('.mh_do_now')) { await summarizeNow(); syncOverview(); renderManagerList(); return; }
        if (t.closest('.mh_do_add')) {
            state().memories.push({ id: uid(), start: -1, end: -1, title: 'ความจำใหม่', keys: [], text: '', pinned: false, source: 'manual', ts: Date.now() });
            saveState(); renderManagerList();
            return;
        }
        if (t.closest('.mh_do_import')) { await importDialog(); syncOverview(); renderManagerList(); renderManagerHeader(); return; }
        if (t.closest('.mh_do_optimize')) { if (guardBusy()) return; await optimizeImported(); syncOverview(); renderManagerList(); return; }
        if (t.closest('.mh_do_rebuild')) { if (guardBusy()) return; await rebuildOverview(); syncOverview(); return; }
        if (t.closest('.mh_do_arcs')) { if (guardBusy()) return; await runArcs({ force: true }); syncOverview(); renderManagerList(); renderManagerHeader(); return; }
        if (t.closest('.mh_more')) { managerShown += PAGE; renderManagerList(); return; }
        const toggle = t.closest('.mh_arc_toggle');
        if (toggle) {
            const id = toggle.closest('.mh_arc')?.dataset.arc;
            if (expandedArcs.has(id)) expandedArcs.delete(id); else expandedArcs.add(id);
            renderManagerList();
            return;
        }
        const arc = findArc(t); // undefined for a memory card, also one inside an arc
        if (arc) {
            const cur = state();
            const i = cur.arcs.indexOf(arc);
            if (t.classList.contains('mh_pin')) { arc.pinned = !arc.pinned; saveState(); renderManagerList(); return; }
            if (t.classList.contains('mh_arc_re')) {
                if (guardBusy()) return;
                arc.stale = true; saveState();
                await runArcs({}); syncOverview(); renderManagerList(); renderManagerHeader(); return;
            }
            if (t.classList.contains('mh_arc_split')) {
                if (guardBusy()) return;
                const k = await askSplit(cur, arc);
                if (!k || busy) return;
                const now = state();
                const a = now.arcs.find(x => x.id === arc.id);
                if (!a || k >= a.members.length) return;
                const second = { id: uid(), pinned: false, title: `${a.title} (ต่อ)`, keys: [...(a.keys ?? [])], text: a.text, members: a.members.slice(k), stale: true, ts: Date.now() };
                a.members = a.members.slice(0, k); a.stale = true;
                now.arcs.splice(now.arcs.indexOf(a) + 1, 0, second);
                syncArcs(now); saveState();
                await runArcs({}); syncOverview(); renderManagerList(); renderManagerHeader(); return;
            }
            if (t.classList.contains('mh_arc_merge')) {
                const next = cur.arcs[i + 1];
                if (!next || guardBusy()) return;
                const ok = await ctx().callGenericPopup(`รวมภาค "${esc(arc.title)}" กับ "${esc(next.title)}" เป็นภาคเดียว (${arc.members.length + next.members.length} ก้อน) แล้วเขียนภาคใหม่ (เรียก API 1 ครั้ง)?`, ctx().POPUP_TYPE.CONFIRM);
                if (!ok || busy) return;
                const now = state();
                const a = now.arcs.find(x => x.id === arc.id);
                const b = now.arcs.find(x => x.id === next.id);
                if (!a || !b) return;
                a.members = [...a.members, ...b.members]; a.stale = true; a.pinned = a.pinned || b.pinned;
                now.arcs = now.arcs.filter(x => x !== b);
                syncArcs(now); saveState();
                await runArcs({}); syncOverview(); renderManagerList(); renderManagerHeader(); return;
            }
            if (t.classList.contains('mh_arc_del')) {
                if (guardBusy()) return;
                const ok = await ctx().callGenericPopup(`<h3>ยุบภาค "${esc(arc.title)}"?</h3><p>ความจำ ${arc.members.length} ก้อนข้างในยังอยู่ครบ แค่กลับไปเป็นความจำที่ยังไม่เข้าภาค${settings().mode === 'auto' ? ' (โหมดอัตโนมัติจะรวมเป็นภาคใหม่เมื่อถึงรอบ)' : ''}</p>`,
                    ctx().POPUP_TYPE.CONFIRM, '', { okButton: 'ยุบภาค', cancelButton: 'ยกเลิก' });
                if (!ok) return;
                const now = state();
                now.arcs = now.arcs.filter(x => x.id !== arc.id);
                saveState(); renderManagerList(); renderManagerHeader(); refreshUi();
                return;
            }
            return;
        }
        if (t.closest('.mh_do_export')) { await exportDialog(); return; }
        if (t.closest('.mh_do_cast')) { await openCast(); return; }
        if (t.closest('.mh_do_timeline')) { await openTimeline(); return; }
        if (t.closest('.mh_do_carry')) { await popup?.completeCancelled(); await continueInNewChat(); return; }
        if (t.closest('.mh_do_reset')) {
            const ok = await ctx().callGenericPopup('ลบความจำ ภาค และเรื่องย่อทั้งหมดของแชทนี้? (ข้อความในแชทไม่ถูกลบ ข้อความเก่าจะกลับไปถูกส่งแบบเต็มจนกว่าจะสรุปใหม่)', ctx().POPUP_TYPE.CONFIRM);
            if (!ok) return;
            const cur = state();
            cur.memories = []; cur.arcs = []; cur.overview = ''; cur.lastEnd = -1; delete cur.skips; delete cur.baseOverview; delete cur.chain; delete cur.arcSnooze; delete cur.timelineEdits;
            saveState();
            syncOverview(); renderManagerList(); refreshUi();
            return;
        }
        const m = find(t);
        if (!m) return;
        if (t.classList.contains('mh_pin')) { m.pinned = !m.pinned; saveState(); renderManagerList(); }
        else if (t.classList.contains('mh_del')) {
            if (m.source === 'auto' && m.end >= 0) {
                if (guardBusy()) return;
                const ok = await ctx().callGenericPopup(`<h3>ลบความจำ #${m.start}–#${m.end}?</h3>
                  <p>ข้อความช่วงนี้จะกลับไปถูกส่งให้บอทแบบเต็มจนกว่าจะสรุปใหม่ (สรุปช่วงที่เลือก หรือ "สรุปตอนนี้" ถ้าเป็นก้อนล่าสุด)</p>
                  <p>ถ้าแค่อยากสรุปใหม่หลังแก้ข้อความ กดปุ่มลูกศรวน (สรุปใหม่)ที่ก้อนนี้แทนได้เลย</p>`,
                ctx().POPUP_TYPE.CONFIRM, '', { okButton: 'ลบ', cancelButton: 'ยกเลิก' });
                if (!ok) return;
            }
            const cur = state();
            cur.memories = cur.memories.filter(x => x.id !== m.id);
            saveState();
            reconcile({ announce: true });
            syncOverview(); renderManagerList(); refreshUi();
            setTimeout(maybeArcs, 0);
        } else if (t.classList.contains('mh_resum')) {
            if (guardBusy()) return;
            try {
                job = { kind: 'range', label: 'สรุปช่วงนี้ใหม่', done: 0, total: 1, range: `#${m.start}–#${m.end}`, targetId: m.id, targetKind: 'memory' };
                busy = summarizeRange(m.start, m.end, { replaceId: m.id, updateOverview: false });
                renderTopbar();
                await busy;
                const a = markArcStale(state(), m.id);
                if (a) saveState();
                toast.ok(a ? `สรุปช่วงนี้ใหม่แล้ว ภาค "${a.title}" จะถูกเขียนใหม่ตาม` : 'สรุปช่วงนี้ใหม่แล้ว');
            } catch (err) { toast.err(`สรุปไม่สำเร็จ: ${failText(err, `#${m.start}–#${m.end}`)}`, { timeOut: 15000 }); } finally { busy = null; job = null; renderTopbar(); }
            renderManagerList(); refreshUi();
            setTimeout(maybeArcs, 0);
        }
    });

    popup = new Popup(root, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: 'ปิด' });
    const shown = popup.show();
    fitAllKeys(); // sizes need the popup on screen
    await shown;
    managerEl = null;
    refreshUi();
}

async function importDialog() {
    const c = ctx();
    const names = c.getWorldInfoNames?.() ?? [];
    const lastSummary = [...c.chat].reverse().find(m => m?.extra?.memory)?.extra?.memory;
    let chats = [];
    try { chats = await listOtherChats(); } catch (e) { console.warn(LOG, e); }
    const box = document.createElement('div');
    box.className = 'mh_import';
    box.innerHTML = `
      <h3>นำเข้าความจำ</h3>
      <p><b>จากแชทอื่นของตัวละครนี้</b> — ดึงความจำและเรื่องย่อของ Memory Hub จากแชทนั้นมาต่อ</p>
      <select class="text_pole mh_chat"><option value="">— เลือกแชท —</option>${chats.map(x => `<option value="${esc(x.id)}">${esc(x.label)}</option>`).join('')}</select>
      <div class="menu_button mh_go_chat">นำเข้าจากแชท</div>
      <hr>
      <p><b>จากไฟล์</b> — ไฟล์สำรอง (กู้คืนได้ครบ) หรือ JSON ที่ส่งออกไว้ (.json ของ Memory Hub)</p>
      <label class="menu_button mh_file_btn"><i class="fa-solid fa-file-import"></i> เลือกไฟล์ .json<input type="file" class="mh_file" accept=".json,application/json" hidden></label>
      <hr>
      <p><b>จาก lorebook</b> (เช่น ที่ Memory Books สร้างไว้) — ทุกเอนทรีจะกลายเป็นความจำ แล้วถูกดึงตามความเกี่ยวข้องแทนการติดคีย์เวิร์ด</p>
      <select class="text_pole mh_book"><option value="">— เลือก lorebook —</option>${names.map(n => `<option>${esc(n)}</option>`).join('')}</select>
      <label class="checkbox_label"><input type="checkbox" class="mh_skipoff" checked> ข้ามเอนทรีที่ปิดอยู่</label>
      <label class="checkbox_label"><input type="checkbox" class="mh_optimize" checked> จัดระเบียบด้วย AI หลังนำเข้า (ย่อเอนทรีที่ยาว ทำคีย์ใหม่ และสร้างเรื่องย่อถ้ายังไม่มี)</label>
      <div class="menu_button mh_go_book">นำเข้าจาก lorebook</div>
      <small>ทุกครั้งที่นำเข้าจะล้าง HTML ตัดเอนทรีซ้ำ และลบคีย์ที่เป็นชื่อตัวหลักออกให้เอง (ไม่เสีย API) — นำเข้าแล้วให้ถอด lorebook นั้นออกจากแชท/ตัวละคร ไม่งั้นจะถูกส่งซ้ำ</small>
      <hr>
      <p><b>จาก Summarize ในตัวของ SillyTavern</b> — ใช้บทสรุปล่าสุดของแชทนี้เป็นเรื่องย่อ</p>
      <div class="menu_button mh_go_sum ${lastSummary ? '' : 'disabled'}">${lastSummary ? 'ใช้บทสรุปล่าสุดเป็นเรื่องย่อ' : 'แชทนี้ไม่มีบทสรุปของ Summarize'}</div>`;
    let optimizeAfter = false;
    box.querySelector('.mh_file').addEventListener('change', async e => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            const data = JSON.parse(await file.text());
            if (data?.format === BACKUP_FORMAT) await restoreDialog(data);
            else if (data?.format === 'memory-hub-export' && Array.isArray(data.memories)) mergeForeign(data, data.chat || file.name);
            else throw new Error('ไม่ใช่ไฟล์ของ Memory Hub');
        } catch (err) { toast.err(`นำเข้าไฟล์ไม่ได้: ${errText(err)}`); }
        e.target.value = '';
    });
    box.addEventListener('click', async e => {
        const t = e.target;
        if (!(t instanceof Element)) return;
        if (t.closest('.mh_go_chat')) {
            const id = box.querySelector('.mh_chat').value;
            if (!id) return toast.warn('เลือกแชทก่อน');
            try { await importFromChat(id); } catch (err) { toast.err(errText(err)); }
        } else if (t.closest('.mh_go_book')) {
            const name = box.querySelector('.mh_book').value;
            if (!name) return toast.warn('เลือก lorebook ก่อน');
            const { n, skipped } = await importFromBook(name, box.querySelector('.mh_skipoff').checked);
            toast.ok(`นำเข้า ${n} เอนทรีจาก ${name}${skipped ? ` (ข้ามที่ซ้ำ/ว่าง ${skipped})` : ''}`);
            if (n && box.querySelector('.mh_optimize').checked) optimizeAfter = true;
        } else if (t.closest('.mh_go_sum') && lastSummary) {
            state().overview = String(lastSummary);
            saveState();
            toast.ok('ตั้งเป็นเรื่องย่อแล้ว');
        }
    });
    const { Popup, POPUP_TYPE } = c;
    await new Popup(box, POPUP_TYPE.TEXT, '', { okButton: 'ปิด' }).show();
    if (optimizeAfter && !busy) await optimizeImported();
}

// ---------------------------------------------------------------- chat top bar

const TOPBAR_ID = 'extensionTopBar';            // SillyTavern's "Top Info Bar" extension
const TOPBAR_NAME_ID = 'extensionTopBarChatName';
let barBtn = null;
let barPanel = null;
let ownBar = null;

function removeTopbar() {
    barBtn?.remove(); barPanel?.remove(); ownBar?.remove();
}

/** Puts the button in the top bar (before the chat name, like Memory Books) and the panel under it. */
function ensureTopbar() {
    const s = settings();
    if (!s.topbar) { removeTopbar(); return false; }
    let host = document.getElementById(TOPBAR_ID);
    if (host) {
        ownBar?.remove();
    } else {
        if (!s.topbarFallback) { removeTopbar(); return false; }
        const sheld = document.getElementById('sheld');
        const chat = document.getElementById('chat');
        if (!sheld || !chat) return false;
        if (!ownBar) {
            ownBar = document.createElement('div');
            ownBar.id = 'mh_ownbar';
            ownBar.innerHTML = '<span class="mh_ownbar_text"></span>';
        }
        if (ownBar.parentElement !== sheld) sheld.insertBefore(ownBar, chat);
        host = ownBar;
    }
    if (!barBtn) {
        barBtn = document.createElement('div');
        barBtn.id = 'mh_topbar_btn';
        barBtn.className = 'right_menu_button mh_topbtn';
        barBtn.tabIndex = 0;
        barBtn.setAttribute('role', 'button');
        barBtn.innerHTML = `<span class="mh_icon_slot"></span><span class="mh_topbadge"></span>`;
        const toggle = () => { barPanel?.classList.toggle('mh_open'); renderTopbar(); };
        barBtn.addEventListener('click', toggle);
        barBtn.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
    }
    const name = document.getElementById(TOPBAR_NAME_ID);
    if (barBtn.parentElement !== host) {
        if (host === ownBar) host.prepend(barBtn);
        else if (name?.parentElement === host) host.insertBefore(barBtn, name);
        else host.appendChild(barBtn);
    }
    if (!barPanel) {
        barPanel = document.createElement('div');
        barPanel.id = 'mh_topbar_panel';
        bindHubPanel(barPanel);
    }
    if (barPanel.parentElement !== host.parentElement) host.after(barPanel);
    return true;
}

/** The same buttons work in the top bar panel and in the popup from the wand menu. */
function bindHubPanel(el) {
    el.addEventListener('click', e => onHubClick(e, el));
    el.addEventListener('change', e => {
        const sel = e.target.closest?.('.mh_tp_add');
        if (!sel?.value) return;
        const id = sel.value;
        sel.blur(); // let the panel redraw (it waits while a list is open)
        if (setBotModules([...resolveModules().ids, id])) refreshUi();
    });
}

async function onHubClick(e, el) {
    const t = e.target;
    if (!(t instanceof Element)) return;
    const a = t.closest('[data-mh]')?.dataset.mh;
    if (!a) return;
    e.preventDefault();
    if (a === 'close') { if (el === barPanel) barPanel.classList.remove('mh_open'); else closeHubPopup(); }
    else if (a === 'now') await summarizeNow();
    else if (a === 'range') await chooseRangeDialog();
    else if (a === 'carry') await continueInNewChat();
    else if (a === 'open') await openManager();
    else if (a === 'last') await showLastInjection();
    else if (a === 'stop') { cancelRequested = true; toast.info('จะหยุดหลังก้อนที่กำลังทำเสร็จ'); }
    else if (a === 'skip') await skipBlocked();
    else if (a === 'gapskip') await skipGaps();
    else if (a === 'off-chat') toggleOff('chat', !state()?.off);
    else if (a === 'off-bot') toggleOff('bot', !botOff());
    else if (a === 'other-chat') setWithOther(!state()?.withOther);
    else if (a === 'cast') await openCast();
    else if (a === 'timeline') await openTimeline();
    else if (a === 'cast-on') { settings().castEnabled = true; saveSettings(); toast.info('เปิดทะเบียนตัวละครแล้ว'); refreshUi(); }
    else if (a === 'cast-bot') { const off = !botNoCast(); if (setBotNoCast(off)) toast.info(off ? `ไม่ใช้ทะเบียนตัวละครกับ ${botName()} แล้ว` : `ใช้ทะเบียนตัวละครกับ ${botName()} แล้ว`); refreshUi(); }
    else if (a === 'cast-build') await runCastBackfill({});
    else if (a === 'resume') { autoPausedUntil = 0; onMessageReceived(null, 'normal'); }
    else if (a === 'mod-del') {
        const id = t.closest('[data-id]')?.dataset.id;
        if (setBotModules(resolveModules().ids.filter(x => x !== id))) refreshUi();
    }
    renderTopbar();
}

function topbarModulesHtml() {
    const r = resolveModules();
    const on = new Set(r.ids);
    const mods = moduleList();
    const chips = mods.filter(m => on.has(m.id)).map(m => `<span class="mh_tp_chip" title="${esc(moduleTip(m))}">${esc(m.name)}<i class="fa-solid fa-xmark" data-mh="mod-del" data-id="${esc(m.id)}" title="เอาออก"></i></span>`).join('');
    const rest = mods.filter(m => !on.has(m.id));
    const add = rest.length ? `<select class="mh_tp_add" title="เพิ่มโมดูล"><option value="">＋ เพิ่ม</option>${rest.map(m => `<option value="${esc(m.id)}" title="${esc(moduleTip(m))}">${esc(m.name)}</option>`).join('')}</select>` : '';
    return `<div class="mh_tp_mods"><span class="mh_tp_dim">โมดูล (${MOD_FROM_TH[r.from] ?? r.from}):</span> ${chips || '<span class="mh_tp_dim">พื้นฐานอย่างเดียว</span>'} ${add}</div>`;
}

const ago = ts => {
    const m = Math.round((Date.now() - ts) / 60000);
    return m < 1 ? 'เมื่อกี้' : m < 60 ? `${m} นาทีที่แล้ว` : new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
};

const BADGE_THEME = { quote: '--SmartThemeQuoteColor', em: '--SmartThemeEmColor', underline: '--SmartThemeUnderlineColor' };
/** Badge look from the settings: CSS variables + data attributes on the button. */
function applyBadgeLook(s) {
    const st = barBtn.style;
    barBtn.dataset.bstyle = s.badgeStyle;
    barBtn.dataset.bpos = s.badgePos;
    const fg = s.badgeColor === 'custom' ? s.badgeFg : BADGE_THEME[s.badgeColor] ? `var(${BADGE_THEME[s.badgeColor]})` : '';
    const bg = s.badgeColor === 'custom' ? s.badgeBg : '';
    const bd = s.badgeColor === 'custom' ? s.badgeBd : fg;
    const set = (k, v) => (v ? st.setProperty(k, v) : st.removeProperty(k));
    set('--mh-badge-fg', fg);
    set('--mh-badge-bd', bd);
    set('--mh-badge-bg', bg);
    set('--mh-badge-size', `${Number(s.badgeSize) || 9}px`);
    // in place of the icon: large makes the digits about as tall as the icon
    set('--mh-badge-em', `${{ 9: 1, 11: 1.25, 13: 1.6 }[s.badgeSize] ?? 1}em`);
}

// ---------------------------------------------------------------- status for other extensions

/** What Memory Hub is doing right now, for other extensions (Chat Top Bar's island shows a
 *  blinking label from it). 'memoryhub:status' fires on document whenever it changes, and
 *  MemoryHub.status() reads it at any time. */
function hubStatus() {
    const on = !!(busy && job);
    return {
        version: VERSION,
        chatId: ctx().chatId ?? null,
        busy: !!busy,
        kind: on ? job.kind ?? 'summary' : null,   // summary | arc | range | optimize | overview
        label: on ? job.label : busy ? 'กำลังทำงาน' : '',
        range: on ? job.range ?? '' : '',
        done: on ? Math.min(job.done, job.total || 1) : 0,
        total: on ? job.total || 1 : 0,
        queued,
        last: lastJob ? { ok: !!lastJob.ok, text: lastJob.text, at: lastJob.at } : null,
        icon: settings().icon,                       // the icon chosen in the settings, so labels elsewhere match
        iconHtml: iconHtml(settings().icon),
    };
}

let statusKey = '';
function announceStatus() {
    let st;
    try { st = hubStatus(); } catch { return; }
    const key = JSON.stringify(st);
    if (key === statusKey) return;
    statusKey = key;
    document.dispatchEvent(new CustomEvent('memoryhub:status', { detail: st }));
}

function renderTopbar() {
    try { announceStatus(); } catch (err) { console.warn(LOG, 'status', err); }
    renderWand();
    renderHubPopup();
    if (managerEl?.isConnected) { renderManagerHeader(); renderManagerBusy(); }
    if (!ensureTopbar()) return;
    const s = settings();
    const st = state();
    const inChat = !!st;
    barBtn.classList.toggle('mh_busy', !!busy);
    barBtn.classList.toggle('mh_hidden', !inChat);
    const off = inChat && !busy ? offReason(st) : '';
    barBtn.classList.toggle('mh_off', !!off);
    const badge = barBtn.querySelector('.mh_topbadge');
    if (!inChat) { barPanel.classList.remove('mh_open'); if (ownBar) ownBar.classList.add('mh_hidden'); return; }
    ownBar?.classList.remove('mh_hidden');

    const len = ctx().chat.length;
    const pending = Math.max(0, len - 1 - st.lastEnd);
    const failed = lastJob && !lastJob.ok && !busy;
    const backlog = hasBacklog(s, st, len);
    applyBadgeLook(s);
    const inPlace = s.badgeStyle.startsWith('replace');
    const text = s.badgeStyle === 'none' ? '' : busy && job ? `${Math.min(job.done + 1, job.total || 1)}/${job.total || 1}` : (st.lastEnd >= 0 ? `${inPlace ? '' : '#'}${st.lastEnd}` : '');
    badge.textContent = text;
    // in the icon's place the width must stay about two icons wide, or the top bar wraps:
    // long numbers get a smaller font instead (monospace digits are ~0.6em wide)
    const em = { 9: 1, 11: 1.25, 13: 1.6 }[s.badgeSize] ?? 1;
    const room = s.badgeStyle === 'replace-badge' ? 2 : 2.4;
    barBtn.style.setProperty('--mh-fit', String(inPlace && text ? Math.min(1, room / (0.6 * text.length * em)) : 1));
    badge.classList.toggle('mh_bad', !!failed || backlog);
    barBtn.classList.toggle('mh_has_badge', !!badge.textContent);
    barBtn.title = busy ? `Memory Hub: ${job?.label ?? 'กำลังทำงาน'} ${job?.range ?? ''}` : off ? `Memory Hub: ${OFF_TH[off]}` : `Memory Hub: สรุปแล้วถึงข้อความ #${st.lastEnd} · ยังไม่สรุป ${pending}`;
    if (ownBar) ownBar.querySelector('.mh_ownbar_text').textContent = busy ? `${job?.label ?? 'กำลังทำงาน'} ${job?.range ?? ''}` : off ? OFF_TH[off] : `สรุปถึง #${st.lastEnd} · ค้าง ${pending}`;

    applyIcon(barBtn);
    if (barPanel.classList.contains('mh_open')) paintHubPanel(barPanel);
}

/**
 * The registry in the panel: first whether it is on, with the switch; while on,
 * how many, what went last turn, open it, build it from older memories. Off
 * shows nothing more.
 */
function castPanelHtml(st) {
    const s = settings();
    const who = isGroup() ? 'กลุ่ม' : 'บอท';
    if (!s.castEnabled) {
        return `<div class="mh_tp_off mh_tp_cast"><span>ทะเบียนตัวละคร: <b>ปิดอยู่</b> <span class="mh_tp_dim">(ทั้งเครื่อง)</span></span>
          <a href="#" data-mh="cast-on" title="เปิดทะเบียนตัวละครทั้งเครื่อง">เปิดใช้</a></div>`;
    }
    if (botNoCast()) {
        return `<div class="mh_tp_off mh_tp_cast"><span>ทะเบียนตัวละคร: <b>ปิดอยู่</b> <span class="mh_tp_dim">(${who}นี้)</span></span>
          <a href="#" data-mh="cast-bot" title="ใช้ทะเบียนตัวละครกับ${who}นี้อีกครั้ง">เปิดใช้</a></div>`;
    }
    const reg = castRegistry(st);
    const cards = reg?.cards ?? [];
    const sent = lastInjection?.cast?.sent?.length ?? 0;
    const stale = cards.filter(c => c.loreState === 'stale').length;
    const older = castPending(st).length;
    const rows = [`<div class="mh_tp_castrow"><div class="menu_button mh_tp_smallbtn" data-mh="cast"><i class="fa-solid fa-users"></i> เปิดทะเบียน</div><span class="mh_tp_dim">${cards.length} ตัว${sent ? ` · เทิร์นล่าสุดส่ง ${sent} ตัว` : ''}</span></div>`];
    if (!castInPrompt()) rows.push('<div class="mh_tp_dim">ใช้ prompt ที่เขียนเองทั้งหมด จึงไม่มีการจดตัวละครเพิ่ม</div>');
    if (stale) rows.push(`<div class="mh_bad"><i class="fa-solid fa-book"></i> lorebook ถูกแก้หลังจากที่จดไว้ ${stale} ตัว <a href="#" data-mh="cast">ดู</a></div>`);
    if (older && castInPrompt()) rows.push(`<div class="mh_tp_dim">ความจำ ${older} ก้อนที่สรุปก่อนมีทะเบียนยังไม่มีข้อมูลตัวละคร ${busy ? '' : `<a href="#" data-mh="cast-build">สร้างจากความจำเดิม (~${Math.ceil(older / CAST_BATCH)} ครั้ง)</a>`}</div>`);
    return `<div class="mh_tp_off mh_tp_cast"><span>ทะเบียนตัวละคร: <b>เปิดอยู่</b></span>
          <a href="#" data-mh="cast-bot" title="ไม่ใช้ทะเบียนตัวละครกับ${who}นี้ (แปะแท็ก memhub-nocast บนการ์ด) ความจำไม่หาย เปิดกลับได้เสมอ">ปิดกับ${who}นี้</a></div>
        <div class="mh_tp_castinfo">${rows.join('')}</div>`;
}

/** Fills a panel (top bar or wand-menu popup) with the status and buttons of the open chat. */
function paintHubPanel(el) {
    const s = settings();
    const st = state();
    if (!st) return;
    // A rebuild while the module list is open closes it (iOS shows the picker
    // natively and drops it the moment its <select> is replaced).
    const focused = document.activeElement;
    if (focused?.tagName === 'SELECT' && el.contains(focused)) return;
    const len = ctx().chat.length;
    const pending = Math.max(0, len - 1 - st.lastEnd);
    const backlog = hasBacklog(s, st, len);
    const off = !busy ? offReason(st) : '';
    const nextAt = st.lastEnd + s.chunkSize + s.keepRaw;
    let jobHtml;
    if (busy && job) {
        jobHtml = `<div class="mh_tp_job"><i class="fa-solid fa-spinner mh_spin"></i>
          <b>${esc(job.label)}</b> ${esc(job.range ?? '')} <span class="mh_tp_dim">(${Math.min(job.done + 1, job.total || 1)}/${job.total || 1})</span>
          ${job.api ? `<br><span class="mh_tp_dim">ใช้ ${esc(job.api)}${job.attempts > 1 ? ` · API ลำดับ ${job.attempt}/${job.attempts}` : ''}</span>` : ''}
          <a href="#" data-mh="stop" class="mh_tp_stop">หยุด</a></div>`;
    } else {
        jobHtml = '<div class="mh_tp_job mh_tp_dim">ไม่มีงานที่กำลังทำ</div>';
    }
    if (queued) jobHtml += `<div class="mh_tp_dim">รอคิวอีก ${queued} รอบ</div>`;
    if (lastJob && !busy) jobHtml += `<div class="${lastJob.ok ? 'mh_ok' : 'mh_bad'}">${lastJob.ok ? '<i class="fa-solid fa-check"></i>' : '<i class="fa-solid fa-xmark"></i>'} ${esc(lastJob.text)} <span class="mh_tp_dim">· ${ago(lastJob.at)}</span></div>`;
    const blocked = !busy && currentBlocked();
    const gaps = gapsOf(st);
    if (gaps.length) jobHtml += `<div class="mh_bad"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(gapWarning(gaps))} <a href="#" data-mh="range">สรุปช่วงนี้</a> · <a href="#" data-mh="gapskip">ไม่ต้องจำ</a></div>`;
    if (blocked) jobHtml += `<div class="mh_bad"><i class="fa-solid fa-ban"></i> ช่วง #${blocked.start}–#${blocked.end} ถูกตัวกรองเนื้อหาบล็อก สรุปช่วงถัดไปไม่ได้จนกว่าจะผ่านช่วงนี้ <a href="#" data-mh="skip">ข้ามช่วงนี้ (เขียนเอง)</a></div>`;
    const paused = !busy && s.mode !== 'manual' && autoPausedUntil > len;
    const modeLine = !s.enabled ? 'Memory Hub ปิดอยู่'
        : off ? `${OFF_TH[off]}: ไม่สรุปเอง ไม่ถาม ไม่เตือน (กด "สรุปเดี๋ยวนี้" เองได้)`
        : paused ? `สรุปอัตโนมัติพักไว้หลังล้มเหลว จนถึงข้อความ #${autoPausedUntil - 1} <a href="#" data-mh="resume">ลองตอนนี้</a>`
        : s.mode === 'manual' ? 'โหมดสรุปเอง: กด "สรุปเดี๋ยวนี้" เมื่อต้องการ'
        : s.mode === 'semi' ? `กึ่งอัตโนมัติ: จะถามก่อนสรุปเมื่อแชทถึงข้อความ #${Math.max(nextAt, (st.remindAt ?? 0) - 1)}`
        : `สรุปอัตโนมัติรอบถัดไปเมื่อแชทถึงข้อความ #${nextAt}`;
    const html = `
      <div class="mh_tp_head"><b><span class="mh_icon_slot"></span> Memory Hub</b> <span class="mh_tp_dim">${esc(botName())}</span>
        <i class="fa-solid fa-xmark mh_tp_close" data-mh="close" title="ปิด"></i></div>
      <div class="mh_tp_stat">สรุปแล้วถึงข้อความ <b>#${st.lastEnd}</b> จากทั้งหมด ${len} · ยังไม่สรุป <b>${pending}</b> · ความจำ ${st.memories.length} ก้อน${st.arcs.length ? ` · ${st.arcs.length} ภาค` : ''}</div>
      ${s.style === 'custom' ? '<div class="mh_tp_dim">Prompt สรุป: เขียนเองทั้งหมด</div>' : topbarModulesHtml()}
      <div class="mh_tp_dim">${modeLine}</div>
      <div class="mh_tp_off">ไม่ต้องจำ:
        <label data-mh="off-chat"><input type="checkbox"${st.off ? ' checked' : ''}> แชทนี้</label>
        <label data-mh="off-bot"><input type="checkbox"${botOff() ? ' checked' : ''}> ${isGroup() ? 'กลุ่ม' : 'บอท'}นี้ทุกแชท</label></div>
      <div class="mh_tp_off" title="แชทนี้มีสรุปภาพรวมจากที่อื่นอยู่แล้ว (เช่น ใน prompt ของการ์ด): ไม่ส่งเรื่องย่อของ Memory Hub ซ้ำ ความจำที่ดึงยังส่งตามปกติ">
        <label data-mh="other-chat"><input type="checkbox"${st.withOther ? ' checked' : ''}> มีสรุปจากที่อื่นแล้ว: ไม่ส่งเรื่องย่อซ้ำ</label></div>
      ${castPanelHtml(st)}
      ${timelineClockLine(st) ? `<div class="mh_tp_tl"><i class="fa-solid fa-clock"></i> เวลาในเรื่อง: <b>${esc(timelineClockLine(st))}</b> <a href="#" data-mh="timeline">ไทม์ไลน์</a></div>` : ''}
      ${backlog ? `<div class="mh_bad"><i class="fa-solid fa-triangle-exclamation"></i> ค้าง ${pending} ข้อความ ถูกส่งเต็มทุกเทิร์น และข้อความเก่าอาจหลุดจาก context ก่อนถูกจำ <a href="#" data-mh="now">สรุปเลย</a></div>` : ''}
      ${jobHtml}
      <div class="mh_tp_btns">
        <div class="menu_button${busy ? ' disabled' : ''}" data-mh="now"><i class="fa-solid fa-wand-magic-sparkles"></i> สรุปเดี๋ยวนี้</div>
        <div class="menu_button${busy ? ' disabled' : ''}" data-mh="carry"><i class="fa-solid fa-forward"></i> สรุป + ขึ้นแชทใหม่</div>
        <div class="menu_button" data-mh="open"><i class="fa-solid fa-book-open"></i> คลังความจำ</div>
        <div class="menu_button${busy ? ' disabled' : ''}" data-mh="range"><i class="fa-solid fa-arrows-left-right-to-line"></i> สรุปช่วง…</div>
        <div class="menu_button" data-mh="last"><i class="fa-solid fa-eye"></i> ส่งอะไรไปล่าสุด</div>
      </div>`;
    // only touch the DOM when something changed (this runs every 2 s)
    if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
    applyIcon(el);
}

// ---------------------------------------------------------------- wand menu

// For people without the chat top bar: "Memory Hub" in the wand menu opens the
// same panel in a popup, with the number of memories of the open chat.
let hubPop = null; // { el, popup } while the popup is open

function ensureWand() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return null;
    let item = document.getElementById('mh_wand_item');
    if (item && item.parentElement === menu) return item;
    if (!item) {
        item = document.createElement('div');
        item.id = 'mh_wand_item';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.tabIndex = 0;
        item.setAttribute('role', 'listitem');
        item.innerHTML = '<span class="mh_icon_slot mh_wand_icon"></span><span>Memory Hub</span><span class="mh_wand_count"></span>';
        const open = () => { $(menu).hide(); openHubPopup(); };
        item.addEventListener('click', open);
        item.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
    }
    menu.appendChild(item);
    return item;
}

function renderWand() {
    const item = ensureWand();
    if (!item) return;
    const st = state();
    const n = st?.memories.length ?? 0;
    const count = item.querySelector('.mh_wand_count');
    const text = n ? String(n) : '';
    if (count.textContent !== text) count.textContent = text;
    item.title = !st ? 'Memory Hub: เปิดแชทก่อน'
        : `Memory Hub: ความจำ ${n} ก้อน${st.arcs.length ? ` · ${st.arcs.length} ภาค` : ''} · สรุปแล้วถึงข้อความ #${st.lastEnd}`;
    applyIcon(item);
}

async function openHubPopup() {
    if (!state()) return toast.warn('เปิดแชทก่อน');
    if (hubPop) return;
    const { Popup, POPUP_TYPE } = ctx();
    const el = document.createElement('div');
    el.className = 'mh_hubpop';
    bindHubPanel(el);
    const popup = new Popup(el, POPUP_TYPE.TEXT, '', { okButton: 'ปิด', allowVerticalScrolling: true });
    hubPop = { el, popup };
    const shown = popup.show(); // show first: an error while drawing must not keep it closed
    try { paintHubPanel(el); } catch (err) { console.error(LOG, 'hub popup', err); toast.err(`แสดงแผงไม่สำเร็จ: ${errText(err)}`); }
    try { await shown; } finally { if (hubPop?.el === el) hubPop = null; }
}

function closeHubPopup() {
    const p = hubPop;
    hubPop = null;
    if (!p) return;
    if (typeof p.popup.completeCancelled === 'function') p.popup.completeCancelled();
    else p.popup.complete(ctx().POPUP_RESULT?.CANCELLED ?? null);
}

function renderHubPopup() {
    if (!hubPop) return;
    if (!hubPop.el.isConnected) { hubPop = null; return; }
    if (!state()) { closeHubPopup(); return; }
    paintHubPanel(hubPop.el);
}

// ---------------------------------------------------------------- init

function registerCommands() {
    const { SlashCommandParser, SlashCommand } = ctx();
    if (!SlashCommandParser || !SlashCommand) return;
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'memhub',
        callback: async () => { await openManager(); return ''; },
        helpString: 'เปิดคลังความจำของ Memory Hub',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'memhub-now',
        callback: async () => { await summarizeNow(); return ''; },
        helpString: 'Memory Hub: สรุปข้อความที่ยังไม่ได้สรุปทันที',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'memhub-range',
        callback: async (_args, value) => {
            const m = String(value ?? '').match(/(\d+)\D+(\d+)/);
            if (m) await summarizeChosenRange(Number(m[1]), Number(m[2]));
            else await chooseRangeDialog();
            return '';
        },
        helpString: 'Memory Hub: สรุปข้อความช่วงที่เลือกเป็นความจำ 1 ก้อน เช่น <code>/memhub-range 40-75</code> (ไม่ใส่เลขจะเปิดหน้าต่างให้เลือก)',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'memhub-arcs',
        callback: async () => { if (!state()) toast.warn('เปิดแชทก่อน'); else await runArcs({ force: true }); return ''; },
        helpString: 'Memory Hub: รวมความจำที่ยังไม่เข้าภาคเป็นภาค (ต้องมีอย่างน้อยครึ่งภาค) และสร้างภาคที่ค้างใหม่',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'memhub-cast',
        callback: async () => { await openCast(); return ''; },
        helpString: 'Memory Hub: เปิดทะเบียนตัวละครของแชทนี้ (ใครเป็นใคร ตอนนี้เป็นยังไง)',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'memhub-timeline',
        callback: async () => { await openTimeline(); return ''; },
        helpString: 'Memory Hub: เปิดนาฬิกาเรื่องและไทม์ไลน์แบบต่อท้ายของแชทนี้',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'memhub-export',
        callback: async () => { await exportDialog(); return ''; },
        helpString: 'Memory Hub: ส่งออกคลังความจำของแชทนี้ (Markdown / JSON)',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'memhub-backup',
        callback: async (_args, value) => { await saveBackup({ all: lc(value) !== 'chat' }); return ''; },
        helpString: 'Memory Hub: ดาวน์โหลดไฟล์สำรองความจำของทุกแชทของบอทนี้ (<code>/memhub-backup chat</code> = เฉพาะแชทนี้) กู้คืนที่ นำเข้า → จากไฟล์',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'memhub-off',
        callback: async (_args, value) => {
            const words = lc(value).split(/\s+/).filter(Boolean);
            const scope = words.includes('bot') ? 'bot' : 'chat';
            const now = scope === 'bot' ? botOff() : !!state()?.off;
            const on = words.includes('on') ? false : words.includes('off') ? true : !now;
            if (on !== now) toggleOff(scope, on);
            return '';
        },
        helpString: 'Memory Hub: สลับ "ไม่ต้องจำ" ของแชทนี้ (<code>/memhub-off bot</code> = บอทนี้ทุกแชท) ต่อท้ายด้วย <code>off</code> = ไม่จำ, <code>on</code> = กลับมาจำ เช่น <code>/memhub-off bot off</code>',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'memhub-continue',
        callback: async () => { await continueInNewChat(); return ''; },
        helpString: 'Memory Hub: เริ่มแชทใหม่ต่อเรื่องเดิม พกความจำไปด้วย',
    }));
}

// ---------------------------------------------------------------- version check + hard refresh
//
// SillyTavern loads extension files by a fixed URL, and browsers (and home-screen web apps on
// iOS, which rarely reload for real) keep the old files cached after "Update". Compare with the
// manifest on the server; if it is newer, say so, and offer to refetch every file and reload.

const BASE_URL = new URL('.', import.meta.url);
/** Every file of the extension, so a hard refresh can replace all of them in the browser cache. */
const FILES = ['index.js', 'lib.js', 'modules.js', 'theme-palette.js', 'style.css', 'manifest.json'];
let remoteVersion = '';
let versionCheckedAt = 0;
let versionToastShown = false;
const newerVersion = (a, b) => {
    const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
    return false;
};
async function fetchRemoteVersion() {
    try {
        const res = await fetch(new URL('manifest.json', BASE_URL), { cache: 'no-store' });
        if (!res.ok) return '';
        return String((await res.json())?.version ?? '');
    } catch { return ''; }
}
/** The "running vX · installed vY" line with its two buttons; put it anywhere in the UI. */
function versionLineHtml() {
    return `<div class="mh_verline">ที่รันอยู่: <b>v${VERSION}</b> <span data-mh-remote></span>
        <div class="mh_verbtns"><div class="menu_button" data-mh-check><i class="fa-solid fa-rotate"></i> เช็คเวอร์ชัน</div><div class="menu_button" data-mh-reload><i class="fa-solid fa-cloud-arrow-down"></i> โหลดเวอร์ชันล่าสุด</div></div></div>`;
}
function showRemoteVersion(scope = document) {
    const stale = remoteVersion && newerVersion(remoteVersion, VERSION);
    scope.querySelectorAll('[data-mh-remote]').forEach(el => {
        el.innerHTML = !remoteVersion ? '' : stale
            ? `· ติดตั้งไว้ <b>v${esc(remoteVersion)}</b> <span class="mh_stale">ยังไม่ได้โหลด กด “โหลดเวอร์ชันล่าสุด”</span>`
            : '· เป็นเวอร์ชันล่าสุดที่ติดตั้งไว้แล้ว';
    });
}
async function checkForNewVersion(force = false) {
    if (!force && Date.now() - versionCheckedAt < 10 * 60_000) return remoteVersion;
    versionCheckedAt = Date.now();
    remoteVersion = await fetchRemoteVersion();
    showRemoteVersion();
    if (remoteVersion && newerVersion(remoteVersion, VERSION) && !versionToastShown) {
        versionToastShown = true;
        // Already refetched every file for this version and still behind: the files themselves
        // disagree (the code's VERSION was not bumped), not the cache. Reloading again would loop.
        if (sessionGet(RELOADED_KEY) === remoteVersion) {
            console.warn(LOG, `manifest says v${remoteVersion} but the loaded code says v${VERSION}, even after a fresh reload`);
            return remoteVersion;
        }
        globalThis.toastr?.info(`ติดตั้ง v${esc(remoteVersion)} ไว้แล้ว แต่หน้านี้ยังรัน v${VERSION} อยู่<br>แตะที่นี่เพื่อโหลดเวอร์ชันใหม่`, 'Memory Hub', {
            timeOut: 0, extendedTimeOut: 0, closeButton: true, escapeHtml: false, onclick: () => reloadWithFreshFiles(),
        });
    }
    return remoteVersion;
}
const RELOADED_KEY = 'memoryHub.reloadedFor';
const sessionGet = k => { try { return sessionStorage.getItem(k); } catch { return null; } };
async function reloadWithFreshFiles() {
    try { if (remoteVersion) sessionStorage.setItem(RELOADED_KEY, remoteVersion); } catch { /* private mode */ }
    try {
        globalThis.toastr?.info('กำลังดึงไฟล์ใหม่…', 'Memory Hub', { timeOut: 2000 });
        // cache: 'reload' fetches from the server and overwrites the browser's cached copy,
        // so the page reload below runs the new files
        await Promise.all(FILES.map(f => fetch(new URL(f, BASE_URL), { cache: 'reload' }).catch(() => null)));
    } finally {
        location.reload();
    }
}
function watchVersion() {
    document.addEventListener('click', e => {
        const t = e.target instanceof Element ? e.target : null;
        if (t?.closest('[data-mh-reload]')) reloadWithFreshFiles();
        else if (t?.closest('[data-mh-check]')) checkForNewVersion(true);
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForNewVersion(); });
    setTimeout(() => checkForNewVersion(true), 3000);
}

jQuery(() => {
    // สีที่อ่านออกเสมอ: แผงข้อมูลทึบ สีเน้นตัดกับพื้นจริง (ดู theme-palette.js)
    try { installThemePalette({ prefix: 'mhub', colors: { 'ok-text': '#3fb950', 'bad-text': '#e5484d', 'warn-text': '#f5a524' } }); } catch (err) { console.warn('[Memory Hub] theme palette', err); }
    globalThis.MemoryHub = { version: VERSION, status: hubStatus };
    try {
        settings();
        renderSettings();
        watchVersion();
        registerCommands();
        const { eventSource, eventTypes: E } = ctx();
        eventSource.on(E.MESSAGE_RECEIVED, onMessageReceived);
        eventSource.on(E.MESSAGE_RECEIVED, () => renderTopbar());
        eventSource.on(E.MESSAGE_RECEIVED, () => setTimeout(checkOtherSummary, 1500));
        eventSource.on(E.MESSAGE_SENT, () => renderTopbar());
        if (E.APP_READY) eventSource.on(E.APP_READY, () => renderTopbar());
        renderWand();
        // the Top Info Bar may load after us, or be switched on/off later
        setInterval(() => { if (settings().topbar || hubPop) renderTopbar(); else { renderWand(); announceStatus(); } }, 2000);
        eventSource.on(E.MESSAGE_DELETED, () => reconcile({ announce: true }));
        // a lorebook saved or switched: the registry looks again before the next turn
        for (const ev of [E.WORLDINFO_UPDATED, E.WORLDINFO_SETTINGS_UPDATED, E.CHARACTER_EDITED]) if (ev) eventSource.on(ev, () => { lore.dirty = true; });
        eventSource.on(E.CHAT_CHANGED, () => {
            lore.dirty = true;
            clearPrompts();
            lastInjection = null;
            cancelRequested = true;
            autoPausedUntil = 0;
            backlogWarned = 0;
            migrateBotModules();
            reconcile({ announce: true });
            refreshUi();
            checkForNewVersion();
            // an old long chat may be offered arcs; let the chat settle first
            const opened = ctx().chatId;
            setTimeout(() => { if (ctx().chatId === opened) maybeArcs(); }, 2500);
            setTimeout(() => { if (ctx().chatId === opened) maybeCastBackfill(); }, 4000);
            setTimeout(() => { if (ctx().chatId === opened) checkOtherSummary(); }, 1000);
        });
        console.log(LOG, `v${VERSION} loaded`);
    } catch (e) {
        console.error(LOG, 'init failed', e);
    }
});
