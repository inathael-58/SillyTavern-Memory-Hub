// Run: node --test tests/*.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { ageTag, agoText, applyLore, carriedVariables, arcBounds, castCardText, castHasText, castKey, castLoreEntry, castStatus, castSuggestions, cleanText, editDistance, parseCastBatch, clampCut, estimateArcs, foldCast, hashText, isComplete, loreIndex, matchCast, placeMatch, safeSlice, sceneCast, shouldSkipReconcile, stripLoneSurrogates, normalizeArcs, parseArc, parseCastLine, parseSummary, planArcStep, rankMemories, takeCast, tokenize } from '../lib.js';
import { buildCastBackfillPrompt, buildOverviewRule, buildPrompt, BUILTIN_MODULES, modulesFromTags } from '../modules.js';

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



