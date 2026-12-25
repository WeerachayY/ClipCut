// The panel on the right of the editor: settings of what is picked. The few that are used all the time are in
// the open; the rest is folded under "เพิ่มเติม". inspect(body, ed) builds it and returns { time?(T), refresh?() }.
import { h, clear, icon, toast, busy } from './dom.js';
import { section, fold, segmented, slider, choice, tick, colour, pct, secs, clamp } from './controls.js';
import { presetTile } from './editor-panels.js';
import { speedEditor, curveThumb } from './speed-editor.js';
import * as K from '../core/compose.js';
import * as C from '../core/cuts.js';
import { CURVES, normalizeSpeed, speedMap, curvePoints, SPEED_MIN, SPEED_MAX } from '../core/speed.js';
import { formatTime, formatDuration } from '../core/time.js';
import { setClipName } from '../core/arrange.js';
import { restorePieces, trimPiece, trimLimits } from '../core/maintrack.js';

const title = (text, sub) => h('header.panel-head', h('h2', text), sub ? h('span.sub', { title: sub }, sub) : null);
const none = (v) => (v ? secs(v) : 'ไม่มี');

export function inspect(body, ed) {
  const sel = ed.selection();
  if (sel?.type === 'clip') {
    const c = ed.clip(sel.id);
    if (c?.kind === 'text') return textClip(body, ed, c);
    if (c?.kind === 'audio') return audioClip(body, ed, c);
    if (c) return pictureClip(body, ed, c);
  }
  if (sel?.type === 'piece') return mainClip(body, ed, sel.key);
  if (sel?.type === 'gap') return removedGap(body, ed, sel.id);
  return project(body, ed);
}

/** Name of what is picked, first thing in its panel (also: double click on the timeline, F2). */
const nameField = (value, placeholder, set) => h('label.field.name-field', h('span.lab', h('span', 'ชื่อ')), h('input', { type: 'text', value, placeholder, maxlength: 60, onchange: (e) => set(e.target.value) }));
const overlayName = (ed, c, a) => nameField(c.name || '', a?.name || 'ตั้งชื่อ', (v) => ed.change((k) => K.updateClip(k, c.id, { name: v.replace(/\s+/g, ' ').trim() || undefined })));

/** Helpers bound to one overlay clip. */
function tools(ed, id) {
  const patch = (p, o) => ed.change((k) => K.updateClip(k, id, p), o);
  return {
    patch,
    done: ed.endDrag,
    range: (label, min, max, step, value, fmt, key, o = {}) => slider({ label, min, max, step, value, fmt, reset: o.reset, done: ed.endDrag, set: (v, opt) => patch(o.wrap ? o.wrap(v) : { [key]: v }, opt) }),
  };
}

function timing(ed, c) {
  const num = (label, value, set, min = 0) => h('label.field', h('span.lab', h('span', label)),
    h('input', { type: 'number', min, step: 0.1, value: (+value).toFixed(2), onchange: (e) => { const v = Number(e.target.value); if (Number.isFinite(v)) ed.change((k) => set(k, v)); } }));
  return h('div.two',
    num('เริ่มที่ (วิ)', c.start, (k, v) => K.moveClip(k, c.id, v)),
    num('ยาว (วิ)', c.duration, (k, v) => K.trimClip(k, c.id, 'end', ed.clip(c.id).start + v, ed.mediaLength(c)), 0.1));
}

/** A clip whose media is gone from this browser: pick the file again (same clip, new media). */
function relink(ed, c, accept) {
  const input = h('input', {
    type: 'file', accept, hidden: true,
    onchange: async () => {
      const f = input.files[0];
      if (!f) return;
      const b = busy(`กำลังเพิ่ม ${f.name}…`);
      try {
        const a = await ed.assets.add(f);
        if (a.kind !== c.kind) { toast(`${f.name} ไม่ใช่${{ audio: 'ไฟล์เสียง', image: 'รูป', video: 'วิดีโอ' }[c.kind]}`, 'error'); return; }
        ed.change((k) => K.updateClip(k, c.id, { asset: a.id }));
        ed.redraw();
      } catch (e) { toast(`ใส่ ${f.name} ไม่ได้: ${e.message}`, 'error', 7000); } finally { b.close(); }
    },
  });
  return h('div.note.warn', h('p', 'ไฟล์นี้ไม่อยู่ใน browser เครื่องนี้'), h('button.btn.sm', { type: 'button', onclick: () => input.click() }, 'เลือกไฟล์อีกครั้ง'), input);
}

// ---------- nothing picked ----------
function project(body, ed) {
  const D = ed.tl.duration;
  const prog = ed.program();
  const size = ed.player.size;
  const cmp = ed.compose();
  const row = (k, v) => h('div.fact', h('span', k), h('b', v));
  const facts = h('div.facts');
  const draw = () => {
    const now = ed.app.build().program; // without the clips marked "ไม่เอา"
    const off = ed.clips().filter((c) => c.off).length;
    clear(facts,
      row('ความยาว', formatTime(now.duration)),
      off ? row('ไม่เอา', `${off} ท่อน`) : null,
      row('ต้นฉบับ', formatTime(D)),
      ed.gaps().length ? row('ตัดออก', formatTime(C.piecesOf(ed.work().edit, D).filter((p) => p.status === 'delete').reduce((a, p) => a + p.end - p.start, 0))) : null,
      size && !ed.audioOnly ? row('ภาพ', `${size.width}×${size.height} · ${ed.tl.fps || 30} fps`) : null,
      now.parts.length > 1 ? row('ส่งออกเป็น', `${now.parts.length} ไฟล์`) : null);
  };
  draw();
  clear(body, title('รายละเอียด'), facts,
    section(null, slider({ label: ed.audioOnly ? 'ระดับเสียงหลัก' : 'เสียงวิดีโอหลัก', min: 0, max: 2, step: 0.05, value: cmp.mainVolume ?? 1, fmt: pct, reset: 1, done: ed.endDrag, set: (v, o) => ed.change((k) => ({ ...k, mainVolume: v }), o) })),
    h('p.hint', prog.parts.length ? 'คลิกคลิปบน timeline เพื่อปรับ' : ''));
  return { refresh: draw };
}

// ---------- removed stretch ----------
function removedGap(body, ed, id) {
  const g = ed.gaps().find((x) => x.id === id);
  if (!g) { ed.select(null); return {}; }
  clear(body, title('ส่วนที่ตัดออก'),
    h('div.facts',
      h('div.fact', h('span', 'ยาว'), h('b', formatDuration(g.end - g.start))),
      h('div.fact', h('span', 'ในต้นฉบับ'), h('b', `${formatTime(g.start)} – ${formatTime(g.end)}`))),
    h('button.btn.primary.wide', { type: 'button', onclick: () => { ed.main((w) => ({ edit: restorePieces(w.edit, g.keys, ed.tl.duration, { speed: w.compose?.speed }) })); ed.select(null); } }, icon('undo', 16), 'นำกลับมา'),
    h('button.btn.wide', { type: 'button', onclick: () => ed.play(Math.max(0, g.T - 3)) }, icon('play', 14), 'ฟังรอยต่อ'));
  return {};
}

// ---------- clip of the main track ----------
function mainClip(body, ed, key) {
  const { tl } = ed;
  const D = tl.duration;
  const c = ed.clips().find((x) => x.key === key);
  if (!c) { ed.select(null); return {}; }
  const p = c.piece;
  const len = p.end - p.start;
  const sp = normalizeSpeed(ed.compose().speed?.[key]);
  const setSp = (next, o) => ed.main((w) => ({ compose: K.setSpeed(w.compose, key, next) }), o);
  const out = h('b');
  const refresh = () => { out.textContent = formatDuration(speedMap(normalizeSpeed(ed.compose().speed?.[key]), len).outDur); };
  refresh();
  let time = null;

  const mode = segmented(sp.mode, [['normal', 'ปกติ'], ['constant', 'คงที่'], ['curve', 'เส้นโค้ง']], (m) => {
    if (m === 'normal') setSp(null);
    if (m === 'constant') setSp({ mode: 'constant', rate: 1.5, pitch: sp.pitch });
    if (m === 'curve') setSp({ mode: 'curve', curve: 'montage', points: curvePoints('montage'), pitch: sp.pitch });
    ed.reinspect();
  }, 'ความเร็ว');

  let speed = null;
  if (sp.mode === 'constant') {
    const toPos = (v) => Math.round((Math.log10(v) + 1) * 500);
    const fromPos = (x) => +(10 ** (x / 500 - 1)).toFixed(2);
    const num = h('input', { type: 'number', min: SPEED_MIN, max: SPEED_MAX, step: 0.05, value: sp.rate, 'aria-label': 'ความเร็ว (เท่า)', onchange: (e) => { const v = clamp(Number(e.target.value) || 1, SPEED_MIN, SPEED_MAX); setSp({ mode: 'constant', rate: v, pitch: sp.pitch }); range.value = toPos(v); refresh(); } });
    const range = h('input', {
      type: 'range', min: 0, max: 1000, step: 1, value: toPos(sp.rate), 'aria-label': 'ความเร็ว',
      oninput: (e) => { const v = fromPos(+e.target.value); const vv = Math.abs(v - 1) < 0.04 ? 1.01 : v; num.value = vv; setSp({ mode: 'constant', rate: vv, pitch: sp.pitch }, { live: true }); refresh(); },
      onchange: ed.endDrag,
    });
    speed = [h('div.rate-row', range, h('span.unit-in', num, '×')),
      h('div.chips', [0.5, 1.25, 1.5, 2, 3, 5].map((v) => h('button.chip', { type: 'button', 'aria-pressed': String(Math.abs(sp.rate - v) < 0.005), onclick: () => { setSp({ mode: 'constant', rate: v, pitch: sp.pitch }); ed.reinspect(); } }, `${v}×`)))];
  } else if (sp.mode === 'curve') {
    const mark = (id) => presets.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.curve === id)));
    const graph = speedEditor({ points: sp.points, onChange: (pts, { live }) => { setSp({ mode: 'curve', curve: 'custom', points: pts, pitch: sp.pitch }, { live }); refresh(); if (!live) { ed.endDrag(); mark('custom'); } } });
    const presets = CURVES.map((cv) => h('button.curve', {
      type: 'button', dataset: { curve: cv.id }, 'aria-pressed': String(sp.curve === cv.id), title: cv.hint,
      onclick: () => { setSp({ mode: 'curve', curve: cv.id, points: cv.id === 'custom' ? sp.points : curvePoints(cv.id), pitch: sp.pitch }); ed.reinspect(); },
    }, curveThumb(cv.id === 'custom' ? [[0, 1], [0.3, 0.5], [0.6, 2.5], [1, 1]] : cv.points), h('span', cv.label)));
    time = (T) => {
      const seg = ed.program().parts.flatMap((x) => x.segments).find((s) => s.pieceKey === key && T >= s.progStart && T <= s.progStart + s.duration);
      graph.mark(seg ? clamp(seg.map.toSrc(seg.outOffset + (T - seg.progStart)) / Math.max(1e-6, len), 0, 1) : null);
    };
    time(ed.player.T);
    speed = [graph.el, h('div.curves', presets)];
  }

  const nudge = (side, dir) => {
    const at = side === 'start' ? p.start : p.end;
    ed.main((w) => ({ edit: trimPiece(w.edit, key, side, at + dir * ed.step(), D) }));
    ed.pickSource(side === 'start' ? p.end : p.start, side === 'start' ? 'end' : 'start');
  };
  const edge = (side, label) => {
    const at = side === 'start' ? p.start : p.end;
    const lim = trimLimits(ed.work().edit, key, side, D);
    return h('div.edge', h('span', label),
      h('button.tool.sm', { type: 'button', disabled: at - lim.min < 1e-3, 'aria-label': `${label} เลื่อนซ้าย ${ed.unitName()}`, onclick: () => nudge(side, -1) }, icon('chev1L', 15)),
      h('span.num', ed.fmt(at)),
      h('button.tool.sm', { type: 'button', disabled: lim.max - at < 1e-3, 'aria-label': `${label} เลื่อนขวา ${ed.unitName()}`, onclick: () => nudge(side, 1) }, icon('chev1R', 15)));
  };
  const all = ed.clips();
  const first = all[0]?.key === key;

  clear(body,
    title(ed.audioOnly ? 'คลิปเสียง' : 'คลิปวิดีโอ', tl.files[tl.locate(p.start + 0.01).index]?.name || ''),
    nameField(c.named ? c.name : '', c.name, (v) => ed.main((w) => ({ arrange: setClipName(w.arrange, key, v) }))),
    all.length > 1 ? h('div.order', h('span', `ท่อนที่ ${c.number} จาก ${all.length}`),
      [['first', 'toStart', 'ย้ายไปแรกสุด'], ['prev', 'chev1L', 'ย้ายไปก่อนหน้า'], ['next', 'chev1R', 'ย้ายไปถัดไป'], ['last', 'toEnd', 'ย้ายไปท้ายสุด']].map(([where, ic, label]) => h('button.tool.sm', { type: 'button', 'aria-label': label, 'data-tip': label, disabled: (where === 'first' || where === 'prev') ? c.number === 1 : c.number === all.length, onclick: () => { ed.moveTo(key, where); ed.reinspect(); } }, icon(ic, 15)))) : null,
    tick('ไม่เอาท่อนนี้ (ข้ามตอนเล่นและส่งออก)', c.off, () => ed.toggleOff(key)),
    section('ความเร็ว', mode, speed, sp.mode !== 'normal' ? h('p.hint', `${formatDuration(len)} → `, out) : null,
      sp.mode !== 'normal' ? tick('เสียงสูง-ต่ำตามความเร็ว', sp.pitch, (v) => { setSp({ ...sp, pitch: v }); ed.reinspect(); }) : null,
      sp.mode !== 'normal' && all.length > 1 ? h('button.link', { type: 'button', onclick: () => { ed.main((w) => ({ compose: all.reduce((acc, x) => K.setSpeed(acc, x.key, sp), w.compose) })); toast(`ใช้กับทั้ง ${all.length} คลิปแล้ว`); } }, `ใช้กับทุกคลิป (${all.length})`) : null),
    section(null, slider({ label: 'เสียงวิดีโอหลัก (ทุกคลิป)', min: 0, max: 2, step: 0.05, value: ed.compose().mainVolume ?? 1, fmt: pct, reset: 1, done: ed.endDrag, set: (v, o) => ed.change((k) => ({ ...k, mainVolume: v }), o) })),
    fold('main-more', 'เพิ่มเติม',
      edge('start', 'จุดเริ่ม'), edge('end', 'จุดจบ'),
      first || !p.leftMark ? null : tick('เริ่มเป็นไฟล์ใหม่ที่คลิปนี้', p.leftMark.split, (on) => { ed.main((w) => ({ edit: C.setSplit(w.edit, p.leftMark.id, on, on ? p.leftMark.label || (c.named ? c.name : `ตอนที่ ${ed.program().parts.length + 1}`) : p.leftMark.label) })); ed.reinspect(); }),
      !first && p.leftMark?.split ? h('label.field', h('span.lab', h('span', 'ชื่อไฟล์ช่วงนี้')), h('input', { type: 'text', value: p.leftMark.label || '', onchange: (e) => ed.main((w) => ({ edit: C.setMarkLabel(w.edit, p.leftMark.id, e.target.value) })) })) : null));
  return { time, refresh };
}

// ---------- text ----------
function textClip(body, ed, c) {
  const st = c.style || {};
  const { patch, done, range } = tools(ed, c.id);
  const font = K.FONTS.find((f) => f.id === st.font) || K.FONTS[1];
  const style = (p, o) => patch({ style: p }, o);
  const again = (fn) => (v) => { fn(v); ed.reinspect(); };
  const ta = h('textarea.big', { rows: 3, 'aria-label': 'ข้อความ', oninput: (e) => patch({ text: e.target.value }, { live: true }), onchange: done });
  ta.value = c.text || '';
  clear(body, title('ข้อความ'), ta,
    h('div.two',
      choice({ label: 'ฟอนต์', value: font.id, options: K.FONTS.map((f) => [f.id, f.label.replace(/ \(.*\)/, '')]), set: again((v) => { const f = K.FONTS.find((x) => x.id === v); style({ font: v, weight: f.weights.includes(st.weight) ? st.weight : f.weights[f.weights.length - 1] }); }) }),
      choice({ label: 'น้ำหนัก', value: st.weight || 600, options: font.weights.map((w) => [w, { 400: 'ปกติ', 600: 'หนา', 700: 'หนา', 800: 'หนามาก' }[w] || w]), set: (v) => style({ weight: +v }) })),
    range('ขนาด', 0.02, 0.2, 0.002, st.size || 0.05, (v) => String(Math.round(v * 1000)), null, { wrap: (v) => ({ style: { size: v } }) }),
    h('div.two.lead',
      colour({ label: 'สี', value: st.color || '#FFFFFF', done, set: (v, o) => style({ color: v }, o) }),
      h('div.field', h('span.lab', h('span', 'จัดวาง')), segmented(st.align || 'center', [['left', 'ซ้าย'], ['center', 'กลาง'], ['right', 'ขวา']], again((v) => style({ align: v })), 'จัดวาง'))),
    h('div.two',
      choice({ label: 'พื้นหลัง', value: st.bg || 'none', options: [['none', 'ไม่มี'], ['box', 'กล่อง'], ['bar', 'แถบข้าง']], set: again((v) => style({ bg: v, bgColor: st.bgColor || 'rgba(0,0,0,0.6)' })) }),
      st.bg && st.bg !== 'none' ? colour({ label: 'สีพื้น', value: st.bgColor || '#000000', alpha: true, done, set: (v, o) => style({ bgColor: v }, o) }) : h('span')),
    section('เคลื่อนไหว', h('div.two',
      choice({ label: 'ตอนเข้า', value: c.anim?.in || 'none', options: K.ANIMS_IN, set: (v) => patch({ anim: { in: v } }) }),
      choice({ label: 'ตอนออก', value: c.anim?.out || 'none', options: K.ANIMS_OUT, set: (v) => patch({ anim: { out: v } }) }))),
    fold('text-look', 'เปลี่ยนแบบสำเร็จรูป', h('div.presets', K.TEXT_PRESETS.map((p) => presetTile(p, () => { ed.change((k) => K.applyPreset(k, c.id, p.id)); ed.reinspect(); }, p.id === c.preset)))),
    fold('text-more', 'เพิ่มเติม',
      h('div.two', colour({ label: 'สีขอบ', value: st.stroke || '#000000', done, set: (v, o) => style({ stroke: v }, o) }),
        range('ขอบหนา', 0, 0.3, 0.01, st.strokeWidth || 0, (v) => (v ? v.toFixed(2) : 'ไม่มี'), null, { wrap: (v) => ({ style: { strokeWidth: v } }) })),
      st.bg === 'bar' ? colour({ label: 'สีเส้นข้าง', value: st.accent || '#FFD60A', done, set: (v, o) => style({ accent: v }, o) }) : null,
      tick('เงา', st.shadow, (v) => style({ shadow: v })),
      range('ความกว้างก่อนขึ้นบรรทัดใหม่', 0.1, 1, 0.01, c.box?.w ?? 0.9, pct, null, { wrap: (v) => ({ box: { w: v } }) }),
      range('ช่วงเคลื่อนไหวยาว', 0.1, 3, 0.05, c.anim?.dur || 0.35, secs, null, { wrap: (v) => ({ anim: { dur: v } }) }),
      timing(ed, c)));
  return {};
}

// ---------- picture, overlay video ----------
function pictureClip(body, ed, c) {
  const a = ed.assets.get(c.asset);
  const video = c.kind === 'video';
  const { patch, range } = tools(ed, c.id);
  const place = (label, box) => h('button.chip', { type: 'button', onclick: () => { patch({ box }); ed.reinspect(); } }, label);
  clear(body, title(video ? 'วิดีโอซ้อน' : 'ภาพ', a?.name),
    overlayName(ed, c, a),
    a ? null : relink(ed, c, video ? 'video/*,.mp4,.mov,.m4v,.webm' : 'image/*'),
    h('div.chips', place('เต็มจอ', { x: 0.5, y: 0.5, w: 1 }), place('ขวาบน', { x: 0.86, y: 0.14, w: 0.2 }), place('ขวาล่าง', { x: 0.75, y: 0.72, w: 0.42 }), place('ซ้ายล่าง', { x: 0.25, y: 0.72, w: 0.42 })),
    range('ขนาด', 0.03, 1.5, 0.005, c.box?.w ?? 0.5, pct, null, { wrap: (v) => ({ box: { w: v } }) }),
    range('ความทึบ', 0.05, 1, 0.01, c.opacity ?? 1, pct, 'opacity', { reset: 1 }),
    video ? (a && !a.hasAudio ? h('p.hint', 'ไฟล์นี้ไม่มีเสียง') : range('เสียง', 0, 2, 0.05, c.volume ?? 0, (v) => (v ? pct(v) : 'ปิด'), 'volume')) : null,
    h('p.hint', 'ลากบนภาพเพื่อย้าย ลากมุมเพื่อย่อขยาย'),
    fold('pic-more', 'เพิ่มเติม',
      range('ค่อย ๆ ปรากฏ', 0, 3, 0.1, c.fadeIn || 0, none, 'fadeIn', { reset: 0 }),
      range('ค่อย ๆ หาย', 0, 3, 0.1, c.fadeOut || 0, none, 'fadeOut', { reset: 0 }),
      timing(ed, c),
      video && a ? h('p.hint', `ไฟล์ยาว ${formatDuration(a.duration)} · เริ่มจากวินาทีที่ ${(c.offset || 0).toFixed(1)}`) : null));
  return {};
}

// ---------- music, voice ----------
function audioClip(body, ed, c) {
  const a = ed.assets.get(c.asset);
  const { patch, range } = tools(ed, c.id);
  const D = ed.program().duration;
  clear(body, title('เสียง', a?.name),
    overlayName(ed, c, a),
    a ? null : relink(ed, c, 'audio/*,.mp3,.m4a,.aac,.wav,.ogg,.opus,.flac'),
    range('ความดัง', 0, 2, 0.05, c.volume ?? 1, pct, 'volume', { reset: 1 }),
    section('เบาลงเมื่อมีคนพูด', segmented(c.duck || 'off', [['off', 'ไม่'], ['light', 'น้อย'], ['medium', 'กลาง'], ['strong', 'มาก']], (v) => { patch({ duck: v }); ed.reinspect(); }, 'เบาลงเมื่อมีคนพูด')),
    range('ค่อย ๆ ดังตอนเริ่ม', 0, 8, 0.1, c.fadeIn || 0, none, 'fadeIn', { reset: 0 }),
    range('ค่อย ๆ เบาตอนจบ', 0, 8, 0.1, c.fadeOut || 0, none, 'fadeOut', { reset: 0 }),
    c.start > 0.05 || c.start + c.duration < D - 0.1 ? h('button.btn.wide', { type: 'button', onclick: () => { ed.change((k) => K.trimClip(K.moveClip(k, c.id, 0), c.id, 'end', D, ed.mediaLength(c))); ed.reinspect(); } }, 'ใส่ตั้งแต่ต้นจนจบ') : null,
    fold('audio-more', 'เพิ่มเติม', timing(ed, c), a ? h('p.hint', `ไฟล์ยาว ${formatDuration(a.duration)} · เริ่มจากวินาทีที่ ${(c.offset || 0).toFixed(1)} (ลากขอบซ้ายของคลิปเพื่อข้ามช่วงต้น)`) : null));
  return {};
}
