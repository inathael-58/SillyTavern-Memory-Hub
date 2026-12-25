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
    // the cast registry's and timeline's lines come off first, so they never end up in the memory's text
    const castPart = takeCast(body);
    body = castPart.rest;
    const timePart = takeTime(body);
    body = timePart.rest;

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

    return { title: safeSlice(title, 120), keys: [...new Set(keys)].slice(0, 12), text: body, overview, cast: castPart.cast, where: castPart.where, time: timePart.time };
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
const ELAPSED_HEAD = /^\s*(?:elapsed|time\s*passed|เวลาที่ผ่าน(?:ไป)?)\s*[:：][ \t]*(.*)$/i;
const DATE_HEAD = /^\s*(?:date|in-?story\s*date|วันที่(?:ในเรื่อง)?)\s*[:：][ \t]*(.*)$/i;
const TIMELINE_HEAD = /^\s*(?:timeline|milestone|ไทม์ไลน์)\s*[:：][ \t]*(.*)$/i;
const OTHER_HEAD = /^\s*(?:title|ชื่อ|keys?|keywords?|คีย์|facts?|ข้อเท็จจริง|summary|สรุป|where|scene|สถานที่|cast|characters|ตัวละคร|elapsed|time\s*passed|เวลาที่ผ่าน(?:ไป)?|date|in-?story\s*date|วันที่(?:ในเรื่อง)?|timeline|milestone|ไทม์ไลน์)\s*[:：]/i;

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

/** Memories an arc may hold, in story order: carried ones from earlier chats, then this chat's chunks. */
export function arcUnits(st) {
    const ok = m => String(m.text ?? '').trim();
    const carry = st.memories.filter(m => m.source === 'carry' && ok(m));
    const own = st.memories.filter(m => m.source === 'auto' && ok(m)).sort((a, b) => (a.start - b.start) || (a.ts - b.ts));
    return [...carry, ...own];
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
 * @param {{kind:'arc'|'memory', index:number, total:number, start?:number, end?:number, chatLength:number, earlier?:boolean, storyTime?:{dayNum?:number, yearNum?:number, date?:string, deltaDays?:number, calendar?:{daysPerMonth:number, daysPerYear:number}}|null}} o
 */
export function ageTag({ kind, index, total, start = -1, end = -1, chatLength, earlier = false, storyTime = null }) {
    const parts = [`${kind === 'arc' ? 'Arc' : 'Memory'} ${index}/${total}`];
    const hasStoryAge = !!(storyTime && Number.isFinite(storyTime.deltaDays) && storyTime.deltaDays >= 1);
    if (storyTime) {
        const dateStr = String(storyTime.date ?? '').trim();
        const label = dateStr && [...dateStr].length <= 24
            ? dateStr
            : (storyTime.yearNum && storyTime.dayNum ? `Y${storyTime.yearNum} D${storyTime.dayNum}` : '');
        if (label) parts.push(label);
        if (hasStoryAge) parts.push(`~${formatElapsed(storyTime.deltaDays, { lang: 'en', calendar: storyTime.calendar, compact: true })} ago in-story`);
    }
    if (end >= 0) {
        parts.push(start >= 0 && start !== end ? `#${start}–#${end}` : `#${end}`);
        if (!hasStoryAge) {
            const ago = agoText(chatLength - 1 - end);
            if (ago) parts.push(ago);
        }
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


// ---------------------------------------------------------------- story clock & timeline (นาฬิกาเรื่อง & ไทม์ไลน์)
//
// Active only when a bot uses the built-in `time` module. Each memory carries
// only the delta time passed during that chunk (`elapsed`), an optional in-story
// date/season (`date`), and an optional 1-line append-only milestone (`entry`).
// Cumulative duration and the full timeline are always folded in story order
// from those deltas + user edits/anchors/seed, so the LLM never does arithmetic
// and branching/deleting/re-summarizing stays consistent automatically.

export const DEFAULT_CALENDAR = Object.freeze({ daysPerMonth: 30, daysPerYear: 365 });

function normCalendar(cal) {
    const dpm = Math.max(1, Math.min(1000, Math.round(Number(cal?.daysPerMonth) || DEFAULT_CALENDAR.daysPerMonth)));
    const dpy = Math.max(dpm, Math.min(100000, Math.round(Number(cal?.daysPerYear) || DEFAULT_CALENDAR.daysPerYear)));
    return { daysPerMonth: dpm, daysPerYear: dpy };
}

/**
 * Extracts `elapsed:`, `date:`, and `timeline:` lines from a `<memory>` body
 * so they never leak into `mem.text`. Handles bare `none` on the next line.
 * @returns {{rest:string, time:{elapsed:string, date:string, entry:string}|null}}
 */
export function takeTime(body) {
    const lines = String(body ?? '').split(/\r?\n/);
    const keep = [];
    let found = false;
    let elapsed = '';
    let date = '';
    let entry = '';

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        let kind = '';
        let inline = '';
        let m;
        if ((m = ELAPSED_HEAD.exec(line))) { kind = 'elapsed'; inline = m[1]; }
        else if ((m = DATE_HEAD.exec(line))) { kind = 'date'; inline = m[1]; }
        else if ((m = TIMELINE_HEAD.exec(line))) { kind = 'entry'; inline = m[1]; }

        if (!kind) { keep.push(line); continue; }
        found = true;
        let v = inline.trim();
        if (!v && i + 1 < lines.length) {
            const next = lines[i + 1];
            if (next.trim() && !OTHER_HEAD.test(next)) {
                i++;
                v = next.replace(/^\s*[-*•]\s*/, '').trim();
            }
        }
        if (kind === 'entry') v = v.replace(/^\s*[-*•]\s*/, '').trim();
        if (!v || isEmptyValue(v) || /^<.*>$/.test(v)) continue;
        if (kind === 'elapsed') elapsed = safeSlice(v, 80);
        else if (kind === 'date') date = safeSlice(v, 120);
        else if (kind === 'entry') entry = safeSlice(v, 220);
    }

    return { rest: keep.join('\n').trim(), time: found ? { elapsed, date, entry } : null };
}

const THAI_DIGITS = /[๐-๙]/g;
const ZERO_ELAPSED = /^(?:0+|none|same\s*(?:day|scene|moment|time)|no\s*time(?:\s*passed)?|immediate(?:ly)?|instant|ไม่ข้าม(?:วัน|เวลา)?|วันเดียวกัน|ฉากเดิม|ต่อเนื่องทันที|ไม่มี|ไม่ผ่าน)$/i;

/**
 * Parses compound English & Thai durations into numeric days (rounded to 4 decimals).
 * Returns `0` for explicit zero/same-scene phrases, and `null` for unparseable non-empty text.
 * Single-letter `m` means months (`+3m`, `1y 2m 5d`), unless immediately preceded by an hour unit (`2h 30m`).
 * @returns {number|null}
 */
export function parseElapsed(raw, calendar = DEFAULT_CALENDAR) {
    const cal = normCalendar(calendar);
    let s = String(raw ?? '')
        .replace(THAI_DIGITS, ch => String(ch.charCodeAt(0) - 0x0E50))
        .trim()
        .replace(/^[\s"'“”‘’(\[*_`]+|[\s"'“”‘’)\]*_`]+$/g, '')
        .trim();
    if (!s || isEmptyValue(s) || ZERO_ELAPSED.test(s)) return 0;

    let total = 0;
    let matched = false;
    let prevKind = '';

    // Standalone Thai half-units (e.g. ครึ่งวัน, ครึ่งเดือน, ครึ่งปี, ครึ่งชั่วโมง)
    const halfRe = /ครึ่ง\s*(ปี|เดือน|สัปดาห์|อาทิตย์|วัน|ชั่วโมง|ชม\.?)/gi;
    const strippedHalf = s.replace(halfRe, (_, unit) => {
        matched = true;
        const u = unit.toLowerCase();
        if (u === 'ปี') { total += cal.daysPerYear / 2; prevKind = 'y'; }
        else if (u === 'เดือน') { total += cal.daysPerMonth / 2; prevKind = 'mo'; }
        else if (u === 'สัปดาห์' || u === 'อาทิตย์') { total += 3.5; prevKind = 'w'; }
        else if (u === 'วัน') { total += 0.5; prevKind = 'd'; }
        else { total += 0.5 / 24; prevKind = 'h'; }
        return ' ';
    });

    // Numeric unit pairs (English + Thai), with optional trailing "ครึ่ง"
    const unitRe = /(\d+(?:\.\d+)?)\s*(years?|yrs?|y|months?|mons?|mos?|mo|minutes?|mins?|m|weeks?|wks?|w|days?|d|hours?|hrs?|h|ปี|เดือน|สัปดาห์|อาทิตย์|วัน|ชั่วโมง|ชม\.?|นาที)(?![a-z])(?:\s*(ครึ่ง))?/gi;
    let m;
    while ((m = unitRe.exec(strippedHalf))) {
        const val = parseFloat(m[1]);
        if (!Number.isFinite(val)) continue;
        const u = m[2].toLowerCase().replace(/\.$/, '');
        const half = !!m[3];
        const qty = val + (half ? 0.5 : 0);
        matched = true;

        if (u === 'y' || u === 'yr' || u === 'yrs' || u === 'year' || u === 'years' || u === 'ปี') {
            total += qty * cal.daysPerYear;
            prevKind = 'y';
        } else if (u === 'mo' || u === 'mos' || u === 'mon' || u === 'mons' || u === 'month' || u === 'months' || u === 'เดือน') {
            total += qty * cal.daysPerMonth;
            prevKind = 'mo';
        } else if (u === 'w' || u === 'wk' || u === 'wks' || u === 'week' || u === 'weeks' || u === 'สัปดาห์' || u === 'อาทิตย์') {
            total += qty * 7;
            prevKind = 'w';
        } else if (u === 'd' || u === 'day' || u === 'days' || u === 'วัน') {
            total += qty;
            prevKind = 'd';
        } else if (u === 'h' || u === 'hr' || u === 'hrs' || u === 'hour' || u === 'hours' || u === 'ชั่วโมง' || u === 'ชม') {
            total += qty / 24;
            prevKind = 'h';
        } else if (u === 'min' || u === 'mins' || u === 'minute' || u === 'minutes' || u === 'นาที') {
            total += qty / 1440;
            prevKind = 'min';
        } else if (u === 'm') {
            if (prevKind === 'h') {
                total += qty / 1440;
                prevKind = 'min';
            } else {
                total += qty * cal.daysPerMonth;
                prevKind = 'mo';
            }
        }
    }

    if (!matched) return null;
    return Math.round(total * 10000) / 10000;
}

/**
 * Splits non-negative `totalDays` into `{ years, months, days, totalWholeDays }`.
 */
export function splitDays(totalDays, calendar = DEFAULT_CALENDAR) {
    const cal = normCalendar(calendar);
    const totalWholeDays = Math.max(0, Math.floor((Number(totalDays) || 0) + 1e-6));
    const years = Math.floor(totalWholeDays / cal.daysPerYear);
    const rem = totalWholeDays % cal.daysPerYear;
    const months = Math.floor(rem / cal.daysPerMonth);
    const days = rem % cal.daysPerMonth;
    return { years, months, days, totalWholeDays };
}

/**
 * Formats an elapsed duration in English (for prompt labels) or Thai (for UI).
 */
export function formatElapsed(totalDays, { lang = 'en', calendar = DEFAULT_CALENDAR, compact = false } = {}) {
    const { years, months, days, totalWholeDays } = splitDays(totalDays, calendar);
    if (lang === 'th') {
        if (totalWholeDays === 0) return compact ? '< 1 วัน' : 'วันแรก (ยังไม่ข้ามวัน)';
        const parts = [];
        if (years) parts.push(`${years} ปี`);
        if (months) parts.push(`${months} เดือน`);
        if (days) parts.push(`${days} วัน`);
        return parts.join(' ');
    }
    if (totalWholeDays === 0) return compact ? '0d' : 'Day 1 (same day)';
    const parts = [];
    if (compact) {
        if (years) parts.push(`${years}y`);
        if (months) parts.push(`${months}m`);
        if (days) parts.push(`${days}d`);
        return parts.join(' ');
    }
    if (years) parts.push(`${years} ${years === 1 ? 'year' : 'years'}`);
    if (months) parts.push(`${months} ${months === 1 ? 'month' : 'months'}`);
    if (days) parts.push(`${days} ${days === 1 ? 'day' : 'days'}`);
    return parts.join(' ');
}

/**
 * Folds per-memory time deltas + user seed, anchors, overrides, and manual entries
 * in story order. Pure & synchronous.
 */
export function foldTimeline(memories, edits = {}) {
    const cal = normCalendar(edits?.calendar);
    const seed = edits?.seed ?? {};
    let totalDays = Math.max(0,
        (Number(seed.years) || 0) * cal.daysPerYear +
        (Number(seed.months) || 0) * cal.daysPerMonth +
        (Number(seed.days) || 0),
    );
    const startDate = String(seed.startDate ?? '').trim();
    let currentDate = String(seed.currentDate ?? '').trim() || startDate;

    const entries = [];
    const byMem = new Map();

    // 1. Pre-tracking seed entries (e.g. pasted from notes or As you command)
    (seed.entries ?? []).forEach((se, idx) => {
        const text = String(se?.text ?? '').trim();
        if (!text) return;
        entries.push({
            id: se.id || `seed_${idx + 1}`,
            kind: 'seed',
            memId: null,
            atDays: null,
            dayNum: null,
            yearNum: 0,
            date: String(se.date ?? '').trim(),
            text,
            pinned: !!se.pinned,
            edited: false,
        });
    });

    // Organize manual entries by placement
    const manualByAfter = new Map();
    const manualBefore = [];
    const manualTail = [];
    for (const u of edits?.manual ?? []) {
        if (!u || !String(u.text ?? '').trim()) continue;
        if (u.beforeStart) manualBefore.push(u);
        else if (u.afterMemId) {
            if (!manualByAfter.has(u.afterMemId)) manualByAfter.set(u.afterMemId, []);
            manualByAfter.get(u.afterMemId).push(u);
        } else {
            manualTail.push(u);
        }
    }

    const seedSp = splitDays(totalDays, cal);
    for (const u of manualBefore) {
        entries.push({
            id: u.id,
            kind: 'manual',
            memId: null,
            afterMemId: null,
            beforeStart: true,
            atDays: totalDays,
            dayNum: seedSp.totalWholeDays + 1,
            yearNum: seedSp.years + 1,
            date: String(u.date ?? '').trim() || currentDate,
            text: String(u.text).trim(),
            pinned: !!u.pinned,
            edited: false,
        });
    }

    // 2. Walk memories in story order
    const list = memories ?? [];
    for (const mem of list) {
        if (!mem?.id) continue;
        const t = mem.time;
        const ov = edits?.overrides?.[mem.id];
        const anc = edits?.anchors?.[mem.id];

        let deltaDays = 0;
        if (typeof ov?.elapsedDays === 'number' && Number.isFinite(ov.elapsedDays)) {
            deltaDays = ov.elapsedDays;
        } else if (typeof t?.elapsedDays === 'number' && Number.isFinite(t.elapsedDays)) {
            deltaDays = t.elapsedDays;
        } else if (t?.elapsed) {
            deltaDays = parseElapsed(t.elapsed, cal) ?? 0;
        }
        deltaDays = Math.max(0, deltaDays);
        totalDays = Math.round((totalDays + deltaDays) * 10000) / 10000;

        if (typeof anc?.totalDays === 'number' && Number.isFinite(anc.totalDays)) {
            totalDays = Math.max(0, anc.totalDays);
        }

        const ancDate = anc?.date != null ? String(anc.date).trim() : '';
        const ovDate = ov?.date != null ? String(ov.date).trim() : '';
        const tDate = t?.date != null ? String(t.date).trim() : '';
        if (ancDate) currentDate = ancDate;
        else if (ovDate) currentDate = ovDate;
        else if (tDate) currentDate = tDate;

        const sp = splitDays(totalDays, cal);
        const dayNum = sp.totalWholeDays + 1;
        const yearNum = sp.years + 1;
        const anchored = (typeof anc?.totalDays === 'number' && Number.isFinite(anc.totalDays)) || !!ancDate;
        byMem.set(mem.id, { totalDays, deltaDays, date: currentDate, dayNum, yearNum, anchored });

        const entryText = (ov && 'text' in ov) ? String(ov.text ?? '').trim() : String(t?.entry ?? '').trim();
        if (entryText && !ov?.hidden) {
            entries.push({
                id: mem.id,
                kind: 'auto',
                memId: mem.id,
                start: mem.start,
                end: mem.end,
                atDays: totalDays,
                dayNum,
                yearNum,
                date: currentDate,
                text: entryText,
                pinned: !!ov?.pinned,
                edited: !!(ov && 'text' in ov),
                deltaDays,
                anchored,
            });
        }

        for (const u of manualByAfter.get(mem.id) ?? []) {
            entries.push({
                id: u.id,
                kind: 'manual',
                memId: null,
                afterMemId: mem.id,
                atDays: totalDays,
                dayNum,
                yearNum,
                date: String(u.date ?? '').trim() || currentDate,
                text: String(u.text).trim(),
                pinned: !!u.pinned,
                edited: false,
            });
        }
    }

    // 3. Tail manual entries (after latest memory)
    const finalSp = splitDays(totalDays, cal);
    const finalDayNum = finalSp.totalWholeDays + 1;
    const finalYearNum = finalSp.years + 1;
    for (const u of manualTail) {
        entries.push({
            id: u.id,
            kind: 'manual',
            memId: null,
            afterMemId: null,
            atDays: totalDays,
            dayNum: finalDayNum,
            yearNum: finalYearNum,
            date: String(u.date ?? '').trim() || currentDate,
            text: String(u.text).trim(),
            pinned: !!u.pinned,
            edited: false,
        });
    }

    let finalEntries = entries;
    if (edits?.customOrderEnabled === true && Array.isArray(edits.order) && entries.length > 1) {
        const byId = new Map(entries.map(e => [e.id, e]));
        const placed = new Set();
        const reordered = [];
        for (const id of edits.order) {
            if (placed.has(id) || !byId.has(id)) continue;
            reordered.push(byId.get(id));
            placed.add(id);
        }
        for (const e of entries) {
            if (!placed.has(e.id)) reordered.push(e);
        }
        finalEntries = reordered;
    }

    const hasData = totalDays > 0 || !!currentDate || !!startDate || finalEntries.length > 0 || list.some(m => m?.time != null);
    return {
        calendar: cal,
        totalDays,
        dayNum: finalDayNum,
        elapsed: finalSp,
        startDate,
        currentDate,
        hasData,
        entries: finalEntries,
        chronologicalEntries: entries,
        customOrder: edits?.customOrderEnabled === true,
        byMem,
    };
}

/** Resolves whether full timeline injection is active for a chat (per-chat override > global > false). */
export function effectiveTimelineSendAll(st, settings) {
    if (typeof st?.timelineEdits?.sendAll === 'boolean') return st.timelineEdits.sendAll;
    return !!settings?.timelineSendAll;
}

/** Formats one timeline entry line for prompt injection. */
export function formatTimelineLine(entry) {
    const tag = entry.kind === 'seed' && entry.atDays == null
        ? 'Earlier'
        : `Y${entry.yearNum} D${entry.dayNum}`;
    const head = entry.date ? `${tag} · ${entry.date}` : tag;
    return `• [${head}] ${entry.text}`;
}

/**
 * Builds the compact `KEY_TIMELINE` prompt block with token/char budget awareness.
 * Priority: pinned entries -> newest entries (up to `maxRecent`) -> query-matched older entries.
 */
export function buildTimelinePrompt(folded, { query = '', maxChars = 1600, maxRecent = 12, maxRecalled = 2, costs = null, tokenBudget = 0, sendAll = false } = {}) {
    if (!folded?.hasData) return { text: '', sentIds: [], omitted: 0, pinnedCount: 0, recalledIds: [], header: '' };

    const headParts = [`Elapsed since start: ${formatElapsed(folded.totalDays, { lang: 'en', calendar: folded.calendar })} (Day ${folded.dayNum})`];
    if (folded.currentDate) headParts.push(`Current date: ${folded.currentDate}`);
    if (folded.startDate) headParts.push(`Started: ${folded.startDate}`);
    const header = `[Story Clock — ${headParts.join(' · ')}]`;

    const entries = folded.entries ?? [];
    if (!entries.length) {
        return { text: header, sentIds: [], omitted: 0, pinnedCount: 0, recalledIds: [], header };
    }

    const chrono = Array.isArray(folded.chronologicalEntries) && folded.chronologicalEntries.length === entries.length
        ? folded.chronologicalEntries
        : entries;
    const isCustomOrder = Boolean(folded.customOrder)
        || entries.some((e, i) => e.id !== chrono[i]?.id);
    const sectionHead = isCustomOrder
        ? "[Timeline (custom user order; follow each entry's [Y# D#] and date tags for actual chronology)]"
        : '[Timeline (chronological; newer entries reflect later events)]';

    if (sendAll) {
        let pinnedCount = 0;
        const sentIds = [];
        const lines = [header, sectionHead];
        for (const e of entries) {
            if (e.pinned) pinnedCount++;
            sentIds.push(e.id);
            lines.push(formatTimelineLine(e));
        }
        return {
            text: lines.join('\n'),
            sentIds,
            omitted: 0,
            pinnedCount,
            recalledIds: [],
            header,
        };
    }

    const useTokens = tokenBudget > 0;
    const estimateStr = s => (useTokens ? Math.ceil(s.length / 2.2) : s.length);
    const lineOf = new Map();
    const costOf = e => {
        const line = lineOf.get(e.id) ?? formatTimelineLine(e);
        lineOf.set(e.id, line);
        if (useTokens && costs && costs.has(e.id)) return costs.get(e.id);
        return estimateStr(line);
    };

    const overhead = estimateStr(header) + estimateStr(sectionHead) + (useTokens ? 20 : 80);
    let remaining = Math.max(0, (useTokens ? tokenBudget : maxChars) - overhead);

    const chosenIds = new Set();
    let pinnedCount = 0;

    // 1. Pinned entries (always included, even if over budget)
    for (const e of chrono) {
        if (!e.pinned) continue;
        chosenIds.add(e.id);
        pinnedCount++;
        remaining = Math.max(0, remaining - costOf(e));
    }

    // 2. Newest entries backwards in real story order, up to maxRecent while budget allows
    let recentCount = 0;
    for (let idx = chrono.length - 1; idx >= 0 && recentCount < maxRecent; idx--) {
        const e = chrono[idx];
        if (chosenIds.has(e.id)) continue;
        const c = costOf(e);
        if (c > remaining) continue;
        chosenIds.add(e.id);
        remaining -= c;
        recentCount++;
    }

    // 3. Query-matched older entries (ties broken by newer story position), up to maxRecalled while budget allows
    const recalledIds = [];
    if (query && remaining > 0 && maxRecalled > 0) {
        const qSet = new Set(tokenize(query));
        if (qSet.size > 0) {
            const scored = [];
            chrono.forEach((e, idx) => {
                if (chosenIds.has(e.id)) return;
                const toks = new Set(tokenize(`${e.date ?? ''} ${e.text ?? ''}`));
                let score = 0;
                for (const w of qSet) if (toks.has(w)) score++;
                if (score > 0) scored.push({ idx, e, score });
            });
            scored.sort((a, b) => (b.score - a.score) || (b.idx - a.idx));
            for (const cand of scored) {
                if (recalledIds.length >= maxRecalled) break;
                const c = costOf(cand.e);
                if (c > remaining) continue;
                chosenIds.add(cand.e.id);
                remaining -= c;
                recalledIds.push(cand.e.id);
            }
        }
    }

    const selected = entries.filter(e => chosenIds.has(e.id));
    const omitted = entries.length - selected.length;

    const lines = [header];
    if (omitted > 0) {
        const omittedYears = [];
        for (const e of entries) {
            if (!chosenIds.has(e.id) && e.yearNum > 0) omittedYears.push(e.yearNum);
        }
        const unit = omitted === 1 ? 'milestone' : 'milestones';
        if (omittedYears.length) {
            const minY = Math.min(...omittedYears);
            const maxY = Math.max(...omittedYears);
            const span = minY === maxY ? `Year ${minY}` : `Year ${minY}–Year ${maxY}`;
            lines.push(`[Earlier timeline archived: ${omitted} ${unit} across ${span}]`);
        } else {
            lines.push(`[Earlier timeline archived: ${omitted} ${unit}]`);
        }
    }
    if (selected.length) {
        lines.push(sectionHead);
        for (const e of selected) lines.push(lineOf.get(e.id) ?? formatTimelineLine(e));
    }

    return {
        text: lines.join('\n'),
        sentIds: selected.map(e => e.id),
        omitted,
        pinnedCount,
        recalledIds,
        header,
    };
}

/**
 * Drops anchors, overrides, anchored manual entries, and `order` entries
 * referencing memories that no longer exist (e.g. after branching/reconcile).
 * Preserves live seed, calendar, unanchored manual entries, and flags.
 */
export function pruneTimelineEdits(edits, liveMemIds) {
    if (!edits || typeof edits !== 'object') return { edits, changed: false };
    const live = liveMemIds instanceof Set ? liveMemIds : new Set(liveMemIds ?? []);
    let changed = false;
    const out = { ...edits };

    if (edits.anchors && typeof edits.anchors === 'object') {
        const next = {};
        for (const [id, val] of Object.entries(edits.anchors)) {
            if (live.has(id)) next[id] = val;
            else changed = true;
        }
        out.anchors = next;
    }
    if (edits.overrides && typeof edits.overrides === 'object') {
        const next = {};
        for (const [id, val] of Object.entries(edits.overrides)) {
            if (live.has(id)) next[id] = val;
            else changed = true;
        }
        out.overrides = next;
    }
    if (Array.isArray(edits.manual)) {
        const next = edits.manual.filter(u => {
            if (!u?.afterMemId || live.has(u.afterMemId)) return true;
            changed = true;
            return false;
        });
        out.manual = next;
    }
    if (Array.isArray(edits.order)) {
        const validIds = new Set(live);
        (out.seed?.entries ?? []).forEach((se, idx) => {
            if (se) validIds.add(se.id || `seed_${idx + 1}`);
        });
        for (const u of out.manual ?? []) {
            if (u?.id) validIds.add(u.id);
        }
        const seen = new Set();
        const nextOrder = [];
        for (const id of edits.order) {
            if (typeof id === 'string' && validIds.has(id) && !seen.has(id)) {
                seen.add(id);
                nextOrder.push(id);
            } else {
                changed = true;
            }
        }
        out.order = nextOrder;
    }
    return { edits: changed ? out : edits, changed };
}

/**
 * Extracts a leading `[date] text` pair respecting escaped `\\`, `\[`, `\]`
 * as well as unescaped balanced nested `[...]` inside `date`.
 */
function extractBracketDate(line) {
    if (!line.startsWith('[')) return null;
    let depth = 1;
    let buf = '';
    for (let i = 1; i < line.length; i++) {
        const ch = line[i];
        if (ch === '\\' && i + 1 < line.length) {
            const next = line[i + 1];
            if (next === '\\' || next === '[' || next === ']') {
                buf += next;
                i++;
                continue;
            }
        }
        if (ch === '[') {
            depth++;
            buf += ch;
        } else if (ch === ']') {
            depth--;
            if (depth === 0) {
                const date = buf.trim();
                const text = line.slice(i + 1).trim();
                if (date.length >= 1 && date.length <= 120 && text.length > 0) {
                    return { date: safeSlice(date, 120), text: safeSlice(text, 220) };
                }
                return null;
            }
            buf += ch;
        } else {
            buf += ch;
        }
    }
    return null;
}

const escapeSeedDate = date => String(date).replace(/([\\[\]])/g, '\\$1');

const needsUndatedSeedPrefix = text => (
    text.startsWith('[')
    || /^(?:[-*•–—]|\d+[.)])\s*/.test(text)
    || /^[^|]{1,36}\s*\|\s*.+$/.test(text)
);

/**
 * Parses user-pasted multi-line timeline text into `{ date, text }` entries.
 * Supports `[] text` (explicit undated), `[date] text` (including escaped or nested brackets in `date`),
 * `date | text`, and plain/bulleted lines.
 */
export function parseSeedLines(rawText) {
    const out = [];
    for (const rawLine of String(rawText ?? '').split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        if (/^\[\]\s+/.test(trimmed)) {
            const text = trimmed.replace(/^\[\]\s+/, '').trim();
            if (text) out.push({ date: '', text: safeSlice(text, 220) });
            continue;
        }
        const line = trimmed.replace(/^\s*(?:[-*•–—]|\d+[.)])\s*/, '').trim();
        if (!line) continue;
        if (/^\[\]\s+/.test(line)) {
            const text = line.replace(/^\[\]\s+/, '').trim();
            if (text) out.push({ date: '', text: safeSlice(text, 220) });
            continue;
        }
        const bracketed = extractBracketDate(line);
        let m;
        if (bracketed) {
            out.push(bracketed);
        } else if ((m = /^([^|]{1,36})\s*\|\s*(.+)$/.exec(line))) {
            out.push({ date: m[1].trim(), text: safeSlice(m[2].trim(), 220) });
        } else {
            out.push({ date: '', text: safeSlice(line, 220) });
        }
    }
    return out;
}

/**
 * Formats a seed entry for textarea round-tripping: `[date] text` when dated
 * (escaping `\`, `[`, `]` in `date`), `[] text` when undated and `text` could be
 * misparsed as dated/bulleted, else `text`.
 */
export function formatSeedLine(entry) {
    const text = String(entry?.text ?? '').trim();
    if (!text) return '';
    const date = String(entry?.date ?? '').trim();
    if (date) return `[${escapeSeedDate(date)}] ${text}`;
    return needsUndatedSeedPrefix(text) ? `[] ${text}` : text;
}

/**
 * Applies textarea lines onto existing seed entries. When `replace` is true,
 * lines matching `formatSeedLine(prev)` are kept losslessly (preserving id,
 * date, text, and pinned state even with >36-char dates, brackets, or bullets).
 * Known dates containing `[` or `]` are also matched when only the text is edited.
 */
export function applySeedLines(prevEntries, rawText, { replace = false, makeId = () => '' } = {}) {
    const prev = (Array.isArray(prevEntries) ? prevEntries : []).map((x, idx) => ({
        ...x,
        id: x?.id || `seed_${idx + 1}`,
        date: String(x?.date ?? '').trim(),
        text: String(x?.text ?? '').trim(),
        pinned: !!x?.pinned,
    }));
    if (!replace) {
        const added = parseSeedLines(rawText).map(x => ({ id: makeId(), date: x.date, text: x.text, pinned: false }));
        return [...prev, ...added];
    }
    const knownBracketDates = [...new Set(prev.map(p => p.date).filter(d => d && (d.includes('[') || d.includes(']'))))]
        .sort((a, b) => b.length - a.length);
    const unused = [...prev];
    const next = [];
    for (const rawLine of String(rawText ?? '').split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const exactIdx = unused.findIndex(p => trimmed === formatSeedLine(p));
        if (exactIdx >= 0) {
            const [match] = unused.splice(exactIdx, 1);
            next.push({ id: match.id, date: match.date, text: match.text, pinned: !!match.pinned });
            continue;
        }
        let parsedItems = null;
        for (const d of knownBracketDates) {
            const prefix = `[${d}] `;
            if (trimmed.startsWith(prefix)) {
                const rest = trimmed.slice(prefix.length).trim();
                if (rest) {
                    parsedItems = [{ date: safeSlice(d, 120), text: safeSlice(rest, 220) }];
                    break;
                }
            }
        }
        if (!parsedItems) parsedItems = parseSeedLines(rawLine);
        for (const x of parsedItems) {
            const matchIdx = unused.findIndex(p => p.date === x.date && p.text === x.text);
            if (matchIdx >= 0) {
                const [match] = unused.splice(matchIdx, 1);
                next.push({ id: match.id, date: x.date, text: x.text, pinned: !!match.pinned });
            } else {
                next.push({ id: makeId(), date: x.date, text: x.text, pinned: false });
            }
        }
    }
    return next;
}

/**
 * Swaps two visible entry IDs in a Tier B custom order array while keeping
 * hidden (non-visible) IDs at their existing slots and appending any newly
 * added live entry IDs (including hidden ones) in natural order before swapping.
 */
export function swapTimelineOrder(existingOrder, allEntryIds, idA, idB) {
    const base = [];
    const seen = new Set();
    for (const id of Array.isArray(existingOrder) ? existingOrder : []) {
        if (typeof id === 'string' && id && !seen.has(id)) {
            seen.add(id);
            base.push(id);
        }
    }
    for (const id of Array.isArray(allEntryIds) ? allEntryIds : []) {
        if (typeof id === 'string' && id && !seen.has(id)) {
            seen.add(id);
            base.push(id);
        }
    }
    const a = base.indexOf(idA);
    const b = base.indexOf(idB);
    if (a < 0 || b < 0 || a === b) return null;
    [base[a], base[b]] = [base[b], base[a]];
    return base;
}

/**
 * Parses a timeline backfill answer: one `<time n="i">` block per arc or memory.
 * @returns {Map<number, {elapsed:string, date:string, entry:string, closed:boolean}>}
 */
export function parseTimeBatch(raw) {
    const out = new Map();
    const re = /<time\s+n\s*=\s*["']?(\d+)["']?\s*>([\s\S]*?)(<\/time>|(?=<time\s)|$)/gi;
    const text = String(raw ?? '');
    for (let m; (m = re.exec(text));) {
        if (!m[0]) { re.lastIndex++; continue; }
        const n = Number(m[1]);
        if (!n || out.has(n)) continue;
        const { time } = takeTime(m[2]);
        out.set(n, {
            elapsed: time?.elapsed ?? '',
            date: time?.date ?? '',
            entry: time?.entry ?? '',
            closed: !!m[3] || re.lastIndex < text.length,
        });
    }
    return out;
}
