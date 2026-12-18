/*
 * Memory Hub — pure helpers (no SillyTavern imports, unit-testable in Node).
 *
 * Recall is lexical, not vector: BM25 over word tokens. Thai has no spaces, so
 * words come from the browser's own word breaker (Intl.Segmenter); query and
 * memories go through the same breaker, so even names it splits oddly
 * (โน|เอ|ล) still match each other. Words that appear in most memories (the
 * main characters' names, "said", ...) get almost no weight from the IDF term,
 * which is exactly what keyword lorebooks cannot do.
 */

const THAI = /[฀-๿]/;

const STOPWORDS = new Set([
    // English
    'the', 'and', 'of', 'to', 'a', 'an', 'in', 'is', 'was', 'were', 'he', 'she', 'it', 'that', 'his', 'her', 'him',
    'you', 'your', 'i', 'me', 'my', 'we', 'our', 'with', 'for', 'on', 'as', 'at', 'but', 'not', 'they', 'them',
    'their', 'this', 'be', 'are', 'had', 'have', 'has', 'do', 'did', 'so', 'if', 'or', 'from', 'by', 'into', 'out',
    'up', 'down', 'then', 'than', 'just', 'there', 'what', 'when', 'who', 'how', 'all', 'can', 'will', 'would',
    'could', 'about', 'over', 'its', 'been', 'one', 'no', 'yes', 'said', 'says',
    // Thai function words
    'ที่', 'และ', 'ของ', 'ใน', 'ไม่', 'ได้', 'ให้', 'ก็', 'จะ', 'แล้ว', 'เป็น', 'มี', 'กับ', 'นั้น', 'นี้', 'ว่า',
    'อยู่', 'ไป', 'มา', 'คือ', 'แต่', 'หรือ', 'เขา', 'เธอ', 'ฉัน', 'ผม', 'คุณ', 'กัน', 'อย่าง', 'เมื่อ', 'จาก',
    'ถึง', 'ตัว', 'ขึ้น', 'ลง', 'ออก', 'เข้า', 'ด้วย', 'ยัง', 'อีก', 'ก่อน', 'หลัง', 'ทำ', 'เลย', 'นะ', 'ค่ะ',
    'ครับ', 'คะ', 'จ้ะ', 'การ', 'ความ', 'โดย', 'เพื่อ', 'ซึ่ง', 'แค่', 'ทั้ง', 'ๆ', 'เอง', 'นั่น', 'นี่', 'พูด',
]);

let segmenter = null;
try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
        segmenter = new Intl.Segmenter('th', { granularity: 'word' });
    }
} catch { segmenter = null; }

export const hasSegmenter = () => !!segmenter;

/** @param {string} text @returns {string[]} */
export function tokenize(text) {
    const s = String(text ?? '').toLowerCase();
    const out = [];
    const push = w => {
        if (w.length < 2) return;
        if (STOPWORDS.has(w)) return;
        if (/^\d+$/.test(w)) return;
        out.push(w);
    };
    if (segmenter) {
        for (const seg of segmenter.segment(s)) {
            if (seg.isWordLike) push(seg.segment);
        }
        return out;
    }
    // Fallback: split on non-letters; Thai runs become character bigrams.
    for (const run of s.split(/[^\p{L}\p{N}\p{M}]+/u)) {
        if (!run) continue;
        if (THAI.test(run)) {
            for (let i = 0; i < run.length - 1; i++) push(run.slice(i, i + 2));
        } else {
            push(run);
        }
    }
    return out;
}

/**
 * Drops unpaired UTF-16 surrogates, which JSON.stringify turns into bare \ud8xx
 * escapes that strict UTF-8 JSON parsers (like Rust's serde_json in TauriTavern)
 * reject with "unexpected end of hex escape". Valid surrogate pairs stay intact.
 */
export function stripLoneSurrogates(text) {
    return String(text ?? '').replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, m => (m.length === 2 ? m : ''));
}

/** Slices to at most `maxChars` UTF-16 code units without splitting a surrogate pair. */
export function safeSlice(text, maxChars) {
    const s = String(text ?? '');
    if (!(maxChars > 0) || s.length <= maxChars) return s;
    let end = maxChars;
    const c = s.charCodeAt(end - 1);
    if (c >= 0xD800 && c <= 0xDBFF) end--;
    return s.slice(0, end);
}

/**
 * Removes markup that costs tokens but carries no story: <style>/<script>
 * blocks, HTML comments, tags, and runs of whitespace.
 */
export function cleanText(text, maxChars = 0) {
    let s = stripLoneSurrogates(text)
        .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/[ \t\f\v]+/g, ' ')
        .replace(/ *\n[ \n]*/g, '\n')
        .trim();
    if (maxChars > 0 && s.length > maxChars) s = safeSlice(s, maxChars).trimEnd() + ' …';
    return s;
}

/**
 * Parses the summarizer's answer. Tolerates missing closing tags, <think>
 * blocks, code fences and a model that ignored the format altogether.
 * @returns {{title:string, keys:string[], text:string, overview:string}}
 */
export function parseSummary(raw) {
    let txt = stripLoneSurrogates(raw)
        .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
        .replace(/```[a-z]*\n?/gi, '')
        .trim();

    const ovMatch = /<overview>([\s\S]*?)(?:<\/overview>|$)/i.exec(txt);
    const overview = ovMatch ? ovMatch[1].trim() : '';
    if (ovMatch) txt = (txt.slice(0, ovMatch.index) + txt.slice(ovMatch.index + ovMatch[0].length)).trim();

    const memMatch = /<memory>([\s\S]*?)(?:<\/memory>|$)/i.exec(txt);
    let body = (memMatch ? memMatch[1] : txt).trim();
    // the cast registry's lines come off first, so they never end up in the memory's text
    const castPart = takeCast(body);
    body = castPart.rest;

    let title = '';
    let keys = [];
    const t = /^\s*(?:title|ชื่อ)\s*[:：]\s*(.+)$/im.exec(body);
    if (t) { title = t[1].trim(); body = body.replace(t[0], ''); }
    const k = /^\s*(?:keys?|keywords?|คีย์)\s*[:：]\s*(.+)$/im.exec(body);
    if (k) {
        keys = k[1].split(/[,，、;|]/).map(x => x.trim().replace(/^["'`]|["'`]$/g, '')).filter(Boolean);
        body = body.replace(k[0], '');
    }
    // "facts:" carries who-is-who and agreements; it becomes the first bullet
    let facts = '';
    const f = /^\s*(?:facts?|ข้อเท็จจริง)\s*[:：][ \t]*(.*)$/im.exec(body);
    if (f) {
        let span = f[0];
        let v = f[1].trim();
        if (!v) {
            const next = /^\r?\n[ \t]*([^\r\n]+)/.exec(body.slice(f.index + f[0].length));
            if (next && !OTHER_HEAD.test(next[1])) {
                span += next[0];
                v = next[1].replace(/^\s*[-*•]\s*/, '').trim();
            }
        }
        body = body.replace(span, '');
        if (v && !isEmptyValue(v) && !/^<.*>$/.test(v)) facts = v;
    }
    body = body.replace(/^\s*(?:summary|สรุป)\s*[:：]\s*/im, '').trim();
    if (facts) body = `- ${facts}\n${body}`.trim();

    return { title: safeSlice(title, 120), keys: [...new Set(keys)].slice(0, 12), text: body, overview, cast: castPart.cast, where: castPart.where };
}

// ---------------------------------------------------------------- cast registry (ทะเบียนตัวละคร)
//
// Each memory carries what changed for the characters in its stretch of the
// story (mem.cast, a "delta"). The registry is never stored: it is folded from
// those deltas in story order, so a branch, a deleted memory or a memory
// summarized again leaves the registry right by itself.

/** A name in the form used to compare names. */
export const castKey = name => String(name ?? '')
    .normalize('NFC')
    .replace(/^[\s"'“”‘’(*_]+|[\s"'“”‘’)*_.。,]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();

// field names the model may use, to ours
const CAST_FIELD = {
    name: 'name', ชื่อ: 'name',
    was: 'was', เดิม: 'was', formerly: 'was',
    aka: 'aka', alias: 'aka', aliases: 'aka', 'also known as': 'aka', ชื่อเรียก: 'aka', ชื่ออื่น: 'aka',
    role: 'role', บทบาท: 'role',
    look: 'look', looks: 'look', appearance: 'look', หน้าตา: 'look',
    voice: 'voice', speech: 'voice', 'speaks': 'voice', วิธีพูด: 'voice',
    place: 'place', at: 'place', where: 'place', location: 'place', อยู่ที่: 'place',
    now: 'now', status: 'now', state: 'now', ตอนนี้: 'now',
    ties: 'ties', relations: 'ties', relationship: 'ties', ความสัมพันธ์: 'ties',
    origin: 'origin', ที่มา: 'origin',
    tier: 'tier', ระดับ: 'tier',
    gone: 'gone',
    sync: 'sync',
};
const CAST_TEXT = ['role', 'look', 'voice', 'place', 'now', 'ties'];
const EMPTY_VALUE = /^[(\[]?(?:none|n\/a|-|—|\?|ไม่มี|unknown|not (?:mentioned|specified|stated|given|described)|unspecified|unclear|ไม่ทราบ(?:แน่ชัด)?|ยังไม่ทราบ|ไม่ระบุ|ไม่ได้ระบุ|ยังไม่ระบุ|ไม่ปรากฏ|ไม่ชัดเจน|same|unchanged|ไม่เปลี่ยน(?:แปลง)?)[)\]]?\.?$/i;
const isEmptyValue = s => EMPTY_VALUE.test(String(s ?? '').replace(/^[\s"'“”*_`]+|[\s"'“”*_`]+$/g, ''));
const CAST_HEAD = /^\s*(?:cast|characters|ตัวละคร)\s*[:：]\s*(.*)$/i;
const WHERE_HEAD = /^\s*(?:where|scene|สถานที่)\s*[:：]\s*(.*)$/i;
const OTHER_HEAD = /^\s*(?:title|ชื่อ|keys?|keywords?|คีย์|facts?|ข้อเท็จจริง|summary|สรุป|where|scene|สถานที่|cast|characters|ตัวละคร)\s*[:：]/i;

/** One "- Name | field: value | …" line. @returns {object|null} */
export function parseCastLine(line) {
    const parts = String(line ?? '').replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').split('|').map(x => x.trim()).filter(Boolean);
    if (!parts.length) return null;
    const d = {};
    parts.forEach((p, i) => {
        const m = /^([^:：]{1,24})[:：]\s*(.*)$/.exec(p);
        const f = m ? CAST_FIELD[m[1].trim().toLowerCase()] : null;
        if (!f) { if (i === 0) d.name = p; return; }
        const v = safeSlice(m[2].trim(), 240);
        if (!v || isEmptyValue(v)) return;
        if (f === 'aka') d.aka = [...new Set([...(d.aka ?? []), ...v.split(/[,，、;/]/).map(x => x.trim()).filter(x => x && !isEmptyValue(x))])];
        else if (f === 'origin') { if (/new|invent|สร้าง|ใหม่|original/i.test(v)) d.origin = 'new'; else if (/canon|source|ต้นฉบับ|lore/i.test(v)) d.origin = 'canon'; }
        else if (f === 'tier') { if (/major|main|important|สำคัญ|หลัก/i.test(v)) d.tier = 'major'; else if (/minor|extra|passer|ประกอบ|รอง/i.test(v)) d.tier = 'minor'; }
        else if (f === 'gone') { if (/dead|died|killed|ตาย|เสียชีวิต/i.test(v)) d.gone = 'dead'; else if (/left|gone|away|ออก|จาก/i.test(v)) d.gone = 'left'; else if (/^(?:no|back|alive|returned|กลับ)/i.test(v)) d.gone = ''; }
        else if (f === 'sync') { if (/^(?:yes|true|y|ใช่|1)/i.test(v)) d.sync = true; }
        else d[f] = v;
    });
    d.name = String(d.name ?? '').replace(/^[\s"'“”*_]+|[\s"'“”*_]+$/g, '').trim();
    if (!d.name || d.name.length > 60 || isEmptyValue(d.name)) return null;
    if (d.was && castKey(d.was) === castKey(d.name)) delete d.was;
    return d;
}

/**
 * Takes the "where:" line and the "cast:" block out of a memory's body. The
 * block runs from "cast:" over the bullet lines after it, up to the next
 * heading or a line that is not a bullet, so it may sit before or after summary.
 * @returns {{rest:string, cast:object[], where:string}}
 */
export function takeCast(body) {
    const lines = String(body ?? '').split('\n');
    const keep = [];
    const cast = [];
    let where = '';
    let inCast = false;
    for (const line of lines) {
        const w = WHERE_HEAD.exec(line);
        if (w) { inCast = false; const v = w[1].trim(); if (v && !isEmptyValue(v)) where = safeSlice(v, 120); continue; }
        const c = CAST_HEAD.exec(line);
        if (c) {
            const v = c[1].trim();
            inCast = !isEmptyValue(v); // "cast: none" opens no block
            if (v && inCast) { const d = parseCastLine(v); if (d) cast.push(d); }
            continue;
        }
        if (inCast) {
            const t = line.trim();
            if (!t) continue;
            if (/^\s*(?:[-*•]|\d+[.)])\s+/.test(line) && !OTHER_HEAD.test(line)) { const d = parseCastLine(line); if (d) cast.push(d); continue; }
            if (isEmptyValue(t)) { inCast = false; continue; } // "cast:\nnone" (no bullet)
            inCast = false;
        }
        keep.push(line);
    }
    return { rest: keep.join('\n').trim(), cast, where };
}

/**
 * The answer to a registry backfill: one <cast n="i"> block per memory.
 * @returns {Map<number, {cast:object[], where:string, closed:boolean}>} memory number (1-based) -> its notes
 */
export function parseCastBatch(raw) {
    const out = new Map();
    const re = /<cast\s+n\s*=\s*["']?(\d+)["']?\s*>([\s\S]*?)(<\/cast>|(?=<cast\s)|$)/gi;
    const text = String(raw ?? '');
    for (let m; (m = re.exec(text));) {
        if (!m[0]) { re.lastIndex++; continue; }
        const n = Number(m[1]);
        if (!n || out.has(n)) continue;
        const { cast, where } = takeCast(m[2]);
        // closed: the block ends before the answer does (a cut answer leaves the last one open)
        out.set(n, { cast, where, closed: !!m[3] || re.lastIndex < text.length });
    }
    return out;
}

/**
 * The registry: every memory's cast delta, folded in story order.
 * A field written later replaces the earlier one; aliases add up; `was`
 * (and a known alias) joins a line to the card it names; `sync` starts the
 * card over. Names in `exclude` ({{user}}, the bot itself) never get a card.
 * @param {Array<{id:string, cast?:object[]}>} memories in story order
 * @param {{exclude?:string[], merges?:Object<string,string>, edits?:Object<string,object>}} [opt]
 * @returns {{cards:object[], keys:Map<string,string>, ambiguous:Set<string>}}
 *   keys: every name and alias (castKey) -> card id; ambiguous: aliases two cards share
 */
export function foldCast(memories, { exclude = [], merges = {}, edits = {} } = {}) {
    const ban = new Set([...exclude, '{{user}}', '{{char}}', 'user', 'char'].map(castKey).filter(Boolean));
    // "start over from the lorebook": a card's notes up to this memory no longer count
    const memIdx = new Map((memories ?? []).map((m, i) => [m?.id, i]));
    const resetAt = new Map(Object.entries(edits ?? {}).filter(([, e]) => e?.resetAt && memIdx.has(e.resetAt)).map(([id, e]) => [id, memIdx.get(e.resetAt)]));
    const cards = new Map();
    const keys = new Map();
    const ambiguous = new Set();
    const claim = (k, id) => {
        if (!k || ban.has(k)) return;
        const had = keys.get(k);
        if (had === undefined) keys.set(k, id);
        else if (had !== id) ambiguous.add(k);
    };
    (memories ?? []).forEach((mem, idx) => {
        if (!Array.isArray(mem?.cast)) return;
        for (const d of mem.cast) {
            const nk = castKey(d?.name);
            if (!nk || ban.has(nk)) continue;
            let id = merges[nk] ?? keys.get(nk);
            // a name never seen before, joined to a card by `was` or an alias, is the name the story uses now
            const fresh = id === undefined;
            if (id === undefined && d.was) id = merges[castKey(d.was)] ?? keys.get(castKey(d.was));
            // an alias joins a new name to a card only when it is that card's own name (Strider -> Aragorn);
            // a title two people can share ("Captain") must not merge them
            if (id === undefined) for (const a of d.aka ?? []) {
                const ak = castKey(a);
                const to = merges[ak] ?? keys.get(ak);
                if (to !== undefined && castKey(cards.get(to)?.name) === ak) { id = to; break; }
            }
            id = id ?? nk;
            // a merge may point at a card whose own first note comes later: it starts here
            let card = cards.get(id);
            if (!card) {
                card = { id, name: d.name, aka: [], first: mem.id, firstIdx: idx, seen: 0, memIds: [], set: {} };
                cards.set(id, card);
            }
            const addAka = n => { const k = castKey(n); if (k && k !== castKey(card.name) && !card.aka.some(x => castKey(x) === k)) card.aka.push(String(n).trim()); };
            // a description that just got a name, or a real name revealed: the new name takes over, the old one stays as an alias
            if (fresh && castKey(card.name) !== nk) { const was = card.name; card.name = d.name; card.aka = card.aka.filter(x => castKey(x) !== nk); addAka(was); }
            const skip = (resetAt.get(card.id) ?? -1) >= idx;
            if (d.sync && !skip) { for (const f of CAST_TEXT) { delete card[f]; card.set[f] = idx; } delete card.gone; }
            if (!skip) {
                // notes kept from before a value like "not given" was recognised as empty
                for (const f of CAST_TEXT) if (d[f] && !EMPTY_VALUE.test(String(d[f]).trim())) { card[f] = d[f]; card.set[f] = idx; }
                if (d.gone !== undefined) { if (d.gone) card.gone = d.gone; else delete card.gone; card.set.gone = idx; }
                if (d.lh) card.lh = d.lh; // the lorebook text this note was written against
            }
            if (d.origin) card.origin = d.origin;
            if (d.tier) card.tier = d.tier;
            if (castKey(d.name) !== castKey(card.name)) addAka(d.name);
            if (d.was) addAka(d.was);
            for (const a of d.aka ?? []) addAka(a);
            claim(castKey(card.name), card.id);
            for (const a of card.aka) claim(castKey(a), card.id);
            card.last = mem.id;
            card.lastIdx = idx;
            if (card.memIds[card.memIds.length - 1] !== mem.id) { card.memIds.push(mem.id); card.seen++; }
        }
    });
    // hand edits: a story field edited by hand holds until a later memory notes that field again
    // (the story moved on); name, aliases, pin and hide always hold
    for (const [id, e] of Object.entries(edits ?? {})) {
        const card = cards.get(id);
        if (!card || !e) continue;
        const at = e.at && memIdx.has(e.at) ? memIdx.get(e.at) : Infinity;
        for (const [f, v] of Object.entries(e)) {
            if (f === 'resetAt' || f === 'at') continue;
            if (f === 'mergedFrom') { if (Array.isArray(v) && v.length) card.mergedFrom = v; continue; }
            // the lorebook text a reset started from, until a newer note carries its own
            if (f === 'lh') { if (!card.lh) card.lh = v; continue; }
            if ((CAST_TEXT.includes(f) || f === 'gone') && (card.set[f] ?? -1) > at) continue;
            if (f === 'aka' && Array.isArray(v)) {
                card.aka = v.map(x => String(x).trim()).filter(x => x && castKey(x) !== castKey(card.name));
                // an alias taken off the card no longer finds it
                const own = new Set([castKey(card.name), ...card.aka.map(castKey)]);
                for (const [k, to] of keys) if (to === id && !own.has(k) && !merges[k]) keys.delete(k);
                for (const a of card.aka) claim(castKey(a), id);
            } else if (f === 'name') {
                if (String(v ?? '').trim()) { card.name = String(v).trim(); claim(castKey(card.name), id); }
            } else if (v === null || v === '') delete card[f];
            else card[f] = v;
        }
    }
    const list = [...cards.values()].sort((a, b) => (b.lastIdx - a.lastIdx) || (b.seen - a.seen));
    return { cards: list, keys, ambiguous };
}

const castEsc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Which cards does `text` name? A name or alias counts when it is at least 3
 * letters; a Latin one only as a whole word. Aliases two cards share are not used.
 * @returns {Map<string, number>} card id -> where its last mention ends in text (bigger = later)
 */
export function matchCast(registry, text) {
    const out = new Map();
    const s = String(text ?? '').normalize('NFC').toLowerCase();
    if (!s || !registry) return out;
    for (const [k, id] of registry.keys) {
        if (k.length < 3 || registry.ambiguous.has(k)) continue;
        let at = -1;
        if (THAI.test(k)) {
            const i = s.lastIndexOf(k);
            if (i >= 0) at = i + k.length;
        } else {
            const rx = new RegExp(`(?<![\\p{L}\\p{N}])${castEsc(k)}(?![\\p{L}\\p{N}])`, 'gu');
            let m;
            while ((m = rx.exec(s))) at = m.index + k.length;
        }
        if (at >= 0 && at > (out.get(id) ?? -1)) out.set(id, at);
    }
    return out;
}

/**
 * A card as one prompt line. `full` adds who they are, how they look and talk;
 * the short form keeps how they are now. Labels are English, like the rest of
 * the prompt; the values are in the story's language.
 */
export function castCardText(card, { full = true } = {}) {
    // the lorebook already says who a lorebook character is: only what this story changed
    const lore = !!card.lore;
    const name = full && card.aka?.length ? `${card.name} (${card.aka.slice(0, 4).join(', ')})` : card.name;
    const who = full && !lore ? [card.role, card.look, card.voice].filter(Boolean).join('; ') : '';
    const bits = [];
    if (card.gone === 'dead') bits.push('DEAD');
    else if (card.gone === 'left') bits.push('has left the story');
    if (card.now) bits.push(`now: ${card.now}`);
    if (card.ties) bits.push(`ties: ${card.ties}`);
    if (full && card.place && !card.gone) bits.push(`at: ${card.place}`);
    if (!full && !lore && !card.now && !card.ties && card.role) bits.push(card.role);
    const tag = card.loreState === 'stale' ? ' [lorebook updated after this note: where they differ, the lorebook wins]'
        : lore ? (full ? ' [lorebook]' : '')
            : full && card.origin === 'new' ? ' [invented in this story]' : '';
    return `• ${name}${who ? ` — ${who}` : ''}${bits.length ? ` · ${bits.join(' · ')}` : ''}${tag}`;
}

/** Has the card anything to say beyond its name? (for a lorebook character, only what the story changed) */
export const castHasText = c => !!(c.now || c.ties || c.gone || c.place || (!c.lore && (c.role || c.look || c.voice)));

/** Short, stable fingerprint of a text (FNV-1a), to notice a lorebook entry that changed. */
export function hashText(text) {
    let h = 0x811c9dc5;
    const s = String(text ?? '');
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(36);
}

/**
 * The names the active lorebooks know: every entry's keys and short title
 * (regex keys and names under 3 letters are left out). Shaped like a registry
 * ({keys, ambiguous}) so matchCast can find them in a text.
 * @param {Array<{name:string, entries:object[]}>} books
 */
export function loreIndex(books) {
    const keys = new Map();
    const ambiguous = new Set();
    const entries = new Map();
    for (const b of books ?? []) {
        for (const x of b?.entries ?? []) {
            if (!x || x.disable || !String(x.content ?? '').trim()) continue;
            const id = `${b.name}#${x.uid}`;
            const title = String(x.comment ?? '').trim();
            const names = [...(Array.isArray(x.key) ? x.key : []), ...(title && title.length <= 40 ? [title] : [])];
            entries.set(id, { id, book: b.name, uid: x.uid, title, hash: hashText(x.content), content: String(x.content), names: names.map(n => String(n ?? '').trim()).filter(n => n && !/^\/.+\/[a-z]*$/i.test(n)) });
            for (const n of names) {
                const raw = String(n ?? '').trim();
                if (!raw || /^\/.+\/[a-z]*$/i.test(raw)) continue;
                const k = castKey(raw);
                if (k.length < 3) continue;
                const had = keys.get(k);
                if (had === undefined) keys.set(k, id);
                else if (had !== id) ambiguous.add(k);
            }
        }
    }
    return { keys, ambiguous, entries };
}

/**
 * Links each card to the lorebook entry that names it, and says where it stands:
 * 'ok' (the notes were written against this text, or we cannot tell),
 * 'stale' (the entry changed after the last note), 'moved' (a character the story
 * invented has since been put in the lorebook), 'lost' (the entry is gone or off).
 * Mutates the cards.
 */
export function applyLore(registry, lore) {
    for (const c of registry?.cards ?? []) {
        delete c.lore; delete c.loreState;
        let e;
        for (const n of [c.name, ...(c.aka ?? [])]) {
            const k = castKey(n);
            if (lore?.ambiguous.has(k)) continue;
            const id = lore?.keys.get(k);
            if (id) { e = lore.entries.get(id); break; }
        }
        if (e) {
            c.lore = { id: e.id, book: e.book, uid: e.uid, title: e.title, hash: e.hash };
            c.loreState = c.lh ? (c.lh === e.hash ? 'ok' : 'stale') : c.origin === 'new' ? 'moved' : 'ok';
        } else if (c.lh) c.loreState = 'lost';
    }
    return registry;
}

/**
 * Important or not, and out of sight long enough to be put away.
 * Major: the model said so, seen in 3+ memories, or pinned. A minor character
 * not seen for `archiveAfter` memories is archived: still found by name, but
 * no longer brought in by the place.
 */
export function castStatus(card, nowIdx, archiveAfter = 10) {
    const major = card.tier === 'major' || card.seen >= 3 || !!card.pinned;
    const archived = !major && archiveAfter > 0 && nowIdx - (card.lastIdx ?? nowIdx) >= archiveAfter;
    return { major, archived };
}

/** Do two place names mean the same place? (same, or one contains the other) */
export function placeMatch(a, b) {
    const x = castKey(a), y = castKey(b);
    if (x.length < 2 || y.length < 2) return false;
    if (x === y) return true;
    const [short, long] = x.length <= y.length ? [x, y] : [y, x];
    return short.length >= 3 && long.includes(short);
}

/**
 * Characters the scene brings in without being named: important ones whose
 * last known place is where the story is now (`where`), or a place named in
 * `text`. Dead, gone and archived characters are left out.
 * @returns {Map<string, string>} card id -> the place that brought them in
 */
export function sceneCast(registry, { where = '', text = '', nowIdx = 0, archiveAfter = 10 } = {}) {
    const out = new Map();
    const low = String(text ?? '').normalize('NFC').toLowerCase();
    for (const c of registry?.cards ?? []) {
        if (!c.place || c.gone || c.hidden) continue;
        const st = castStatus(c, nowIdx, archiveAfter);
        if (!st.major || st.archived) continue;
        if (where && placeMatch(c.place, where)) { out.set(c.id, c.place); continue; }
        const k = castKey(c.place);
        if (k.length >= 3 && low.includes(k)) out.set(c.id, c.place);
    }
    return out;
}

/** Edit distance between two short strings (for names that differ by a letter or two). */
export function editDistance(a, b) {
    const x = [...String(a ?? '')], y = [...String(b ?? '')];
    let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
    for (let i = 1; i <= x.length; i++) {
        const cur = [i];
        for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
        prev = cur;
    }
    return prev[y.length];
}

const LORE_FIELD = { role: /^\s*(?:role|บทบาท)\s*[:：]\s*(.+)$/im, place: /^\s*(?:place|อยู่ที่|สถานที่)\s*[:：]\s*(.+)$/im };

/**
 * A lorebook entry for a character, made to be reused in another playthrough:
 * keys are the name, aliases, place and role (the short ones), so the entry
 * comes up when the story reaches that place before anyone says the name;
 * the content is only what does not depend on the playthrough.
 */
export function castLoreEntry(card) {
    const short = x => x && [...String(x)].length <= 30;
    const keys = [...new Set([card.name, ...(card.aka ?? []).filter(short), ...(short(card.place) ? [card.place] : []), ...(short(card.role) ? [card.role] : [])]
        .map(x => String(x).trim()).filter(Boolean))];
    const lines = [`${card.name}${card.aka?.length ? ` (${card.aka.join(', ')})` : ''}`];
    if (card.role) lines.push(`Role: ${card.role}`);
    if (card.place) lines.push(`Place: ${card.place}`);
    if (card.look) lines.push(`Look: ${card.look}`);
    if (card.voice) lines.push(`Voice: ${card.voice}`);
    return { comment: card.name, keys, content: lines.join('\n') };
}

/**
 * "Maybe the same character": pairs of cards whose names differ by a letter or
 * two (names of 4+ letters) and that share a place or a role; and characters
 * the story invented that take a role the lorebook already gives someone at
 * the same place. Pairs in `notSame` were answered "different" and are left out.
 * @returns {Array<{kind:'similar', a:object, b:object}|{kind:'lore', card:object, entry:object}>}
 */
export function castSuggestions(registry, { lore = null, notSame = [], max = 20 } = {}) {
    const out = [];
    const no = new Set(notSame);
    const pair = (x, y) => [x, y].sort().join('|');
    const cards = (registry?.cards ?? []).filter(c => !c.hidden);
    for (let i = 0; i < cards.length && out.length < max; i++) {
        const a = cards[i];
        const ka = castKey(a.name);
        if ([...ka].length < 4) continue;
        for (let j = i + 1; j < cards.length && out.length < max; j++) {
            const b = cards[j];
            const kb = castKey(b.name);
            const la = [...ka].length, lb = [...kb].length;
            if (lb < 4 || Math.abs(la - lb) > 2 || no.has(pair(a.id, b.id))) continue;
            const d = editDistance(ka, kb);
            if (d === 0 || d > 2 || d * 2 >= Math.min(la, lb)) continue;
            if (placeMatch(a.place, b.place) || placeMatch(a.role, b.role)) out.push({ kind: 'similar', a, b });
        }
    }
    if (lore?.entries?.size) {
        const linked = new Set(cards.map(c => c.lore?.id).filter(Boolean));
        const entries = [...lore.entries.values()].filter(e => !linked.has(e.id)).map(e => ({
            e,
            role: LORE_FIELD.role.exec(e.content)?.[1]?.trim(),
            place: LORE_FIELD.place.exec(e.content)?.[1]?.trim(),
            names: [...(e.names ?? []), e.title].filter(Boolean),
        }));
        for (const c of cards) {
            if (out.length >= max) break;
            if (c.lore || c.origin !== 'new' || !c.role || !c.place) continue;
            for (const x of entries) {
                if (no.has(pair(c.id, `lore:${x.e.id}`))) continue;
                const place = x.place ? placeMatch(x.place, c.place) : x.names.some(n => placeMatch(n, c.place));
                const role = x.role ? placeMatch(x.role, c.role) : x.names.some(n => placeMatch(n, c.role));
                if (place && role) { out.push({ kind: 'lore', card: c, entry: x.e }); break; }
            }
        }
    }
    return out;
}

/**
 * Did a provider's content filter stop this answer?
 * 'prohibited' = Gemini's PROHIBITED_CONTENT, which no safety setting turns off;
 * 'filter' = another filter, or an answer with nothing in it.
 * SillyTavern reports a blocked Gemini answer as "no candidate" or "Candidate text empty".
 * @returns {'prohibited'|'filter'|null}
 */
export function blockKind(text) {
    const s = String(text ?? '');
    if (/PROHIBITED_CONTENT/i.test(s)) return 'prohibited';
    if (/blockReason|BLOCKLIST|\bSPII\b|\bSAFETY\b|no candidate|candidate text empty|content[_ ]?filter|content management policy|ได้คำตอบว่าง/i.test(s)) return 'filter';
    return null;
}

/**
 * Which messages should the next summary cover?
 * Leaves the newest `keepRaw` messages alone. Without `force`, only a full
 * chunk of `chunkSize` messages is taken.
 * @returns {{start:number,end:number}|null}
 */
export function nextChunk(lastEnd, chatLength, chunkSize, keepRaw, force = false) {
    const start = Math.max(0, lastEnd + 1);
    const limit = chatLength - 1 - Math.max(0, keepRaw); // last index we may summarize
    const available = limit - start + 1;
    if (available <= 0) return null;
    if (available < chunkSize && !force) return null;
    return { start, end: start + Math.min(chunkSize, available) - 1 };
}

/**
 * Stretches of messages up to `lastEnd` that no memory covers, e.g. after a
 * memory was deleted. Messages with nothing to summarize (system, empty) never
 * open a gap, and do not split one either.
 * @param {Array<[number, number]>} ranges covered [start, end] pairs
 * @param {number} lastEnd
 * @param {(i:number) => boolean} isEmpty
 * @returns {Array<[number, number]>}
 */
export function findGaps(ranges, lastEnd, isEmpty = () => false) {
    const covered = new Uint8Array(Math.max(0, lastEnd + 1));
    for (const [a, b] of ranges) {
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0) continue;
        for (let i = a; i <= Math.min(b, lastEnd); i++) covered[i] = 1;
    }
    const gaps = [];
    let cur = null;
    for (let i = 0; i <= lastEnd; i++) {
        if (covered[i]) { cur = null; continue; }
        if (isEmpty(i)) continue;
        if (cur) cur[1] = i;
        else gaps.push(cur = [i, i]);
    }
    return gaps;
}

// Word lists of memories, by their text: ranking runs every turn, the
// memories rarely change, and the word breaker is the slow part.
const docCache = new Map();
function docTokens(m) {
    const text = `${m.title ?? ''} ${(m.keys ?? []).join(' ')} ${m.text ?? ''}`;
    let t = docCache.get(text);
    if (!t) {
        if (docCache.size > 4000) docCache.clear();
        t = tokenize(text);
        docCache.set(text, t);
    }
    return t;
}
const normKey = k => String(k ?? '').toLowerCase().trim();

/** Plain BM25 with a bonus for the summarizer's own keys found in the query. */
export function rankMemories(memories, queryText, { k1 = 1.2, b = 0.75 } = {}) {
    const docs = memories.map(docTokens);
    const N = docs.length;
    if (!N) return [];
    const avgdl = docs.reduce((a, d) => a + d.length, 0) / N || 1;
    const df = new Map();
    for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) ?? 0) + 1);
    const idf = w => Math.log(1 + (N - (df.get(w) ?? 0) + 0.5) / ((df.get(w) ?? 0) + 0.5));
    // in how many memories each key appears, counted once (was once per key per memory)
    const keyDf = new Map();
    for (const m of memories) for (const k of new Set((m.keys ?? []).map(normKey))) keyDf.set(k, (keyDf.get(k) ?? 0) + 1);

    const qTerms = [...new Set(tokenize(queryText))];
    const qLower = String(queryText ?? '').toLowerCase();

    return memories.map((m, i) => {
        const d = docs[i];
        const tf = new Map();
        for (const w of d) tf.set(w, (tf.get(w) ?? 0) + 1);
        let score = 0;
        const hits = [];
        for (const w of qTerms) {
            const f = tf.get(w);
            if (!f) continue;
            const s = idf(w) * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.length / avgdl));
            score += s;
            hits.push(w);
        }
        for (const key of m.keys ?? []) {
            const kl = normKey(key);
            if (kl.length < (THAI.test(kl) ? 3 : 2)) continue;
            if (qLower.includes(kl)) {
                // rarer keys weigh more: a key present in every memory is a name, not a clue
                score += 1.5 * Math.log(1 + N / (keyDf.get(kl) || 1));
                hits.push(`คีย์ ${key}`);
            }
        }
        return { memory: m, score, hits };
    }).sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------- arcs (ภาค)
//
// An arc folds a run of consecutive memories into one bigger memory, so a long
// chat has three levels: story-so-far > arcs > memories. Arcs always cover the
// oldest memories first and never overlap; the newest memories wait until
// enough of them pile up.

/** How many memories an arc may hold when its size is `target` (the AI picks the cut in between). */
export function arcBounds(target) {
    const t = Math.max(2, Math.round(Number(target) || 0));
    const min = Math.max(2, Math.round(t / 2));
    const max = Math.max(min + 1, Math.round(t * 1.5));
    return { target: t, min, max };
}

/**
 * Brings arcs in line with the memories that exist now: members that are gone
 * are dropped (the arc becomes stale and must be rewritten), empty arcs go,
 * members and arcs are put in story order. Mutates the arcs.
 * @param {string[]} units ids of the memories arcs may hold, in story order
 * @param {Array<{id:string, members:string[], stale?:boolean}>} arcs
 * @returns {{arcs: any[], changed: boolean}}
 */
export function normalizeArcs(units, arcs) {
    const at = new Map(units.map((id, i) => [id, i]));
    let changed = false;
    const out = [];
    const taken = new Set();
    for (const a of arcs ?? []) {
        const before = Array.isArray(a.members) ? a.members : [];
        // a memory belongs to one arc only: the first arc that claims it keeps it
        const members = [...new Set(before)].filter(id => at.has(id) && !taken.has(id)).sort((x, y) => at.get(x) - at.get(y));
        if (members.length !== before.length || members.some((id, i) => id !== before[i])) {
            if (members.length < before.length) a.stale = true;
            a.members = members;
            changed = true;
        }
        if (!members.length) { changed = true; continue; }
        for (const id of members) taken.add(id);
        out.push(a);
    }
    const first = a => at.get(a.members[0]);
    const sorted = [...out].sort((x, y) => first(x) - first(y));
    if (sorted.some((a, i) => a !== out[i]) || out.length !== (arcs ?? []).length) changed = true;
    return { arcs: sorted, changed };
}

/**
 * The next thing to do with arcs, or null when nothing is due.
 *   attach  — a few memories sit between (or inside) arcs: add them to that arc (it becomes stale)
 *   rebuild — rewrite a stale arc from its members
 *   make    — fold the first memories of `ids` into a new arc; the cut is between min and max
 * The newest memories (the tail) only make an arc when `max` of them wait
 * (`target` when not flexible), or `min` when forced by hand.
 * Expects normalized arcs (see normalizeArcs).
 * @returns {null | {type:'attach', arcId:string, ids:string[]} | {type:'rebuild', arcId:string}
 *   | {type:'make', ids:string[], min:number, max:number, tail:boolean, rest:string[]}}
 */
export function planArcStep({ units, arcs, target, flexible = true, force = false }) {
    const b = arcBounds(target);
    const owner = new Map();
    for (const a of arcs) for (const id of a.members) owner.set(id, a.id);
    // runs of memories no arc holds yet
    const runs = [];
    let cur = null;
    units.forEach((id, i) => {
        if (owner.has(id)) { cur = null; return; }
        if (!cur) runs.push(cur = { ids: [], before: owner.get(units[i - 1]) ?? null, after: null });
        cur.ids.push(id);
    });
    for (const r of runs) {
        const last = units.indexOf(r.ids.at(-1));
        r.after = owner.get(units[last + 1]) ?? null;
    }

    // 1. small runs between arcs, and anything inside an arc, join that arc
    for (const r of runs) {
        if (!r.after) continue;
        if (r.before && r.before === r.after) return { type: 'attach', arcId: r.before, ids: r.ids };
        if (r.ids.length < b.min) return { type: 'attach', arcId: r.before ?? r.after, ids: r.ids };
    }
    // 2. stale arcs
    const stale = arcs.find(a => a.stale);
    if (stale) return { type: 'rebuild', arcId: stale.id };
    // 3. bigger runs before an arc must be used up completely
    for (const r of runs) {
        if (!r.after) continue;
        const L = r.ids.length;
        if (flexible) {
            if (L <= b.max) return { type: 'make', ids: r.ids, min: L, max: L, tail: false, rest: [] };
            const hi = Math.min(b.max, L - b.min);
            return { type: 'make', ids: r.ids.slice(0, hi), min: Math.min(b.min, hi), max: hi, tail: false, rest: r.ids.slice(hi) };
        }
        if (L < b.target + b.min) return { type: 'make', ids: r.ids, min: L, max: L, tail: false, rest: [] };
        return { type: 'make', ids: r.ids.slice(0, b.target), min: b.target, max: b.target, tail: false, rest: r.ids.slice(b.target) };
    }
    // 4. the newest memories
    const tail = runs.find(r => !r.after);
    if (!tail) return null;
    const L = tail.ids.length;
    if (flexible) {
        if (L < (force ? b.min : b.max)) return null;
        const hi = Math.min(L, b.max);
        return { type: 'make', ids: tail.ids.slice(0, hi), min: b.min, max: hi, tail: true, rest: tail.ids.slice(hi) };
    }
    if (L < (force ? b.min : b.target)) return null;
    const n = Math.min(L, b.target);
    return { type: 'make', ids: tail.ids.slice(0, n), min: n, max: n, tail: true, rest: tail.ids.slice(n) };
}

/** About how many arcs `waiting` memories at the end make, as [low, high] for a "4–5" label. */
export function estimateArcs(waiting, target) {
    const t = Math.max(2, target);
    return [Math.max(1, Math.round((waiting - t) / t)), Math.max(1, Math.round(waiting / t))];
}

/**
 * Parses an arc answer: <arc> with "cut:" plus the memory fields, and an optional <overview>.
 * @returns {{cut:number|null, title:string, keys:string[], text:string, overview:string}}
 */
export function parseArc(raw) {
    const txt = String(raw ?? '')
        .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
        .replace(/<(\/?)arc>/gi, '<$1memory>');
    let cut = null;
    const c = /^\s*(?:cut|ตัด|ends? at)\s*[:：]\s*#?\[?(\d+)/im.exec(txt);
    if (c) cut = parseInt(c[1], 10);
    const p = parseSummary(txt.replace(/^\s*(?:cut|ตัด|ends? at)\s*[:：].*$/im, ''));
    return { cut, ...p };
}

/** A cut the model gave, kept inside [min, max]; `fallback` when it gave none. */
export function clampCut(cut, min, max, fallback) {
    const n = Number.isInteger(cut) ? cut : fallback;
    return Math.min(max, Math.max(min, Number.isInteger(n) ? n : max));
}

/** "~800 messages ago", rounded so the label stays the same for a while. */
export function agoText(n) {
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 30) return 'just before the recent messages';
    const step = n < 200 ? 10 : n < 1000 ? 50 : 100;
    return `~${Math.round(n / step) * step} messages ago`;
}

/**
 * The label in front of a recalled memory or arc: where it sits in the story,
 * so the model can tell old facts from current ones.
 * @param {{kind:'arc'|'memory', index:number, total:number, start?:number, end?:number, chatLength:number, earlier?:boolean}} o
 */
export function ageTag({ kind, index, total, start = -1, end = -1, chatLength, earlier = false }) {
    const parts = [`${kind === 'arc' ? 'Arc' : 'Memory'} ${index}/${total}`];
    if (end >= 0) {
        parts.push(start >= 0 && start !== end ? `#${start}–#${end}` : `#${end}`);
        const ago = agoText(chatLength - 1 - end);
        if (ago) parts.push(ago);
    } else if (earlier) parts.push('from an earlier chat');
    return `[${parts.join(' · ')}]`;
}

/**
 * Several <memory id="n"> blocks in one answer (batch rewrite of imports).
 * @returns {Map<string, {title:string, keys:string[], text:string}>}
 */
export function parseMany(raw) {
    const txt = String(raw ?? '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
    const out = new Map();
    const rx = /<memory\s+id\s*=\s*["']?([\w-]+)["']?\s*>([\s\S]*?)<\/memory>/gi;
    let m;
    while ((m = rx.exec(txt))) {
        const p = parseSummary(`<memory>${m[2]}</memory>`);
        if (p.text) out.set(m[1], { title: p.title, keys: p.keys, text: p.text });
    }
    return out;
}

/** Drops keys that are just a main character's name or too short to mean anything. */
export function cleanKeys(keys, names = []) {
    const ban = new Set(names.map(n => String(n ?? '').trim().toLowerCase()).filter(Boolean));
    const seen = new Set();
    const out = [];
    for (const k of keys ?? []) {
        const s = String(k ?? '').trim();
        const l = s.toLowerCase();
        if (s.length < 2 || ban.has(l) || seen.has(l)) continue;
        seen.add(l);
        out.push(s);
    }
    return out;
}

/**
 * Did the answer finish? A reply cut off by the token limit (common when a
 * "thinking" model spends the budget on reasoning) lacks its closing tags.
 */
export function isComplete(raw, { memory = true, overview = false, arc = false } = {}) {
    const t = String(raw ?? '');
    if (memory && /<memory>/i.test(t) && !/<\/memory>/i.test(t)) return false;
    if (arc && !/<\/arc>/i.test(t)) return false;
    if (overview && !/<\/overview>/i.test(t)) return false;
    return true;
}

// ---------------------------------------------------------------- prompt chat vs real chat

/**
 * A message hidden with /hide (or by another summary tool) keeps its text but
 * becomes is_system. ST's own notices, comments and tool calls are is_system too,
 * and carry extra.type / tool_invocations; those are never story.
 */
export const isHiddenStory = m => !!m && !!m.is_system && !m.extra?.type && !m.extra?.isSmallSys && !Array.isArray(m.extra?.tool_invocations);

/**
 * Finds a prompt message's index in the real chat. ST hands interceptors copies
 * ({...message}), so the objects differ, but `extra` is still the same object.
 * Messages without one fall back to send date + speaker when that is unique.
 * Another extension may have removed or added messages before us: matching by
 * message instead of by position keeps us from dropping the wrong ones, and a
 * message we cannot place is left alone (sent, never lost).
 */
export function promptIndex(full) {
    const byExtra = new Map();
    const byKey = new Map();
    const keyOf = m => m && m.send_date ? `${m.send_date}|${m.is_user ? 1 : 0}|${m.name ?? ''}` : '';
    full.forEach((m, i) => {
        if (m?.extra && typeof m.extra === 'object') byExtra.set(m.extra, byExtra.has(m.extra) ? -1 : i);
        const k = keyOf(m);
        if (k) byKey.set(k, byKey.has(k) ? -1 : i);
    });
    return pm => {
        const e = pm?.extra && typeof pm.extra === 'object' ? byExtra.get(pm.extra) : undefined;
        if (e !== undefined) return e;
        const k = keyOf(pm);
        const i = k ? byKey.get(k) : undefined;
        return i === undefined ? -1 : i;
    };
}

/** The old way, by position: right only when nobody else changed the prompt chat. */
export function positionalIndex(full, chat) {
    const map = [];
    for (let i = 0; i < full.length; i++) if (!full[i].is_system) map.push(i);
    if (map.length !== chat.length && map.length !== chat.length + 1) return null; // +1: a swipe drops the last one
    // same count is not proof enough: the speakers (and dates, where known) must line up too
    for (let p = 0; p < chat.length; p++) {
        const a = full[map[p]], b = chat[p];
        if (!!a.is_user !== !!b.is_user || (a.send_date && b.send_date && a.send_date !== b.send_date)) return null;
    }
    return pm => { const p = chat.indexOf(pm); return p >= 0 && p < map.length ? map[p] : -1; };
}

/**
 * The summarized messages (up to lastEnd, not system, not in a gap) in fixed
 * blocks of `size` chat positions, for counting their tokens a block at a time.
 * A block's key changes when its messages do (count, length, last date), so a
 * cached count is reused only while the block is the same.
 */
export function savedBlocks(chat, lastEnd, gaps = [], size = 50) {
    const inGap = i => gaps.some(([a, b]) => i >= a && i <= b);
    const out = [];
    const end = Math.min(lastEnd, chat.length - 1);
    for (let start = 0; start <= end; start += size) {
        const stop = Math.min(end, start + size - 1);
        const parts = [];
        let last = '';
        for (let i = start; i <= stop; i++) {
            const m = chat[i];
            if (!m || m.is_system || inGap(i)) continue;
            parts.push(String(m.mes ?? ''));
            last = m.send_date ?? last;
        }
        if (!parts.length) continue;
        const text = parts.join('\n');
        out.push({ key: `${start}-${stop}|${parts.length}|${text.length}|${last}`, text });
    }
    return out;
}

/**
 * The message variables to put on the first message of a "continue in new chat" chat.
 * Tavern Helper (and MVU on top of it) keeps a bot's state per message, one object per swipe, in
 * `message.variables`. Carry the shown swipe's object as the new message's only swipe, so the bot's
 * state goes along with its text. Returns undefined when the message has none: the caller then drops
 * the greeting's own variables, which no longer match the replaced text.
 */
export function carriedVariables(message) {
    const all = message?.variables;
    if (all == null || typeof all !== 'object') return undefined;
    const shown = Array.isArray(all) ? all[message.swipe_id ?? 0] : all;
    return shown && typeof shown === 'object' ? [structuredClone(shown)] : undefined;
}

/**
 * Whether reconcile() should leave the chat's memories alone.
 * When a chat is still loading or failed to load (e.g. a slow Termux/VPS),
 * `chat` can be empty even though `chatMetadata` is already present; trimming
 * memories against length 0 would wipe every auto memory and save the blank
 * state back to disk.
 */
export function shouldSkipReconcile(chat) {
    return !Array.isArray(chat) || chat.length === 0;
}

