export const MODULE = 'memory_hub';
/** Source id: the main API, asked the way a chat turn is (preset, card, messages as turns). */
export const PRESET_SRC = 'main-preset';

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

const RECALL_TEMPLATE_V1 = '[Memories from earlier in the story that matter now]\n{{memories}}';
const RECALL_TEMPLATE = '[Memories from earlier in the story that matter now. Older ones may be outdated: when one conflicts with the story so far or a newer memory, the newer one wins.]\n{{memories}}';

export const DEFAULTS = Object.freeze({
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
    timelineSendAll: false, // opt-in: inject full timeline every turn regardless of token budget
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

export const ctx = () => SillyTavern.getContext();

export function settings() {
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
export const saveSettings = () => ctx().saveSettingsDebounced();

/** @returns {{v:number, memories:any[], arcs:any[], overview:string, lastEnd:number, skips?:Array<[number, number]>, baseOverview?:string, chain?:string[]}|null} */
export function state() {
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
export const saveState = () => ctx().saveMetadataDebounced();
