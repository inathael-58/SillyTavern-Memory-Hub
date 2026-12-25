// Run: node --test tests/*.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { ageTag, agoText, applyLore, applySeedLines, buildTimelinePrompt, carriedVariables, arcBounds, castCardText, castHasText, castKey, castLoreEntry, castStatus, castSuggestions, cleanText, DEFAULT_CALENDAR, editDistance, effectiveTimelineSendAll, foldTimeline, formatElapsed, formatSeedLine, formatTimelineLine, parseCastBatch, parseElapsed, parseSeedLines, parseTimeBatch, pruneTimelineEdits, clampCut, estimateArcs, foldCast, hashText, isComplete, loreIndex, matchCast, placeMatch, safeSlice, sceneCast, shouldSkipReconcile, splitDays, stripLoneSurrogates, swapTimelineOrder, normalizeArcs, parseArc, parseCastLine, parseSummary, planArcStep, rankMemories, takeCast, takeTime, tokenize } from '../lib.js';
import { buildCastBackfillPrompt, buildOverviewRule, buildPrompt, buildTimelineBackfillPrompt, BUILTIN_MODULES, modulesFromTags, timelineRule } from '../modules.js';
import { createTimeline } from '../timeline.js';

// ---------------------------------------------------------------- rankMemories: same answers as 1.13, faster

// 1.13.2's key bonus, counted per key per memory
function rankOld(memories, queryText, { k1 = 1.2, b = 0.75 } = {}) {
    const THAI = /[฀-๿]/;
    const docs = memories.map(m => tokenize(`${m.title ?? ''} ${(m.keys ?? []).join(' ')} ${m.text ?? ''}`));
    const N = docs.length;
    if (!N) return [];
    const avgdl = docs.reduce((a, d) => a + d.length, 0) / N || 1;
    const df = new Map();
    for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) ?? 0) + 1);
    const idf = w => Math.log(1 + (N - (df.get(w) ?? 0) + 0.5) / ((df.get(w) ?? 0) + 0.5));
    const qTerms = [...new Set(tokenize(queryText))];
    const qLower = String(queryText ?? '').toLowerCase();
    return memories.map((m, i) => {
        const d = docs[i];
        const tf = new Map();
        for (const w of d) tf.set(w, (tf.get(w) ?? 0) + 1);
        let score = 0;
        for (const w of qTerms) {
            const f = tf.get(w);
            if (!f) continue;
            score += idf(w) * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.length / avgdl));
        }
        for (const key of m.keys ?? []) {
            const kl = String(key).toLowerCase().trim();
            if (kl.length < (THAI.test(kl) ? 3 : 2)) continue;
            if (qLower.includes(kl)) {
                const inDocs = memories.filter(x => (x.keys ?? []).some(y => String(y).toLowerCase().trim() === kl)).length;
                score += 1.5 * Math.log(1 + N / inDocs);
            }
        }
        return { memory: m, score };
    }).sort((a, b) => b.score - a.score);
}

const WORDS = 'โนเอล ลีอา ปราสาท ทะเลสาบ ดาบ แหวน สัญญา จูบ ป่า หมู่บ้าน ราชา มังกร บาดแผล จดหมาย ความลับ castle ring dragon Lake'.split(' ');
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pick = n => Array.from({ length: n }, () => WORDS[Math.floor(rnd() * WORDS.length)]);
const mem = i => ({ id: `m${i}`, title: `ตอน ${i} ${pick(2).join(' ')}`, keys: pick(5), text: pick(30).join(' ') });

test('rankMemories gives the same scores and order as before', () => {
    for (const n of [1, 5, 60]) {
        const mems = Array.from({ length: n }, (_, i) => mem(i));
        for (let q = 0; q < 5; q++) {
            const query = pick(20).join(' ');
            const a = rankMemories(mems, query);
            const b = rankOld(mems, query);
            assert.equal(a.length, b.length);
            a.forEach((r, i) => {
                assert.ok(Math.abs(r.score - b[i].score) < 1e-9, `score ${i}`);
                assert.equal(r.memory.id, b[i].memory.id);
            });
        }
    }
});

test('rankMemories stays fast with many memories', () => {
    const mems = Array.from({ length: 500 }, (_, i) => mem(i));
    const q = pick(60).join(' ');
    rankMemories(mems, q); // warm the word cache, as the second turn would be
    const t = performance.now();
    rankMemories(mems, q);
    assert.ok(performance.now() - t < 400, 'ranking 500 memories should take well under a second');
});

// ---------------------------------------------------------------- arcs

test('arcBounds: half to one and a half of the target', () => {
    assert.deepEqual(arcBounds(10), { target: 10, min: 5, max: 15 });
    assert.deepEqual(arcBounds(20), { target: 20, min: 10, max: 30 });
    assert.deepEqual(arcBounds(3), { target: 3, min: 2, max: 5 });
    assert.deepEqual(arcBounds(2), { target: 2, min: 2, max: 3 });
});

const ids = n => Array.from({ length: n }, (_, i) => `u${i}`);

test('planArcStep: the newest memories wait until max of them, flexible', () => {
    assert.equal(planArcStep({ units: ids(14), arcs: [], target: 10 }), null);
    const s = planArcStep({ units: ids(15), arcs: [], target: 10 });
    assert.equal(s.type, 'make');
    assert.equal(s.tail, true);
    assert.equal(s.ids.length, 15);
    assert.deepEqual([s.min, s.max], [5, 15]);
    const big = planArcStep({ units: ids(52), arcs: [], target: 10 });
    assert.equal(big.ids.length, 15);
    assert.equal(big.rest.length, 37);
});

test('planArcStep: fixed size, and forced by hand', () => {
    assert.equal(planArcStep({ units: ids(9), arcs: [], target: 10, flexible: false }), null);
    const f = planArcStep({ units: ids(12), arcs: [], target: 10, flexible: false });
    assert.deepEqual([f.ids.length, f.min, f.max], [10, 10, 10]);
    assert.equal(planArcStep({ units: ids(4), arcs: [], target: 10, force: true }), null);
    const forced = planArcStep({ units: ids(7), arcs: [], target: 10, force: true });
    assert.deepEqual([forced.ids.length, forced.min, forced.max], [7, 5, 7]);
});

test('planArcStep: arcs already made are skipped', () => {
    const arcs = [{ id: 'A', members: ids(8) }];
    assert.equal(planArcStep({ units: ids(20), arcs, target: 10 }), null); // 12 waiting < 15
    const s = planArcStep({ units: ids(23), arcs, target: 10 });
    assert.equal(s.ids[0], 'u8');
    assert.equal(s.ids.length, 15);
});

test('planArcStep: a memory filled in inside an arc joins that arc', () => {
    const units = ids(12);
    const arcs = [{ id: 'A', members: units.filter(x => x !== 'u4') }];
    assert.deepEqual(planArcStep({ units, arcs, target: 10 }), { type: 'attach', arcId: 'A', ids: ['u4'] });
});

test('planArcStep: a few memories between two arcs join the earlier one; stale arcs are rewritten', () => {
    const units = ids(30);
    const arcs = [{ id: 'A', members: ids(10) }, { id: 'B', members: units.slice(12, 22) }];
    assert.deepEqual(planArcStep({ units, arcs, target: 10 }), { type: 'attach', arcId: 'A', ids: ['u10', 'u11'] });
    arcs[0].members.push('u10', 'u11');
    arcs[0].stale = true;
    assert.deepEqual(planArcStep({ units, arcs, target: 10 }), { type: 'rebuild', arcId: 'A' });
});

test('planArcStep: carried memories imported before existing arcs are used up completely', () => {
    const units = ids(40);
    const arcs = [{ id: 'A', members: units.slice(22, 32) }]; // 22 memories before it
    const s = planArcStep({ units, arcs, target: 10 });
    assert.equal(s.type, 'make');
    assert.equal(s.tail, false);
    assert.ok(s.max <= 22 - 5, 'leaves at least half an arc for the next one');
    // the last part before the arc is taken whole
    const arcs2 = [{ id: 'X', members: ids(12) }, ...arcs];
    const s2 = planArcStep({ units, arcs: arcs2, target: 10 });
    assert.deepEqual([s2.ids.length, s2.min, s2.max], [10, 10, 10]);
});

test('normalizeArcs: drops gone members, marks stale, removes empty arcs, sorts', () => {
    const arcs = [
        { id: 'B', members: ['u5', 'u6'] },
        { id: 'A', members: ['u0', 'gone', 'u1'] },
        { id: 'C', members: ['gone2'] },
    ];
    const { arcs: out, changed } = normalizeArcs(ids(8), arcs);
    assert.equal(changed, true);
    assert.deepEqual(out.map(a => a.id), ['A', 'B']);
    assert.equal(out[0].stale, true);
    assert.deepEqual(out[0].members, ['u0', 'u1']);
    assert.equal(out[1].stale, undefined);
    assert.equal(normalizeArcs(ids(8), out).changed, false);
});

test('estimateArcs', () => {
    assert.deepEqual(estimateArcs(52, 10), [4, 5]);
    assert.deepEqual(estimateArcs(15, 10), [1, 2]);
});

test('parseArc reads the cut, the memory fields and the overview', () => {
    const raw = `<think>hmm</think><arc>
cut: 7
title: การเดินทางสู่ปราสาท
keys: ปราสาท, แหวน, มังกร
summary:
- โนเอลได้แหวนจากราชา
- ลีอากับโนเอลเปลี่ยนจากคู่แข่งเป็นคนรัก
</arc>
<overview>
เรื่องย่อใหม่
</overview>`;
    const p = parseArc(raw);
    assert.equal(p.cut, 7);
    assert.equal(p.title, 'การเดินทางสู่ปราสาท');
    assert.deepEqual(p.keys, ['ปราสาท', 'แหวน', 'มังกร']);
    assert.match(p.text, /^- โนเอลได้แหวนจากราชา/);
    assert.doesNotMatch(p.text, /cut/);
    assert.equal(p.overview, 'เรื่องย่อใหม่');
    assert.equal(parseArc('<arc>\ntitle: x\nsummary:\n- a\n</arc>').cut, null);
    assert.equal(parseArc('<arc>\ncut: [12]\nsummary:\n- a\n</arc>').cut, 12);
    assert.equal(isComplete(raw, { memory: false, arc: true, overview: true }), true);
    assert.equal(isComplete('<arc>\ncut: 3\nsummary:\n- a', { memory: false, arc: true }), false);
});

test('clampCut keeps the cut inside the range', () => {
    assert.equal(clampCut(7, 5, 15, 10), 7);
    assert.equal(clampCut(30, 5, 15, 10), 15);
    assert.equal(clampCut(2, 5, 15, 10), 5);
    assert.equal(clampCut(null, 5, 15, 10), 10);
});

test('age labels', () => {
    assert.equal(agoText(12), 'just before the recent messages');
    assert.equal(agoText(147), '~150 messages ago');
    assert.equal(agoText(812), '~800 messages ago');
    assert.equal(agoText(1234), '~1200 messages ago');
    assert.equal(ageTag({ kind: 'memory', index: 8, total: 58, start: 140, end: 159, chatLength: 1060 }), '[Memory 8/58 · #140–#159 · ~900 messages ago]');
    assert.equal(ageTag({ kind: 'arc', index: 2, total: 5, start: -1, end: -1, chatLength: 10, earlier: true }), '[Arc 2/5 · from an earlier chat]');
});

// ---------------------------------------------------------------- prompt chat vs real chat (living with other extensions)

import { isHiddenStory, positionalIndex, promptIndex } from '../lib.js';

// what ST hands interceptors: copies of the non-system messages, extra shared
const promptOf = full => full.filter(m => !m.is_system).map((m, index) => ({ ...m, mes: `[regexed] ${m.mes}`, index }));
const mk = n => Array.from({ length: n }, (_, i) => ({ name: i % 2 ? 'Bot' : 'User', is_user: !(i % 2), mes: `m${i}`, send_date: `d${i}`, extra: {} }));

test('promptIndex finds copies through the shared extra object', () => {
    const full = mk(6);
    full[2].is_system = true; // hidden
    const chat = promptOf(full);
    const at = promptIndex(full);
    assert.deepEqual(chat.map(at), [0, 1, 3, 4, 5]);
});

test('promptIndex survives another interceptor removing or adding messages first', () => {
    const full = mk(8);
    const chat = promptOf(full);
    chat.splice(1, 2); // someone else dropped #1, #2
    chat.splice(3, 0, { name: 'System', is_user: false, mes: 'injected' }); // and added one
    const at = promptIndex(full);
    assert.deepEqual(chat.map(at), [0, 3, 4, -1, 5, 6, 7]);
    // by position this would have been wrong, so the fallback refuses
    assert.equal(positionalIndex(full, chat), null);
});

test('promptIndex falls back to send date + speaker, and refuses ambiguous ones', () => {
    const full = mk(4);
    const chat = promptOf(full).map(({ extra: _e, ...m }) => ({ ...m, extra: {} })); // extra replaced by someone
    full[3].send_date = full[1].send_date; // same date, same speaker → ambiguous
    const at = promptIndex(full);
    assert.deepEqual(chat.map(at), [0, -1, 2, -1]);
});

test('positionalIndex works when the prompt chat is untouched (and after a swipe)', () => {
    const full = mk(5);
    full[1].is_system = true;
    const chat = promptOf(full);
    assert.deepEqual(chat.map(positionalIndex(full, chat)), [0, 2, 3, 4]);
    chat.pop();
    assert.deepEqual(chat.map(positionalIndex(full, chat)), [0, 2, 3]);
});

test('isHiddenStory: hidden messages yes, ST notices / comments / tool calls no', () => {
    assert.equal(isHiddenStory({ is_system: true, mes: 'x', extra: {} }), true);
    assert.equal(isHiddenStory({ is_system: true, mes: 'x' }), true);
    assert.equal(isHiddenStory({ is_system: false, mes: 'x' }), false);
    assert.equal(isHiddenStory({ is_system: true, extra: { type: 'comment' } }), false);
    assert.equal(isHiddenStory({ is_system: true, extra: { isSmallSys: true } }), false);
    assert.equal(isHiddenStory({ is_system: true, extra: { tool_invocations: [] } }), false);
});

// ---------------------------------------------------------------- savedBlocks: counting a long chat a block at a time

import { savedBlocks } from '../lib.js';

test('savedBlocks splits the summarized messages into fixed blocks, skipping system and gaps', () => {
    const chat = Array.from({ length: 130 }, (_, i) => ({ mes: `m${i}`, send_date: `d${i}`, is_system: i === 3 }));
    const blocks = savedBlocks(chat, 119, [[60, 64]], 50);
    assert.equal(blocks.length, 3);
    assert.equal(blocks[0].text.split('\n').length, 49); // #3 is system
    assert.equal(blocks[1].text.split('\n').length, 45); // #60–#64 are a gap
    assert.equal(blocks[2].text.split('\n').length, 20); // #100–#119
    assert.ok(!blocks[1].text.includes('m60'));
});

test('savedBlocks: a new memory only changes the last block', () => {
    const chat = Array.from({ length: 200 }, (_, i) => ({ mes: `m${i}`, send_date: `d${i}` }));
    const a = savedBlocks(chat, 119).map(b => b.key);
    const b = savedBlocks(chat, 139).map(b => b.key);
    assert.deepEqual(b.slice(0, 2), a.slice(0, 2));
    assert.notEqual(b[2], a[2]);
    chat[10].mes = 'edited and longer';
    assert.notEqual(savedBlocks(chat, 139)[0].key, b[0]);
    assert.equal(savedBlocks(chat, 139)[1].key, b[1]);
});

test('savedBlocks: 10,000 messages are quick to split', () => {
    const chat = Array.from({ length: 10000 }, (_, i) => ({ mes: 'ข้อความยาว ๆ '.repeat(80) + i, send_date: `d${i}` }));
    const t = performance.now();
    const blocks = savedBlocks(chat, 9979, [[500, 519]]);
    assert.equal(blocks.length, 200);
    assert.ok(performance.now() - t < 1000);
});

// ---------------------------------------------------------------- cast registry (2.2)

const CAST_ANSWER = `<memory>
title: คืนที่บรี
keys: บรี, ม้าโพนี่
facts: none
summary:
- ฮอบบิทพักที่โรงเตี๊ยม
- สไตรเดอร์ช่วยพาหนี
where: บรี
cast:
- ฮัลเดน | was: ชายแก่ที่ประตูเมือง | role: เจ้าของโรงเตี๊ยม | look: ผมแดง ท้วม | voice: พูดเร็ว | origin: new | tier: major
- อารากอร์น | aka: สไตรเดอร์, ผู้ย่ำเดินดิน | now: นำทางปาร์ตี้
</memory>`;

test('parseSummary takes where and cast out of the memory text', () => {
    const p = parseSummary(CAST_ANSWER);
    assert.equal(p.text, '- ฮอบบิทพักที่โรงเตี๊ยม\n- สไตรเดอร์ช่วยพาหนี');
    assert.equal(p.where, 'บรี');
    assert.equal(p.cast.length, 2);
    assert.deepEqual(p.cast[0], { name: 'ฮัลเดน', was: 'ชายแก่ที่ประตูเมือง', role: 'เจ้าของโรงเตี๊ยม', look: 'ผมแดง ท้วม', voice: 'พูดเร็ว', origin: 'new', tier: 'major' });
    assert.deepEqual(p.cast[1].aka, ['สไตรเดอร์', 'ผู้ย่ำเดินดิน']);
});

test('parseSummary: an answer without cast is unchanged', () => {
    const p = parseSummary('<memory>\ntitle: t\nkeys: a, b\nsummary:\n- one\n- two\n</memory>');
    assert.equal(p.text, '- one\n- two');
    assert.deepEqual(p.cast, []);
    assert.equal(p.where, '');
});

test('takeCast: cast before summary, "none", broken lines', () => {
    const r = takeCast('cast:\n- Gimli | now: angry\n- \n- | role: x\nsummary:\n- beat');
    assert.deepEqual(r.cast, [{ name: 'Gimli', now: 'angry' }]);
    assert.equal(r.rest, 'summary:\n- beat');
    assert.deepEqual(takeCast('cast: none\n- beat').cast, []);
    assert.equal(takeCast('cast: none\n- beat').rest, '- beat');
});

test('parseCastLine: field names, empty values, gone and sync', () => {
    assert.deepEqual(parseCastLine('- **Boromir** | status: wounded | ties: - | gone: dead'), { name: 'Boromir', now: 'wounded', gone: 'dead' });
    assert.deepEqual(parseCastLine('- Name: Eowyn | tier: minor | sync: yes'), { name: 'Eowyn', tier: 'minor', sync: true });
    assert.equal(parseCastLine('- none'), null);
    assert.equal(parseCastLine('- x | was: X').was, undefined);
});

test('foldCast: later fields win, aliases add up, a revealed name takes over', () => {
    const mems = [
        { id: 'a', cast: [{ name: 'ชายแก่ที่ประตูเมือง', role: 'คนเฝ้าประตู' }, { name: 'สไตรเดอร์', now: 'เฝ้าดูฮอบบิท' }] },
        { id: 'b' }, // summarized before the registry: no notes
        { id: 'c', cast: parseSummary(CAST_ANSWER).cast },
    ];
    const r = foldCast(mems);
    assert.equal(r.cards.length, 2);
    const halden = r.cards.find(c => c.id === 'ชายแก่ที่ประตูเมือง');
    assert.equal(halden.name, 'ฮัลเดน');
    assert.deepEqual(halden.aka, ['ชายแก่ที่ประตูเมือง']);
    assert.equal(halden.role, 'เจ้าของโรงเตี๊ยม');
    assert.equal(halden.seen, 2);
    const ara = r.cards.find(c => c.id === 'สไตรเดอร์');
    assert.equal(ara.name, 'อารากอร์น');
    assert.deepEqual(ara.aka, ['สไตรเดอร์', 'ผู้ย่ำเดินดิน']);
    assert.equal(ara.now, 'นำทางปาร์ตี้');
    assert.equal(r.keys.get('ผู้ย่ำเดินดิน'), 'สไตรเดอร์');
});

test('foldCast: removing a memory folds back to the earlier state', () => {
    const a = { id: 'a', cast: [{ name: 'Sam', now: 'cooking' }] };
    const b = { id: 'b', cast: [{ name: 'Sam', now: 'carrying Frodo', gone: 'left' }] };
    assert.equal(foldCast([a, b]).cards[0].now, 'carrying Frodo');
    const back = foldCast([a]).cards[0];
    assert.equal(back.now, 'cooking');
    assert.equal(back.gone, undefined);
});

test('foldCast: excluded names, sync, shared aliases, hand edits', () => {
    const mems = [
        { id: 'a', cast: [{ name: 'Frodo', now: 'x' }, { name: '{{user}}' }, { name: 'Faramir', aka: ['Captain'], role: 'captain of Gondor', look: 'tall' }, { name: 'Eomer', aka: ['Captain'] }] },
        { id: 'b', cast: [{ name: 'Faramir', sync: true, now: 'steward' }] },
    ];
    const r = foldCast(mems, { exclude: ['Frodo'], edits: { faramir: { ties: 'trusts us' } } });
    assert.deepEqual(r.cards.map(c => c.name).sort(), ['Eomer', 'Faramir']);
    const f = r.cards.find(c => c.name === 'Faramir');
    assert.equal(f.look, undefined); // sync started the card over
    assert.equal(f.now, 'steward');
    assert.equal(f.ties, 'trusts us');
    assert.ok(r.ambiguous.has('captain'));
});

test('matchCast: Latin names as whole words, Thai by text, short and shared names ignored', () => {
    const reg = foldCast([{ id: 'a', cast: [
        { name: 'Sam', aka: ['Samwise'] }, { name: 'Pip', aka: ['Al'] }, { name: 'อารากอร์น', aka: ['สไตรเดอร์'] },
        { name: 'Faramir', aka: ['Captain'] }, { name: 'Eomer', aka: ['Captain'] },
    ] }]);
    const hit = matchCast(reg, 'Samantha met the Captain. Then สไตรเดอร์ spoke to Samwise, and Al waved.');
    assert.deepEqual([...hit.keys()].sort(), ['sam', 'อารากอร์น']);
    assert.ok(hit.get('sam') > hit.get('อารากอร์น')); // Samwise is mentioned after สไตรเดอร์
    assert.equal(matchCast(reg, '').size, 0);
});

test('castCardText: full and short forms', () => {
    const c = { name: 'ฮัลเดน', aka: ['ชายแก่ที่ประตูเมือง'], role: 'เจ้าของโรงเตี๊ยม', look: 'ผมแดง', now: 'ซ่อนแหวน', place: 'บรี', origin: 'new' };
    assert.equal(castCardText(c), '• ฮัลเดน (ชายแก่ที่ประตูเมือง) — เจ้าของโรงเตี๊ยม; ผมแดง · now: ซ่อนแหวน · at: บรี [invented in this story]');
    assert.equal(castCardText(c, { full: false }), '• ฮัลเดน · now: ซ่อนแหวน');
    assert.equal(castCardText({ name: 'Boromir', aka: [], gone: 'dead', role: 'son of Denethor' }, { full: false }), '• Boromir · DEAD · son of Denethor');
});

test('castKey trims quotes, spaces and case', () => {
    assert.equal(castKey('  "Old  Tom". '), 'old tom');
});

test('buildPrompt asks for cast lines only when the registry is on', () => {
    assert.ok(!buildPrompt([]).includes('cast:'));
    const on = buildPrompt([], { cast: { self: true } });
    assert.ok(on.includes('except {{user}} and {{char}}'));
    assert.ok(on.includes('where: <place>\ncast:\n- Name | field: value'));
    assert.ok(buildPrompt([], { cast: { self: false } }).includes('except {{user}}. Format'));
});

// ---------------------------------------------------------------- cast registry and lorebooks (2.3)

const BOOK = {
    name: 'Middle-earth',
    entries: [
        { uid: 1, key: ['Boromir', 'โบโรเมียร์'], comment: 'Boromir', content: 'Son of Denethor, captain of Gondor.' },
        { uid: 2, key: ['Rivendell', '/riven\\w+/i'], comment: 'A long title that describes the hidden valley of the elves in detail', content: 'Elrond\'s house.' },
        { uid: 3, key: ['Gimli'], content: 'A dwarf.', disable: true },
        { uid: 4, key: ['Al'], content: 'too short a key' },
    ],
};

test('hashText is stable and changes with the text', () => {
    assert.equal(hashText('abc'), hashText('abc'));
    assert.notEqual(hashText('abc'), hashText('abd'));
});

test('loreIndex: keys and short titles, no regex, disabled or short keys', () => {
    const idx = loreIndex([BOOK]);
    assert.equal(idx.keys.get('boromir'), 'Middle-earth#1');
    assert.equal(idx.keys.get('โบโรเมียร์'), 'Middle-earth#1');
    assert.equal(idx.keys.get('rivendell'), 'Middle-earth#2');
    assert.ok(![...idx.keys.keys()].some(k => k.includes('riven\\')));
    assert.ok(!idx.keys.has('gimli'));
    assert.ok(!idx.keys.has('al'));
    assert.equal(idx.entries.get('Middle-earth#1').hash, hashText(BOOK.entries[0].content));
    assert.deepEqual([...matchCast(idx, 'they reached Rivendell').keys()], ['Middle-earth#2']);
});

test('applyLore: ok, stale after an edit, moved for an invented character, lost when the entry goes', () => {
    const idx = loreIndex([BOOK]);
    const h = hashText(BOOK.entries[0].content);
    const reg = foldCast([{ id: 'a', cast: [
        { name: 'Boromir', now: 'wounded', lh: h },
        { name: 'Halden', role: 'innkeeper', origin: 'new' },
        { name: 'Faramir', now: 'away' },
    ] }]);
    const edited = loreIndex([{ ...BOOK, entries: [{ ...BOOK.entries[0], content: 'Rewritten.' }] }]);
    const card = n => reg.cards.find(c => c.name === n);
    applyLore(reg, idx);
    assert.equal(card('Boromir').loreState, 'ok');
    assert.equal(card('Boromir').lore.book, 'Middle-earth');
    assert.equal(card('Faramir').lore, undefined);
    applyLore(reg, edited);
    assert.equal(card('Boromir').loreState, 'stale');
    applyLore(reg, loreIndex([{ name: 'npc', entries: [{ uid: 9, key: ['Halden'], content: 'Innkeeper of the Pony.' }] }]));
    assert.equal(card('Halden').loreState, 'moved');
    assert.equal(card('Boromir').loreState, 'lost');
    assert.equal(card('Boromir').lore, undefined);
});

test('castCardText: a lorebook character sends only what the story changed', () => {
    const c = { name: 'Boromir', aka: [], role: 'captain', look: 'tall', now: 'wounded', lore: { id: 'x' }, loreState: 'ok' };
    assert.equal(castCardText(c), '• Boromir · now: wounded [lorebook]');
    assert.equal(castCardText({ ...c, loreState: 'stale' }, { full: false }), '• Boromir · now: wounded [lorebook updated after this note: where they differ, the lorebook wins]');
    assert.equal(castHasText({ name: 'B', role: 'captain', lore: { id: 'x' } }), false);
    assert.equal(castHasText({ name: 'B', role: 'captain' }), true);
});

test('foldCast: "start over from the lorebook" drops the notes up to the reset', () => {
    const mems = [
        { id: 'a', cast: [{ name: 'Boromir', now: 'wounded', ties: 'distrusts us', lh: 'old' }] },
        { id: 'b', cast: [{ name: 'Boromir', place: 'Rivendell', lh: 'old' }] },
    ];
    const reset = foldCast(mems, { edits: { boromir: { resetAt: 'b', lh: 'new' } } }).cards[0];
    assert.equal(reset.now, undefined);
    assert.equal(reset.place, undefined);
    assert.equal(reset.lh, 'new');
    assert.equal(reset.resetAt, undefined);
    const later = foldCast([...mems, { id: 'c', cast: [{ name: 'Boromir', now: 'healed', lh: 'newer' }] }], { edits: { boromir: { resetAt: 'b', lh: 'new' } } }).cards[0];
    assert.equal(later.now, 'healed');
    assert.equal(later.lh, 'newer');
});

test('castStatus: major by tier or by being seen often, minor archived after a while', () => {
    assert.deepEqual(castStatus({ tier: 'major', lastIdx: 0 }, 50), { major: true, archived: false });
    assert.deepEqual(castStatus({ seen: 3, lastIdx: 0 }, 50), { major: true, archived: false });
    assert.deepEqual(castStatus({ seen: 1, lastIdx: 0 }, 9), { major: false, archived: false });
    assert.deepEqual(castStatus({ seen: 1, lastIdx: 0 }, 10), { major: false, archived: true });
    assert.deepEqual(castStatus({ seen: 1, lastIdx: 0 }, 99, 0), { major: false, archived: false });
});

test('placeMatch and sceneCast: important characters at the place the story is at', () => {
    assert.ok(placeMatch('บรี', 'โรงเตี๊ยมม้าโพนี่ บรี'));
    assert.ok(placeMatch('Bree', 'bree'));
    assert.ok(!placeMatch('Ro', 'Rohan'));
    const reg = foldCast([
        { id: 'a', cast: [{ name: 'Halden', place: 'บรี', tier: 'major' }, { name: 'Bill', place: 'บรี', tier: 'minor' }, { name: 'Ghost', place: 'บรี', tier: 'major', gone: 'dead' }] },
        { id: 'b', cast: [{ name: 'Eowyn', place: 'Edoras', tier: 'major' }] },
    ]);
    assert.deepEqual([...sceneCast(reg, { where: 'โรงเตี๊ยมม้าโพนี่ บรี', nowIdx: 1 }).keys()], ['halden']);
    assert.deepEqual([...sceneCast(reg, { where: 'Moria', text: 'we ride to Edoras', nowIdx: 1 }).keys()], ['eowyn']);
    assert.equal(sceneCast(reg, { where: 'Moria', nowIdx: 1 }).size, 0);
});

test('with the registry on, the story-so-far keeps only the main characters', () => {
    const ens = BUILTIN_MODULES.filter(m => m.id === 'ensemble');
    assert.ok(buildOverviewRule(ens, { cast: true }).includes('main characters only, at most 8'));
    assert.ok(!buildOverviewRule(ens).includes('at most 8'));
    assert.ok(buildOverviewRule([BUILTIN_MODULES[0]], { cast: true }).includes('the character registry keeps the rest'));
    assert.ok(buildPrompt([], { cast: { self: true } }).includes('[lorebook updated]: write their line again with sync: yes'));
});

test('editDistance counts letters changed, added or removed', () => {
    assert.equal(editDistance('boromir', 'boromir'), 0);
    assert.equal(editDistance('boromir', 'boromyr'), 1);
    assert.equal(editDistance('eomer', 'eomerr'), 1);
    assert.equal(editDistance('กาลาเดรียล', 'กาลาเดรีล'), 1);
});

test('hand edits hold until a later memory notes the same field; name, aliases, pin hold always', () => {
    const mems = [
        { id: 'a', cast: [{ name: 'Mira', role: 'innkeeper', place: 'Bree', now: 'pouring ale' }] },
        { id: 'b', cast: [{ name: 'Mira', look: 'red scarf' }] },
    ];
    const edits = { mira: { at: 'b', now: 'hiding the ring', role: 'spy', pinned: true, name: 'Mira Underhill', aka: ['The Widow'] } };
    let c = foldCast(mems, { edits }).cards[0];
    assert.equal(c.now, 'hiding the ring');
    assert.equal(c.role, 'spy');
    assert.equal(c.name, 'Mira Underhill');
    assert.deepEqual(c.aka, ['The Widow']);
    assert.equal(c.pinned, true);
    // the story moves on: a later note of `now` wins, `role` (not noted again) keeps the edit
    c = foldCast([...mems, { id: 'c', cast: [{ name: 'Mira', now: 'fled to Rivendell' }] }], { edits }).cards[0];
    assert.equal(c.now, 'fled to Rivendell');
    assert.equal(c.role, 'spy');
    // an emptied field is removed; an alias taken off no longer finds the card
    const r = foldCast([{ id: 'a', cast: [{ name: 'Mira', aka: ['Red'], look: 'tall' }] }], { edits: { mira: { at: 'a', look: null, aka: [] } } });
    assert.equal(r.cards[0].look, undefined);
    assert.equal(r.keys.get('red'), undefined);
    assert.equal(r.keys.get('mira'), 'mira');
});

test('merges: notes under the other name go to the target, even when the target starts later', () => {
    const mems = [
        { id: 'a', cast: [{ name: 'The hooded man', place: 'Bree', look: 'dark cloak' }] },
        { id: 'b', cast: [{ name: 'Ranger', role: 'ranger', place: 'Bree' }] },
    ];
    const merges = { 'the hooded man': 'ranger' };
    const r = foldCast(mems, { merges, edits: { ranger: { name: 'Ranger', mergedFrom: [{ name: 'The hooded man', keys: ['the hooded man'] }] } } });
    assert.equal(r.cards.length, 1);
    const c = r.cards[0];
    assert.equal(c.id, 'ranger');
    assert.equal(c.name, 'Ranger');
    assert.equal(c.look, 'dark cloak');
    assert.ok(c.aka.includes('The hooded man'));
    assert.equal(c.mergedFrom[0].name, 'The hooded man');
    assert.equal(r.keys.get('the hooded man'), 'ranger');
    // undone: two cards again
    assert.equal(foldCast(mems).cards.length, 2);
});

test('castLoreEntry: keys find the character by place and role; content has no playthrough state', () => {
    const e = castLoreEntry({ name: 'Mira', aka: ['The Widow'], role: 'innkeeper', place: 'The Pony, Bree', look: 'red scarf', voice: 'dry', now: 'hiding', ties: 'owes Sam' });
    assert.deepEqual(e.keys, ['Mira', 'The Widow', 'The Pony, Bree', 'innkeeper']);
    assert.match(e.content, /Role: innkeeper/);
    assert.match(e.content, /Look: red scarf/);
    assert.doesNotMatch(e.content, /hiding|owes/);
    const long = castLoreEntry({ name: 'X', role: 'a very long role description that goes on and on' });
    assert.deepEqual(long.keys, ['X']);
});

test('castSuggestions: near-same names at one place; a new character in a lorebook role; "different" is remembered', () => {
    const reg = { cards: [
        { id: 'boromir', name: 'Boromir', aka: [], place: 'Minas Tirith' },
        { id: 'boromyr', name: 'Boromyr', aka: [], place: 'Minas Tirith' },
        { id: 'eomer', name: 'Eomer', aka: [], place: 'Edoras' },
        { id: 'ned', name: 'Ned', aka: [], origin: 'new', role: 'innkeeper', place: 'Bree' },
    ] };
    const lore = loreIndex([{ name: 'ME', entries: [{ uid: 7, key: ['Barliman'], comment: 'Barliman Butterbur', content: 'Role: innkeeper\nPlace: Bree' }] }]);
    const s = castSuggestions(reg, { lore });
    assert.equal(s.length, 2);
    assert.equal(s[0].kind, 'similar');
    assert.deepEqual([s[0].a.id, s[0].b.id], ['boromir', 'boromyr']);
    assert.equal(s[1].kind, 'lore');
    assert.equal(s[1].card.id, 'ned');
    assert.equal(s[1].entry.title, 'Barliman Butterbur');
    const none = castSuggestions(reg, { lore, notSame: ['boromir|boromyr', ['ned', 'lore:ME#7'].sort().join('|')] });
    assert.equal(none.length, 0);
    // a different place: not the same person
    assert.equal(castSuggestions({ cards: [reg.cards[0], { ...reg.cards[1], place: 'Osgiliath' }] }).length, 0);
});

test('parseCastBatch: one block per memory; a cut-off last block is not closed', () => {
    const r = parseCastBatch(`<cast n="1">
where: บรี
cast:
- เน็ด | role: เจ้าของร้าน | origin: new
</cast>
<cast n="2">
where: none
cast: none
</cast>
<cast n='3'>
cast:
- อารากอร์น | aka: สไตรเดอร์ | now: เฝ้า`);
    assert.equal(r.size, 3);
    assert.deepEqual(r.get(1), { cast: [{ name: 'เน็ด', role: 'เจ้าของร้าน', origin: 'new' }], where: 'บรี', closed: true });
    assert.deepEqual(r.get(2), { cast: [], where: '', closed: true });
    assert.equal(r.get(3).closed, false);
    // a block the model forgot to close is still closed when another one follows
    assert.equal(parseCastBatch('<cast n="1">\ncast:\n- A | now: x\n<cast n="2">\ncast: none\n</cast>').get(1).closed, true);
    assert.equal(parseCastBatch('no blocks here').size, 0);
});

test('buildCastBackfillPrompt: the cast rule talks about memories, not new messages', () => {
    const p = buildCastBackfillPrompt({ self: true });
    assert.doesNotMatch(p, /NEW MESSAGES/);
    assert.match(p, /where that memory ends/);
    assert.match(p, /except \{\{user\}\} and \{\{char\}\}/);
    assert.match(p, /<cast n="1">/);
    assert.doesNotMatch(buildCastBackfillPrompt({ self: false }), /and \{\{char\}\}/);
});

test('"not given" values are dropped, not shown as text', () => {
    const d = parseCastLine('Mira | look: ไม่ระบุ | voice: (not specified) | role: บาริสต้า | place: ยังไม่ทราบ | now: ?');
    assert.deepEqual(d, { name: 'Mira', role: 'บาริสต้า' });
});

test('the player character\'s other names go into the cast rule', () => {
    const p = buildCastBackfillPrompt({ self: true, userAka: ['รุ่ยเฟย'] });
    assert.match(p, /except \{\{user\}\} \(the player's character, also called รุ่ยเฟย\) and \{\{char\}\}/);
    assert.match(buildPrompt([], { cast: { self: false, userAka: ['A', 'B'] } }), /also called A, B\)\./);
});

// ---------------------------------------------------------------- continue in new chat: message variables

test('continue in new chat carries the shown swipe\'s message variables', () => {
    const last = { mes: 'b', swipe_id: 1, variables: [{ nb: { s: 1 } }, { nb: { s: 2 }, stat_data: { gold: 5 } }] };
    const v = carriedVariables(last);
    assert.deepEqual(v, [{ nb: { s: 2 }, stat_data: { gold: 5 } }]);
    v[0].nb.s = 9;
    assert.equal(last.variables[1].nb.s, 2, 'a copy, not the old chat\'s object');
    assert.deepEqual(carriedVariables({ mes: 'a', variables: [{ x: 1 }] }), [{ x: 1 }], 'no swipe_id means swipe 0');
    assert.deepEqual(carriedVariables({ mes: 'a', variables: { x: 1 } }), [{ x: 1 }], 'a single object is one swipe');
});

test('continue in new chat carries nothing when the message has no variables', () => {
    assert.equal(carriedVariables({ mes: 'a' }), undefined);
    assert.equal(carriedVariables({ mes: 'a', swipe_id: 2, variables: [{}] }), undefined, 'swipe without an entry');
    assert.equal(carriedVariables(null), undefined);
});

// ---------------------------------------------------------------- UTF-16 surrogates (serde_json safety)

test('stripLoneSurrogates drops unpaired halves and keeps valid emoji pairs', () => {
    assert.equal(stripLoneSurrogates('abc\uD83Ddef'), 'abcdef');
    assert.equal(stripLoneSurrogates('abc\uDE00def'), 'abcdef');
    assert.equal(stripLoneSurrogates('abc\uDE00\uD83Ddef'), 'abcdef');
    assert.equal(stripLoneSurrogates('abc\uD83D\uD83D\uDE00'), 'abc😀');
    assert.equal(stripLoneSurrogates('สวัสดี 🥀🔥👨‍👩‍👧‍👦'), 'สวัสดี 🥀🔥👨‍👩‍👧‍👦');
    assert.equal(stripLoneSurrogates('a\uD83D …').isWellFormed(), true);
    assert.doesNotMatch(JSON.stringify(stripLoneSurrogates('a\uD83D …')), /\\ud[89a-f][0-9a-f]{2}/i);
});

test('safeSlice never splits a surrogate pair', () => {
    // 'abc' (3) + '😀' (2: high at index 3, low at index 4) + 'def'
    assert.equal(safeSlice('abc😀def', 4), 'abc');
    assert.equal(safeSlice('abc😀def', 5), 'abc😀');
    assert.equal(safeSlice('abc😀def', 3), 'abc');
    assert.equal(safeSlice('😀abc', 1), '');
    assert.equal(safeSlice('สวัสดี', 3), 'สวั');
});

test('cleanText truncation on an emoji boundary stays well-formed JSON', () => {
    const msg = 'ก'.repeat(2999) + '🥀' + 'ข'.repeat(100);
    const out = cleanText(msg, 3000);
    assert.equal(out.isWellFormed(), true);
    assert.equal(out, 'ก'.repeat(2999) + ' …');
    assert.doesNotMatch(JSON.stringify(out), /\\ud[89a-f][0-9a-f]{2}/i);

    const dirty = cleanText('ก่อน\uD83Dหลัง\uDC00จบ', 0);
    assert.equal(dirty, 'ก่อนหลังจบ');
    assert.equal(dirty.isWellFormed(), true);
});

test('parseSummary, parseCastLine and takeCast keep truncated fields well-formed', () => {
    const p = parseSummary(`<memory>\ntitle: ${'ก'.repeat(119)}🔥ต่อ\nwhere: ${'ข'.repeat(119)}🌙ต่อ\ncast:\n- คาริ | look: ${'ค'.repeat(239)}💫ต่อ\nsummary:\n- บทสรุป\uD83D\n</memory>`);
    assert.equal(p.title.isWellFormed(), true);
    assert.equal(p.where.isWellFormed(), true);
    assert.equal(p.cast[0].look.isWellFormed(), true);
    assert.equal(p.text.isWellFormed(), true);
    assert.equal(p.title, 'ก'.repeat(119));
    assert.equal(p.where, 'ข'.repeat(119));
    assert.equal(p.cast[0].look, 'ค'.repeat(239));
    assert.equal(p.text, '- บทสรุป');
});

test('parseSummary and takeCast drop bare "none" on the line after cast: or facts:', () => {
    const p1 = parseSummary(`<memory>
title: รูนผูกขาด
keys: รูนผูกขาด, กระโจมพักแรม
facts: none
summary:
- กาเบรียลและบรูตัสพูดคุยกันในกระโจม
where: กระโจมพักแรม
cast:
none
</memory>`);
    assert.equal(p1.text, '- กาเบรียลและบรูตัสพูดคุยกันในกระโจม');
    assert.equal(p1.where, 'กระโจมพักแรม');
    assert.deepEqual(p1.cast, []);

    for (const empty of ['none', 'None.', '(none)', '*none*', 'ไม่มี', 'N/A', '—']) {
        const p = parseSummary(`<memory>\ntitle: t\nkeys: k\nsummary:\n- เหตุการณ์\ncast:\n${empty}\n</memory>`);
        assert.equal(p.text, '- เหตุการณ์', `cast:\\n${empty} should not leak into summary`);
    }

    // cast before summary with bare "none" still leaves the summary intact
    assert.equal(takeCast('cast:\nnone\nsummary:\n- beat').rest, 'summary:\n- beat');
    // facts with "none" on the next line (with or without bullet)
    assert.equal(parseSummary('<memory>\ntitle: t\nkeys: k\nfacts:\nnone\nsummary:\n- beat\n</memory>').text, '- beat');
    assert.equal(parseSummary('<memory>\ntitle: t\nkeys: k\nfacts:\n- none\nsummary:\n- beat\n</memory>').text, '- beat');
    assert.equal(parseSummary('<memory>\ntitle: t\nkeys: k\nfacts:\n- คาริเป็นศิษย์หอคอย\nsummary:\n- beat\n</memory>').text, '- คาริเป็นศิษย์หอคอย\n- beat');
});

// ---------------------------------------------------------------- reconcile safety

test('shouldSkipReconcile skips empty or unloaded chats so transient loads never wipe memories', () => {
    assert.equal(shouldSkipReconcile(null), true);
    assert.equal(shouldSkipReconcile(undefined), true);
    assert.equal(shouldSkipReconcile([]), true);
    assert.equal(shouldSkipReconcile([{ mes: 'greeting' }]), false);
    assert.equal(shouldSkipReconcile([{ mes: 'a' }, { mes: 'b' }]), false);
});

test('mindgames and cultivation built-in modules have descriptions and match card tags', () => {
    const mg = BUILTIN_MODULES.find(m => m.id === 'mindgames');
    const cult = BUILTIN_MODULES.find(m => m.id === 'cultivation');
    assert.ok(mg && mg.name && mg.desc && mg.fit && mg.overview);
    assert.ok(cult && cult.name && cult.desc && cult.fit && cult.overview);
    assert.deepEqual(modulesFromTags(['Mindgames', 'Cultivation'], BUILTIN_MODULES), ['mindgames', 'cultivation']);
    assert.deepEqual(modulesFromTags(['ชิงไหวชิงพริบ', 'เซียน'], BUILTIN_MODULES), ['mindgames', 'cultivation']);
    const prompt = buildPrompt([mg, cult]);
    assert.match(prompt, /who holds leverage over whom/);
    assert.match(prompt, /cultivation realms/);
    assert.match(prompt, /blow-by-blow duels/);
    const ov = buildOverviewRule([mg, cult]);
    assert.match(ov, /Power & leverage:/);
    assert.match(ov, /Cultivation & power:/);
});




// ---------------------------------------------------------------- story clock & append-only timeline (2.7)

test('parseElapsed parses English, Thai, compound durations, hours, half-units, custom calendars, and zero/invalid values', () => {
    assert.equal(parseElapsed('0d'), 0);
    assert.equal(parseElapsed('none'), 0);
    assert.equal(parseElapsed('same scene'), 0);
    assert.equal(parseElapsed('ไม่ข้าม'), 0);
    assert.equal(parseElapsed(''), 0);
    assert.equal(parseElapsed('+2d'), 2);
    assert.equal(parseElapsed('1y 2m 5d'), 365 + 60 + 5);
    assert.equal(parseElapsed('+3m'), 90);
    assert.equal(parseElapsed('2 สัปดาห์ 3 วัน'), 17);
    assert.equal(parseElapsed('๒ สัปดาห์ ๓ วัน'), 17);
    assert.equal(parseElapsed('+6h'), 0.25);
    assert.equal(parseElapsed('2h 30m'), Math.round((2 / 24 + 30 / 1440) * 10000) / 10000);
    assert.equal(parseElapsed('1d 2h 30m'), Math.round((1 + 2 / 24 + 30 / 1440) * 10000) / 10000);
    assert.equal(parseElapsed('ครึ่งวัน'), 0.5);
    assert.equal(parseElapsed('ครึ่งเดือน'), 15);
    assert.equal(parseElapsed('ครึ่งปี'), 182.5);
    assert.equal(parseElapsed('ครึ่งชั่วโมง'), Math.round((0.5 / 24) * 10000) / 10000);
    assert.equal(parseElapsed('ประมาณ 1 ปี 2 เดือน'), 365 + 60);
    assert.equal(parseElapsed('1 วันครึ่ง'), 1.5);

    const fantasyCal = { daysPerMonth: 28, daysPerYear: 336 };
    assert.equal(parseElapsed('1y 2m 3d', fantasyCal), 336 + 56 + 3);
    assert.equal(parseElapsed('ครึ่งเดือน', fantasyCal), 14);

    assert.equal(parseElapsed('a long while later'), null);
    assert.equal(parseElapsed('สักพักใหญ่'), null);
});

test('splitDays and formatElapsed handle English, Thai, zero day, multi-year, and compact modes', () => {
    assert.deepEqual(splitDays(0), { years: 0, months: 0, days: 0, totalWholeDays: 0 });
    assert.deepEqual(splitDays(497), { years: 1, months: 4, days: 12, totalWholeDays: 497 });
    assert.deepEqual(splitDays(365), { years: 1, months: 0, days: 0, totalWholeDays: 365 });

    assert.equal(formatElapsed(0, { lang: 'en' }), 'Day 1 (same day)');
    assert.equal(formatElapsed(0, { lang: 'en', compact: true }), '0d');
    assert.equal(formatElapsed(497, { lang: 'en' }), '1 year 4 months 12 days');
    assert.equal(formatElapsed(497, { lang: 'en', compact: true }), '1y 4m 12d');
    assert.equal(formatElapsed(731, { lang: 'en' }), '2 years 1 day');

    assert.equal(formatElapsed(0, { lang: 'th' }), 'วันแรก (ยังไม่ข้ามวัน)');
    assert.equal(formatElapsed(0, { lang: 'th', compact: true }), '< 1 วัน');
    assert.equal(formatElapsed(497, { lang: 'th' }), '1 ปี 4 เดือน 12 วัน');
});

test('takeTime and parseSummary extract time fields cleanly without leaking into text', () => {
    const raw = `<memory>
title: เดินทางถึงเมืองหลวง
keys: เมืองหลวง, สำนักดาบ
facts: none
summary:
- ทั้งคู่เดินทางถึงเมืองหลวงหลังข้ามภูเขา
where: เมืองหลวง
cast:
- เฉินอี้ | now: มาถึงเมืองหลวง
elapsed: +2w
date: ปี 1 ฤดูร้อน
timeline: - เดินทางถึงเมืองหลวงและสมัครเข้าสำนักดาบ
</memory>`;
    const p = parseSummary(raw);
    assert.equal(p.text, '- ทั้งคู่เดินทางถึงเมืองหลวงหลังข้ามภูเขา');
    assert.equal(p.where, 'เมืองหลวง');
    assert.equal(p.cast.length, 1);
    assert.deepEqual(p.time, {
        elapsed: '+2w',
        date: 'ปี 1 ฤดูร้อน',
        entry: 'เดินทางถึงเมืองหลวงและสมัครเข้าสำนักดาบ',
    });

    // time fields before summary and cast
    const before = parseSummary(`<memory>
title: เช้าวันใหม่
keys: เช้า
elapsed: +1d
date: none
timeline:
none
summary:
- ตื่นเช้าและเตรียมเสบียง
</memory>`);
    assert.equal(before.text, '- ตื่นเช้าและเตรียมเสบียง');
    assert.deepEqual(before.time, { elapsed: '+1d', date: '', entry: '' });

    // bare none on next line after elapsed/date/timeline must never leak
    const bare = parseSummary(`<memory>
title: คุยกัน
keys: คุย
summary:
- นั่งคุยกันในโรงเตี๊ยม
elapsed:
none
date:
ไม่มี
timeline:
- none
</memory>`);
    assert.equal(bare.text, '- นั่งคุยกันในโรงเตี๊ยม');
    assert.deepEqual(bare.time, { elapsed: '', date: '', entry: '' });

    // backward compatibility: no time headings -> time is null
    const plain = parseSummary('<memory>\ntitle: t\nkeys: k\nsummary:\n- beat\n</memory>');
    assert.equal(plain.time, null);
    assert.equal(plain.text, '- beat');
});

test('foldTimeline folds deltas, sub-day accumulation, seed, anchors, overrides, manual entries, and branching rewind', () => {
    const mems = [
        { id: 'm1', start: 0, end: 19, time: { elapsed: '+6h', date: 'ปี 1 ฤดูใบไม้ผลิ', entry: 'พบกันที่หมู่บ้าน' } },
        { id: 'm2', start: 20, end: 39, time: { elapsed: '+6h', date: '', entry: '' } },
        { id: 'm3', start: 40, end: 59, time: { elapsed: '+6h', date: '', entry: '' } },
        { id: 'm4', start: 60, end: 79, time: { elapsed: '+6h', date: '', entry: 'ผ่านไปหนึ่งวันเต็ม' } },
        { id: 'm5', start: 80, end: 99, time: { elapsed: '+2m', date: 'ปี 1 ฤดูร้อน', entry: 'ถึงเมืองหลวง' } },
    ];

    // 4 x 6h = 1 full day, plus 2m = 60 days => 61 days total (Day 62)
    const f1 = foldTimeline(mems);
    assert.equal(f1.totalDays, 61);
    assert.equal(f1.dayNum, 62);
    assert.equal(f1.currentDate, 'ปี 1 ฤดูร้อน');
    assert.equal(f1.entries.length, 3);
    assert.equal(f1.byMem.get('m4').totalDays, 1);
    assert.equal(f1.byMem.get('m4').dayNum, 2);

    // seed + anchor + overrides + manual
    const edits = {
        seed: {
            years: 1, months: 0, days: 0,
            startDate: 'ปี 0 ฤดูหนาว',
            currentDate: 'ปี 1 ต้นปี',
            entries: [{ id: 's1', date: 'ปี 0', text: 'เหตุการณ์ก่อนเริ่มบันทึก', pinned: true }],
        },
        anchors: {
            m4: { totalDays: 400, date: 'ปี 2 ต้นปี' },
        },
        overrides: {
            m1: { pinned: true, text: 'พบกันที่หมู่บ้าน (แก้แล้ว)' },
            m4: { hidden: true },
            m5: { elapsedDays: 10 },
        },
        manual: [
            { id: 'u1', afterMemId: 'm1', text: 'แทรกหลัง m1', date: 'ปี 1 วันที่ 2' },
            { id: 'u2', afterMemId: null, text: 'เหตุการณ์ล่าสุดเพิ่มเอง' },
        ],
    };
    const f2 = foldTimeline(mems, edits);
    // m1..m3 add 0.75d on top of 365d -> 365.75; m4 snaps to 400; m5 adds override 10 -> 410
    assert.equal(f2.byMem.get('m1').totalDays, 365.25);
    assert.equal(f2.byMem.get('m4').totalDays, 400);
    assert.equal(f2.totalDays, 410);
    assert.equal(f2.dayNum, 411);
    assert.equal(f2.startDate, 'ปี 0 ฤดูหนาว');
    assert.equal(f2.currentDate, 'ปี 1 ฤดูร้อน');
    // visible entries: s1, m1 (edited), u1, m5, u2 (m4 is hidden)
    assert.deepEqual(f2.entries.map(e => e.id), ['s1', 'm1', 'u1', 'm5', 'u2']);
    assert.equal(f2.entries[1].text, 'พบกันที่หมู่บ้าน (แก้แล้ว)');
    assert.equal(f2.entries[1].edited, true);
    assert.equal(f2.entries[1].pinned, true);

    // branching rewind: dropping tail memories rewinds the clock automatically
    const fRewind = foldTimeline(mems.slice(0, 3));
    assert.equal(fRewind.totalDays, 0.75);
    assert.equal(fRewind.dayNum, 1);
    assert.equal(fRewind.currentDate, 'ปี 1 ฤดูใบไม้ผลิ');
});

test('buildTimelinePrompt respects priority (pinned -> newest -> query recall), budget, chronological order, and archive note', () => {
    const mems = Array.from({ length: 10 }, (_, i) => ({
        id: `m${i + 1}`,
        time: {
            elapsed: '+90d',
            date: `ช่วงที่ ${i + 1}`,
            entry: i === 1 ? 'ค้นพบดาบมังกรโบราณในถ้ำน้ำแข็ง' : `เหตุการณ์หลักลำดับที่ ${i + 1} ของการเดินทาง`,
        },
    }));
    const folded = foldTimeline(mems, {
        overrides: { m1: { pinned: true } },
    });
    // Restrict budget so only pinned (m1), newest 2 (m9, m10), and query recall (m2) fit
    const costs = new Map(folded.entries.map(e => [e.id, 30]));
    const out = buildTimelinePrompt(folded, {
        query: 'ดาบมังกรโบราณ ถ้ำน้ำแข็ง',
        tokenBudget: 220, // ~95 overhead -> ~125 remaining -> m1 (30) + m10 (30) + m9 (30) + m2 (30) = 120
        maxRecent: 2,
        maxRecalled: 2,
        costs,
    });
    assert.match(out.header, /^\[Story Clock — Elapsed since start:/);
    assert.deepEqual(out.sentIds, ['m1', 'm2', 'm9', 'm10']);
    assert.deepEqual(out.recalledIds, ['m2']);
    assert.equal(out.pinnedCount, 1);
    assert.equal(out.omitted, 6);
    assert.match(out.text, /\[Earlier timeline archived: 6 milestones across Year \d/);
    assert.match(out.text, /\[Timeline \(chronological; newer entries reflect later events\)\]/);
    // Strict chronological order in text
    assert.ok(out.text.indexOf('เหตุการณ์หลักลำดับที่ 1') < out.text.indexOf('ดาบมังกรโบราณ'));
    assert.ok(out.text.indexOf('ดาบมังกรโบราณ') < out.text.indexOf('เหตุการณ์หลักลำดับที่ 9'));
    assert.ok(out.text.indexOf('เหตุการณ์หลักลำดับที่ 9') < out.text.indexOf('เหตุการณ์หลักลำดับที่ 10'));
});

test('ageTag stays unchanged without storyTime and shows in-story day/year and relative elapsed age with storyTime', () => {
    assert.equal(
        ageTag({ kind: 'memory', index: 8, total: 58, start: 140, end: 159, chatLength: 1060 }),
        '[Memory 8/58 · #140–#159 · ~900 messages ago]',
    );
    assert.equal(
        ageTag({
            kind: 'memory', index: 8, total: 58, start: 140, end: 159, chatLength: 1060,
            storyTime: { yearNum: 1, dayNum: 42, date: '', deltaDays: 425, calendar: DEFAULT_CALENDAR },
        }),
        '[Memory 8/58 · Y1 D42 · ~1y 2m ago in-story · #140–#159]',
    );
    assert.equal(
        ageTag({
            kind: 'memory', index: 8, total: 58, start: 140, end: 159, chatLength: 1060,
            storyTime: { yearNum: 1, dayNum: 42, date: 'ปี 1 ฤดูใบไม้ผลิ', deltaDays: 0, calendar: DEFAULT_CALENDAR },
        }),
        '[Memory 8/58 · ปี 1 ฤดูใบไม้ผลิ · #140–#159 · ~900 messages ago]',
    );
});

test('pruneTimelineEdits, parseSeedLines, and parseTimeBatch', () => {
    const edits = {
        calendar: { daysPerMonth: 28, daysPerYear: 336 },
        seed: { years: 1, entries: [{ id: 's1', text: 'old' }] },
        anchors: { m1: { totalDays: 10 }, m_gone: { totalDays: 50 } },
        overrides: { m1: { pinned: true }, m_gone: { hidden: true } },
        manual: [
            { id: 'u1', afterMemId: 'm1', text: 'keep' },
            { id: 'u2', afterMemId: 'm_gone', text: 'drop' },
            { id: 'u3', afterMemId: null, text: 'keep tail' },
        ],
    };
    const pruned = pruneTimelineEdits(edits, new Set(['m1']));
    assert.equal(pruned.changed, true);
    assert.deepEqual(Object.keys(pruned.edits.anchors), ['m1']);
    assert.deepEqual(Object.keys(pruned.edits.overrides), ['m1']);
    assert.deepEqual(pruned.edits.manual.map(u => u.id), ['u1', 'u3']);
    assert.deepEqual(pruned.edits.seed, edits.seed);
    assert.deepEqual(pruned.edits.calendar, edits.calendar);
    assert.equal(pruneTimelineEdits(pruned.edits, new Set(['m1'])).changed, false);

    const seeded = parseSeedLines(`
- [ปี 1 ฤดูใบไม้ผลิ] เริ่มต้นการเดินทาง
• ปี 1 ฤดูร้อน | เข้าสำนักดาบ
1. เหตุการณ์ไม่มีวันที่
`);
    assert.deepEqual(seeded, [
        { date: 'ปี 1 ฤดูใบไม้ผลิ', text: 'เริ่มต้นการเดินทาง' },
        { date: 'ปี 1 ฤดูร้อน', text: 'เข้าสำนักดาบ' },
        { date: '', text: 'เหตุการณ์ไม่มีวันที่' },
    ]);

    const batch = parseTimeBatch(`<time n="1">
elapsed: +2w
date: ปี 1 ฤดูใบไม้ร่วง
timeline: ปิดฉากศึกชายแดน
</time>
<time n="2">
elapsed: 0d
date: none
timeline: none
</time>
<time n="3">
elapsed: +1m
timeline: กำลังเดิน`);
    assert.equal(batch.size, 3);
    assert.deepEqual(batch.get(1), { elapsed: '+2w', date: 'ปี 1 ฤดูใบไม้ร่วง', entry: 'ปิดฉากศึกชายแดน', closed: true });
    assert.deepEqual(batch.get(2), { elapsed: '0d', date: '', entry: '', closed: true });
    assert.equal(batch.get(3).closed, false);
});

test('modules.js timelineRule, buildPrompt, buildOverviewRule, and buildTimelineBackfillPrompt', () => {
    const timeMod = BUILTIN_MODULES.find(m => m.id === 'time');
    const pOff = buildPrompt([timeMod], { timeline: null });
    assert.doesNotMatch(pOff, /\belapsed:/);
    assert.doesNotMatch(pOff, /\btimeline:/);

    const pAuto = buildPrompt([timeMod], { timeline: { askEntry: true, every: 0 } });
    assert.match(pAuto, /elapsed: <time passed in NEW MESSAGES only/);
    assert.match(pAuto, /date: <in-story date\/season at end/);
    assert.match(pAuto, /timeline: <one concise milestone sentence/);
    assert.match(pAuto, /ONLY if a major event/);

    const pEverySkip = buildPrompt([timeMod], { timeline: { askEntry: false, every: 3 } });
    assert.match(pEverySkip, /elapsed: <time passed in NEW MESSAGES only/);
    assert.match(pEverySkip, /date: <in-story date\/season at end/);
    assert.doesNotMatch(pEverySkip, /timeline:/);

    const pEveryAsk = timelineRule({ askEntry: true, every: 3 });
    assert.match(pEveryAsk, /TIMELINE WINDOW and NEW MESSAGES combined/);

    const ovOff = buildOverviewRule([timeMod], { timeline: false });
    assert.match(ovOff, /Time: current in-story date\/time/);
    const ovOn = buildOverviewRule([timeMod], { timeline: true });
    assert.match(ovOn, /Time & deadlines:.*do not count total days\/years here/);

    const bfArcs = buildTimelineBackfillPrompt({ fromArcs: true });
    assert.match(bfArcs, /ARCS below/);
    assert.match(bfArcs, /<time n="1">/);
    const bfMems = buildTimelineBackfillPrompt({ fromArcs: false });
    assert.match(bfMems, /MEMORIES below/);
});

// ---------------------------------------------------------------- timeline v2.8: sendAll, Tier B ordering, order pruning, merge

test('effectiveTimelineSendAll resolves per-chat override > global setting > false', () => {
    assert.equal(effectiveTimelineSendAll(null, null), false);
    assert.equal(effectiveTimelineSendAll({}, {}), false);
    assert.equal(effectiveTimelineSendAll({}, { timelineSendAll: true }), true);
    assert.equal(effectiveTimelineSendAll({ timelineEdits: {} }, { timelineSendAll: true }), true);
    assert.equal(effectiveTimelineSendAll({ timelineEdits: { sendAll: false } }, { timelineSendAll: true }), false);
    assert.equal(effectiveTimelineSendAll({ timelineEdits: { sendAll: true } }, { timelineSendAll: false }), true);
    assert.equal(effectiveTimelineSendAll({ timelineEdits: { sendAll: undefined } }, { timelineSendAll: true }), true);
    assert.equal(effectiveTimelineSendAll({ timelineEdits: { sendAll: 'yes' } }, { timelineSendAll: false }), false);
});

test('buildTimelinePrompt supports sendAll: true without omitting entries while keeping default behavior untouched', () => {
    const mems = Array.from({ length: 16 }, (_, i) => ({
        id: `m${i + 1}`,
        time: {
            elapsed: '+30d',
            date: `เดือน ${i + 1}`,
            entry: `เหตุการณ์สำคัญที่ ${i + 1} ของเรื่องยาว`,
        },
    }));
    const folded = foldTimeline(mems, { overrides: { m2: { pinned: true }, m10: { pinned: true } } });

    const budgeted = buildTimelinePrompt(folded, { tokenBudget: 200, maxRecent: 2, maxRecalled: 1, sendAll: false });
    assert.ok(budgeted.omitted > 0);
    assert.match(budgeted.text, /\[Earlier timeline archived:/);

    const all = buildTimelinePrompt(folded, { tokenBudget: 50, maxChars: 10, maxRecent: 1, maxRecalled: 1, query: 'สำคัญ', sendAll: true });
    assert.equal(all.omitted, 0);
    assert.equal(all.pinnedCount, 2);
    assert.deepEqual(all.recalledIds, []);
    assert.deepEqual(all.sentIds, mems.map(m => m.id));
    assert.doesNotMatch(all.text, /\[Earlier timeline archived:/);
    assert.match(all.text, /^\[Story Clock — Elapsed since start:/);
    assert.match(all.text, /\[Timeline \(chronological; newer entries reflect later events\)\]/);
    for (const m of mems) assert.ok(all.text.includes(m.time.entry));

    const emptyFolded = foldTimeline([], { seed: { years: 1, currentDate: 'ปี 2' } });
    const emptyAll = buildTimelinePrompt(emptyFolded, { sendAll: true });
    assert.equal(emptyAll.text, emptyAll.header);
    assert.deepEqual(emptyAll.sentIds, []);
    assert.equal(emptyAll.omitted, 0);
});

test('foldTimeline applies Tier B custom order only when enabled without altering Story Clock math', () => {
    const mems = [
        { id: 'm1', start: 0, end: 19, time: { elapsed: '+10d', date: 'วันที่ 10', entry: 'เหตุการณ์ A' } },
        { id: 'm2', start: 20, end: 39, time: { elapsed: '+20d', date: 'วันที่ 30', entry: 'เหตุการณ์ B' } },
        { id: 'm3', start: 40, end: 59, time: { elapsed: '+30d', date: 'วันที่ 60', entry: 'เหตุการณ์ C' } },
        { id: 'm4', start: 60, end: 79, time: { elapsed: '+5d', date: 'วันที่ 65', entry: 'เหตุการณ์ D (ซ่อน)' } },
    ];
    const baseEdits = {
        seed: { years: 0, months: 0, days: 5, entries: [{ id: 's1', date: 'ก่อนเริ่ม', text: 'ปูมหลัง' }] },
        overrides: { m4: { hidden: true } },
        manual: [{ id: 'u1', afterMemId: 'm1', text: 'แทรกหลัง A' }],
    };

    const natural = foldTimeline(mems, baseEdits);
    assert.deepEqual(natural.entries.map(e => e.id), ['s1', 'm1', 'u1', 'm2', 'm3']);

    // Stale order while customOrderEnabled is false must be ignored
    const disabled = foldTimeline(mems, { ...baseEdits, customOrderEnabled: false, order: ['m3', 'm2', 's1'] });
    assert.deepEqual(disabled.entries.map(e => e.id), ['s1', 'm1', 'u1', 'm2', 'm3']);

    // Tier B ON: reorders listed entries, ignores unknown/hidden/duplicate IDs, appends unindexed live entries (m2)
    const custom = foldTimeline(mems, {
        ...baseEdits,
        customOrderEnabled: true,
        order: ['m3', 'unknown_id', 'm4', 'u1', 'm3', 's1', 'm1'],
    });
    assert.deepEqual(custom.entries.map(e => e.id), ['m3', 'u1', 's1', 'm1', 'm2']);

    // Story Clock math and per-entry badges are completely unchanged
    assert.equal(custom.totalDays, natural.totalDays);
    assert.equal(custom.dayNum, natural.dayNum);
    assert.equal(custom.currentDate, natural.currentDate);
    assert.deepEqual([...custom.byMem.entries()], [...natural.byMem.entries()]);
    const natById = new Map(natural.entries.map(e => [e.id, e]));
    for (const e of custom.entries) {
        const ref = natById.get(e.id);
        assert.equal(e.atDays, ref.atDays);
        assert.equal(e.yearNum, ref.yearNum);
        assert.equal(e.dayNum, ref.dayNum);
    }
});

test('pruneTimelineEdits prunes dead/duplicate order IDs while preserving live seed, manual, memory IDs, and flags', () => {
    const edits = {
        sendAll: true,
        customOrderEnabled: true,
        seed: { entries: [{ id: 's1', text: 'seed 1' }, { text: 'legacy seed 2' }] },
        manual: [
            { id: 'u1', afterMemId: 'm1', text: 'keep anchored' },
            { id: 'u2', afterMemId: 'm_dead', text: 'drop anchored' },
            { id: 'u3', afterMemId: null, text: 'keep tail' },
        ],
        order: ['m_dead', 's1', 'seed_2', 'u1', 'u2', 'm1', 'u3', 'unknown', 's1'],
    };

    const pruned = pruneTimelineEdits(edits, new Set(['m1']));
    assert.equal(pruned.changed, true);
    assert.equal(pruned.edits.sendAll, true);
    assert.equal(pruned.edits.customOrderEnabled, true);
    assert.deepEqual(pruned.edits.manual.map(u => u.id), ['u1', 'u3']);
    assert.deepEqual(pruned.edits.order, ['s1', 'seed_2', 'u1', 'm1', 'u3']);
    assert.equal(pruneTimelineEdits(pruned.edits, new Set(['m1'])).changed, false);
});

test('mergeTimelineEdits preserves target flags and remaps order across idMap, manual uids, and seed IDs', () => {
    let seq = 0;
    const { mergeTimelineEdits } = createTimeline({
        activeModules: () => [],
        resolveModules: () => ({ ids: [] }),
        setBotModules: () => false,
        runTimelineBackfill: async () => {},
        refreshUi: () => {},
        getSentIds: () => [],
        countTokens: async s => s.length,
        clampInt: (v, lo, hi, d) => Math.max(lo, Math.min(hi, Number(v) || d)),
        copyOf: v => structuredClone(v),
        esc: s => String(s),
        toast: { ok() {}, warn() {}, info() {}, err() {} },
        uid: () => `new_${++seq}`,
    });

    const idMap = new Map([['old_m1', 'new_m1']]);
    const st1 = {};
    mergeTimelineEdits(st1, {
        sendAll: true,
        customOrderEnabled: true,
        seed: { entries: [{ id: 's1', text: 'seed 1' }] },
        manual: [{ id: 'old_u1', afterMemId: 'old_m1', text: 'note 1' }],
        order: ['old_u1', 's1', 'old_m1', 's1', 'missing_id'],
    }, idMap);
    assert.equal(st1.timelineEdits.sendAll, true);
    assert.equal(st1.timelineEdits.customOrderEnabled, true);
    assert.deepEqual(st1.timelineEdits.order, ['new_1', 's1', 'new_m1']);

    // Existing explicit flags and non-empty order on target must NOT be overwritten
    const st2 = { timelineEdits: { sendAll: false, customOrderEnabled: false, order: ['keep_me'] } };
    mergeTimelineEdits(st2, {
        sendAll: true,
        customOrderEnabled: true,
        order: ['old_m1'],
    }, idMap);
    assert.equal(st2.timelineEdits.sendAll, false);
    assert.equal(st2.timelineEdits.customOrderEnabled, false);
    assert.deepEqual(st2.timelineEdits.order, ['keep_me']);
});

test('parseSeedLines, formatSeedLine, and applySeedLines round-trip long dates, brackets, and leading bullets losslessly', () => {
    const longDate = 'ปีที่ 12 เดือนเหมันต์ที่ยาวมากเพื่อทดสอบการตัดคำในวงเล็บเกิน 36 ตัวอักษร';
    assert.ok(longDate.length > 36 && longDate.length <= 120);
    const parsedLong = parseSeedLines(`[${longDate}] เปิดผนึกโบราณ`);
    assert.deepEqual(parsedLong, [{ date: longDate, text: 'เปิดผนึกโบราณ' }]);

    const prev = [
        { id: 's_long', date: longDate, text: 'เปิดผนึกโบราณ', pinned: true },
        { id: 's_bracket', date: 'ยุค [ก่อนประวัติศาสตร์]', text: 'พบจารึกเก่า', pinned: true },
        { id: 's_num', date: '', text: '1. กฎข้อแรกของสำนัก', pinned: false },
    ];
    let created = 0;
    const raw = prev.map(formatSeedLine).join('\n');
    const next = applySeedLines(prev, raw, { replace: true, makeId: () => `new_${++created}` });
    assert.equal(created, 0);
    assert.deepEqual(next, prev);

    // Reordering lines keeps IDs and pins; editing a line allocates a new ID
    const edited = applySeedLines(prev, `${formatSeedLine(prev[2])}\n${formatSeedLine(prev[0])}\n[ปีใหม่] เหตุการณ์ใหม่`, { replace: true, makeId: () => `new_${++created}` });
    assert.equal(edited.length, 3);
    assert.deepEqual(edited[0], prev[2]);
    assert.deepEqual(edited[1], prev[0]);
    assert.deepEqual(edited[2], { id: 'new_1', date: 'ปีใหม่', text: 'เหตุการณ์ใหม่', pinned: false });
});

test('buildTimelinePrompt selects newest and recall ties by real chronological order even under Tier B custom order', () => {
    const mems = [
        { id: 'm1', start: 0, end: 19, time: { elapsed: '+1d', date: 'วัน 1', entry: 'เหตุการณ์เก่าสุด' } },
        { id: 'm2', start: 20, end: 39, time: { elapsed: '+1d', date: 'วัน 2', entry: 'เหตุการณ์กลางเรื่อง' } },
        { id: 'm3', start: 40, end: 59, time: { elapsed: '+1d', date: 'วัน 3', entry: 'เหตุการณ์ล่าสุดจริง' } },
    ];
    // Move oldest (m1) to the end of display order
    const folded = foldTimeline(mems, { customOrderEnabled: true, order: ['m2', 'm3', 'm1'] });
    const costs = new Map(folded.entries.map(e => [e.id, 30]));
    const oneEntry = buildTimelinePrompt(folded, { tokenBudget: 130, maxRecent: 1, maxRecalled: 0, costs });
    assert.deepEqual(oneEntry.sentIds, ['m3']);

    // Pin m1 and allow 1 recent (m3): picks m3 as newest, emits in custom display order ['m3', 'm1']
    const foldedPinned = foldTimeline(mems, {
        customOrderEnabled: true,
        order: ['m2', 'm3', 'm1'],
        overrides: { m1: { pinned: true } },
    });
    const twoEntries = buildTimelinePrompt(foldedPinned, { tokenBudget: 160, maxRecent: 1, maxRecalled: 0, costs });
    assert.deepEqual(twoEntries.sentIds, ['m3', 'm1']);
    assert.ok(twoEntries.text.indexOf('เหตุการณ์ล่าสุดจริง') < twoEntries.text.indexOf('เหตุการณ์เก่าสุด'));
});

test('swapTimelineOrder preserves hidden entry positions during Tier B moves and unhiding', () => {
    const mems = [
        { id: 'm1', start: 0, end: 19, time: { elapsed: '+1d', date: 'วัน 1', entry: 'A' } },
        { id: 'm2', start: 20, end: 39, time: { elapsed: '+1d', date: 'วัน 2', entry: 'B' } },
        { id: 'm3', start: 40, end: 59, time: { elapsed: '+1d', date: 'วัน 3', entry: 'C' } },
        { id: 'm4', start: 60, end: 79, time: { elapsed: '+1d', date: 'วัน 4', entry: 'D' } },
    ];
    const initialOrder = ['m1', 'm2', 'm3', 'm4'];
    // Hide m2, swap visible m3 and m4
    const afterSwapTail = swapTimelineOrder(initialOrder, ['m1', 'm3', 'm4'], 'm3', 'm4');
    assert.deepEqual(afterSwapTail, ['m1', 'm2', 'm4', 'm3']);
    // Swap visible m1 and m4 across hidden m2
    const afterSwapAcross = swapTimelineOrder(afterSwapTail, ['m1', 'm4', 'm3'], 'm1', 'm4');
    assert.deepEqual(afterSwapAcross, ['m4', 'm2', 'm1', 'm3']);
    // After unhiding m2, it stays at slot 1 (never pushed to the tail)
    const unhidden = foldTimeline(mems, { customOrderEnabled: true, order: afterSwapAcross });
    assert.deepEqual(unhidden.entries.map(e => e.id), ['m4', 'm2', 'm1', 'm3']);
    assert.equal(unhidden.entries[1].id, 'm2');
});

test('parseSeedLines and applySeedLines preserve nested and unbalanced bracket dates when only text is edited', () => {
    assert.deepEqual(
        parseSeedLines('[ยุค [ก่อนประวัติศาสตร์]] พบจารึกใหม่'),
        [{ date: 'ยุค [ก่อนประวัติศาสตร์]', text: 'พบจารึกใหม่' }],
    );
    assert.deepEqual(
        parseSeedLines('[ปี 1] พบ [ดาบโบราณ] ในถ้ำ'),
        [{ date: 'ปี 1', text: 'พบ [ดาบโบราณ] ในถ้ำ' }],
    );

    const prev = [
        { id: 's_nested', date: 'ยุค [ก่อนประวัติศาสตร์]', text: 'พบจารึกเก่า', pinned: true },
        { id: 's_unbal', date: 'ปี 1] บทนำ', text: 'เริ่มเรื่อง', pinned: true },
    ];
    let created = 0;
    const editedRaw = prev.map(formatSeedLine).join('\n')
        .replace('พบจารึกเก่า', 'พบจารึกใหม่')
        .replace('เริ่มเรื่อง', 'เริ่มเรื่องบทใหม่');
    const edited = applySeedLines(
        prev,
        editedRaw,
        { replace: true, makeId: () => `new_${++created}` },
    );
    assert.equal(edited.length, 2);
    assert.deepEqual(edited[0], { id: 'new_1', date: 'ยุค [ก่อนประวัติศาสตร์]', text: 'พบจารึกใหม่', pinned: false });
    assert.deepEqual(edited[1], { id: 'new_2', date: 'ปี 1] บทนำ', text: 'เริ่มเรื่องบทใหม่', pinned: false });
});

test('swapTimelineOrder keeps newly added hidden entry in natural slot when swapping around it', () => {
    const mems = [
        { id: 'A', start: 0, end: 19, time: { elapsed: '+1d', date: 'วัน 1', entry: 'A' } },
        { id: 'B', start: 20, end: 39, time: { elapsed: '+1d', date: 'วัน 2', entry: 'B' } },
        { id: 'C', start: 40, end: 59, time: { elapsed: '+1d', date: 'วัน 3', entry: 'C' } },
        { id: 'D', start: 60, end: 79, time: { elapsed: '+1d', date: 'วัน 4', entry: 'D' } },
    ];
    // Order saved when only A, B existed; later C and D were added and C was hidden
    const allIds = foldTimeline(mems).chronologicalEntries.map(e => e.id);
    assert.deepEqual(allIds, ['A', 'B', 'C', 'D']);
    const nextOrder = swapTimelineOrder(['A', 'B'], allIds, 'D', 'B');
    assert.deepEqual(nextOrder, ['A', 'D', 'C', 'B']);
    const unhidden = foldTimeline(mems, { customOrderEnabled: true, order: nextOrder });
    assert.deepEqual(unhidden.entries.map(e => e.id), ['A', 'D', 'C', 'B']);
});

test('buildTimelinePrompt switches header to custom user order in both budgeted and sendAll modes when Tier B is active', () => {
    const mems = [
        { id: 'm1', start: 0, end: 19, time: { elapsed: '+1d', date: 'วัน 1', entry: 'เหตุการณ์แรก' } },
        { id: 'm2', start: 20, end: 39, time: { elapsed: '+1d', date: 'วัน 2', entry: 'เหตุการณ์สอง' } },
        { id: 'm3', start: 40, end: 59, time: { elapsed: '+1d', date: 'วัน 3', entry: 'เหตุการณ์สาม' } },
    ];
    const customHead = "[Timeline (custom user order; follow each entry's [Y# D#] and date tags for actual chronology)]";
    const chronoHead = '[Timeline (chronological; newer entries reflect later events)]';

    const custom = foldTimeline(mems, { customOrderEnabled: true, order: ['m3', 'm2', 'm1'] });
    const cBudget = buildTimelinePrompt(custom, { tokenBudget: 500, sendAll: false });
    const cAll = buildTimelinePrompt(custom, { sendAll: true });
    assert.ok(cBudget.text.includes(customHead));
    assert.ok(!cBudget.text.includes('chronological; newer entries reflect later events'));
    assert.ok(cAll.text.includes(customHead));
    assert.ok(!cAll.text.includes('chronological; newer entries reflect later events'));

    const normal = foldTimeline(mems, { customOrderEnabled: false, order: ['m3', 'm2', 'm1'] });
    const nBudget = buildTimelinePrompt(normal, { tokenBudget: 500, sendAll: false });
    const nAll = buildTimelinePrompt(normal, { sendAll: true });
    assert.ok(nBudget.text.includes(chronoHead));
    assert.ok(nAll.text.includes(chronoHead));
});

test('formatSeedLine and parseSeedLines disambiguate undated bracket/pipe text from dated seed entries', () => {
    const prev = [
        { id: 's1', date: '', text: '[Day 1] Gate opens', pinned: false },
        { id: 's2', date: 'Day 1', text: 'Gate opens', pinned: true },
    ];
    assert.equal(formatSeedLine(prev[0]), '[] [Day 1] Gate opens');
    assert.equal(formatSeedLine(prev[1]), '[Day 1] Gate opens');
    assert.equal(formatSeedLine({ date: '', text: 'เหตุการณ์ทั่วไป' }), 'เหตุการณ์ทั่วไป');

    // Deleting line 1 must keep s2 (with its ID and pin), not match s1
    let created = 0;
    const keepDated = applySeedLines(prev, formatSeedLine(prev[1]), { replace: true, makeId: () => `new_${++created}` });
    assert.equal(created, 0);
    assert.deepEqual(keepDated, [prev[1]]);

    // Deleting line 2 must keep s1 (with its ID and unpinned state)
    const keepUndated = applySeedLines(prev, formatSeedLine(prev[0]), { replace: true, makeId: () => `new_${++created}` });
    assert.equal(created, 0);
    assert.deepEqual(keepUndated, [prev[0]]);

    // Editing undated []-prefixed line keeps date empty and preserves bracketed text
    assert.deepEqual(parseSeedLines('[] [Day 1] Gate closes'), [{ date: '', text: '[Day 1] Gate closes' }]);
    assert.deepEqual(parseSeedLines('[] 1. First rule'), [{ date: '', text: '1. First rule' }]);
    assert.deepEqual(parseSeedLines('- [] [Day 1] Gate closes'), [{ date: '', text: '[Day 1] Gate closes' }]);

    // Pipe collision disambiguation
    const piped = [
        { id: 'p1', date: '', text: 'Day 1 | Gate opens', pinned: false },
        { id: 'p2', date: 'Day 1', text: 'Gate opens', pinned: true },
    ];
    assert.equal(formatSeedLine(piped[0]), '[] Day 1 | Gate opens');
    assert.deepEqual(applySeedLines(piped, formatSeedLine(piped[1]), { replace: true, makeId: () => `new_${++created}` }), [piped[1]]);
    assert.deepEqual(applySeedLines(piped, formatSeedLine(piped[0]), { replace: true, makeId: () => `new_${++created}` }), [piped[0]]);
    assert.equal(created, 0);
});

test('formatSeedLine and parseSeedLines escape brackets and backslashes for lossless cross-chat round-trips', () => {
    const closeBracket = { date: 'Day 1] Prologue', text: 'Gate opens' };
    assert.equal(formatSeedLine(closeBracket), '[Day 1\\] Prologue] Gate opens');
    assert.deepEqual(parseSeedLines(formatSeedLine(closeBracket)), [closeBracket]);

    const cases = [
        { date: 'Day 1 [Prologue', text: 'Gate opens' },
        { date: 'Path\\A\\]', text: 'Move' },
        { date: 'End\\', text: 'Done' },
    ];
    for (const c of cases) {
        assert.deepEqual(parseSeedLines(formatSeedLine(c)), [c]);
    }

    // Collision resistance between `a] b` / `c` and `a` / `b] c`
    const pair = [
        { id: 'c1', date: 'a] b', text: 'c', pinned: false },
        { id: 'c2', date: 'a', text: 'b] c', pinned: true },
    ];
    assert.equal(formatSeedLine(pair[0]), '[a\\] b] c');
    assert.equal(formatSeedLine(pair[1]), '[a] b] c');
    let created = 0;
    assert.deepEqual(applySeedLines(pair, formatSeedLine(pair[1]), { replace: true, makeId: () => `new_${++created}` }), [pair[1]]);
    assert.deepEqual(applySeedLines(pair, formatSeedLine(pair[0]), { replace: true, makeId: () => `new_${++created}` }), [pair[0]]);
    assert.equal(created, 0);

    // Normal dates stay clean without backslashes
    assert.equal(formatSeedLine({ date: 'Day 1', text: 'Start' }), '[Day 1] Start');
    assert.equal(formatSeedLine({ date: 'ปี 1 ฤดูใบไม้ผลิ', text: 'ออกเดินทาง' }), '[ปี 1 ฤดูใบไม้ผลิ] ออกเดินทาง');
});

test('applySeedLines does not let another entry date with ] hijack edited seed text', () => {
    const prev = [
        { id: 's1', date: 'Day 1] Prologue', text: 'Intro', pinned: true },
        { id: 's2', date: 'Day 1', text: 'Prologue] Watch begins', pinned: true },
    ];
    const loaded = prev.map(formatSeedLine).join('\n');
    let created = 0;

    // Edit only `begins` -> `ends` on s2
    const editSecond = applySeedLines(
        prev,
        loaded.replace('Watch begins', 'Watch ends'),
        { replace: true, makeId: () => `new_${++created}` },
    );
    assert.equal(editSecond.length, 2);
    assert.deepEqual(editSecond[0], { id: 's1', date: 'Day 1] Prologue', text: 'Intro', pinned: true });
    assert.deepEqual(editSecond[1], { id: 'new_1', date: 'Day 1', text: 'Prologue] Watch ends', pinned: false });

    // Edit only `Intro` -> `Intro 2` on s1
    const editFirst = applySeedLines(
        prev,
        loaded.replace('Intro', 'Intro 2'),
        { replace: true, makeId: () => `new_${++created}` },
    );
    assert.equal(editFirst.length, 2);
    assert.deepEqual(editFirst[0], { id: 'new_2', date: 'Day 1] Prologue', text: 'Intro 2', pinned: false });
    assert.deepEqual(editFirst[1], { id: 's2', date: 'Day 1', text: 'Prologue] Watch begins', pinned: true });
});




