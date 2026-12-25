// The editor: one screen for everything between opening a job and exporting it. Preview in the middle, what
// can be added on the left, settings of what is picked on the right, one timeline below.
//
// Changes go two ways. `main(fn)` changes the main track (cuts, order, speed): core/maintrack.js then moves
// overlays, music and the playhead along. `change(fn)` changes only the composition (text, pictures, sound).
import { h, clear, icon, toast, ask, busy } from './dom.js';
import { menuButton, clamp } from './controls.js';
import { ProgramPlayer } from './program-player.js';
import { EditorTimeline } from './editor-timeline.js';
import { PANELS } from './editor-panels.js';
import { inspect } from './editor-inspector.js';
import { openExport } from './export-dialog.js';
import { FrameSource } from '../media/frames.js';
import { kindOfFile } from '../render/assets.js';
import { formatTimecode, formatClockMs } from '../core/time.js';
import * as C from '../core/cuts.js';
import * as K from '../core/compose.js';
import * as M from '../core/maintrack.js';
import { locate, toProgram } from '../core/program.js';
import { nextSoundEdge } from '../core/textedit.js';
import { setClipName, setClipOn } from '../core/arrange.js';
import { captionClips } from '../core/captions.js';
import { canPickFiles, pickMedia, itemsFromDrop, isRecording, isTranscript } from '../io/folder.js';

const SHORTCUTS = [
  ['ตัด', [
    ['Ctrl + B หรือ C', 'แบ่งคลิปตรงตำแหน่งเล่น'],
    ['Q / W', 'ลบส่วนซ้าย / ขวาของตำแหน่งเล่น'],
    ['Delete', 'ลบสิ่งที่เลือก'],
    ['X', 'ไม่เอาท่อนนี้ / เอากลับ (ยังอยู่บน timeline แต่ไม่ส่งออก)'],
    ['F2', 'ตั้งชื่อ (หรือดับเบิลคลิกที่ชื่อ)'],
    ['Ctrl + D', 'ทำซ้ำข้อความ ภาพ หรือเสียง'],
    ['Ctrl + Z / Ctrl + Shift + Z', 'ย้อนกลับ / ทำซ้ำ'],
    ['T', 'ใส่ข้อความ'],
  ]],
  ['เล่น', [
    ['Space', 'เล่น / หยุด'],
    ['K / L', 'หยุด / เล่น (กด L ซ้ำเพื่อเร่ง)'],
    ['← / →', 'ขยับ 1 เฟรม (หรือ 10 ms, 1 ms ตามที่ตั้ง)'],
    ['Shift + ← / Shift + →', 'ขยับ 1 วินาที'],
    ['Ctrl + ← / Ctrl + →', 'ขยับ 10 วินาที'],
    ['↑ / ↓', 'รอยตัดก่อนหน้า / ถัดไป'],
    ['1 / 2', 'จุดที่เสียงเริ่มหรือหยุด ก่อนหน้า / ถัดไป'],
    ['Home / End', 'ต้น / ท้าย'],
  ]],
  ['Timeline', [
    ['Ctrl + = / Ctrl + -', 'ซูม (หรือ Ctrl + ล้อเมาส์)'],
    ['Ctrl + 0', 'พอดีจอ'],
    ['N', 'เปิด / ปิดแม่เหล็กดูดขอบ'],
    ['Esc', 'ยกเลิกการเลือก'],
  ]],
];

const pref = {
  get(k, d) { try { return localStorage.getItem(`clipcut.${k}`) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`clipcut.${k}`, v); } catch { /* private mode */ } },
};

export function mount(root, app) {
  const { store } = app;
  const tl = app.timeline();
  const SRC = tl.duration; // length of the recordings
  const audioOnly = tl.kind === 'audio';
  const fps = tl.fps || 30;
  let sel = null; // {type:'clip', id} | {type:'piece', key} | {type:'gap', id}
  const { resume } = app; // where the editor was, when it opens again for another set of recordings
  app.resume = null;

  // ---------- the work, and what is computed from it ----------
  const work = () => { const s = store.get(); return { edit: s.edit, arrange: s.arrange, compose: s.compose || K.emptyCompose() }; };
  let built = { key: null };
  function now() {
    const s = store.get();
    const key = [s.edit, s.arrange, s.compose?.speed];
    if (!built.key || key.some((v, i) => v !== built.key[i])) {
      const w = work();
      const { program } = M.buildWork(w, tl);
      built = { key, program, clips: M.mainClips(w, SRC), gaps: M.removedGaps(w, program, SRC) };
    }
    return built;
  }
  const program = () => now().program;
  const compose = () => work().compose;
  const D = () => program().duration;
  const layer = () => app.validLayers().waveform || null;
  const clip = (id) => compose().clips.find((c) => c.id === id) || null;
  const { mediaLength } = app;
  /** Main clips marked "ไม่เอา": playing jumps over them. */
  const skipped = () => new Set(now().clips.filter((c) => c.off).map((c) => c.key));
  let seen = { key: null };
  /** The composition as the picture shows it: with the transcript as captions when that is on. */
  function shownCompose() {
    const s = store.get();
    const c = compose();
    if (audioOnly || !c.captions?.on) return c;
    const key = [c, s.transcript, s.anchors, s.anchorMode, program()];
    if (!seen.key || key.some((v, i) => v !== seen.key[i])) seen = { key, compose: { ...c, clips: [...c.clips, ...captionClips(c.captions, program(), app.spans())] } };
    return seen.compose;
  }
  const source = () => locate(program(), player.T)?.src ?? 0;

  // ---------- steps and clocks ----------
  const UNITS = [
    ...(audioOnly ? [] : [{ id: 'frame', label: 'เฟรมภาพ', name: '1 เฟรม', size: 1 / fps }]),
    { id: '10ms', label: '10 ms', name: '10 ms', size: 0.01 },
    { id: '1ms', label: '1 ms', name: '1 ms', size: 0.001 },
  ];
  let unit = UNITS.find((u) => u.id === pref.get(`step.${tl.kind}`)) || UNITS[0];
  const frames = () => unit.id === 'frame';
  const grid = (t) => (frames() ? Math.round(t * fps) / fps : Math.round(t * 1000) / 1000);
  const fmt = (t) => (frames() ? formatTimecode(t, fps) : formatClockMs(t));

  // ---------- changing the work ----------
  let base = null;      // the work and playhead before a live drag began
  let goTo = null;      // where the playhead belongs after a change to the main track
  let own = [];         // state the inspector itself just made: it must not be rebuilt for that
  const refs = () => { const s = store.get(); return [s.edit, s.arrange, s.compose]; };

  function main(fn, { live = false, at = null } = {}) {
    const from = base || { work: work(), at: player.T };
    if (live) base = from;
    const patch = fn(from.work);
    if (!patch || Object.keys(patch).every((k) => patch[k] === from.work[k])) { if (!live) base = null; return false; }
    const r = M.settleMain(from.work, patch, { timeline: tl, at: at ?? from.at, mediaLength });
    goTo = r.at;
    app.commitWork(r.work, { live });
    if (!live) base = null;
    return true;
  }
  const change = (fn, opts) => app.commitWork({ compose: fn(compose()) }, opts);
  const endDrag = () => { base = null; app.endDrag(); };

  // ---------- preview ----------
  const canvas = h('canvas.view-canvas');
  const handles = ['nw', 'ne', 'sw', 'se'].map((k) => h(`span.grip.${k}`, { dataset: { corner: k } }));
  const selBox = h('div.view-sel', { hidden: true }, handles);
  const guideV = h('div.view-guide.v');
  const guideH = h('div.view-guide.h');
  const frame = h('div.view-frame', canvas, guideV, guideH, selBox);
  const stage = h(`div.stage${audioOnly ? '.audio' : ''}`, frame, audioOnly ? h('div.audio-face', icon('music', 34), h('strong', tl.files.map((f) => f.name).join(' + '))) : null);
  const hidden = h('div.hidden-media', { 'aria-hidden': 'true' });
  const player = new ProgramPlayer({ canvas, host: hidden, urls: store.get().videos.map((v) => v.url), audioOnly });
  /** The picture as large as fits, in its own shape. */
  function fitStage() {
    if (audioOnly) return;
    const s = player.size || { width: 16, height: 9 };
    const W = stage.clientWidth;
    const H = stage.clientHeight;
    if (!W || !H) return;
    const k = Math.min(W / s.width, H / s.height);
    frame.style.width = `${Math.floor(s.width * k)}px`;
    frame.style.height = `${Math.floor(s.height * k)}px`;
    player.resize();
  }
  player.addEventListener('size', () => { fitStage(); if (!sel && inspector) showInspector(); });

  const tool = (ic, tip, onclick, label = null, cls = '') => h(`button.tool${cls}`, { type: 'button', onclick, 'aria-label': tip.split(' · ')[0], 'data-tip': tip }, icon(ic, 18), label);
  const clock = h('span.clock', h('b'), h('span'));
  const playBtn = h('button.play', { type: 'button', onclick: () => player.toggle(), 'aria-label': 'เล่น / หยุด', 'data-tip': 'เล่น / หยุด · Space' }, icon('play', 22));
  const rate = h('select.rate', { 'aria-label': 'ความเร็วตอนดู', 'data-tip': 'ความเร็วตอนดู (ไม่มีผลกับไฟล์)', onchange: (e) => setRate(Number(e.target.value)) }, [0.5, 1, 1.5, 2, 4].map((r) => h('option', { value: r, selected: r === 1 }, `${r}×`)));
  function setRate(r) { player.setSpeed(r); rate.value = String(r); }
  const transport = h('div.transport', clock,
    h('div.transport-mid', tool('chev1L', 'ถอย 1 เฟรม · ←', () => step(-1)), playBtn, tool('chev1R', 'ไปข้างหน้า 1 เฟรม · →', () => step(1))),
    h('div.transport-end', rate, audioOnly ? null : tool('full', 'เต็มจอ', () => (document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen?.()))));

  function step(n) {
    player.pause();
    const f = unit.size;
    // a hair inside the frame, so the picture shown is the one the clock says
    player.seek((Math.round(player.T / f) + n) * f + (frames() ? 0.25 * f : 0));
  }

  // ---------- timeline ----------
  const timeline = new EditorTimeline({
    onSeek: (T) => player.seek(T),
    onSelect: (s) => select(s),
    onMove: (id, start, track) => change((c) => K.moveClip(c, id, start, track), { live: true }),
    onTrim: (id, side, T) => change((c) => K.trimClip(c, id, side, T, mediaLength(clip(id) || {})), { live: true }),
    onDragEnd: endDrag,
    trimRange: (key, side) => { const lim = M.trimLimits(work().edit, key, side, SRC); return { min: edgeTime(key, side, lim.min), max: edgeTime(key, side, lim.max) }; },
    onTrimMain(key, side, T, done) {
      const src = edgeSource(key, side, T);
      const c = now().clips.find((x) => x.key === key);
      if (!c) return;
      if (!done) {
        const at = tl.locate(clamp(side === 'end' ? src - 1 / fps : src, 0, SRC - 0.01));
        player.peek(at.index, at.local);
        return;
      }
      player.seek(player.T); // back from showing the edge
      main((w) => ({ edit: M.trimPiece(w.edit, key, side, src, SRC) }));
      pickSource(side === 'start' ? c.end : c.start, side === 'start' ? 'end' : 'start');
    },
    onReorder: (key, before) => { main((w) => ({ arrange: M.moveClipBefore(w, key, before, SRC) })); },
    onMute: () => { const v = compose().mainVolume ?? 1; change((c) => ({ ...c, mainVolume: v > 0 ? 0 : 1 })); },
    onDropFiles: (dt, at) => itemsFromDrop(dt).then((items) => addItems(items, { ...at, T: Math.min(at.T, D()) })),
    onRename: (s, name) => {
      if (s.type === 'piece') main((w) => ({ arrange: setClipName(w.arrange, s.key, name) }));
      else change((c) => K.updateClip(c, s.id, { name: name.replace(/\s+/g, ' ').trim() || undefined }));
    },
    onEditText: (id) => { select({ type: 'clip', id }); const ta = inspBody.querySelector('textarea'); ta?.focus(); ta?.select(); },
  });

  /** Program time of a clip's edge if that edge were at source time t (t may lie in removed material next to it). */
  function edgeTime(key, side, t) {
    const segs = program().parts.flatMap((p) => p.segments).filter((s) => s.pieceKey === key);
    if (!segs.length) return 0;
    const a = segs[0];
    const b = segs[segs.length - 1];
    if (t < a.srcStart) return a.progStart - (a.srcStart - t) / a.map.speed(a.srcStart - a.pieceStart);
    if (t > b.srcEnd) return b.progStart + b.duration + (t - b.srcEnd) / b.map.speed(b.srcEnd - b.pieceStart);
    const s = segs.find((x) => t <= x.srcEnd) || b;
    return s.progStart + s.map.toOut(t - s.pieceStart) - s.outOffset;
  }
  function edgeSource(key, side, T) {
    const segs = program().parts.flatMap((p) => p.segments).filter((s) => s.pieceKey === key);
    const a = segs[0];
    const b = segs[segs.length - 1];
    let t;
    if (T < a.progStart) t = a.srcStart - (a.progStart - T) * a.map.speed(a.srcStart - a.pieceStart);
    else if (T > b.progStart + b.duration) t = b.srcEnd + (T - b.progStart - b.duration) * b.map.speed(b.srcEnd - b.pieceStart);
    else { const s = segs.find((x) => T <= x.progStart + x.duration + 1e-9) || b; t = s.pieceStart + s.map.toSrc(s.outOffset + (T - s.progStart)); }
    const lim = M.trimLimits(work().edit, key, side, SRC);
    return t <= lim.min + 0.002 ? lim.min : t >= lim.max - 0.002 ? lim.max : clamp(grid(t), lim.min, lim.max);
  }

  const undoBtn = tool('undo', 'ย้อนกลับ · Ctrl Z', () => app.undo());
  const redoBtn = tool('redo', 'ทำซ้ำ · Ctrl Shift Z', () => app.redo());
  const delBtn = tool('trash', 'ลบสิ่งที่เลือก · Delete', () => remove(), h('span', 'ลบ'));
  const offBtn = tool('ban', 'ไม่เอาท่อนนี้: ข้ามตอนเล่นและส่งออก · X', () => toggleOff(), h('span', 'ไม่เอา'));
  const snapBtn = tool('magnet', 'ดูดเข้าหาขอบคลิป · N', () => toggleSnap(), null, '.on');
  const more = menuButton(icon('more', 18), () => [
    { head: 'ปุ่ม ← → ขยับทีละ' },
    ...UNITS.map((u) => ({ label: u.label, on: u === unit, run: () => setUnit(u) })),
    null,
    { label: 'ไปขอบเสียงก่อนหน้า', icon: 'edgeL', kbd: '1', run: () => soundEdge(-1) },
    { label: 'ไปขอบเสียงถัดไป', icon: 'edgeR', kbd: '2', run: () => soundEdge(1) },
    null,
    { label: 'ฟังเสียงในไฟล์ใหม่', icon: 'ear', run: () => app.remeasure() },
    { label: 'ปุ่มลัดทั้งหมด', icon: 'keyboard', kbd: '?', run: showKeys },
  ], { tip: 'เพิ่มเติม', up: true });
  const toolbar = h('div.toolbar',
    h('div.tools', undoBtn, redoBtn, h('span.sep'),
      tool('cutHere', 'แบ่งตรงตำแหน่งเล่น · Ctrl B', () => split(), h('span', 'แบ่ง')),
      tool('dropLeft', 'ลบส่วนซ้ายของตำแหน่งเล่น · Q', () => drop('left'), h('span', 'ลบซ้าย')),
      tool('dropRight', 'ลบส่วนขวาของตำแหน่งเล่น · W', () => drop('right'), h('span', 'ลบขวา')),
      delBtn, offBtn),
    h('div.tools', snapBtn, h('span.sep'),
      tool('minus', 'ซูมออก · Ctrl −', () => timeline.zoomOut()), timeline.slider, tool('plus', 'ซูมเข้า · Ctrl +', () => timeline.zoomIn()),
      tool('fit', 'พอดีจอ · Ctrl 0', () => timeline.fit()), more));

  // ---------- the frame around it ----------
  const jobName = h('button.job-title', { type: 'button', title: 'เปลี่ยนชื่องาน', onclick: renameJob });
  const saved = h('span.saved');
  const header = h('header.ed-top',
    h('button.home-btn', { type: 'button', onclick: () => app.goHome(), 'aria-label': 'กลับหน้ารายการงาน', 'data-tip-below': 'งานทั้งหมด' }, icon('arrowLeft', 17), h('img', { src: './icons/favicon.svg', alt: '', width: 24, height: 24 })),
    h('div.ed-title', jobName, saved),
    h('button.btn.primary.export-btn', { type: 'button', onclick: exportNow }, icon('share', 16), 'ส่งออก'));

  const panelBody = h('div.panel-body');
  const inspBody = h('div.panel-body');
  const tabs = PANELS.filter((p) => !(audioOnly && p.video));
  let panelId = pref.get('panel', 'media');
  if (panelId && !tabs.some((p) => p.id === panelId)) panelId = 'media';
  let panel = null;
  const badge = h('span.badge', { hidden: true });
  const rail = h('nav.rail', { 'aria-label': 'เครื่องมือ' }, tabs.map((p) => h('button', { type: 'button', dataset: { panel: p.id }, onclick: () => pickPanel(p.id) }, icon(p.icon, 20), h('span', p.label), p.id === 'silence' ? badge : null)));
  const left = h('aside.panel.left', panelBody);
  const tlBox = h('section.tl-box', toolbar, timeline.el);
  const grab = h('div.divider', { role: 'separator', 'aria-orientation': 'horizontal', 'aria-label': 'ปรับความสูงของ timeline' });
  const editor = h('div.editor', header,
    h('div.ed-main', rail, left, h('section.view', stage, transport), h('aside.panel.right', inspBody)),
    grab, tlBox, hidden);
  root.append(editor);

  // height of the timeline
  const setTall = (px) => { const v = clamp(px, 190, Math.max(220, innerHeight - 330)); editor.style.setProperty('--tl-h', `${v}px`); return v; };
  setTall(Number(pref.get('tlHeight', clamp(Math.round(innerHeight * 0.37), 272, 400))));
  grab.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grab.setPointerCapture(e.pointerId);
    const y0 = e.clientY;
    const h0 = tlBox.offsetHeight;
    const move = (ev) => { pref.set('tlHeight', setTall(h0 + y0 - ev.clientY)); };
    const up = () => { grab.removeEventListener('pointermove', move); grab.removeEventListener('pointerup', up); };
    grab.addEventListener('pointermove', move);
    grab.addEventListener('pointerup', up);
  });

  function renameJob() {
    const old = store.get().jobName;
    const input = h('input.job-title-input', { type: 'text', value: old, 'aria-label': 'ชื่องาน', maxlength: 120 });
    let done = false;
    const finish = (ok) => { if (done) return; done = true; input.replaceWith(jobName); if (ok) app.setJobName(input.value); };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') { e.stopPropagation(); finish(false); } });
    input.addEventListener('blur', () => finish(true));
    jobName.replaceWith(input);
    input.focus();
    input.select();
  }

  // ---------- commands ----------
  /** Cut in two at the playhead: the picked text/picture/sound if the playhead is on it, otherwise the main track. */
  function split() {
    if (sel?.type === 'clip') {
      const { compose: next, id } = K.splitClip(compose(), sel.id, player.T);
      if (id) { app.commitWork({ compose: next }); select({ type: 'clip', id }); return; }
    }
    const loc = locate(program(), player.T);
    if (!loc) return;
    const before = store.get().edit;
    const r = C.addMark(before, grid(loc.src), SRC);
    if (!r.id || r.edit === before) { toast('ตรงนี้เป็นขอบคลิปอยู่แล้ว'); return; }
    main(() => ({ edit: r.edit }));
    select({ type: 'piece', key: r.id });
  }

  /** Remove what lies left or right of the playhead, in the picked clip or the main track. */
  function drop(side) {
    const T = player.T;
    if (sel?.type === 'clip') {
      const c = clip(sel.id);
      if (c && T > c.start + 0.05 && T < c.start + c.duration - 0.05) { change((k) => K.trimClip(k, c.id, side === 'left' ? 'start' : 'end', T, mediaLength(c))); return; }
    }
    const loc = locate(program(), T);
    if (!loc) return;
    if (!main((w) => ({ edit: M.trimToPlayhead(w.edit, grid(loc.src), side, SRC) }))) toast(side === 'left' ? 'ไม่มีอะไรทางซ้ายในคลิปนี้' : 'ไม่มีอะไรทางขวาในคลิปนี้');
  }

  function remove() {
    if (panel?.remove?.()) return;
    if (sel?.type === 'clip') { const { id } = sel; select(null); change((c) => K.removeClip(c, id)); return; }
    if (sel?.type === 'piece') { const { key } = sel; select(null); main((w) => ({ edit: M.removePiece(w.edit, key) })); return; }
    if (!sel) toast('คลิกเลือกคลิปที่จะลบก่อน');
  }

  /** Leave a main clip out of the result, or take it back. It stays on the timeline. */
  function toggleOff(key = sel ? (sel.type === 'piece' ? sel.key : null) : locate(program(), player.T)?.seg.pieceKey) {
    const c = now().clips.find((x) => x.key === key);
    if (!c) { toast('ใช้กับคลิปหลัก ถ้าไม่เอาข้อความ ภาพ หรือเสียง ให้กดลบ'); return; }
    main((w) => ({ arrange: setClipOn(w.arrange, key, c.off) }));
    toast(c.off ? `เอา “${c.name}” กลับมาแล้ว` : `ไม่เอา “${c.name}” ข้ามตอนเล่นและส่งออก · กด X อีกครั้งเพื่อเอากลับ`);
  }

  function rename() {
    if (sel?.type === 'clip' && clip(sel.id)?.kind === 'text') { inspBody.querySelector('textarea')?.focus(); return; }
    if (sel?.type === 'clip' || sel?.type === 'piece') { timeline.rename(sel); return; }
    toast('คลิกเลือกคลิปที่จะตั้งชื่อก่อน');
  }

  /** Move a main clip in the order: 'first' | 'prev' | 'next' | 'last'. */
  function moveTo(key, where) {
    const list = now().clips;
    const i = list.findIndex((c) => c.key === key);
    const before = { first: list[0], prev: list[i - 1], next: list[i + 2], last: null }[where]?.key ?? null;
    if (i < 0 || before === key) return;
    main((w) => ({ arrange: M.moveClipBefore(w, key, before, SRC) }));
    const seg = program().parts.flatMap((p) => p.segments).find((x) => x.pieceKey === key);
    if (seg) goTo = seg.progStart;
  }

  function duplicate() {
    const c = sel?.type === 'clip' ? clip(sel.id) : null;
    if (!c) { toast('ทำซ้ำได้เฉพาะข้อความ ภาพ และเสียง'); return; }
    const { id: _id, track: _t, ...rest } = c;
    const r = K.addClip(compose(), JSON.parse(JSON.stringify({ ...rest, start: c.start + c.duration })));
    app.commitWork({ compose: r.compose });
    select({ type: 'clip', id: r.id });
  }

  function gotoEdit(dir) {
    const T = player.T;
    const pts = [...new Set([0, D(), ...timeline.groups.flatMap((g) => [g.start, g.end])])].sort((a, b) => a - b);
    const t = dir > 0 ? pts.find((x) => x > T + 0.02) : [...pts].reverse().find((x) => x < T - 0.02);
    if (t != null) player.seek(t);
  }

  /** Where sound starts or stops, before or after the playhead (needs the waveform). */
  function soundEdge(dir) {
    const wf = layer();
    if (!wf) { toast('กำลังวัดเสียงอยู่ รอสักครู่'); return; }
    let g = source();
    for (let i = 0; i < 400; i++) {
      const e = nextSoundEdge(wf, g, dir);
      if (!e) break;
      const T = toProgram(program(), e.t);
      if (T != null && (T - player.T) * dir > 0.002) { player.pause(); player.seek(T); toast(e.kind === 'on' ? 'เสียงเริ่ม' : 'เสียงหยุด', 'info', 900); return; }
      g = e.t;
    }
    toast(dir > 0 ? 'ไม่มีขอบเสียงถัดไปแล้ว' : 'ไม่มีขอบเสียงก่อนหน้าแล้ว');
  }

  function toggleSnap() {
    timeline.snapOn = !timeline.snapOn;
    snapBtn.classList.toggle('on', timeline.snapOn);
    snapBtn.setAttribute('aria-pressed', String(timeline.snapOn));
  }
  function setUnit(u) {
    unit = u;
    pref.set(`step.${tl.kind}`, u.id);
    showTime();
    showInspector();
  }

  function showKeys() {
    const keys = (k) => k.split(' / ').map((x, i) => [i ? ' / ' : null, x.split(' หรือ ').map((z, n) => [n ? ' หรือ ' : null, z.split(' + ').map((y, j) => [j ? ' + ' : null, h('kbd', y)])])]);
    ask({ title: 'ปุ่มลัด', body: h('div.keys', SHORTCUTS.map(([name, rows]) => h('section', h('h3', name), h('dl', rows.map(([k, d]) => [h('dt', keys(k)), h('dd', d)]))))), buttons: [{ label: 'ปิด', value: true, kind: 'primary' }] });
  }

  async function exportNow() {
    player.pause();
    await openExport(app, { poster: () => (audioOnly ? null : canvas) });
  }

  // ---------- adding ----------
  const ACCEPT = { image: 'image/png,image/jpeg,image/webp,image/gif', video: 'video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm', audio: 'audio/*,.mp3,.m4a,.aac,.wav,.ogg,.opus,.flac' };
  const picker = h('input', {
    type: 'file', multiple: true, hidden: true,
    onchange: () => {
      const files = [...picker.files];
      picker.value = '';
      if (picker.dataset.kind) addFiles(files, player.T); else addItems(files.map((file) => ({ file })));
    },
  });
  hidden.append(picker);
  /** Media laid over or under the main track. */
  const pick = (kind) => { picker.accept = ACCEPT[kind]; picker.dataset.kind = kind; picker.click(); };
  /** Anything: the kind of file decides where it goes. With file handles where possible, so the job can be reopened. */
  async function pickAny() {
    if (!canPickFiles()) { picker.accept = `${ACCEPT.video},${ACCEPT.audio},${ACCEPT.image},.srt,.vtt,.docx,.txt`; picker.dataset.kind = ''; picker.click(); return; }
    let items;
    try { items = await pickMedia(); } catch (e) { if (e.name !== 'AbortError') toast(`เปิดไฟล์ไม่ได้: ${e.message}`, 'error'); return; }
    await addItems(items);
  }

  /**
   * Files from the button or a drop. Recordings join the main track, sound goes under it, pictures over it,
   * captions and transcripts to "บทพูด". zone 'over' = dropped above the main track: video becomes picture in picture.
   */
  async function addItems(items, { T = player.T, zone = null, before = null } = {}) {
    const texts = items.filter((x) => isTranscript(x.file.name));
    const recordings = items.filter((x) => isRecording(x.file.name, tl.kind) && zone !== 'over' && !(audioOnly && zone === 'under'));
    const rest = items.filter((x) => !texts.includes(x) && !recordings.includes(x));
    const under = store.get().videos[locate(program(), T)?.seg.fileIndex]?.id || null;
    const whose = zone ? { at: under } : { guess: under }; // captions dropped on a clip belong to it; from the button: ask
    if (rest.length) await addFiles(rest.map((x) => x.file), T);
    if (texts.length) pref.set('panel', 'words');
    if (recordings.length) {
      const ahead = before && now().clips.find((c) => c.key === before);
      const b = busy(recordings.length > 1 ? `กำลังเพิ่ม ${recordings.length} คลิป…` : `กำลังเพิ่ม ${recordings[0].file.name}…`);
      let keys = [];
      try { keys = await app.addRecordings(recordings, { before }); } finally { b.close(); }
      // from here on this editor is gone: another one is open for the longer timeline
      if (keys.length) toast(`เพิ่ม ${keys.length > 1 ? `${keys.length} คลิป` : `“${recordings[0].file.name}”`} ${ahead ? `ไว้หน้า “${ahead.name}” แล้ว` : 'ไว้ท้ายสุดแล้ว'} ลากคลิปเพื่อย้ายที่`);
    }
    for (const x of texts) {
      const n = await app.addTranscript(x.file, whose);
      if (n) toast(`อ่าน “${x.file.name}” แล้ว ${n} บรรทัด`, 'success');
    }
    if (texts.length && !recordings.length) openPanel('words');
  }

  /** Where a new clip of this length starts: at the playhead, moved back so it ends inside the video. */
  const startFor = (T, dur) => Math.max(0, Math.min(T, D() - Math.min(dur, D())));

  function put(c) {
    const r = K.addClip(compose(), c);
    app.commitWork({ compose: r.compose });
    select({ type: 'clip', id: r.id });
    return r.id;
  }

  function addText(presetId) {
    const c = K.textClipFromPreset(presetId);
    c.start = startFor(player.T, c.duration);
    put(c);
    player.seek(Math.max(player.T, c.start + Math.min(0.6, c.duration / 2)));
    const ta = inspBody.querySelector('textarea');
    ta?.focus();
    ta?.select();
  }

  async function addFiles(files, T) {
    for (const file of files) {
      const kind = kindOfFile(file);
      if (!kind) { toast(`ใส่ ${file.name} ไม่ได้ ใช้รูป (png, jpg) วิดีโอ (mp4, mov) หรือเสียง (mp3, m4a, wav)`, 'error', 7000); continue; }
      if (audioOnly && kind !== 'audio') { toast('งานเสียงใส่ได้เฉพาะไฟล์เสียง', 'error'); continue; }
      const b = busy(`กำลังเพิ่ม ${file.name}…`);
      let a;
      try { a = await app.assets.add(file); } catch (e) { toast(`ใส่ ${file.name} ไม่ได้: ${e.message}`, 'error', 7000); continue; } finally { b.close(); }
      const total = D();
      if (kind === 'image') {
        const s = player.size;
        const slide = s && a.width >= 640 && Math.abs(a.width / a.height - s.width / s.height) < 0.08; // the shape of the video: a full picture
        const dur = Math.min(5, total) || 5;
        put({ kind, asset: a.id, start: startFor(T, dur), duration: dur, box: slide ? { x: 0.5, y: 0.5, w: 1 } : { x: 0.86, y: 0.14, w: 0.2 }, opacity: 1, fadeIn: 0, fadeOut: 0 });
      } else if (kind === 'video') {
        const dur = Math.max(0.5, Math.min(a.duration || 5, total || 5));
        put({ kind, asset: a.id, start: startFor(T, dur), duration: dur, offset: 0, box: { x: 0.75, y: 0.72, w: 0.42 }, opacity: 1, volume: 0, fadeIn: 0, fadeOut: 0 });
      } else {
        const at = T > total - 1 ? 0 : T;
        const dur = Math.max(0.5, Math.min(a.duration || 5, Math.max(1, total - at)));
        put({ kind, asset: a.id, start: at, duration: dur, offset: 0, volume: 0.8, fadeIn: Math.min(0.5, dur / 4), fadeOut: Math.min(2, dur / 4), duck: 'medium' });
      }
    }
  }
  // dropped anywhere else than on the timeline: the same as the button
  editor.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); e.stopPropagation(); } });
  editor.addEventListener('drop', (e) => { if (!e.dataTransfer?.types?.includes('Files')) return; e.preventDefault(); e.stopPropagation(); itemsFromDrop(e.dataTransfer).then((items) => addItems(items)); });

  // ---------- selection ----------
  const sameSel = (a, b) => a === b || (!!a && !!b && a.type === b.type && (a.id ?? a.key) === (b.id ?? b.key));
  function select(next) {
    if (!sameSel(sel, next)) {
      sel = next;
      editor.classList.toggle('has-sel', !!sel);
      if (next) panel?.escape?.();
      showInspector();
      panel?.update?.();
    }
    showTools();
    syncTimeline();
    player.draw();
  }
  function showTools() {
    delBtn.disabled = !sel || sel.type === 'gap';
    offBtn.disabled = !!sel && sel.type !== 'piece';
    const off = sel?.type === 'piece' && !!now().clips.find((c) => c.key === sel.key)?.off;
    offBtn.setAttribute('aria-pressed', String(off));
    offBtn.lastChild.textContent = off ? 'เอากลับ' : 'ไม่เอา';
  }
  /** Pick the main clip that starts or ends at source time t (its key changes when its head is trimmed). */
  function pickSource(t, side) {
    const c = now().clips.find((x) => Math.abs(x[side] - t) < 0.02);
    select(c ? { type: 'piece', key: c.key } : null);
  }

  // ---------- picking and dragging on the picture ----------
  let hold = null;
  frame.addEventListener('pointerdown', (e) => {
    if (audioOnly || e.button !== 0) return;
    const r = canvas.getBoundingClientRect();
    const k = canvas.width / r.width;
    const px = (e.clientX - r.left) * k;
    const py = (e.clientY - r.top) * k;
    const corner = e.target.dataset?.corner;
    let hit = corner && sel?.type === 'clip' ? player.hits.find((x) => x.id === sel.id) : null;
    for (let i = player.hits.length - 1; i >= 0 && !hit; i--) { const b = player.hits[i]; if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) hit = b; }
    const c = hit && clip(hit.id);
    if (!c) { select(null); return; }
    e.preventDefault();
    player.pause();
    select({ type: 'clip', id: c.id });
    frame.setPointerCapture(e.pointerId);
    hold = { id: c.id, corner, x0: px, y0: py, box: { x: 0.5, y: 0.5, w: 0.5, ...c.box }, size: c.style?.size || 0.05, moved: false };
  });
  frame.addEventListener('pointermove', (e) => {
    if (!hold) return;
    const r = canvas.getBoundingClientRect();
    const k = canvas.width / r.width;
    const dx = (e.clientX - r.left) * k - hold.x0;
    const dy = (e.clientY - r.top) * k - hold.y0;
    if (!hold.moved && Math.hypot(dx, dy) < 3 * k) return;
    hold.moved = true;
    const c = clip(hold.id);
    if (!c) return;
    const { width: W, height: H } = canvas;
    const { box } = hold;
    if (hold.corner) {
      // corners scale around the centre: text grows its letters, pictures their width
      const d0 = Math.hypot(hold.x0 - box.x * W, hold.y0 - box.y * H) || 1;
      const f = clamp(Math.hypot(hold.x0 + dx - box.x * W, hold.y0 + dy - box.y * H) / d0, 0.15, 6);
      const patch = c.kind === 'text' ? { style: { size: clamp(hold.size * f, 0.015, 0.3) }, box: { w: clamp(box.w * f, 0.1, 1) } } : { box: { w: clamp(box.w * f, 0.03, 2) } };
      change((x) => K.updateClip(x, c.id, patch), { live: true });
      return;
    }
    let x = clamp(box.x + dx / W, 0, 1);
    let y = clamp(box.y + dy / H, 0, 1);
    const cx = Math.abs(x - 0.5) < 0.012;
    const cy = Math.abs(y - 0.5) < 0.012;
    if (cx) x = 0.5;
    if (cy) y = 0.5;
    guideV.classList.toggle('on', cx);
    guideH.classList.toggle('on', cy);
    change((k2) => K.updateClip(k2, c.id, { box: { x: +x.toFixed(4), y: +y.toFixed(4) } }), { live: true });
  });
  const letGo = () => { if (hold?.moved) endDrag(); hold = null; guideV.classList.remove('on'); guideH.classList.remove('on'); };
  frame.addEventListener('pointerup', letGo);
  frame.addEventListener('pointercancel', letGo);
  frame.addEventListener('dblclick', () => inspBody.querySelector('textarea')?.focus());

  /** The selection box over the picture, where the picked overlay was drawn. */
  player.addEventListener('draw', () => {
    const hit = sel?.type === 'clip' ? player.hits.find((x) => x.id === sel.id) : null;
    selBox.hidden = !hit || audioOnly;
    if (selBox.hidden) return;
    const k = canvas.clientWidth / canvas.width;
    Object.assign(selBox.style, { left: `${hit.x * k}px`, top: `${hit.y * k}px`, width: `${hit.w * k}px`, height: `${hit.h * k}px` });
  });

  // ---------- panels ----------
  let bandList = [];
  let hotBand = null;
  /** Mark stretches of the recording on the main track (suggested cuts). */
  function bands(list, hot = null) { bandList = list; hotBand = hot; syncTimeline(); }
  function bandTimes() {
    const segs = program().parts.flatMap((p) => p.segments);
    const out = [];
    for (const b of bandList) {
      for (const s of segs) {
        const a = Math.max(b.start, s.srcStart);
        const z = Math.min(b.end, s.srcEnd);
        if (z - a < 0.01) continue;
        const at = (g) => s.progStart + s.map.toOut(g - s.pieceStart) - s.outOffset;
        out.push({ a: at(a), b: at(z), hot: !!hotBand && hotBand.start === b.start });
      }
    }
    return out;
  }

  const ed = {
    app, tl, audioOnly, player, assets: app.assets,
    work, program, compose, clip, mediaLength, layer, source, grid, fmt,
    clips: () => now().clips, gaps: () => now().gaps, selection: () => sel, step: () => unit.size, unitName: () => unit.name,
    main, change, endDrag, select, pickSource, addText, pick, pickAny, addItems, toggleOff, moveTo, bands,
    seek: (T) => player.seek(T), play: (T) => { player.seek(T); player.play(); }, redraw: () => { player.setCompose(shownCompose(), app.assets, layer()); syncTimeline(); showInspector(); },
    reinspect: () => showInspector(),
  };
  // what the inspector changes itself does not rebuild it (a field keeps its cursor, a slider its grip)
  const edInspector = { ...ed, main: (...a) => { const r = main(...a); own = refs(); return r; }, change: (...a) => { change(...a); own = refs(); }, toggleOff: (key) => { toggleOff(key); own = refs(); showTools(); } };

  let inspector = null;
  function showInspector() {
    const top = inspBody.scrollTop;
    const was = inspBody.dataset.for;
    const id = sel ? `${sel.type}:${sel.id ?? sel.key}` : '';
    inspBody.dataset.for = id;
    own = refs(); // built from the state as it is now
    inspector = inspect(inspBody, edInspector);
    inspBody.scrollTop = was === id ? top : 0;
  }

  function pickPanel(id) {
    // small window: the settings of the picked clip stand where the panel goes (css/app.css)
    if (sel && panelId && matchMedia('(max-width: 1000px)').matches) { select(null); if (panelId !== id) openPanel(id); return; }
    openPanel(panelId === id ? '' : id);
  }

  function openPanel(id) {
    panelId = id;
    pref.set('panel', id);
    panel?.dispose?.();
    panel = null;
    editor.classList.toggle('no-panel', !id);
    rail.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.panel === id)));
    clear(panelBody);
    panelBody.scrollTop = 0;
    if (id) panel = tabs.find((p) => p.id === id).mount(panelBody, ed);
    requestAnimationFrame(fitStage);
  }

  // ---------- keyboard ----------
  const RATES = [1, 1.5, 2, 4];
  function onKey(e) {
    if (e.target.closest?.('input:not([type=range]):not([type=checkbox]), textarea, select, [contenteditable]') || document.querySelector('dialog[open]')) return;
    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    const { shiftKey: shift, altKey: alt } = e;
    // letters by their place on the keyboard, so shortcuts work with the Thai layout on too
    const letter = /^Key[A-Z]$/.test(e.code || '') ? e.code[3].toLowerCase() : k.length === 1 ? k.toLowerCase() : '';
    const run = (fn) => { e.preventDefault(); fn(); };
    if (ctrl && letter === 'z') return run(() => (shift ? app.redo() : app.undo()));
    if (ctrl && letter === 'y') return run(() => app.redo());
    if (ctrl && (k === '=' || k === '+')) return run(() => timeline.zoomIn());
    if (ctrl && (k === '-' || k === '_')) return run(() => timeline.zoomOut());
    if (ctrl && (k === '0' || e.code === 'Digit0')) return run(() => timeline.fit());
    if (ctrl && letter === 'b') return run(split);
    if (ctrl && letter === 'd') return run(duplicate);
    if (k === 'ArrowLeft' || k === 'ArrowRight') {
      if (alt) return undefined; // Alt+arrow is the browser's back/forward
      const dir = k === 'ArrowLeft' ? -1 : 1;
      return run(() => (ctrl ? player.seek(player.T + dir * 10) : shift ? player.seek(player.T + dir) : step(dir)));
    }
    if (ctrl || alt) return undefined; // leave other browser shortcuts alone
    if (k === 'ArrowUp' || k === 'ArrowDown') return run(() => gotoEdit(k === 'ArrowUp' ? -1 : 1));
    if (k === ' ') return run(() => { document.activeElement?.blur?.(); player.toggle(); });
    if (k === 'Home') return run(() => player.seek(0));
    if (k === 'End') return run(() => player.seek(D()));
    if (k === 'Delete' || k === 'Backspace') return run(remove);
    if (k === 'F2') return run(rename);
    if (k === 'Escape') return run(() => { if (!panel?.escape?.()) select(null); });
    if (k === '?' || (shift && e.code === 'Slash')) return run(showKeys);
    if (e.code === 'Digit1') return run(() => soundEdge(-1));
    if (e.code === 'Digit2') return run(() => soundEdge(1));
    if (letter === 'c' || letter === 'b' || letter === 's') return run(split);
    if (letter === 'q') return run(() => drop('left'));
    if (letter === 'w') return run(() => drop('right'));
    if (letter === 'n') return run(toggleSnap);
    if (letter === 'x') return run(() => toggleOff());
    if (letter === 't' && !audioOnly) return run(() => addText('plain'));
    if (letter === 'k') return run(() => { player.pause(); setRate(1); });
    if (letter === 'l') return run(() => { if (!player.playing) { setRate(1); player.play(); } else setRate(RATES[Math.min(RATES.length - 1, RATES.indexOf(player.speed) + 1)] || 1); });
    return undefined;
  }
  document.addEventListener('keydown', onKey);

  // ---------- wiring ----------
  const stills = audioOnly ? null : new FrameSource({ timeline: tl, videos: store.get().videos });
  /** In place of the waveform while there is none. */
  function soundNote() {
    const p = store.get().measuring;
    if (p || app.measuring) return app.earsReady ? `กำลังฟังเสียง… ${Math.round((p?.ratio || 0) * 100)}%` : 'กำลังโหลดตัวอ่านเสียง (ครั้งแรกราว 32 MB)…';
    return '';
  }
  function syncTimeline() {
    const n = now();
    timeline.set({ program: n.program, clips: n.clips, gaps: n.gaps, bands: bandTimes(), compose: compose(), assets: app.assets, frames: stills, layer: layer(), sound: soundNote(), kind: tl.kind, selection: sel });
  }
  function showTime() {
    clock.firstChild.textContent = fmt(player.T);
    clock.lastChild.textContent = ` / ${fmt(D())}`;
  }
  player.addEventListener('time', () => {
    showTime();
    timeline.setTime(player.T, { playing: player.playing });
    panel?.time?.(player.T);
    inspector?.time?.(player.T);
  });
  player.addEventListener('state', () => clear(playBtn, icon(player.playing ? 'pause' : 'play', 22)));

  function showShell(st) {
    jobName.textContent = st.jobName || 'งานไม่มีชื่อ';
    const p = st.measuring;
    saved.textContent = p ? `กำลังฟังเสียงทั้งไฟล์ ${Math.round((p.ratio || 0) * 100)}%` : st.savedAt ? 'บันทึกแล้ว' : '';
    undoBtn.disabled = !app.canUndo();
    redoBtn.disabled = !app.canRedo();
    const n = st.analysis?.silence || st.transcript ? app.openSuggestions().length : 0;
    badge.hidden = !n;
    badge.textContent = String(n);
  }

  const watch = (s) => [s.edit, s.arrange, s.compose, s.layers, s.analysis, s.measuring, s.dismissed, s.transcript, s.anchors, s.anchorMode, s.detectorSettings, s.transcriptCandidates, s.nearby];
  let last = watch(store.get());
  let shown = program();
  let drawn = shownCompose();
  const unsub = store.subscribe((st) => {
    if (st.step !== 'edit' || !editor.isConnected) return;
    showShell(st);
    const sig = watch(st);
    if (sig.every((v, i) => v === last[i])) return;
    const workChanged = sig.slice(0, 3).some((v, i) => v !== last[i]);
    const composeChanged = sig[3] !== last[3] || shownCompose() !== drawn;
    last = sig;
    if (sel?.type === 'clip' && !clip(sel.id)) sel = null;
    if (sel?.type === 'piece' && !now().clips.some((c) => c.key === sel.key)) sel = null;
    if (sel?.type === 'gap' && !now().gaps.some((g) => g.id === sel.id)) sel = null;
    editor.classList.toggle('has-sel', !!sel);
    if (program() !== shown) {
      // undo and redo have no place of their own to go to: stay on the same picture
      const T = goTo ?? M.follow(shown, program(), player.T);
      shown = program();
      player.setProgram(shown, skipped());
      player.seek(T);
    }
    goTo = null;
    if (composeChanged) { drawn = shownCompose(); player.setCompose(drawn, app.assets, layer()); }
    syncTimeline();
    showTime();
    if (workChanged) { if (refs().every((v, i) => v === own[i])) inspector?.refresh?.(); else showInspector(); }
    showTools();
    panel?.update?.();
  });

  const ro = new ResizeObserver(() => { fitStage(); });
  ro.observe(stage);
  const ro2 = new ResizeObserver(() => timeline.resize());
  ro2.observe(timeline.el);

  player.setProgram(shown, skipped());
  player.setCompose(drawn, app.assets, layer());
  showShell(store.get());
  openPanel(panelId);
  const known = (x) => (x?.type === 'piece' ? now().clips.some((c) => c.key === x.key) : x?.type === 'clip' && clip(x.id));
  select(resume && known(resume.sel) ? resume.sel : null);
  showInspector();
  if (resume) {
    // the same scale as before, in pixels a second: a longer timeline does not make the clips jump
    if (resume.snap === false) toggleSnap();
    timeline.setZoom(resume.fitted ? 1 : resume.pps / timeline.fitPps);
  }
  player.seek(resume ? clamp(resume.T, 0, D()) : 0);
  app.measure();
  if (window.clipcut) window.clipcut.editor = { ...ed, timeline, split, drop, remove, rename, openPanel }; // for the console

  const unmount = () => {
    if (window.clipcut) delete window.clipcut.editor;
    unsub();
    ro.disconnect();
    ro2.disconnect();
    document.removeEventListener('keydown', onKey);
    panel?.dispose?.();
    timeline.dispose();
    stills?.dispose();
    player.dispose();
  };
  unmount.view = () => ({ T: player.T, pps: timeline.pps, fitted: timeline.zoom <= 1.001, snap: timeline.snapOn, sel });
  return unmount;
}
