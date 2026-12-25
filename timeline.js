import { applySeedLines, arcUnits, buildTimelinePrompt, DEFAULT_CALENDAR, effectiveTimelineSendAll, foldTimeline, formatElapsed, formatSeedLine, safeSlice, splitDays, swapTimelineOrder } from './lib.js';
import { ctx, saveSettings, saveState, settings, state } from './memory-storage.js';

export const TL_BATCH = 10;
const TL_PAGE = 60;

const TL_FILTERS = [
    ['all', 'ทั้งหมด'],
    ['pinned', 'ปักหมุด'],
    ['sent', 'ส่งในเทิร์นล่าสุด'],
    ['custom', 'เพิ่มเอง / ตั้งต้น'],
];

const seedEntryId = (se, idx) => se?.id || `seed_${idx + 1}`;
const findSeedIdx = (te, id) => (te.seed?.entries ?? []).findIndex((x, idx) => seedEntryId(x, idx) === id);
const manualGroupKey = u => (u?.beforeStart ? '__before__' : u?.afterMemId ? `after:${u.afterMemId}` : '__tail__');

async function copyText(text) {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch { /* fall back for iOS Safari / non-HTTPS */ }
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        ta.style.top = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    } catch {
        return false;
    }
}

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
    runTimelineBackfill, refreshUi, getSentIds, countTokens,
    clampInt, copyOf, esc, toast, uid,
}) {
    const countTok = text => (typeof countTokens === 'function' ? countTokens(text) : Promise.resolve(Math.ceil(String(text ?? '').length / 3)));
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
        const orderIdMap = new Map(idMap instanceof Map ? idMap : []);
        if (!te.calendar && from.calendar) te.calendar = copyOf(from.calendar);
        if (typeof te.sendAll !== 'boolean' && typeof from.sendAll === 'boolean') te.sendAll = from.sendAll;
        if (typeof te.customOrderEnabled !== 'boolean' && typeof from.customOrderEnabled === 'boolean') {
            te.customOrderEnabled = from.customOrderEnabled;
        }
        const hasSeed = !!(te.seed && ((te.seed.years || te.seed.months || te.seed.days) || te.seed.startDate || te.seed.currentDate || te.seed.entries?.length));
        if (!hasSeed && from.seed) {
            te.seed = copyOf(from.seed);
            (te.seed.entries ?? []).forEach((se, idx) => {
                if (!se) return;
                const sid = seedEntryId(se, idx);
                orderIdMap.set(sid, sid);
            });
        }
        if (from.anchors && typeof from.anchors === 'object') {
            te.anchors ??= {};
            for (const [oldId, val] of Object.entries(from.anchors)) {
                const nid = orderIdMap.get(oldId);
                if (nid && !(nid in te.anchors)) te.anchors[nid] = copyOf(val);
            }
        }
        if (from.overrides && typeof from.overrides === 'object') {
            te.overrides ??= {};
            for (const [oldId, val] of Object.entries(from.overrides)) {
                const nid = orderIdMap.get(oldId);
                if (nid && !(nid in te.overrides)) te.overrides[nid] = copyOf(val);
            }
        }
        if (Array.isArray(from.manual) && from.manual.length) {
            te.manual ??= [];
            const seen = new Map(te.manual.map(u => [`${u.date ?? ''}|${u.text ?? ''}`, u.id]));
            for (const u of from.manual) {
                if (!u?.text) continue;
                const key = `${u.date ?? ''}|${u.text}`;
                if (seen.has(key)) {
                    if (u.id) orderIdMap.set(u.id, seen.get(key));
                    continue;
                }
                const mappedAfter = u.afterMemId ? (orderIdMap.get(u.afterMemId) ?? null) : null;
                if (u.afterMemId && !mappedAfter) continue;
                const newId = uid();
                te.manual.push({ ...copyOf(u), id: newId, afterMemId: mappedAfter });
                seen.set(key, newId);
                if (u.id) orderIdMap.set(u.id, newId);
            }
        }
        const hasOrder = Array.isArray(te.order) && te.order.length > 0;
        if (!hasOrder && Array.isArray(from.order) && from.order.length) {
            const seenIds = new Set();
            const remapped = [];
            for (const oldId of from.order) {
                const mapped = orderIdMap.get(oldId);
                if (!mapped || seenIds.has(mapped)) continue;
                seenIds.add(mapped);
                remapped.push(mapped);
            }
            if (remapped.length) te.order = remapped;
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
      <div class="mh_tl_sendall_warn"></div>
      <div class="mh_tl_order_banner"></div>
      <div class="mh_btns mh_tl_toolbar">
        <div class="menu_button mh_tl_seed_btn"><i class="fa-solid fa-file-import"></i> ตั้งจุดตั้งต้น / วางของเดิม</div>
        <div class="menu_button mh_tl_add_btn"><i class="fa-solid fa-plus"></i> เพิ่มเหตุการณ์</div>
        <div class="menu_button mh_tl_bulk_btn"><i class="fa-solid fa-list-check"></i> เลือกหลายรายการ</div>
        <div class="menu_button mh_tl_order_btn"><i class="fa-solid fa-arrows-up-down"></i> ปลดล็อกเรียงลำดับอิสระ (ขั้นสูง)</div>
        <div class="menu_button mh_tl_backfill_btn mh_hidden"><i class="fa-solid fa-layer-group"></i> <span>สร้างจากความจำ/ภาคเดิม (ใช้ API)</span></div>
      </div>
      <div class="mh_tl_panel"></div>
      <div class="mh_list_head mh_tl_controls">
        <input class="text_pole mh_search" placeholder="ค้นหาเหตุการณ์หรือวันที่…">
        <select class="text_pole mh_tl_filter">${TL_FILTERS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select>
      </div>
      <div class="mh_tl_hidden_bar"></div>
      <div class="mh_tl_bulkbar"></div>
      <div class="mh_list"></div>`;

        const sentIds = new Set(getSentIds() ?? []);
        let filterText = '';
        let filterKind = 'all';
        let shown = TL_PAGE;
        let panelMode = ''; // '' | 'seed' | 'add' | 'bulk-edit'
        let editingId = null;
        let anchoringId = null;
        let bulkMode = false;
        const selectedIds = new Set();
        const bulkDrafts = new Map(); // id -> { date?: string, text?: string, delta?: string }
        const collapsedYears = new Set();
        let initializedYears = false;
        let renderSeq = 0;
        let cachedFullKey = '';
        let cachedFullTokens = null;
        let closed = false;

        const noticeEl = root.querySelector('.mh_tl_notice');
        const clockEl = root.querySelector('.mh_tl_clock');
        const sendAllWarnEl = root.querySelector('.mh_tl_sendall_warn');
        const orderBannerEl = root.querySelector('.mh_tl_order_banner');
        const panelEl = root.querySelector('.mh_tl_panel');
        const hiddenBarEl = root.querySelector('.mh_tl_hidden_bar');
        const bulkBarEl = root.querySelector('.mh_tl_bulkbar');
        const listEl = root.querySelector('.mh_list');
        const bulkBtn = root.querySelector('.mh_tl_bulk_btn');
        const orderBtn = root.querySelector('.mh_tl_order_btn');
        const bfBtn = root.querySelector('.mh_tl_backfill_btn');

        const captureRowDraft = row => {
            const id = row?.dataset?.id;
            if (!id) return;
            const next = {};
            const dateEl = row.querySelector('.mh_tl_bedit_date');
            if (dateEl && dateEl.value !== (dateEl.dataset.origDate ?? '')) next.date = dateEl.value;
            const textEl = row.querySelector('.mh_tl_bedit_text');
            if (textEl && textEl.value !== (textEl.dataset.origText ?? '')) next.text = textEl.value;
            const deltaEl = row.querySelector('.mh_tl_bedit_delta');
            if (deltaEl && deltaEl.value !== (deltaEl.dataset.origDelta ?? '')) next.delta = deltaEl.value;
            if (Object.keys(next).length) bulkDrafts.set(id, next);
            else bulkDrafts.delete(id);
        };

        const captureBulkDrafts = () => {
            if (panelMode !== 'bulk-edit') return;
            for (const row of panelEl.querySelectorAll('.mh_tl_bedit_row')) captureRowDraft(row);
        };

        const ensureSeedIds = te => {
            if (!Array.isArray(te.seed?.entries)) return;
            te.seed.entries.forEach((se, idx) => {
                if (se && !se.id) se.id = seedEntryId(se, idx);
            });
        };

        const allOrderIds = st => {
            const edits = effectiveTimelineEdits(st);
            const ovs = edits.overrides;
            const hasHidden = ovs && Object.values(ovs).some(v => v?.hidden);
            if (!hasHidden) return timelineState(st).chronologicalEntries.map(x => x.id);
            const unhidden = {};
            for (const [k, v] of Object.entries(ovs)) {
                if (!v?.hidden) { unhidden[k] = v; continue; }
                const { hidden: _drop, ...rest } = v;
                unhidden[k] = rest;
            }
            return foldTimeline(arcUnits(st), { ...edits, overrides: unhidden, customOrderEnabled: false }).entries.map(x => x.id);
        };

        const renderPlacementOptions = (st, { afterMemId = null, beforeStart = false } = {}) => {
            const units = arcUnits(st);
            const recent = units.slice().reverse().slice(0, 60);
            const opts = [
                `<option value=""${!beforeStart && !afterMemId ? ' selected' : ''}>ท้ายไทม์ไลน์ (ล่าสุด)</option>`,
                `<option value="__before__"${beforeStart ? ' selected' : ''}>ก่อนเริ่มความจำแรก</option>`,
            ];
            let hasCurrent = !afterMemId;
            for (const m of recent) {
                const label = safeSlice(m.title || (m.end >= 0 ? `#${m.start}–#${m.end}` : 'ความจำ'), 26);
                const sel = !beforeStart && afterMemId === m.id ? ' selected' : '';
                if (sel) hasCurrent = true;
                opts.push(`<option value="${esc(m.id)}"${sel}>หลัง: ${esc(label)}</option>`);
            }
            if (!hasCurrent && afterMemId) {
                const m = units.find(x => x.id === afterMemId);
                const label = m ? safeSlice(m.title || (m.end >= 0 ? `#${m.start}–#${m.end}` : 'ความจำ'), 26) : afterMemId;
                opts.push(`<option value="${esc(afterMemId)}" selected>หลัง: ${esc(label)}</option>`);
            }
            return opts.join('');
        };

        const confirmEnableSendAll = async st => {
            const folded = timelineState(st);
            const full = buildTimelinePrompt(folded, { sendAll: true });
            const estTok = full.text ? await countTok(full.text) : 0;
            cachedFullKey = full.text;
            cachedFullTokens = estTok;
            const box = document.createElement('div');
            box.className = 'mh_carry';
            box.innerHTML = `
          <h3><i class="fa-solid fa-triangle-exclamation"></i> เปิดส่งไทม์ไลน์ทั้งหมดเฉพาะแชทนี้?</h3>
          <p>ระบบจะส่งครบทุกเหตุการณ์ <b>${folded.entries.length}</b> รายการ (~<b>${estTok.toLocaleString()}</b> โทเคน/เทิร์น) ในทุกเทิร์นโดยไม่สนใจงบโทเคนไทม์ไลน์</p>
          <small>ยิ่งแชทยาวขึ้น ค่าใช้จ่าย API และการใช้ context จะเพิ่มขึ้นเรื่อย ๆ และอาจเบียดพื้นที่ข้อความหรือความจำส่วนอื่น</small>`;
            return !!(await ctx().callGenericPopup(box, POPUP_TYPE.CONFIRM, '', { okButton: 'เปิดส่งทั้งหมด', cancelButton: 'ยกเลิก' }));
        };

        const renderSeedForm = st => {
            const te = st.timelineEdits ?? {};
            const seed = te.seed ?? {};
            const cal = timelineCalendar(st);
            const seedCount = Array.isArray(seed.entries) ? seed.entries.length : 0;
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
          <div class="mh_btns">
            <div class="menu_button mh_tl_seed_load"><i class="fa-solid fa-download"></i> โหลดรายการตั้งต้นเดิมลงช่องนี้ (${seedCount})</div>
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

        const renderAddForm = st => `<div class="mh_card mh_tl_form">
          <h4><i class="fa-solid fa-plus"></i> เพิ่มเหตุการณ์ในไทม์ไลน์</h4>
          <div class="mh_tl_grid2">
            <label><span>วันที่/ช่วงเวลาในเรื่อง (ไม่บังคับ)</span><input type="text" class="text_pole mh_tl_adate" placeholder="เช่น ปี 2 ฤดูใบไม้ร่วง"></label>
            <label><span>ตำแหน่ง</span><select class="text_pole mh_tl_aafter">${renderPlacementOptions(st)}</select></label>
          </div>
          <label><span>รายละเอียดเหตุการณ์ (1 ประโยคกระชับ)</span><input type="text" class="text_pole mh_tl_atext" placeholder="เช่น ทำสัญญาพันธมิตรกับตระกูลหลิน"></label>
          <label class="checkbox_label"><input type="checkbox" class="mh_tl_apin"> ปักหมุด (ส่งทุกเทิร์น)</label>
          <div class="mh_btns">
            <div class="menu_button mh_tl_add_save"><i class="fa-solid fa-check"></i> เพิ่ม</div>
            <div class="menu_button mh_tl_panel_cancel"><i class="fa-solid fa-xmark"></i> ยกเลิก</div>
          </div>
        </div>`;

        const renderBulkEditForm = folded => {
            const rows = folded.entries.filter(e => selectedIds.has(e.id));
            if (!rows.length) {
                return `<div class="mh_card mh_tl_form">
              <div class="mh_tp_dim">ยังไม่ได้เลือกรายการสำหรับแก้ไข</div>
              <div class="mh_btns"><div class="menu_button mh_tl_panel_cancel"><i class="fa-solid fa-xmark"></i> ยกเลิก</div></div>
            </div>`;
            }
            const items = rows.map(e => {
                const draft = bulkDrafts.get(e.id);
                const baseDate = e.date ?? '';
                const baseDelta = String(Number(e.deltaDays) || 0);
                const baseText = e.text;
                const srcTag = e.kind === 'seed' ? 'ตั้งต้น' : e.kind === 'manual' ? 'เพิ่มเอง' : (e.end >= 0 ? `#${e.start}–#${e.end}` : 'จากแชทก่อน');
                const tag = e.kind === 'seed' && e.atDays == null ? 'ก่อนเริ่มบันทึก' : `ปี ${e.yearNum} · วันที่ ${e.dayNum}`;
                return `<div class="mh_tl_bedit_row" data-id="${esc(e.id)}" data-kind="${esc(e.kind)}">
                  <div class="mh_tl_bedit_head"><span class="mh_tl_badge">${esc(tag)}</span> <span class="mh_tl_src">${esc(srcTag)}</span></div>
                  <div class="mh_tl_grid2">
                    <label><span>วันที่ในเรื่อง</span><input type="text" class="text_pole mh_tl_bedit_date" data-orig-date="${esc(baseDate)}" value="${esc(draft && 'date' in draft ? draft.date : baseDate)}"></label>
                    ${e.kind === 'auto' ? `<label><span>เวลาผ่านไป (วัน)</span><input type="number" step="0.25" min="0" class="text_pole mh_tl_bedit_delta" data-orig-delta="${esc(baseDelta)}" value="${esc(draft && 'delta' in draft ? draft.delta : baseDelta)}"></label>` : '<div></div>'}
                  </div>
                  <label><span>เหตุการณ์</span><input type="text" class="text_pole mh_tl_bedit_text" data-orig-text="${esc(baseText)}" value="${esc(draft && 'text' in draft ? draft.text : baseText)}"></label>
                </div>`;
            }).join('');
            return `<div class="mh_card mh_tl_form">
              <h4><i class="fa-solid fa-pen-to-square"></i> แก้ไขหลายรายการ (${rows.length})</h4>
              <div class="mh_tl_bedit_list">${items}</div>
              <div class="mh_btns">
                <div class="menu_button mh_tl_bedit_save"><i class="fa-solid fa-check"></i> บันทึกทั้งหมด</div>
                <div class="menu_button mh_tl_panel_cancel"><i class="fa-solid fa-xmark"></i> ยกเลิก</div>
              </div>
            </div>`;
        };

        const entryCardHtml = (e, folded, { st, customOrderActive, canUp, canDown }) => {
            const isSent = sentIds.has(e.id);
            const isSel = bulkMode && selectedIds.has(e.id);
            const tag = e.kind === 'seed' && e.atDays == null ? 'ก่อนเริ่มบันทึก' : `ปี ${e.yearNum} · วันที่ ${e.dayNum}`;
            const srcTag = e.kind === 'seed' ? 'ตั้งต้น'
                : e.kind === 'manual' ? 'เพิ่มเอง'
                    : (e.end >= 0 ? `#${e.start}–#${e.end}` : 'จากแชทก่อน');
            const badges = [
                bulkMode ? `<label class="mh_tl_chk_wrap" title="เลือกรายการนี้"><input type="checkbox" class="mh_tl_sel" data-id="${esc(e.id)}"${isSel ? ' checked' : ''}></label>` : '',
                `<span class="mh_tl_badge">${esc(tag)}</span>`,
                e.date ? `<span class="mh_tl_date">${esc(e.date)}</span>` : '',
                `<span class="mh_tl_src">${esc(srcTag)}</span>`,
                e.pinned ? '<span class="mh_tl_tag"><i class="fa-solid fa-thumbtack"></i> ปักหมุด</span>' : '',
                e.anchored ? '<span class="mh_tl_tag"><i class="fa-solid fa-anchor"></i> หมุดเวลา</span>' : '',
                isSent ? '<span class="mh_tl_tag mh_tl_sent">ส่งในเทิร์นล่าสุด</span>' : '',
            ].filter(Boolean).join(' ');

            const showMove = customOrderActive || e.kind === 'seed' || e.kind === 'manual';
            const moveHtml = showMove
                ? `<i class="fa-solid fa-arrow-up mh_icon mh_tl_up${canUp ? '' : ' mh_disabled'}" title="เลื่อนขึ้น"></i>`
                  + `<i class="fa-solid fa-arrow-down mh_icon mh_tl_down${canDown ? '' : ' mh_disabled'}" title="เลื่อนลง"></i>`
                : '';

            let body = `<div class="mh_tl_text">${esc(e.text)}</div>`;
            if (editingId === e.id) {
                body = `<div class="mh_tl_inline_edit">
              <label><span>เหตุการณ์</span><input type="text" class="text_pole mh_tl_etext" value="${esc(e.text)}"></label>
              <div class="mh_tl_grid2">
                <label><span>วันที่ในเรื่อง</span><input type="text" class="text_pole mh_tl_edate" value="${esc(e.date ?? '')}"></label>
                ${e.kind === 'auto'
                    ? `<label><span>เวลาผ่านไปในก้อนนี้ (วัน)</span><input type="number" step="0.25" min="0" class="text_pole mh_tl_edelta" value="${Number(e.deltaDays) || 0}"></label>`
                    : e.kind === 'manual'
                        ? `<label><span>ตำแหน่ง</span><select class="text_pole mh_tl_eafter">${renderPlacementOptions(st, { afterMemId: e.afterMemId, beforeStart: !!e.beforeStart })}</select></label>`
                        : '<div></div>'}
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

            return `<div class="mh_card mh_tl_item${e.pinned ? ' mh_pinned' : ''}${isSel ? ' mh_tl_selected' : ''}" data-id="${esc(e.id)}" data-kind="${esc(e.kind)}">
          <div class="mh_tl_head">
            <div class="mh_tl_meta">${badges}</div>
            <div class="mh_tl_actions">
              ${moveHtml}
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
            captureBulkDrafts();
            const seq = ++renderSeq;
            const st = state();
            if (!st) return;
            const s = settings();
            const hasMod = hasTimeModule();
            const enabled = !!s.timelineEnabled;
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
            const liveIds = new Set(folded.entries.map(e => e.id));
            for (const sid of [...selectedIds]) if (!liveIds.has(sid)) selectedIds.delete(sid);
            for (const did of [...bulkDrafts.keys()]) if (!liveIds.has(did)) bulkDrafts.delete(did);

            const cal = folded.calendar;
            const customCal = cal.daysPerMonth !== DEFAULT_CALENDAR.daysPerMonth || cal.daysPerYear !== DEFAULT_CALENDAR.daysPerYear;
            const globalAll = !!s.timelineSendAll;
            const chatOv = st.timelineEdits?.sendAll;
            const sendAllActive = effectiveTimelineSendAll(st, s);
            const sendAllCtrl = !globalAll
                ? `<label class="checkbox_label"><input type="checkbox" class="mh_tl_sendall_chk"${chatOv === true ? ' checked' : ''}> ส่งไทม์ไลน์ทั้งหมดเฉพาะแชทนี้</label>`
                : chatOv === false
                    ? `<div class="mh_tl_sendall_row"><span class="mh_tp_dim">การตั้งค่าหลักเปิด “ส่งทั้งหมด” อยู่ · แชทนี้ปิดไว้เฉพาะแชท (ใช้งบ ${s.timelineBudget} โทเคน)</span><div class="menu_button mh_tl_sendall_inherit">เปิดส่งทั้งหมดตามค่าหลัก</div></div>`
                    : `<div class="mh_tl_sendall_row"><span class="mh_tp_dim">การตั้งค่าหลักเปิด “ส่งทั้งหมด” อยู่</span><div class="menu_button mh_tl_sendall_off_btn">ปิดเฉพาะแชทนี้</div></div>`;

            clockEl.innerHTML = `<div class="mh_card mh_tl_summary">
          <div class="mh_tl_clock_main">
            <div><span class="mh_tp_dim">เวลาที่ผ่านไปตั้งแต่เริ่มเรื่อง:</span> <b>${esc(formatElapsed(folded.totalDays, { lang: 'th', calendar: cal }))}</b> <span class="mh_tp_dim">(วันที่ ${folded.dayNum})</span></div>
            <div><span class="mh_tp_dim">วันที่/ช่วงเวลาในเรื่องปัจจุบัน:</span> <b>${esc(folded.currentDate || 'ยังไม่ระบุ')}</b>${folded.startDate ? ` <span class="mh_tp_dim">· เริ่ม: ${esc(folded.startDate)}</span>` : ''}</div>
            ${customCal ? `<div class="mh_tp_dim">ปฏิทิน: ${cal.daysPerMonth} วัน/เดือน · ${cal.daysPerYear} วัน/ปี</div>` : ''}
          </div>
          <div class="mh_tl_sendall_ctrl">${sendAllCtrl}</div>
        </div>`;

            if (sendAllActive) {
                const full = buildTimelinePrompt(folded, { sendAll: true });
                const totalN = folded.entries.length;
                const tokText = !full.text
                    ? '~0'
                    : (cachedFullKey === full.text && cachedFullTokens != null ? `~${cachedFullTokens.toLocaleString()}` : '~…');
                sendAllWarnEl.innerHTML = `<div class="mh_tl_warnbar">
              <div class="mh_tl_warnbar_text"><i class="fa-solid fa-triangle-exclamation"></i> โหมดส่งทั้งหมดเปิดอยู่ · ส่งครบ ${totalN}/${totalN} เหตุการณ์ (<span class="mh_tl_warn_tok">${tokText}</span> โทเคน/เทิร์น)</div>
              <div class="menu_button mh_tl_sendall_off_btn">ปิดเฉพาะแชทนี้</div>
            </div>`;
                if (full.text && (cachedFullKey !== full.text || cachedFullTokens == null)) {
                    const textSnap = full.text;
                    const tokEl = sendAllWarnEl.querySelector('.mh_tl_warn_tok');
                    countTok(textSnap).then(n => {
                        cachedFullKey = textSnap;
                        cachedFullTokens = n;
                        if (closed || seq !== renderSeq || !tokEl || !root.contains(tokEl) || (root.isConnected && !tokEl.isConnected)) return;
                        tokEl.textContent = `~${n.toLocaleString()}`;
                    }, () => {});
                }
            } else {
                sendAllWarnEl.innerHTML = '';
            }

            const customOrderActive = st.timelineEdits?.customOrderEnabled === true;
            bulkBtn.classList.toggle('mh_on', bulkMode);
            orderBtn.classList.toggle('mh_on', customOrderActive);
            orderBannerEl.innerHTML = customOrderActive
                ? `<div class="mh_tl_orderbar">
              <div class="mh_tl_orderbar_text"><i class="fa-solid fa-arrows-up-down"></i> เปิดโหมดเรียงลำดับอิสระ (แสดงรายการต่อเนื่องไม่แยกปี · นาฬิกาเรื่องยังคำนวณจากลำดับความจำจริง)</div>
              <div class="menu_button mh_tl_order_reset"><i class="fa-solid fa-rotate-left"></i> รีเซ็ตกลับเป็นลำดับตามเนื้อเรื่อง</div>
            </div>`
                : '';

            const pendM = timelinePendingMemories(st).length;
            const pendA = timelinePendingArcs(st).length;
            const canBf = hasMod && enabled && inPrompt && (pendM > 0 || pendA > 0);
            bfBtn.classList.toggle('mh_hidden', !canBf);
            if (canBf) {
                const calls = pendA > 0 ? Math.ceil(pendA / TL_BATCH) : Math.ceil(pendM / TL_BATCH);
                bfBtn.querySelector('span').textContent = `สร้างจากความจำ/ภาคเดิม (~${calls} ครั้ง)`;
            }

            panelEl.innerHTML = panelMode === 'seed'
                ? renderSeedForm(st)
                : panelMode === 'add'
                    ? renderAddForm(st)
                    : panelMode === 'bulk-edit'
                        ? renderBulkEditForm(folded)
                        : '';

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

            if (bulkMode) {
                const dis = selectedIds.size === 0 ? ' mh_disabled' : '';
                bulkBarEl.innerHTML = `<div class="mh_tl_bulkbar_head">
              <span>เลือกแล้ว <b>${selectedIds.size}</b> / ${filtered.length} รายการ</span>
              <div class="mh_btns">
                <div class="menu_button mh_tl_bulk_all">เลือกทั้งหมด</div>
                <div class="menu_button mh_tl_bulk_none">ล้างการเลือก</div>
              </div>
            </div>
            <div class="mh_btns mh_tl_bulkbar_acts">
              <div class="menu_button mh_tl_bulk_pin${dis}"><i class="fa-solid fa-thumbtack"></i> ปักหมุด</div>
              <div class="menu_button mh_tl_bulk_unpin${dis}">เอาหมุดออก</div>
              <div class="menu_button mh_tl_bulk_edit${dis}"><i class="fa-solid fa-pen"></i> แก้ไข</div>
              <div class="menu_button mh_tl_bulk_copy${dis}"><i class="fa-solid fa-copy"></i> คัดลอกข้อความ</div>
              <div class="menu_button mh_tl_bulk_del${dis}"><i class="fa-solid fa-trash"></i> ซ่อน / ลบ</div>
            </div>`;
            } else {
                bulkBarEl.innerHTML = '';
            }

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

            if (customOrderActive) {
                const take = filtered.slice(0, shown);
                const cards = take.map((e, idx) => entryCardHtml(e, folded, {
                    st,
                    customOrderActive: true,
                    canUp: idx > 0,
                    canDown: idx < filtered.length - 1,
                })).join('');
                listEl.innerHTML = `<div class="mh_tl_flat">${cards}</div>`
                    + (filtered.length > shown ? `<div class="menu_button mh_more">แสดงเพิ่มอีก ${Math.min(TL_PAGE, filtered.length - shown)} (เหลือ ${filtered.length - shown})</div>` : '');
                return;
            }

            // Tier A move availability maps
            const seedArr = st.timelineEdits?.seed?.entries ?? [];
            const seedBounds = new Map();
            seedArr.forEach((se, idx) => {
                if (!se) return;
                seedBounds.set(seedEntryId(se, idx), { idx, len: seedArr.length });
            });
            const manualGroups = new Map();
            for (const u of st.timelineEdits?.manual ?? []) {
                if (!u?.id) continue;
                const gk = manualGroupKey(u);
                if (!manualGroups.has(gk)) manualGroups.set(gk, []);
                manualGroups.get(gk).push(u.id);
            }
            const manualBounds = new Map();
            for (const ids of manualGroups.values()) {
                ids.forEach((mid, idx) => manualBounds.set(mid, { idx, len: ids.length }));
            }
            const moveBoundsOf = e => {
                if (e.kind === 'seed') {
                    const b = seedBounds.get(e.id);
                    return b ? { canUp: b.idx > 0, canDown: b.idx < b.len - 1 } : { canUp: false, canDown: false };
                }
                if (e.kind === 'manual') {
                    const b = manualBounds.get(e.id);
                    return b ? { canUp: b.idx > 0, canDown: b.idx < b.len - 1 } : { canUp: false, canDown: false };
                }
                return { canUp: false, canDown: false };
            };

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
                const allYearSel = bulkMode && arr.length > 0 && arr.every(e => selectedIds.has(e.id));
                const yearSelBtn = bulkMode
                    ? `<span class="menu_button mh_tl_sel_year" data-year="${y}">${allYearSel ? 'ยกเลิกทั้งปีนี้' : 'เลือกทั้งปีนี้'}</span>`
                    : '';
                blocks.push(`<div class="mh_tl_year" data-year="${y}">
              <div class="mh_tl_year_head" role="button" tabindex="0">
                <span class="mh_tl_year_title"><i class="fa-solid fa-chevron-${isCollapsed ? 'right' : 'down'}"></i> <b>${esc(label)}</b></span>
                ${yearSelBtn}
              </div>
              ${isCollapsed ? '' : `<div class="mh_tl_year_body">${take.map(e => entryCardHtml(e, folded, { st, customOrderActive: false, ...moveBoundsOf(e) })).join('')}</div>`}
            </div>`);
            }
            const totalOpen = filtered.filter(e => q || !collapsedYears.has(e.yearNum || 0)).length;
            listEl.innerHTML = blocks.join('')
                + (totalOpen > shown ? `<div class="menu_button mh_more">แสดงเพิ่มอีก ${Math.min(TL_PAGE, totalOpen - shown)} (เหลือ ${totalOpen - shown})</div>` : '');
        };

        const getFilteredEntries = st => {
            const folded = timelineState(st);
            const q = filterText.trim().toLowerCase();
            const filtered = folded.entries.filter(e => {
                if (filterKind === 'pinned' && !e.pinned) return false;
                if (filterKind === 'sent' && !sentIds.has(e.id)) return false;
                if (filterKind === 'custom' && e.kind === 'auto') return false;
                if (q && !`${e.date ?? ''} ${e.text ?? ''}`.toLowerCase().includes(q)) return false;
                return true;
            });
            return { folded, filtered };
        };

        const resetCustomOrder = async st => {
            const ok = await ctx().callGenericPopup(
                'รีเซ็ตลำดับไทม์ไลน์กลับเป็นลำดับตามเนื้อเรื่องจริง? (ไม่ลบเหตุการณ์หรือเวลา)',
                POPUP_TYPE.CONFIRM,
                '',
                { okButton: 'รีเซ็ต', cancelButton: 'ยกเลิก' },
            );
            if (!ok) return;
            const te = timelineEditsOf(st);
            te.customOrderEnabled = false;
            delete te.order;
            saveState(); refreshUi(); draw();
            toast.ok('รีเซ็ตกลับเป็นลำดับตามเนื้อเรื่องแล้ว');
        };

        draw();
        root.querySelector('.mh_search').addEventListener('input', e => { filterText = e.target.value; shown = TL_PAGE; draw(); });
        root.querySelector('.mh_tl_filter').addEventListener('change', e => { filterKind = e.target.value; shown = TL_PAGE; draw(); });
        panelEl.addEventListener('input', e => {
            if (panelMode !== 'bulk-edit') return;
            const row = e.target instanceof Element ? e.target.closest('.mh_tl_bedit_row') : null;
            if (row) captureRowDraft(row);
        });

        root.addEventListener('change', async e => {
            const t = e.target;
            if (!(t instanceof HTMLInputElement)) return;
            const st = state();
            if (!st) return;

            if (t.classList.contains('mh_tl_sendall_chk')) {
                if (t.checked) {
                    const ok = await confirmEnableSendAll(st);
                    if (!ok) { draw(); return; }
                    timelineEditsOf(st).sendAll = true;
                    saveState(); refreshUi(); draw();
                    toast.info('เปิดส่งไทม์ไลน์ทั้งหมดเฉพาะแชทนี้แล้ว');
                } else {
                    if (settings().timelineSendAll) timelineEditsOf(st).sendAll = false;
                    else delete timelineEditsOf(st).sendAll;
                    saveState(); refreshUi(); draw();
                    toast.info('ปิดโหมดส่งไทม์ไลน์ทั้งหมดสำหรับแชทนี้แล้ว');
                }
                return;
            }
            if (t.classList.contains('mh_tl_sel')) {
                const sid = t.dataset.id;
                if (!sid) return;
                if (t.checked) selectedIds.add(sid); else selectedIds.delete(sid);
                draw();
            }
        });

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
            if (t.closest('.mh_tl_sendall_off_btn')) {
                if (settings().timelineSendAll) timelineEditsOf(st).sendAll = false;
                else delete timelineEditsOf(st).sendAll;
                saveState(); refreshUi(); draw();
                toast.info('ปิดโหมดส่งไทม์ไลน์ทั้งหมดสำหรับแชทนี้แล้ว');
                return;
            }
            if (t.closest('.mh_tl_sendall_inherit')) {
                const ok = await confirmEnableSendAll(st);
                if (!ok) return;
                delete timelineEditsOf(st).sendAll;
                saveState(); refreshUi(); draw();
                toast.info('เปิดส่งไทม์ไลน์ทั้งหมดตามค่าหลักแล้ว');
                return;
            }
            if (t.closest('.mh_tl_seed_btn')) {
                if (panelMode === 'bulk-edit') bulkDrafts.clear();
                panelMode = panelMode === 'seed' ? '' : 'seed';
                draw();
                return;
            }
            if (t.closest('.mh_tl_add_btn')) {
                if (panelMode === 'bulk-edit') bulkDrafts.clear();
                panelMode = panelMode === 'add' ? '' : 'add';
                draw();
                return;
            }
            if (t.closest('.mh_tl_bulk_btn')) {
                bulkMode = !bulkMode;
                if (!bulkMode) {
                    selectedIds.clear();
                    bulkDrafts.clear();
                    if (panelMode === 'bulk-edit') panelMode = '';
                }
                draw();
                return;
            }
            if (t.closest('.mh_tl_order_btn')) {
                const te = timelineEditsOf(st);
                if (te.customOrderEnabled === true) {
                    await resetCustomOrder(st);
                    return;
                }
                const box = document.createElement('div');
                box.className = 'mh_carry';
                box.innerHTML = `
              <h3><i class="fa-solid fa-triangle-exclamation"></i> ปลดล็อกเรียงลำดับอิสระ (ขั้นสูง)?</h3>
              <ol>
                <li>การเรียงลำดับใหม่เปลี่ยนเฉพาะ<b>ลำดับการแสดงผลและลำดับที่ส่งเข้า prompt</b> เท่านั้น ไม่ได้ย้ายข้อความในแชท</li>
                <li>นาฬิกาเรื่อง (<code>elapsedDays</code>, เวลาสะสม, ป้าย <code>ปี/วันที่</code> และ <code>byMem</code>) ยังคำนวณจาก<b>ลำดับความจำจริง</b> หากย้ายเหตุการณ์ข้ามวัน/ข้ามปี ป้ายเวลาอาจขัดกับลำดับบรรทัด ผู้ใช้ต้องตรวจแก้หมุดเวลาหรือวันที่เอง</li>
                <li>สามารถกดรีเซ็ตกลับเป็นลำดับตามเนื้อเรื่องได้ตลอดเวลา</li>
              </ol>`;
                const ok = await ctx().callGenericPopup(box, POPUP_TYPE.CONFIRM, '', { okButton: 'ยอมรับและปลดล็อก', cancelButton: 'ยกเลิก' });
                if (!ok) return;
                ensureSeedIds(te);
                if (!Array.isArray(te.order) || !te.order.length) {
                    te.order = allOrderIds(st);
                }
                te.customOrderEnabled = true;
                saveState(); refreshUi(); draw();
                toast.info('เปิดโหมดเรียงลำดับอิสระแล้ว');
                return;
            }
            if (t.closest('.mh_tl_order_reset')) {
                await resetCustomOrder(st);
                return;
            }
            if (t.closest('.mh_tl_panel_cancel')) {
                if (panelMode === 'bulk-edit') bulkDrafts.clear();
                panelMode = '';
                draw();
                return;
            }
            if (t.closest('.mh_tl_seed_load')) {
                const entries = st.timelineEdits?.seed?.entries ?? [];
                if (!entries.length) { toast.info('ยังไม่มีรายการตั้งต้นเดิม'); return; }
                const lines = entries.map(formatSeedLine).filter(Boolean);
                const ta = panelEl.querySelector('.mh_tl_slines');
                const chk = panelEl.querySelector('.mh_tl_sreplace');
                if (ta) ta.value = lines.join('\n');
                if (chk) chk.checked = true;
                toast.info(`โหลดรายการตั้งต้นเดิม ${lines.length} บรรทัดแล้ว`);
                return;
            }
            if (t.closest('.mh_tl_seed_save')) {
                const te = timelineEditsOf(st);
                const dpm = clampInt(panelEl.querySelector('.mh_tl_cdpm')?.value, 1, 1000, DEFAULT_CALENDAR.daysPerMonth);
                const dpy = clampInt(panelEl.querySelector('.mh_tl_cdpy')?.value, dpm, 100000, DEFAULT_CALENDAR.daysPerYear);
                te.calendar = { daysPerMonth: dpm, daysPerYear: dpy };
                const prevEntries = (Array.isArray(te.seed?.entries) ? te.seed.entries : []).map((x, idx) => ({ ...x, id: seedEntryId(x, idx) }));
                const rawLines = panelEl.querySelector('.mh_tl_slines')?.value ?? '';
                const replace = !!panelEl.querySelector('.mh_tl_sreplace')?.checked;
                const nextEntries = applySeedLines(prevEntries, rawLines, { replace, makeId: uid });
                if (replace && Array.isArray(te.order)) {
                    const nextSeedIds = new Set(nextEntries.map(x => x.id));
                    const removedSeedIds = new Set(prevEntries.map(x => x.id).filter(id => !nextSeedIds.has(id)));
                    if (removedSeedIds.size) te.order = te.order.filter(id => !removedSeedIds.has(id));
                }
                te.seed = {
                    years: clampInt(panelEl.querySelector('.mh_tl_sy')?.value, 0, 9999, 0),
                    months: clampInt(panelEl.querySelector('.mh_tl_sm')?.value, 0, 999, 0),
                    days: clampInt(panelEl.querySelector('.mh_tl_sd')?.value, 0, 9999, 0),
                    startDate: String(panelEl.querySelector('.mh_tl_sstart')?.value ?? '').trim(),
                    currentDate: String(panelEl.querySelector('.mh_tl_scur')?.value ?? '').trim(),
                    entries: nextEntries,
                };
                panelMode = '';
                saveState(); refreshUi(); draw();
                toast.ok('บันทึกจุดตั้งต้นไทม์ไลน์แล้ว');
                return;
            }
            if (t.closest('.mh_tl_add_save')) {
                const text = String(panelEl.querySelector('.mh_tl_atext')?.value ?? '').trim();
                if (!text) return toast.warn('กรุณาใส่รายละเอียดเหตุการณ์');
                const slot = panelEl.querySelector('.mh_tl_aafter')?.value || '';
                const te = timelineEditsOf(st);
                te.manual ??= [];
                te.manual.push({
                    id: uid(),
                    afterMemId: slot && slot !== '__before__' ? slot : null,
                    ...(slot === '__before__' ? { beforeStart: true } : {}),
                    date: String(panelEl.querySelector('.mh_tl_adate')?.value ?? '').trim(),
                    text: safeSlice(text, 220),
                    pinned: !!panelEl.querySelector('.mh_tl_apin')?.checked,
                });
                panelMode = '';
                saveState(); refreshUi(); draw();
                toast.ok('เพิ่มเหตุการณ์ในไทม์ไลน์แล้ว');
                return;
            }
            if (t.closest('.mh_tl_bedit_save')) {
                const te = timelineEditsOf(st);
                const folded = timelineState(st);
                const byId = new Map(folded.entries.map(x => [x.id, x]));
                ensureSeedIds(te);
                const rows = [...panelEl.querySelectorAll('.mh_tl_bedit_row')];
                const emptyRow = rows.find(r => !String(r.querySelector('.mh_tl_bedit_text')?.value ?? '').trim());
                if (emptyRow) {
                    emptyRow.querySelector('.mh_tl_bedit_text')?.focus();
                    toast.warn('กรุณาใส่รายละเอียดเหตุการณ์ (หากต้องการซ่อน/ลบให้ใช้ปุ่ม ซ่อน / ลบ)');
                    return;
                }
                let count = 0;
                for (const row of rows) {
                    const id = row.dataset.id;
                    const kind = row.dataset.kind;
                    const orig = byId.get(id);
                    const dateInput = row.querySelector('.mh_tl_bedit_date');
                    const text = String(row.querySelector('.mh_tl_bedit_text')?.value ?? '').trim();
                    const date = String(dateInput?.value ?? '').trim();
                    const origDate = String(dateInput?.dataset.origDate ?? orig?.date ?? '').trim();
                    if (kind === 'auto') {
                        const prev = te.overrides?.[id] ?? {};
                        const next = { ...prev };
                        let touched = false;
                        if (orig && text && text !== orig.text) {
                            next.text = safeSlice(text, 220);
                            touched = true;
                        }
                        if (orig && date !== origDate) {
                            if (date) next.date = safeSlice(date, 120);
                            else delete next.date;
                            touched = true;
                        }
                        const deltaInput = row.querySelector('.mh_tl_bedit_delta');
                        if (deltaInput && orig) {
                            const deltaRaw = String(deltaInput.value ?? '').trim();
                            if (deltaRaw !== '') {
                                const delta = Number(deltaRaw);
                                if (Number.isFinite(delta) && delta >= 0 && delta !== (Number(orig.deltaDays) || 0)) {
                                    next.elapsedDays = delta;
                                    touched = true;
                                }
                            }
                        }
                        if (touched) {
                            te.overrides ??= {};
                            te.overrides[id] = next;
                            count++;
                        }
                    } else if (kind === 'manual') {
                        const u = (te.manual ?? []).find(x => x.id === id);
                        if (u) {
                            const origText = String(orig?.text ?? u.text ?? '').trim();
                            let touched = false;
                            if (text && text !== origText) { u.text = safeSlice(text, 220); touched = true; }
                            if (date !== origDate) { u.date = safeSlice(date, 120); touched = true; }
                            if (touched) count++;
                        }
                    } else if (kind === 'seed') {
                        const si = findSeedIdx(te, id);
                        if (si >= 0) {
                            const se = te.seed.entries[si];
                            const origText = String(orig?.text ?? se.text ?? '').trim();
                            let touched = false;
                            if (text && text !== origText) { se.text = safeSlice(text, 220); touched = true; }
                            if (date !== origDate) { se.date = safeSlice(date, 120); touched = true; }
                            if (touched) count++;
                        }
                    }
                }
                bulkDrafts.clear();
                panelMode = '';
                saveState(); refreshUi(); draw();
                toast.ok(`บันทึกการแก้ไข ${count} รายการแล้ว`);
                return;
            }
            if (t.closest('.mh_tl_bulk_all')) {
                const { filtered } = getFilteredEntries(st);
                for (const item of filtered) selectedIds.add(item.id);
                draw();
                return;
            }
            if (t.closest('.mh_tl_bulk_none')) {
                selectedIds.clear();
                bulkDrafts.clear();
                if (panelMode === 'bulk-edit') panelMode = '';
                draw();
                return;
            }
            if (t.closest('.mh_tl_bulk_pin') || t.closest('.mh_tl_bulk_unpin')) {
                if (!selectedIds.size) return;
                const pin = !!t.closest('.mh_tl_bulk_pin');
                const te = timelineEditsOf(st);
                ensureSeedIds(te);
                const { folded } = getFilteredEntries(st);
                const byId = new Map(folded.entries.map(x => [x.id, x]));
                let count = 0;
                for (const id of selectedIds) {
                    const entry = byId.get(id);
                    if (!entry) continue;
                    if (entry.kind === 'auto') {
                        te.overrides ??= {};
                        te.overrides[id] = { ...(te.overrides[id] ?? {}), pinned: pin };
                        count++;
                    } else if (entry.kind === 'manual') {
                        const u = (te.manual ?? []).find(x => x.id === id);
                        if (u) { u.pinned = pin; count++; }
                    } else if (entry.kind === 'seed') {
                        const si = findSeedIdx(te, id);
                        if (si >= 0) { te.seed.entries[si].pinned = pin; count++; }
                    }
                }
                saveState(); refreshUi(); draw();
                toast.ok(pin ? `ปักหมุด ${count} รายการแล้ว` : `เอาหมุดออก ${count} รายการแล้ว`);
                return;
            }
            if (t.closest('.mh_tl_bulk_edit')) {
                if (!selectedIds.size) return;
                if (panelMode === 'bulk-edit') {
                    bulkDrafts.clear();
                    panelMode = '';
                } else {
                    panelMode = 'bulk-edit';
                }
                draw();
                return;
            }
            if (t.closest('.mh_tl_bulk_copy')) {
                if (!selectedIds.size) return;
                const { folded } = getFilteredEntries(st);
                const lines = folded.entries
                    .filter(x => selectedIds.has(x.id))
                    .map(formatSeedLine)
                    .filter(Boolean);
                const ok = await copyText(lines.join('\n'));
                if (ok) toast.ok(`คัดลอก ${lines.length} รายการแล้ว`);
                else toast.warn('คัดลอกไม่สำเร็จ กรุณาใช้เบราว์เซอร์ที่รองรับ clipboard');
                return;
            }
            if (t.closest('.mh_tl_bulk_del')) {
                if (!selectedIds.size) return;
                const te = timelineEditsOf(st);
                const { folded } = getFilteredEntries(st);
                const chosen = folded.entries.filter(x => selectedIds.has(x.id));
                const autoCount = chosen.filter(x => x.kind === 'auto').length;
                const seedCount = chosen.filter(x => x.kind === 'seed').length;
                const manualCount = chosen.filter(x => x.kind === 'manual').length;
                if (!chosen.length) return;
                const parts = [];
                if (autoCount) parts.push(`<li>เหตุการณ์จากความจำอัตโนมัติ <b>${autoCount}</b> รายการ — จะถูก<b>ซ่อน</b> (กู้คืนได้จาก “คืนค่าทั้งหมด”)</li>`);
                if (seedCount) parts.push(`<li>รายการตั้งต้น <b>${seedCount}</b> รายการ — จะถูก<b>ลบถาวร</b></li>`);
                if (manualCount) parts.push(`<li>รายการเพิ่มเอง <b>${manualCount}</b> รายการ — จะถูก<b>ลบถาวร</b></li>`);
                const box = document.createElement('div');
                box.className = 'mh_carry';
                box.innerHTML = `<h3>ยืนยันซ่อน / ลบ ${chosen.length} รายการ?</h3><ul>${parts.join('')}</ul>`;
                const ok = await ctx().callGenericPopup(box, POPUP_TYPE.CONFIRM, '', { okButton: 'ดำเนินการ', cancelButton: 'ยกเลิก' });
                if (!ok) return;
                ensureSeedIds(te);
                const delPerm = new Set();
                for (const x of chosen) {
                    if (x.kind === 'auto') {
                        te.overrides ??= {};
                        te.overrides[x.id] = { ...(te.overrides[x.id] ?? {}), hidden: true };
                    } else if (x.kind === 'manual') {
                        te.manual = (te.manual ?? []).filter(u => u.id !== x.id);
                        delPerm.add(x.id);
                    } else if (x.kind === 'seed' && te.seed?.entries) {
                        te.seed.entries = te.seed.entries.filter((se, idx) => seedEntryId(se, idx) !== x.id);
                        delPerm.add(x.id);
                    }
                }
                if (delPerm.size && Array.isArray(te.order)) {
                    te.order = te.order.filter(id => !delPerm.has(id));
                }
                selectedIds.clear();
                bulkDrafts.clear();
                if (panelMode === 'bulk-edit') panelMode = '';
                saveState(); refreshUi(); draw();
                toast.ok(`จัดการ ${chosen.length} รายการแล้ว`);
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

            // Handle year-level bulk select BEFORE accordion collapse
            const selYearBtn = t.closest('.mh_tl_sel_year');
            if (selYearBtn) {
                e.stopPropagation();
                const y = Number(selYearBtn.dataset.year);
                const { filtered } = getFilteredEntries(st);
                const arr = filtered.filter(x => (x.yearNum || 0) === y);
                const allSel = arr.length > 0 && arr.every(x => selectedIds.has(x.id));
                for (const x of arr) {
                    if (allSel) selectedIds.delete(x.id); else selectedIds.add(x.id);
                }
                draw();
                return;
            }

            const yh = t.closest('.mh_tl_year_head');
            if (yh) {
                const y = Number(yh.closest('.mh_tl_year')?.dataset.year);
                if (collapsedYears.has(y)) collapsedYears.delete(y); else collapsedYears.add(y);
                draw();
                return;
            }

            if (t.closest('.mh_tl_chk_wrap')) return;

            const itemEl = t.closest('.mh_tl_item');
            if (!itemEl) return;
            const id = itemEl.dataset.id;
            const kind = itemEl.dataset.kind;
            const te = timelineEditsOf(st);

            const moveBtn = t.closest('.mh_tl_up, .mh_tl_down');
            if (moveBtn && !moveBtn.classList.contains('mh_disabled')) {
                const dir = moveBtn.classList.contains('mh_tl_up') ? -1 : 1;
                if (te.customOrderEnabled === true) {
                    ensureSeedIds(te);
                    const { filtered } = getFilteredEntries(st);
                    const fPos = filtered.findIndex(x => x.id === id);
                    const neighbor = filtered[fPos + dir];
                    if (fPos >= 0 && neighbor) {
                        const nextOrder = swapTimelineOrder(te.order, allOrderIds(st), id, neighbor.id);
                        if (nextOrder) {
                            te.order = nextOrder;
                            saveState(); refreshUi(); draw();
                        }
                    }
                    return;
                }
                if (kind === 'seed' && Array.isArray(te.seed?.entries)) {
                    ensureSeedIds(te);
                    const i = findSeedIdx(te, id);
                    const j = i + dir;
                    if (i >= 0 && j >= 0 && j < te.seed.entries.length) {
                        [te.seed.entries[i], te.seed.entries[j]] = [te.seed.entries[j], te.seed.entries[i]];
                        saveState(); refreshUi(); draw();
                    }
                    return;
                }
                if (kind === 'manual' && Array.isArray(te.manual)) {
                    const i = te.manual.findIndex(u => u?.id === id);
                    if (i >= 0) {
                        const gk = manualGroupKey(te.manual[i]);
                        const gIdx = [];
                        te.manual.forEach((u, idx) => { if (manualGroupKey(u) === gk) gIdx.push(idx); });
                        const pos = gIdx.indexOf(i);
                        const targetPos = pos + dir;
                        if (pos >= 0 && targetPos >= 0 && targetPos < gIdx.length) {
                            const j = gIdx[targetPos];
                            [te.manual[i], te.manual[j]] = [te.manual[j], te.manual[i]];
                            saveState(); refreshUi(); draw();
                        }
                    }
                    return;
                }
                return;
            }

            if (t.closest('.mh_tl_pin')) {
                if (kind === 'auto') {
                    te.overrides ??= {};
                    te.overrides[id] = { ...(te.overrides[id] ?? {}), pinned: !te.overrides[id]?.pinned };
                } else if (kind === 'manual') {
                    const u = (te.manual ?? []).find(x => x.id === id);
                    if (u) u.pinned = !u.pinned;
                } else if (kind === 'seed') {
                    ensureSeedIds(te);
                    const si = findSeedIdx(te, id);
                    if (si >= 0) te.seed.entries[si].pinned = !te.seed.entries[si].pinned;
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
                const dateInput = itemEl.querySelector('.mh_tl_edate');
                const text = String(itemEl.querySelector('.mh_tl_etext')?.value ?? '').trim();
                const date = String(dateInput?.value ?? '').trim();
                const origDate = String(dateInput?.defaultValue ?? '').trim();
                if (!text) {
                    itemEl.querySelector('.mh_tl_etext')?.focus();
                    toast.warn('กรุณาใส่รายละเอียดเหตุการณ์ (หากต้องการซ่อน/ลบให้ใช้ไอคอนถังขยะ)');
                    return;
                }
                if (kind === 'auto') {
                    const deltaRaw = String(itemEl.querySelector('.mh_tl_edelta')?.value ?? '').trim();
                    const delta = deltaRaw === '' ? NaN : Number(deltaRaw);
                    te.overrides ??= {};
                    te.overrides[id] = {
                        ...(te.overrides[id] ?? {}),
                        text: safeSlice(text, 220),
                        ...(date ? { date: safeSlice(date, 120) } : {}),
                        ...(Number.isFinite(delta) && delta >= 0 ? { elapsedDays: delta } : {}),
                    };
                } else if (kind === 'manual') {
                    const u = (te.manual ?? []).find(x => x.id === id);
                    if (u) {
                        u.text = safeSlice(text, 220);
                        if (date !== origDate) u.date = safeSlice(date, 120);
                        const slot = itemEl.querySelector('.mh_tl_eafter')?.value ?? '';
                        if (slot === '__before__') {
                            u.beforeStart = true;
                            u.afterMemId = null;
                        } else {
                            delete u.beforeStart;
                            u.afterMemId = slot || null;
                        }
                    }
                } else if (kind === 'seed') {
                    ensureSeedIds(te);
                    const si = findSeedIdx(te, id);
                    if (si >= 0) {
                        te.seed.entries[si].text = safeSlice(text, 220);
                        te.seed.entries[si].date = safeSlice(date, 120);
                    }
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
                    if (Array.isArray(te.order)) te.order = te.order.filter(x => x !== id);
                } else if (kind === 'seed' && te.seed?.entries) {
                    ensureSeedIds(te);
                    te.seed.entries = te.seed.entries.filter((se, idx) => seedEntryId(se, idx) !== id);
                    if (Array.isArray(te.order)) te.order = te.order.filter(x => x !== id);
                }
                selectedIds.delete(id);
                saveState(); refreshUi(); draw();
            }
        });

        await new Popup(root, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, okButton: 'ปิด' }).show();
        closed = true;
    }

    return {
        hasTimeModule, timelineOn, timelineInPrompt, timelineCalendar, effectiveTimelineEdits,
        timelineState, timelineAskEntry, mergeTimelineEdits, timelineClockLine, openTimeline,
    };
}
