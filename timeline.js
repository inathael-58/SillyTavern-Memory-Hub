import { arcUnits, DEFAULT_CALENDAR, foldTimeline, formatElapsed, parseSeedLines, safeSlice, splitDays } from './lib.js';
import { ctx, saveSettings, saveState, settings, state } from './memory-storage.js';

export const TL_BATCH = 10;
const TL_PAGE = 60;

const TL_FILTERS = [
    ['all', 'ทั้งหมด'],
    ['pinned', 'ปักหมุด'],
    ['sent', 'ส่งในเทิร์นล่าสุด'],
    ['custom', 'เพิ่มเอง / ตั้งต้น'],
];

export const timelinePendingMemories = st => arcUnits(st).filter(m => !m.blocked && m.time == null);
export const timelinePendingArcs = st => (st?.arcs ?? []).filter(a => {
    if (!String(a.text ?? '').trim() || !a.members?.length) return false;
    return !a.members.some(id => st.memories.find(m => m.id === id)?.time != null);
});

export function timelineWindowText(priorUnits, count) {
    const slice = priorUnits.slice(-Math.max(1, count));
    if (!slice.length) return '';
    return slice.map(m => {
        const bullets = String(m.text ?? '').trim().split('\n').slice(0, 2).join(' ');
        return `• ${m.title ? `${m.title}: ` : ''}${bullets}`;
    }).join('\n');
}

export function createTimeline({
    activeModules, resolveModules, setBotModules,
    runTimelineBackfill, refreshUi, getSentIds,
    clampInt, copyOf, esc, toast, uid,
}) {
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

        const sentIds = new Set(getSentIds() ?? []);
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

    return {
        hasTimeModule, timelineOn, timelineInPrompt, timelineCalendar, effectiveTimelineEdits,
        timelineState, timelineAskEntry, mergeTimelineEdits, timelineClockLine, openTimeline,
    };
}
