/*
 * Memory Hub — summary prompt modules (pure, unit-testable in Node).
 *
 * The summarizer prompt is a small base plus the modules picked for the bot.
 * Each module adds what to remember ("keep"), what to leave out ("skip"),
 * what makes a good key, and optionally one heading in the story-so-far. A
 * bot's modules come from, in order: its explicit choice in Memory Hub, its
 * SillyTavern tags matching a module's tags, then the default.
 */

/**
 * @typedef {Object} PromptModule
 * @property {string} id
 * @property {string} name        Thai label for the UI
 * @property {string} [desc]      Thai one-liner for the UI: what it remembers
 * @property {string} [fit]       Thai: which kinds of bots it suits
 * @property {string[]} [tags]    SillyTavern tag names that switch the module on (case-insensitive)
 * @property {string[]} [keep]    bullet lines: what to remember
 * @property {string[]} [skip]    what to leave out
 * @property {string} [keys]      extra kinds of key words
 * @property {string} [overview]  one heading line for the story-so-far ("Heading: what goes there")
 * @property {number} [words]     extra words per memory
 * @property {number} [overviewWords] extra words for the story-so-far
 * @property {boolean} [custom]
 */

/** @type {PromptModule[]} */
export const BUILTIN_MODULES = Object.freeze([
    {
        id: 'relationship',
        name: 'ความสัมพันธ์ / โรแมนซ์',
        desc: 'ความรู้สึก ความไว้ใจ จุดเปลี่ยนของความสัมพันธ์ สิ่งที่รู้เกี่ยวกับกัน',
        fit: 'โรแมนซ์ จีบกัน คู่รัก เพื่อนสนิท ครอบครัว — บอทที่หัวใจของเรื่องคือความสัมพันธ์ระหว่างเรากับบอท',
        tags: ['romance', 'relationship', 'love', 'โรแมนซ์', 'ความรัก', 'รัก', 'จีบ', 'dating', 'bl', 'gl', 'yaoi', 'yuri', 'otome'],
        keep: [
            'how the relationship changed: feelings, trust, attraction, jealousy, conflicts, apologies, milestones (first date, confession, first kiss…), boundaries',
            'what {{char}} learned about {{user}} (likes, dislikes, habits, past, wounds) and the other way round',
            'nicknames, inside jokes, gifts, songs, places that became meaningful to them',
        ],
        keys: 'meaningful places, gifts, nicknames, milestones',
        overview: 'Relationship: where things stand between the characters and {{user}} right now, and what they have been through',
        words: 20,
        overviewWords: 60,
    },
    {
        id: 'ensemble',
        name: 'หลายตัวละคร',
        desc: 'จำแยกทีละตัว ใครรู้สึกยังไงกับใคร ใครอยู่ที่ไหน',
        fit: 'แชทกลุ่ม การ์ดผู้เล่าเรื่อง ฮาเร็ม หรือเรื่องที่มีตัวละครสำคัญ 3 ตัวขึ้นไป',
        tags: ['multiple characters', 'multi', 'ensemble', 'group', 'หลายตัวละคร', 'หลายคาร์', 'multichar', 'harem', 'ฮาเร็ม', 'narrator', 'ผู้เล่าเรื่อง'],
        keep: [
            'for EACH character who appears: what they did, what they now feel or want, how they changed',
            'relationships between characters, not only with {{user}}: alliances, rivalries, crushes, grudges, debts',
            'where each character is and what they are doing when they leave the scene',
        ],
        keys: 'secondary characters',
        overview: 'Characters: one line each (role, current state and mood, how they feel about {{user}} and the others)',
        words: 60,
        overviewWords: 150,
    },
    {
        id: 'story',
        name: 'เนื้อเรื่อง / ดราม่า',
        desc: 'จุดหักมุม แรงจูงใจ ปมที่ยังค้าง การปูเรื่อง',
        fit: 'แฟนตาซี ผจญภัย ดราม่า — เรื่องที่มีพล็อตหลัก มีจุดหักมุม และมีปมให้ตามต่อ',
        tags: ['story', 'plot', 'drama', 'angst', 'เนื้อเรื่อง', 'ดราม่า', 'พล็อต', 'fantasy', 'แฟนตาซี', 'adventure', 'ผจญภัย'],
        keep: [
            'turning points and their consequences; choices that cannot be undone',
            'motives and goals of the important characters, and when they change',
            'foreshadowing, prophecies, warnings and plot threads that are still open',
        ],
        overview: 'Plot: the main conflict, where it stands, and the threads still open',
        words: 20,
        overviewWords: 60,
    },
    {
        id: 'mystery',
        name: 'ปริศนา / ความลับ',
        desc: 'เบาะแส ผู้ต้องสงสัย ใครรู้อะไร ใครโกหก',
        fit: 'สืบสวน ศาล สายลับ ระทึกขวัญ หรือเรื่องที่มีความลับต้องปิด (เช่น สลับร่าง ปลอมตัว)',
        tags: ['mystery', 'detective', 'secret', 'thriller', 'ปริศนา', 'สืบสวน', 'ความลับ', 'ระทึกขวัญ', 'investigation'],
        keep: [
            'clues found, by whom, and what they seem to point to',
            'who knows what: secrets revealed, lies told, and things a character does NOT know yet',
            'suspects, alibis, contradictions and open questions the story itself raised (never invent suspects or theories)',
        ],
        keys: 'clues, suspects, evidence',
        overview: 'Secrets & clues: what has been revealed, who knows it, and the questions still unanswered',
        words: 30,
        overviewWords: 80,
    },
    {
        id: 'rpg',
        name: 'ระบบเกม / RPG',
        desc: 'เควส ไอเท็ม เงิน สเตตัส สกิล ปาร์ตี้',
        fit: 'เกม อิเซไก D&D ดันเจียน — มีเควส ไอเท็ม เงิน เลเวล หรือใช้เก็บรายการหลักฐานในเรื่องสืบสวนก็ได้',
        tags: ['rpg', 'game', 'dnd', 'd&d', 'dungeon', 'isekai', 'เกม', 'อิเซไก', 'ต่างโลก', 'trpg', 'litrpg', 'system'],
        keep: [
            'quests and goals: started, advanced, completed, failed, and their rewards',
            'items, money, stats, levels and abilities gained or lost (final values only)',
            'party members joining or leaving; locations reached or unlocked',
        ],
        skip: ['blow-by-blow combat (keep only the outcome)'],
        keys: 'quest names, items, abilities, monsters',
        overview: 'Quests & inventory: active quests, party, important items and numbers',
        words: 40,
        overviewWords: 100,
    },
    {
        id: 'world',
        name: 'โลก / การเมือง / ฝ่าย',
        desc: 'ฝ่ายต่าง ๆ การเมือง กฎของเวทมนตร์หรือเทคโนโลยี ประวัติศาสตร์',
        fit: 'โลกแฟนตาซีหรือไซไฟที่มีอาณาจักร ฝ่าย การเมือง ระบบเวทมนตร์ หรือประวัติศาสตร์ของโลก',
        tags: ['worldbuilding', 'world', 'politics', 'kingdom', 'faction', 'war', 'โลก', 'การเมือง', 'อาณาจักร', 'สงคราม', 'sci-fi', 'ไซไฟ', 'magic', 'เวทมนตร์'],
        keep: [
            'factions, rulers and organisations: who they are, what they want, how they stand towards {{user}}',
            'rules of the world that were revealed (magic, technology, laws, customs) and history or legends that matter',
            'places visited and what is special about them',
        ],
        keys: 'factions, places, titles, spells, technologies',
        overview: 'World: factions and established facts about the world that matter for what comes next',
        words: 30,
        overviewWords: 100,
    },
    {
        id: 'daily',
        name: 'ชีวิตประจำวัน',
        desc: 'กิจวัตร ตารางเวลา นัดหมาย ความชอบเล็ก ๆ น้อย ๆ',
        fit: 'ชีวิตประจำวัน โรงเรียน ออฟฟิศ รูมเมท — เรื่องที่ไม่มีพล็อตใหญ่ เน้นกิจวัตรกับนัดหมาย',
        tags: ['slice of life', 'slice-of-life', 'daily', 'sol', 'school', 'office', 'ชีวิตประจำวัน', 'โรงเรียน', 'ออฟฟิศ', 'ครอบครัว', 'family', 'roommate', 'รูมเมท'],
        keep: [
            'routines, schedules, appointments and plans for later',
            'small preferences and habits (food, clothes, hobbies) and recurring jokes',
        ],
        skip: ['ordinary chores unless something changed'],
        overview: 'Daily life: routines and upcoming plans or appointments',
        words: 10,
        overviewWords: 40,
    },
    {
        id: 'survival',
        name: 'เอาชีวิตรอด / สยองขวัญ',
        desc: 'บาดแผล ทรัพยากร ภัยคุกคาม ใครตาย ใครหาย',
        fit: 'สยองขวัญ ซอมบี้ วันสิ้นโลก เอาชีวิตรอด — ต้องนับเสบียง บาดแผล และใครยังรอดอยู่',
        tags: ['horror', 'survival', 'zombie', 'apocalypse', 'สยองขวัญ', 'เอาชีวิตรอด', 'ซอมบี้', 'วันสิ้นโลก', 'ผี'],
        keep: [
            'injuries, illness and physical or mental state of each character',
            'supplies and resources (food, water, weapons, ammo) and where the safe places are',
            'threats encountered, rules of the danger that were learned, who died, who is missing',
        ],
        keys: 'threats, safe places, supplies',
        overview: 'Situation: condition of each survivor, resources, current threat and shelter',
        words: 30,
        overviewWords: 80,
    },
    {
        id: 'time',
        name: 'เวลาในเรื่อง',
        desc: 'วัน เวลา ฤดู การข้ามเวลา เส้นตาย อายุ',
        fit: 'เรื่องที่วันเวลาสำคัญ เช่น มีเส้นตาย นับถอยหลัง ข้ามเวลา หรือย้อนเวลา',
        tags: ['timeline', 'time', 'เวลา', 'ไทม์ไลน์', 'time travel', 'ย้อนเวลา'],
        keep: ['in-story date and time, time skips, deadlines and countdowns, ages'],
        keys: 'dates, deadlines, events on the calendar',
        overview: 'Time: current in-story date/time and upcoming deadlines',
        words: 10,
        overviewWords: 20,
    },
    {
        id: 'stats',
        name: 'แผงสเตตัส / ค่าความชอบ',
        desc: 'บอทที่มีแผงสถานะ ค่าความชอบ ค่าความสัมพันธ์ในข้อความ',
        fit: 'บอทที่มีแผงสถานะหรือค่าความชอบท้ายข้อความ — จำเฉพาะค่าล่าสุด ไม่ต้องจำตัวแผง',
        tags: ['status', 'stat', 'status panel', 'affection', 'สเตตัส', 'ค่าความชอบ', 'แผงสถานะ', 'dating sim'],
        keep: ['numbers shown in status panels (affection, trust, HP, money…): only the final values at the end of these messages and what made them change a lot'],
        skip: ['the status panels themselves and their decoration'],
        overview: 'Status: latest important values from the status panel',
        words: 10,
        overviewWords: 30,
    },
    {
        id: 'mindgames',
        name: 'จิตวิทยา / อำนาจต่อรอง',
        desc: 'ไพ่เหนือกว่า จุดอ่อน พันธสัญญา หนี้บุญคุณ ความระแวง เส้นแบ่งที่ถูกล้ำ',
        fit: 'ดาร์กโรแมนซ์ enemies-to-lovers ชิงไหวชิงพริบ มาเฟีย วังหลัง — เรื่องที่ตัวละครต่อรอง กดดัน และเล่นเกมอำนาจกัน',
        tags: ['mindgames', 'mind games', 'psychological', 'power dynamics', 'dark romance', 'enemies to lovers', 'mafia', 'จิตวิทยา', 'อำนาจต่อรอง', 'ชิงไหวชิงพริบ', 'ดาร์กโรแมนซ์', 'มาเฟีย', 'วังหลัง'],
        keep: [
            'who holds leverage over whom: blackmail, secrets used as bargaining chips, favours, debts and contracts or oaths',
            'power shifts, mind games, manipulation, tests of loyalty, suspicion and trust gained or broken',
            'boundaries crossed or enforced, unspoken threats, and vulnerabilities a character exposed or hid',
        ],
        keys: 'debts, pacts, leverage, rivals, weak points',
        overview: 'Power & leverage: who holds the upper hand, active pacts or debts, suspicions and vulnerabilities',
        words: 30,
        overviewWords: 80,
    },
    {
        id: 'cultivation',
        name: 'บำเพ็ญเพียร / พลังวิเศษ',
        desc: 'ขั้นพลัง เคล็ดวิชา อาวุธวิเศษ สำนัก ศิษย์-อาจารย์ พิษหรือบาดแผลภายใน',
        fit: 'เซียน กำลังภายใน ยุทธภพ แฟนตาซีสายขั้นพลัง — บอทที่มีลำดับขั้นพลัง สำนัก เคล็ดวิชา และหนี้แค้น',
        tags: ['cultivation', 'xianxia', 'wuxia', 'martial arts', 'บำเพ็ญเพียร', 'เซียน', 'กำลังภายใน', 'ยุทธภพ', 'ฝึกตน', 'ขั้นพลัง'],
        keep: [
            'cultivation realms, breakthroughs, bottlenecks and power tiers of key characters (final state only)',
            'techniques, artefacts, elixirs, formations and spirit beasts gained, mastered, damaged or lost',
            'sect affiliations, master-disciple ties, blood feuds, karma or oaths, and internal injuries, curses or poisons',
        ],
        skip: ['blow-by-blow duels and technique flourishes (keep only the outcome and cost)'],
        keys: 'realms, techniques, artefacts, sects, poisons',
        overview: 'Cultivation & power: current realms, key techniques or artefacts, sect ties and lasting injuries or curses',
        words: 30,
        overviewWords: 90,
    },
]);

const BASE_KEEP = [
    'events, decisions and their consequences; promises and plans; unresolved threads',
    'who a character is when first revealed: role, origin, occupation, family ties (e.g. "X is Y\'s uncle")',
    'agreements, codes, signals and cover stories the characters set up between themselves',
    'injuries, important items, changes of place and time',
];

/** Merges built-ins with the user's own modules (a custom module may override a built-in id). */
export function allModules(custom = []) {
    const map = new Map(BUILTIN_MODULES.map(m => [m.id, m]));
    for (const m of custom ?? []) if (m?.id) map.set(m.id, { ...m, custom: true });
    return [...map.values()];
}

/** Module ids whose tags match any of the bot's SillyTavern tag names. */
export function modulesFromTags(tagNames, modules) {
    const names = new Set((tagNames ?? []).map(t => String(t).trim().toLowerCase()).filter(Boolean));
    if (!names.size) return [];
    return modules.filter(m => (m.tags ?? []).some(t => names.has(String(t).trim().toLowerCase()))).map(m => m.id);
}

const bullets = (lines, indent = '  • ') => lines.map(l => indent + l).join('\n');

/**
 * Builds the summarizer prompt for a set of modules.
 * The result still contains {{memory_words}}, {{overview_rule}}, {{overview_format}},
 * {{char}} and {{user}}, which are filled at call time.
 * @param {PromptModule[]} mods
 * @param {{group?: boolean}} opt
 */
/**
 * Rules for the cast registry's lines in a memory (see lib.js foldCast).
 * `self` = the bot is one character whose card already says who it is, so
 * it gets no line; a narrator or world card, or a group, lists everyone.
 */
export function castRule({ self = true, userAka = [] } = {}) {
    const user = userAka.length ? `{{user}} (the player's character, also called ${userAka.join(', ')})` : '{{user}}';
    return `- where: the place where NEW MESSAGES end.
- cast: one line per character who appears or changes in NEW MESSAGES, except ${user}${self ? ' and {{char}}' : ''}. Format: Name | field: value | field: value
  Fields: aka (other names or titles), role (who they are), look (appearance), voice (how they talk), place (where they are now), now (current state, mood, what they are doing), ties (how they stand with {{user}} and others), origin (canon = from the source work or setting, new = invented in this story), tier (major = matters to the plot or will likely return, minor = passer-by), gone (dead or left).
  Use the exact name from KNOWN CHARACTERS when the character is there, and write only fields that are new or changed since then. Leave out a character with nothing new.
  A character the story invented: give role, look and voice the first time.
  A character marked [lorebook], or named in LOREBOOK NAMES: never describe who they are; write only what this story changed.
  A character marked [lorebook updated]: write their line again with sync: yes, keeping only what this story changed that the new lorebook text does not already say.
  Someone known only by a description who now gets a name: write the name and put the description in was (e.g. Halden | was: the old man at the gate).`;
}

/**
 * The registry built from memories written before it existed: one call reads a
 * batch of numbered memories and answers a cast block for each.
 */
export function buildCastBackfillPrompt({ self = true, userAka = [] } = {}) {
    const rule = castRule({ self, userAka }).replaceAll('where NEW MESSAGES end', 'where that memory ends').replaceAll('NEW MESSAGES', 'that memory');
    return `You are the memory keeper of an ongoing story, and you keep a registry of its characters.
MEMORIES are summaries of the story so far, numbered, oldest first. For each memory, note the characters in it as of the end of that memory.

Rules:
- Write in the same language the memories are written in.
- Use only what the memories say. No guessing.
${rule}
- A character in several memories: give their full line the first time, then in later memories only what changed.

Answer in exactly this format and nothing else, one block per memory, in order:
<cast n="1">
where: <place, or none>
cast:
- Name | field: value | field: value
</cast>
<cast n="2">
...
</cast>`;
}

/**
 * Rules for Story Clock & append-only timeline lines in a memory (see lib.js foldTimeline).
 * Active only when the bot uses the built-in `time` module.
 */
export function timelineRule({ askEntry = true, every = 0 } = {}) {
    const lines = [
        '- elapsed: how much in-story time passed during NEW MESSAGES ONLY (never cumulative from story start). Use compact units like "0d", "+3h", "+2d", "+1w", "+3m", "+1y", or "1y 2m 5d". Write "0d" if the scene continues on the same day without skipping time.',
        '- date: current in-story date, season, or year at the end of NEW MESSAGES if mentioned or clear (e.g. "Year 2, Spring, Day 14"), otherwise "none".',
    ];
    if (askEntry) {
        if (every > 1) {
            lines.push('- timeline: ONE concise chronological milestone sentence summarizing what happened across TIMELINE WINDOW and NEW MESSAGES combined (for an append-only chronicle; never rewrite earlier events), or "none" if nothing notable happened.');
        } else {
            lines.push('- timeline: ONE concise chronological milestone sentence ONLY if a major event, turning point, journey, or time skip happened in NEW MESSAGES (append-only; never rewrite earlier events). Write "none" for ordinary dialogue or small scenes.');
        }
    }
    return lines.join('\n');
}

/**
 * Manual opt-in backfill prompt for Story Clock & timeline from existing arcs or memories.
 * Reads numbered arcs (`fromArcs: true`) or memories (`fromArcs: false`), 10 per call.
 */
export function buildTimelineBackfillPrompt({ fromArcs = false } = {}) {
    const unit = fromArcs ? 'arc' : 'memory';
    const units = fromArcs ? 'ARCS' : 'MEMORIES';
    const unitsLower = fromArcs ? 'arcs' : 'memories';
    return `You are the chronicler of an ongoing story, building its Story Clock and append-only timeline.
${units} below are summaries of the story so far, numbered, oldest first. For each ${unit}, note how much in-story time passed during that ${unit} only, the in-story date/season at its end, and one concise milestone sentence if a notable event happened.

Rules:
- Write date and timeline in the same language the ${unitsLower} are written in.
- Use only what the ${unitsLower} say. No guessing.
- elapsed: duration passed in THAT ${unit} ONLY (never cumulative from story start). Use compact units like "0d", "+3h", "+2d", "+2w", "+3m", "+1y", or "1y 2m 5d". Write "0d" if no time passed or it is unclear.
- date: in-story date, season, or year at the end of that ${unit} if mentioned or clear, otherwise "none".
- timeline: ONE concise chronological milestone sentence for that ${unit}, or "none" if nothing notable happened.

Answer in exactly this format and nothing else, one block per ${unit}, in order:
<time n="1">
elapsed: <duration passed in this part only, e.g. 0d, +2w, +3m>
date: <in-story date/season at end, or none>
timeline: <one concise milestone sentence, or none>
</time>
<time n="2">
...
</time>`;
}

export function buildPrompt(mods, { group = false, cast = null, timeline = null } = {}) {
    const keep = [...BASE_KEEP, ...mods.flatMap(m => m.keep ?? [])];
    const skip = ['flavour text', 'repeated description', ...mods.flatMap(m => m.skip ?? [])];
    if (!mods.some(m => m.id === 'stats')) skip.push('status panels');
    const keyKinds = ['places', 'objects', 'events', 'nicknames', ...mods.map(m => m.keys).filter(Boolean)];
    const who = group || mods.some(m => m.id === 'ensemble')
        ? 'an ongoing story with {{user}} and several characters'
        : 'an ongoing roleplay between {{user}} and {{char}}';
    const tlFormat = timeline ? `\nelapsed: <time passed in NEW MESSAGES only, e.g. 0d, +2d, +3m>\ndate: <in-story date/season at end, or none>${timeline.askEntry ? '\ntimeline: <one concise milestone sentence, or none>' : ''}` : '';

    return `You are the memory keeper of ${who}.
Read NEW MESSAGES and write one compact memory of them.

Rules:
- Write in the same language the story is written in.
- Keep what will matter later:
${bullets(keep)}
- Skip ${[...new Set(skip)].join(', ')}.
- Always write names in full instead of "he/she": memories are read out of order.
- Be concrete. No commentary, no guessing.
- summary: at most {{memory_bullets}} bullets, one short sentence each (about {{memory_words}} words in total). One bullet per story beat; merge small beats. Keep a detail only if it would still matter 50 messages later; leave out teasing and banter unless it changed something.
- keys: 3-8 names of concrete things someone would say when this memory becomes relevant again (${[...new Set(keyKinds.join(', ').split(/,\s*/))].join(', ')}). Not adjectives, jokes or body parts. Never use {{user}} or {{char}} alone as a key.
${cast ? `${castRule(cast)}
` : ''}${timeline ? `${timelineRule(timeline)}
` : ''}{{overview_rule}}
Answer in exactly this format and nothing else:
<memory>
title: <short title>
keys: <comma separated>
facts: <who-is-who and agreements first revealed in NEW MESSAGES: family ties, occupations, origins, titles, codes or signals agreed on — or "none">
summary:
- ...${cast ? `
where: <place>
cast:
- Name | field: value | …` : ''}${tlFormat}
</memory>{{overview_format}}`;
}

const CAST_OVERVIEW = 'Characters: the main characters only, at most 8, one line each (role, current state and mood, how they feel about {{user}} and the others); a separate character registry keeps everyone else';
const TIME_OVERVIEW = 'Time & deadlines: immediate time of day and upcoming deadlines or countdowns (elapsed duration and past timeline are tracked separately — do not count total days/years here)';

/**
 * The story-so-far instruction: free prose, or fixed headings when modules ask for them.
 * `anchor` = written again from the arcs instead of updated from the last version
 * (keeps the story-so-far from drifting over hundreds of rewrites).
 */
export function buildOverviewRule(mods, { anchor = false, cast = false, timeline = false } = {}) {
    // with the cast registry, the story-so-far keeps only the main characters; the registry has the rest
    // with Story Clock, the time heading keeps only immediate time-of-day and upcoming deadlines
    const heads = mods.map(m => (cast && m.id === 'ensemble' ? CAST_OVERVIEW : timeline && m.id === 'time' ? TIME_OVERVIEW : m.overview)).filter(Boolean);
    const source = anchor
        ? 'write the story so far again from the arcs (EARLIER ARCS, and the arc you just wrote if any) and every memory given (MEMORIES and LATER MEMORIES, also those after the cut). Use PREVIOUS OVERVIEW only for details these lack (who is who, disguises, secrets still hidden, the current moment)'
        : 'rewrite PREVIOUS OVERVIEW';
    if (!heads.length) {
        return anchor
            ? `- overview: ${source}. It is the story so far in at most {{overview_words}} words: who is who, where things stand, what happened that still matters, where they are now, open threads. Never drop who is who (identities, disguises, who is in which body) or a secret that is still hidden.`
            : '- overview: rewrite PREVIOUS OVERVIEW so it also covers the new memory. It is the story so far in at most {{overview_words}} words: who is who, where things stand, what happened that still matters, where they are now, open threads. Drop details that no longer matter, but never drop who is who (identities, disguises, who is in which body) or a secret that is still hidden.';
    }
    const who = mods.some(m => m.id === 'ensemble') ? [] : [`Who is who: one line per important character (role, origin, occupation, family ties, current body or disguise)${cast ? '; at most 8, the character registry keeps the rest' : ''}`];
    const all = [...who, ...heads, 'Now: where everyone is and what is happening at this moment', 'Open threads: promises, plans and unresolved matters'];
    const lead = anchor ? `${source}. Write it as the CURRENT STATE of the story,` : 'rewrite PREVIOUS OVERVIEW as the CURRENT STATE of the story,';
    return `- overview: ${lead} at most {{overview_words}} words in total, under these headings (skip a heading if there is nothing for it):
${all.map(h => `  ${h}`).join('\n')}
  Write the headings in the story's language. Drop what is resolved and no longer matters, but never drop who is who (identities, disguises, who is in which body) or a secret that is still hidden.`;
}

/**
 * The prompt that folds memories into one arc (ภาค). The model picks where the
 * arc ends ({{arc_min}}–{{arc_max}}) unless both are the same number.
 * Filled at call time: {{arc_min}} {{arc_max}} {{arc_words}} {{arc_bullets}}
 * {{overview_rule}} {{overview_format}} {{char}} {{user}}.
 * @param {PromptModule[]} mods
 * @param {{group?: boolean, fixed?: boolean}} opt
 */
export function buildArcPrompt(mods, { group = false, fixed = false } = {}) {
    const keep = mods.flatMap(m => m.keep ?? []).slice(0, 8);
    const keyKinds = ['places', 'objects', 'events', 'nicknames', ...mods.map(m => m.keys).filter(Boolean)];
    const who = group || mods.some(m => m.id === 'ensemble')
        ? 'an ongoing story with {{user}} and several characters'
        : 'an ongoing roleplay between {{user}} and {{char}}';
    const cutRule = fixed
        ? '- The arc is memories 1–{{arc_max}}. Write cut: {{arc_max}}.'
        : `- First choose where the arc ends. cut = the number of the last memory in the arc, from {{arc_min}} to {{arc_max}}.
  Cut where the story turns: a time skip, a move to a new main place, the main conflict resolved or a new goal begins, a big change in a relationship.
  Never cut in the middle of a scene that goes on in the next memory. If nothing turns, cut near the middle of the range.`;
    return `You are the memory keeper of ${who}.
MEMORIES below are consecutive memories of the story, numbered in story order. Fold the first of them into one ARC: a large part of the story, like a part of a novel.

Rules:
${cutRule}
- Then write the arc from memories 1 to cut only. Later memories are context, never part of the arc.
- Write in the same language the story is written in.
- Keep what still matters for the rest of the story: turning points and their consequences, who is who and how relationships stand, promises, secrets, important items and places, threads still open${keep.length ? `, and:
${keep.map(k => `  • ${k}`).join('\n')}` : '.'}
- If something changed inside the arc, keep only how it ended and say that it changed (e.g. "Anna and Ben went from rivals to lovers"). Never keep two facts that contradict each other.
- Always write names in full instead of "he/she".
- summary: about {{arc_bullets}} bullets, one short sentence each (about {{arc_words}} words in total; an arc of more memories gets the upper end), in story order.
- title: a short name for this part of the story.
- keys: 4-10 names of concrete things someone would say when this part of the story becomes relevant again (${[...new Set(keyKinds.join(', ').split(/,\s*/))].join(', ')}). Never {{user}} or {{char}} alone.
{{overview_rule}}
Answer in exactly this format and nothing else:
<arc>
cut: <number>
title: <short title>
keys: <comma separated>
summary:
- ...
</arc>{{overview_format}}`;
}

/** Extra room the chosen modules need on top of the base settings. */
export function extraWords(mods) {
    return {
        memory: mods.reduce((a, m) => a + (Number(m.words) || 0), 0),
        overview: mods.reduce((a, m) => a + (Number(m.overviewWords) || 0), 0),
    };
}
