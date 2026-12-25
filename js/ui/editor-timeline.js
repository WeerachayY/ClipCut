// The one timeline of the editor, on the program clock (what the viewer gets).
// Rows top to bottom: ruler, overlay tracks (text, pictures, video; the top track is drawn on top), the main
// track (the recordings, clip by clip), then music and voice tracks.
// Everything is painted on one canvas covering the visible stretch, so any zoom costs the same.
import { h, icon } from './dom.js';
import { formatTime, formatDuration } from '../core/time.js';
import { tracksOf } from '../core/compose.js';
import { speedLabel, isNormal } from '../core/speed.js';
import { quietOf } from '../core/textedit.js';
import { clipName } from '../core/compose.js';

const RULER = 26;
const TRACK = 30;
const PAD = 10;    // room before 0:00, so the playhead and its cap show whole
const NAME = 18;   // strip with a main clip's name and length
const FILM = 40;   // its stills
// its sound, under them. What people cut by, so it gets all the room the panel has left
const WAVE = { min: 60, max: 190, none: 26 };
const GAP = 6;
const NOTCH = 13;  // under the main track: marks where something was removed
const HEAD = 44;   // px: track heads on the left
const EDGE = 8;    // px: grab zone of a clip's edge
const SNAP = 8;    // px
const MAX_PPS = 2000;
const TICKS = [0.01, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
const KIND_LABEL = { image: 'ภาพ', video: 'วิดีโอ', audio: 'เสียง' };
const KIND_ICON = { text: 'text', image: 'image', video: 'film', audio: 'music' };

// loudness in blocks of 64 values: a pixel of a long recording covers thousands of them
const BLOCK = 64;
const blocks = new WeakMap();
function blocksOf(peaks) {
  let b = blocks.get(peaks);
  if (b) return b;
  const n = Math.ceil(peaks.length / BLOCK);
  b = { max: new Uint8Array(n), sum: new Uint16Array(n) };
  for (let i = 0; i < peaks.length; i++) { const k = i >> 6; b.sum[k] += peaks[i]; if (peaks[i] > b.max[k]) b.max[k] = peaks[i]; }
  blocks.set(peaks, b);
  return b;
}
/** Loudest and mean level of values i0..i1, 0–1. */
function levelOf(peaks, i0, i1) {
  let m = 0;
  let sum = 0;
  if (i1 - i0 <= BLOCK * 4) {
    for (let i = i0; i < i1; i++) { sum += peaks[i]; if (peaks[i] > m) m = peaks[i]; }
    return { max: m / 255, mean: i1 > i0 ? sum / (i1 - i0) / 255 : 0 };
  }
  const b = blocksOf(peaks);
  const k0 = Math.floor(i0 / BLOCK);
  const k1 = Math.min(b.max.length, Math.ceil(i1 / BLOCK));
  for (let k = k0; k < k1; k++) { sum += b.sum[k]; if (b.max[k] > m) m = b.max[k]; }
  return { max: m / 255, mean: sum / ((k1 - k0) * BLOCK) / 255 };
}

/** The stretch without sound that source time t is in, if any. */
const muteAt = (layer, t) => layer?.mute?.find((m) => t >= m.start - 0.01 && t < m.end - 0.01) || null;

const rounded = (g, x, y, w, hh, r) => { g.beginPath(); g.roundRect(x, y, Math.max(0, w), hh, Math.min(r, Math.max(0, w) / 2)); };

export class EditorTimeline {
  /**
   * @param {object} cb
   * @param {(T:number)=>void} cb.onSeek
   * @param {(sel:{type:'clip',id}|{type:'piece',key}|{type:'gap',id}|null)=>void} cb.onSelect
   * @param {(id, start, trackId)=>void} cb.onMove         overlay/audio clip, live while dragging
   * @param {(id, side:'start'|'end', T)=>void} cb.onTrim  overlay/audio clip, live while dragging
   * @param {()=>void} cb.onDragEnd
   * @param {(key, side)=>{min,max}} cb.trimRange          how far a main clip's edge can go (program time)
   * @param {(key, side, T, done:boolean)=>void} cb.onTrimMain   preview while dragging, applied when done
   * @param {(key, beforeKey:string|null)=>void} cb.onReorder
   * @param {()=>void} cb.onMute
   * @param {(dataTransfer, at:{T:number, zone:'over'|'main'|'under', before:string|null})=>void} cb.onDropFiles
   * @param {(sel, name:string)=>void} cb.onRename     name typed on the timeline ('' = back to its own)
   * @param {(id)=>void} cb.onEditText                double click on a text clip
   */
  constructor(cb) {
    this.cb = cb;
    this.zoom = 1;
    this.data = null;
    this.T = 0;
    this.snapOn = true;
    this.rows = [];
    this.groups = [];
    this.thumbs = new Map();

    this.canvas = h('canvas.tl-canvas');
    this.playhead = h('div.tl-playhead', h('span.tl-cap'));
    this.guide = h('div.tl-guide');
    this.tip = h('div.tl-tip');
    this.inner = h('div.tl-inner', this.canvas, this.guide, this.playhead, this.tip);
    this.scroll = h('div.tl-scroll', this.inner);
    this.heads = h('div.tl-heads');
    this.el = h('div.tl', this.heads, this.scroll);
    this.slider = h('input.tl-zoom-range', { type: 'range', min: 0, max: 1000, step: 1, value: 0, 'aria-label': 'ซูม timeline', oninput: (e) => this.setZoom(this.maxZoom ** (+e.target.value / 1000), { fromSlider: true }) });

    this.inner.addEventListener('pointerdown', (e) => this.#down(e));
    this.inner.addEventListener('pointermove', (e) => { if (!this.drag) this.#hover(e); });
    this.inner.addEventListener('pointerleave', () => { if (!this.drag) this.#tip(null); });
    this.scroll.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      this.setZoom(this.zoom * (e.deltaY < 0 ? 1.3 : 1 / 1.3), { t: this.#timeAt(e.clientX), clientX: e.clientX });
    }, { passive: false });
    this.inner.addEventListener('dblclick', (e) => this.#double(e));
    this.scroll.addEventListener('scroll', () => { this.heads.scrollTop = this.scroll.scrollTop; this.redrawSoon(); });
    const files = (e) => e.dataTransfer?.types?.includes('Files');
    this.el.addEventListener('dragover', (e) => {
      if (!files(e) || !this.data) return;
      e.preventDefault();
      e.stopPropagation();
      this.el.classList.add('drop');
      this.dropAt = this.#dropPlace(e);
      this.redrawSoon();
    });
    const over = () => { this.el.classList.remove('drop'); this.dropAt = null; this.redrawSoon(); };
    this.el.addEventListener('dragleave', (e) => { if (!this.el.contains(e.relatedTarget)) over(); });
    this.el.addEventListener('drop', (e) => {
      if (!files(e) || !this.data) return;
      e.preventDefault();
      e.stopPropagation();
      const at = this.#dropPlace(e);
      over();
      this.cb.onDropFiles(e.dataTransfer, at);
    });
  }

  /** Where files dropped here go: above the main track, on it (in front of which clip), or below. */
  #dropPlace(e) {
    const T = this.#timeAt(e.clientX);
    const y = e.clientY - this.inner.getBoundingClientRect().top;
    const main = this.rows.find((r) => r.type === 'main');
    const zone = y < main.y - GAP / 2 ? 'over' : y > main.y + main.h + NOTCH ? 'under' : 'main';
    const next = this.groups.find((g) => T < (g.start + g.end) / 2) || null;
    return { T, zone, before: next ? next.key : null, line: next ? next.start : this.data.program.duration };
  }

  /**
   * @param {object} d
   * @param {object} d.program
   * @param {object[]} d.clips     main clips (core/maintrack.js mainClips)
   * @param {object[]} d.gaps      removed stretches (removedGaps)
   * @param {{a:number,b:number}[]} d.bands   suggestions, on the program clock
   * @param {object} d.compose
   * @param {import('../render/assets.js').AssetLibrary} d.assets
   * @param {import('../media/frames.js').FrameSource|null} d.frames
   * @param {{rate,peaks,mute}|null} d.layer waveform of the recordings (source time)
   * @param {string} d.sound                 what to say in its place while there is none
   * @param {'video'|'audio'} d.kind
   * @param {object|null} d.selection
   */
  set(d) {
    if (d.frames !== this.data?.frames) { this.unFrames?.(); this.unFrames = d.frames?.onFrame(() => this.redrawSoon()); }
    const scale = this.data ? this.pps : null;
    this.data = d;
    // zoomed in: another length leaves the clips the size they are; showing everything: everything stays in view
    if (scale && this.zoom > 1.001 && !this.drag) this.zoom = Math.max(1, Math.min(this.maxZoom, scale / this.fitPps));
    const byKey = new Map(d.clips.map((c) => [c.key, c]));
    this.groups = [];
    for (const p of d.program.parts) {
      for (const s of p.segments) {
        const last = this.groups[this.groups.length - 1];
        if (last && last.key === s.pieceKey && Math.abs(last.end - s.progStart) < 1e-6) { last.end = s.progStart + s.duration; last.segs.push(s); } else this.groups.push({ key: s.pieceKey, clip: byKey.get(s.pieceKey) || null, start: s.progStart, end: s.progStart + s.duration, segs: [s] });
      }
    }
    this.#layout();
    if (scale && Math.abs(scale - this.pps) > 1e-6 && !this.drag) this.setTime(this.T); else this.#placeHead();
    this.redrawSoon();
  }

  get kind() { return this.data?.kind || 'video'; }
  get filmH() { return this.kind === 'audio' ? 0 : FILM; }
  /** Length shown: the program, or further when a clip runs past its end, plus room to work in. */
  get length() {
    const d = this.data;
    if (!d) return 1;
    if (this.drag && this.dragLen) return this.dragLen; // steady scale while dragging
    const end = Math.max(d.program.duration, ...d.compose.clips.map((c) => c.start + c.duration));
    return Math.max(1, end * 1.06 + 1);
  }
  get fitPps() { return Math.max(0.0001, ((this.scroll.clientWidth || 800) - PAD - 2) / this.length); }
  get maxZoom() { return Math.max(2, MAX_PPS / this.fitPps); }
  get pps() { return this.fitPps * this.zoom; }

  #layout() {
    const d = this.data;
    const rows = [];
    let y = 0;
    const add = (r, gap = GAP) => { rows.push({ ...r, y }); y += r.h + gap; };
    const over = d.kind === 'audio' ? [] : tracksOf(d.compose, 'overlay');
    const under = tracksOf(d.compose, 'audio');
    const vh = this.scroll.clientHeight || 220;
    const free = vh - RULER - 18 - (over.length + under.length) * (TRACK + GAP) - NAME - this.filmH - NOTCH;
    const deaf = d.layer?.mute?.length && d.program.parts.every((p) => p.segments.every((s) => ['none', 'silent'].includes(muteAt(d.layer, s.srcStart)?.why)));
    this.wave = deaf && this.filmH ? WAVE.none : Math.max(WAVE.min, Math.min(WAVE.max, free));
    over.forEach((t) => add({ type: 'track', lane: 'overlay', id: t.id, h: TRACK }));
    add({ type: 'main', h: NAME + this.filmH + this.wave }, NOTCH);
    under.forEach((t) => add({ type: 'track', lane: 'audio', id: t.id, h: TRACK }));
    // few tracks: sit in the middle of the panel, like a bench with room above and below
    const top = RULER + Math.max(8, Math.floor((vh - RULER - y) / 2));
    for (const r of rows) r.y += top;
    this.rows = rows;
    this.height = Math.max(vh - 1, y + top);
    this.inner.style.height = `${this.height}px`;
    this.inner.style.width = `${Math.ceil(PAD + this.length * this.pps)}px`;
    this.#drawHeads();
    this.zoom = Math.min(this.zoom, this.maxZoom);
    this.slider.value = Math.round((Math.log(this.zoom) / Math.log(this.maxZoom)) * 1000);
  }

  #drawHeads() {
    const d = this.data;
    const muted = (d.compose.mainVolume ?? 1) <= 0;
    const sig = JSON.stringify([this.rows.map((r) => [r.id, r.y]), muted, d.compose.clips.map((c) => [c.track, c.kind]), this.height]);
    if (sig === this.headSig) return;
    this.headSig = sig;
    this.heads.replaceChildren(h('div.tl-heads-in', { style: { height: `${this.height}px` } }, this.rows.map((r) => {
      const style = { top: `${r.y}px`, height: `${r.h}px` };
      if (r.type === 'main') {
        return h('button.tl-head.main', { type: 'button', style, 'aria-pressed': String(muted), 'aria-label': muted ? 'เปิดเสียงวิดีโอหลัก' : 'ปิดเสียงวิดีโอหลัก', 'data-tip-right': muted ? 'เปิดเสียงวิดีโอหลัก' : 'ปิดเสียงวิดีโอหลัก', onclick: () => this.cb.onMute() }, icon(muted ? 'mute' : 'volume', 17));
      }
      const kind = d.compose.clips.find((c) => c.track === r.id)?.kind || 'text';
      return h('span.tl-head', { style }, icon(KIND_ICON[kind], 15));
    })));
  }

  resize() { if (this.data) { this.#layout(); this.draw(); this.setTime(this.T); } }

  setZoom(z, { t = null, clientX = null } = {}) {
    const box = this.scroll.getBoundingClientRect();
    const vw = this.scroll.clientWidth;
    // around the mouse, or the playhead when it is in view, or the middle
    let anchorT = t;
    let anchorX;
    if (clientX != null) anchorX = clientX - box.left;
    else {
      anchorT = this.T;
      anchorX = this.#x(this.T) - this.scroll.scrollLeft;
      if (anchorX < 0 || anchorX > vw) { anchorX = vw / 2; anchorT = (this.scroll.scrollLeft + anchorX - PAD) / this.pps; }
    }
    this.zoom = Math.max(1, Math.min(this.maxZoom, z));
    if (!this.data) return;
    this.#layout();
    this.scroll.scrollLeft = Math.max(0, this.#x(anchorT) - anchorX);
    this.draw();
    this.#placeHead();
  }
  zoomIn() { this.setZoom(this.zoom * 1.6); }
  zoomOut() { this.setZoom(this.zoom / 1.6); }
  fit() { this.setZoom(1); }

  /** Where program time T sits inside the content. */
  #x(T) { return PAD + T * this.pps; }
  #placeHead() { this.playhead.style.transform = `translateX(${this.#x(this.T)}px)`; }

  /** Move the playhead and keep it in view. */
  setTime(T, { playing = false } = {}) {
    this.T = T;
    this.#placeHead();
    if (this.drag) return;
    const x = this.#x(T);
    const sl = this.scroll.scrollLeft;
    const vw = this.scroll.clientWidth;
    if (x < sl || x > sl + vw - 24) this.scroll.scrollLeft = playing ? x - 40 : x - vw / 2;
  }

  redrawSoon() {
    if (this.rafDraw) return;
    this.rafDraw = requestAnimationFrame(() => { this.rafDraw = 0; this.draw(); });
  }

  #timeAt(clientX) { return Math.max(0, (clientX - this.inner.getBoundingClientRect().left - PAD) / this.pps); }
  /** Position inside the content; `inRuler` = on the ruler, which stays at the top of the panel. */
  #at(e) {
    const r = this.inner.getBoundingClientRect();
    const y = e.clientY - r.top;
    const inRuler = e.clientY - this.scroll.getBoundingClientRect().top < RULER;
    return { T: Math.max(0, (e.clientX - r.left - PAD) / this.pps), y, inRuler, row: inRuler ? null : this.rows.find((x) => y >= x.y - GAP / 2 && y < x.y + x.h + GAP / 2) || null };
  }

  // ---------- picking ----------
  #clipAt(row, T) {
    if (row?.type !== 'track') return null;
    return this.data.compose.clips.find((c) => c.track === row.id && T >= c.start && T < c.start + c.duration) || null;
  }

  #groupAt(row, T) { return row?.type === 'main' ? this.groups.find((g) => T >= g.start && T < g.end) || null : null; }

  #edgeOf(a, b, T) {
    const px = (T - a) * this.pps;
    const w = (b - a) * this.pps;
    const zone = Math.min(EDGE, w / 3);
    return px <= zone ? 'start' : w - px <= zone ? 'end' : null;
  }

  #notchAt(p) {
    const main = this.rows.find((r) => r.type === 'main');
    if (!main || p.inRuler || p.y < main.y + main.h - 1 || p.y > main.y + main.h + NOTCH) return null;
    let best = null;
    for (const g of this.data.gaps) { const dd = Math.abs(g.T - p.T) * this.pps; if (dd < 8 && (!best || dd < best.dd)) best = { dd, g }; }
    return best?.g || null;
  }

  #hover(e) {
    if (!this.data) return;
    const p = this.#at(e);
    const notch = this.#notchAt(p);
    const c = this.#clipAt(p.row, p.T);
    const g = this.#groupAt(p.row, p.T);
    const edge = c ? this.#edgeOf(c.start, c.start + c.duration, p.T) : g ? this.#edgeOf(g.start, g.end, p.T) : null;
    this.inner.style.cursor = notch ? 'pointer' : edge ? 'ew-resize' : c || (g && this.groups.length > 1) ? 'grab' : p.inRuler ? 'col-resize' : 'default';
    const hot = notch?.id || null;
    if (hot !== this.hot) { this.hot = hot; this.redrawSoon(); }
    const strip = g?.key && !edge && p.y < p.row.y + NAME;
    this.#tip(notch ? `ตัดออก ${formatDuration(notch.end - notch.start)} · คลิกเพื่อดูหรือนำกลับมา` : strip ? 'ดับเบิลคลิกเพื่อตั้งชื่อ' : null, notch ? notch.T : p.T, notch ? p.y + 14 : p.y - 34);
  }

  #tip(text, T = 0, y = 0) {
    this.tip.classList.toggle('on', !!text);
    if (!text) return;
    this.tip.textContent = text;
    const vw = this.scroll.clientWidth;
    const x = Math.max(this.scroll.scrollLeft + 4, Math.min(this.scroll.scrollLeft + vw - this.tip.offsetWidth - 4, this.#x(T) - this.tip.offsetWidth / 2));
    this.tip.style.transform = `translate(${x}px, ${y}px)`;
  }

  /** Times worth snapping to: playhead, file and clip boundaries, other clips' edges. */
  #snapPoints(ignore) {
    const d = this.data;
    const pts = [0, this.T, d.program.duration];
    for (const g of this.groups) if (g.key !== ignore) pts.push(g.start, g.end);
    for (const c of d.compose.clips) if (c.id !== ignore) pts.push(c.start, c.start + c.duration);
    return pts;
  }

  #snap(t, pts) {
    if (!this.snapOn) return null;
    let best = null;
    const lim = SNAP / this.pps;
    for (const p of pts) { const dd = Math.abs(p - t); if (dd <= lim && (!best || dd < best.d)) best = { d: dd, p }; }
    return best ? best.p : null;
  }

  #showGuide(t) {
    this.guide.classList.toggle('on', t != null);
    if (t != null) this.guide.style.transform = `translateX(${this.#x(t)}px)`;
  }

  // ---------- names ----------
  /** Double click: on a main clip's name strip or an overlay/sound clip to name it, on a text clip to write in it. */
  #double(e) {
    if (!this.data) return;
    const p = this.#at(e);
    const c = this.#clipAt(p.row, p.T);
    if (c) { if (c.kind === 'text') this.cb.onEditText(c.id); else this.rename({ type: 'clip', id: c.id }); return; }
    const g = this.#groupAt(p.row, p.T);
    if (g?.key && p.y < p.row.y + NAME + 4) this.rename({ type: 'piece', key: g.key });
  }

  /** Type a name right on the clip. */
  rename(sel) {
    const d = this.data;
    const main = this.rows.find((r) => r.type === 'main');
    let a; let b; let y; let value; let hint;
    if (sel.type === 'piece') {
      const g = this.groups.find((x) => x.key === sel.key);
      if (!g) return;
      [a, b, y] = [g.start, g.end, main.y - 4];
      value = g.clip?.named ? g.clip.name : '';
      hint = g.clip?.name || '';
    } else {
      const c = d.compose.clips.find((x) => x.id === sel.id);
      if (!c || c.kind === 'text') return;
      [a, b, y] = [c.start, c.start + c.duration, this.rows.find((r) => r.id === c.track).y + 2];
      value = c.name || '';
      hint = d.assets.get(c.asset)?.name || 'ชื่อ';
    }
    this.closeName?.(true);
    const sl = this.scroll.scrollLeft;
    const vw = this.scroll.clientWidth;
    const input = h('input.tl-name', { type: 'text', value, placeholder: hint, maxlength: 60, 'aria-label': 'ชื่อคลิป', spellcheck: 'false' });
    const w = Math.max(170, Math.min(320, (b - a) * this.pps));
    const x = Math.max(sl + 4, Math.min(sl + vw - w - 4, this.#x(a)));
    Object.assign(input.style, { width: `${w}px`, transform: `translate(${Math.round(x)}px, ${Math.round(y)}px)` });
    let done = false;
    const finish = (ok) => { if (done) return; done = true; this.closeName = null; input.remove(); if (ok && input.value.trim() !== value) this.cb.onRename(sel, input.value); };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.isComposing) finish(true);
      if (e.key === 'Escape') finish(false);
    });
    for (const n of ['pointerdown', 'dblclick']) input.addEventListener(n, (e) => e.stopPropagation());
    input.addEventListener('blur', () => finish(true));
    this.closeName = finish;
    this.inner.append(input);
    input.focus({ preventScroll: true });
    input.select();
  }

  // ---------- dragging ----------
  #down(e) {
    if (e.button !== 0 || !this.data) return;
    const p = this.#at(e);
    this.dragLen = this.length;
    this.#tip(null);
    const notch = this.#notchAt(p);
    if (notch) { this.cb.onSelect({ type: 'gap', id: notch.id }); this.cb.onSeek(notch.T); return; }
    const c = this.#clipAt(p.row, p.T);
    if (c) { this.#dragClip(e, c, p); return; }
    const g = this.#groupAt(p.row, p.T);
    if (g) { this.#dragMain(e, g, p); return; }
    if (!p.inRuler) this.cb.onSelect(null);
    this.#scrub(e);
  }

  /** Run `move(ev)` until the button is released, scrolling when the mouse nears the edge of the panel. */
  #track(e, move, end) {
    this.inner.setPointerCapture(e.pointerId);
    let last = e;
    let raf = 0;
    const edge = () => {
      raf = 0;
      const r = this.scroll.getBoundingClientRect();
      const over = last.clientX < r.left + 28 ? last.clientX - r.left - 28 : last.clientX > r.right - 28 ? last.clientX - r.right + 28 : 0;
      if (!over || !this.drag?.moved) return;
      this.scroll.scrollLeft += Math.max(-24, Math.min(24, over * 0.5));
      move(last);
      raf = requestAnimationFrame(edge);
    };
    const onMove = (ev) => { last = ev; move(ev); if (!raf) raf = requestAnimationFrame(edge); };
    const onUp = (ev) => {
      cancelAnimationFrame(raf);
      for (const [n, f] of [['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp]]) this.inner.removeEventListener(n, f);
      const was = this.drag;
      this.drag = null;
      this.dragLen = 0;
      this.#showGuide(null);
      this.#tip(null);
      end?.(was, ev);
      this.#layout();
      this.redrawSoon();
    };
    for (const [n, f] of [['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onUp]]) this.inner.addEventListener(n, f);
  }

  #scrub(e) {
    const go = (ev) => this.cb.onSeek(Math.min(this.#timeAt(ev.clientX), this.data.program.duration));
    this.drag = { scrub: true, moved: true };
    go(e);
    this.#track(e, go);
  }

  /** Overlay and audio clips: move, or trim at the edges. */
  #dragClip(e, c, p) {
    e.preventDefault();
    this.cb.onSelect({ type: 'clip', id: c.id });
    const pts = this.#snapPoints(c.id);
    this.drag = { id: c.id, edge: this.#edgeOf(c.start, c.start + c.duration, p.T), grab: p.T - c.start, x0: e.clientX, moved: false };
    this.#track(e, (ev) => {
      const dr = this.drag;
      if (!dr) return;
      const q = this.#at(ev);
      if (!dr.moved && Math.abs(ev.clientX - dr.x0) < 3 && !(dr.edge == null && q.row !== p.row)) return;
      dr.moved = true;
      const cur = this.data.compose.clips.find((x) => x.id === dr.id);
      if (!cur) return;
      if (dr.edge) {
        const s = this.#snap(q.T, pts);
        this.#showGuide(s);
        this.cb.onTrim(dr.id, dr.edge, s ?? q.T);
        return;
      }
      let start = q.T - dr.grab;
      const s1 = this.#snap(start, pts);
      const s2 = this.#snap(start + cur.duration, pts);
      if (s1 != null && (s2 == null || Math.abs(s1 - start) <= Math.abs(s2 - start - cur.duration))) { start = s1; this.#showGuide(s1); }
      else if (s2 != null) { start = s2 - cur.duration; this.#showGuide(s2); }
      else this.#showGuide(null);
      const lane = this.rows.find((x) => x.id === cur.track)?.lane;
      this.cb.onMove(dr.id, Math.max(0, start), q.row?.type === 'track' && q.row.lane === lane ? q.row.id : null);
    }, (was) => { if (was?.moved) this.cb.onDragEnd(); else this.cb.onSeek(Math.min(p.T, this.data.program.duration)); });
  }

  /** Main clips: trim at the edges, drag to another place in the order, or just pick (and go there). */
  #dragMain(e, g, p) {
    e.preventDefault();
    this.cb.onSelect(g.key ? { type: 'piece', key: g.key } : null);
    const edge = this.#edgeOf(g.start, g.end, p.T);
    if (edge) {
      const at = edge === 'start' ? g.start : g.end;
      const lim = this.cb.trimRange(g.key, edge);
      const pts = this.#snapPoints(g.key);
      this.drag = { main: g.key, edge, at, T: at, x0: e.clientX, moved: false };
      this.#track(e, (ev) => {
        const dr = this.drag;
        if (!dr.moved && Math.abs(ev.clientX - dr.x0) < 3) return;
        dr.moved = true;
        // the grab point keeps its distance to the edge; what lies past the edge may be off the left end
        const raw = (ev.clientX - this.inner.getBoundingClientRect().left - PAD) / this.pps + (at - p.T);
        const s = this.#snap(raw, pts);
        dr.T = Math.max(lim.min, Math.min(lim.max, s ?? raw));
        this.#showGuide(s != null && dr.T === s ? s : null);
        const delta = edge === 'end' ? dr.T - at : at - dr.T;
        this.#tip(`${delta >= 0 ? '+' : '−'}${Math.abs(delta).toFixed(Math.abs(delta) < 10 ? 2 : 1)} วิ · ยาว ${(g.end - g.start + delta).toFixed(1)} วิ`, dr.T, this.rows.find((r) => r.type === 'main').y - 26);
        this.cb.onTrimMain(g.key, edge, dr.T, false);
        this.redrawSoon();
      }, (was) => { if (was?.moved) this.cb.onTrimMain(g.key, edge, was.T, true); });
      return;
    }
    if (this.groups.length < 2) {
      // one clip: nothing to reorder, so dragging scrubs
      this.#scrub(e);
      return;
    }
    this.drag = { move: g.key, grab: p.T - g.start, x0: e.clientX, x: 0, before: undefined, moved: false };
    this.#track(e, (ev) => {
      const dr = this.drag;
      if (!dr.moved && Math.abs(ev.clientX - dr.x0) < 5) return;
      dr.moved = true;
      this.inner.style.cursor = 'grabbing';
      dr.start = this.#at(ev).T - dr.grab;
      const mid = this.#at(ev).T;
      const others = this.groups.filter((x) => x.key !== g.key);
      const after = others.find((x) => mid < (x.start + x.end) / 2) || null;
      dr.before = after ? after.key : null;
      dr.line = after ? after.start : others[others.length - 1].end;
      if (dr.line === g.end) dr.line = g.start; // its own place
      this.#showGuide(null);
      this.redrawSoon();
    }, (was) => {
      if (was?.moved) this.cb.onReorder(g.key, was.before ?? null);
      else this.cb.onSeek(Math.min(p.T, this.data.program.duration));
    });
  }

  // ---------- drawing ----------
  #colors() {
    if (this.colors) return this.colors;
    const cs = getComputedStyle(this.el);
    const v = (n) => cs.getPropertyValue(n).trim();
    this.colors = {
      bg: v('--bg'), panel: v('--panel'), raised: v('--raised'), rule: v('--rule'), ink: v('--ink'), ink2: v('--ink-2'), ink3: v('--ink-3'),
      accent: v('--accent'), wave: v('--wave'), waveTop: v('--wave-top'), waveBg: v('--wave-bg'), quiet: v('--wave-quiet'), warn: v('--warn'), speed: v('--speed'),
      strip: v('--clip-strip'), offStrip: v('--clip-off'), offVeil: v('--clip-veil'), text: v('--clip-text'), image: v('--clip-pic'), video: v('--clip-pic'), audio: v('--clip-audio'), font: v('--font'), mono: v('--mono'),
    };
    return this.colors;
  }

  draw() {
    const d = this.data;
    if (!d) return;
    const vw = this.scroll.clientWidth;
    if (!vw) return;
    const H = this.height;
    const dpr = window.devicePixelRatio || 1;
    const left = this.scroll.scrollLeft;
    const cw = Math.round(vw * dpr);
    const ch = Math.round(H * dpr);
    if (this.canvas.width !== cw || this.canvas.height !== ch) { this.canvas.width = cw; this.canvas.height = ch; }
    Object.assign(this.canvas.style, { width: `${vw}px`, height: `${H}px`, transform: `translateX(${left}px)` });
    const g = this.canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const C = this.#colors();
    const pps = this.pps;
    const t0 = (left - PAD) / pps;
    const v = { g, C, vw, t0, t1: (left - PAD + vw) / pps, X: (t) => (t - t0) * pps };
    g.clearRect(0, 0, vw, H);
    g.textBaseline = 'middle';
    g.textAlign = 'left';

    for (const r of this.rows) if (r.type === 'main') this.#main(v, r); else this.#trackRow(v, r);
    // files being dragged in: where they would go
    if (this.dropAt) {
      const m = this.rows.find((x) => x.type === 'main');
      const { zone, line, T } = this.dropAt;
      g.fillStyle = '#fff';
      if (zone === 'over') g.fillRect(v.X(T) - 1, RULER, 2, m.y - RULER - 4);
      else if (zone === 'under') g.fillRect(v.X(T) - 1, m.y + m.h + 4, 2, H - m.y - m.h - 4);
      else { const x = Math.min(vw - 5, Math.max(1, v.X(line) - 1)); rounded(g, x, m.y - 6, 4, m.h + 12, 2); g.fill(); }
    }
    // where a new output file starts, across every row
    for (const p of d.program.parts.slice(1)) {
      const x = Math.round(v.X(p.start));
      if (x < -2 || x > vw + 2) continue;
      g.fillStyle = C.accent;
      g.fillRect(x - 1, RULER, 2, H - RULER);
    }
    this.#ruler(v);
  }

  #ruler({ g, C, vw, t0, t1, X }) {
    const d = this.data;
    const y = this.scroll.scrollTop;
    g.fillStyle = C.panel;
    g.fillRect(0, y, vw, RULER);
    const step = TICKS.find((s) => s * this.pps >= 84) || 3600;
    const short = this.length < 3600;
    g.font = `500 10.5px ${C.mono}`;
    const i0 = Math.max(0, Math.floor(t0 / step));
    for (let i = i0; i * step <= t1; i++) {
      const t = i * step;
      const x = Math.round(X(t)) + 0.5;
      g.fillStyle = C.ink3;
      g.fillText(formatTime(t, { short, decimals: step < 0.1 ? 2 : step < 1 ? 1 : 0 }), x + 5, y + 12);
      g.globalAlpha = 0.55;
      g.fillRect(x, y + 7, 1, 10);
      g.globalAlpha = 0.28;
      for (let k = 1; k < 5; k++) g.fillRect(Math.round(X(t + (step * k) / 5)) + 0.5, y + 10, 1, 4);
      g.globalAlpha = 1;
    }
    if (d.program.parts.length > 1) {
      g.font = `600 10.5px ${C.font}`;
      d.program.parts.forEach((p, i) => {
        const x = X(p.start);
        if (x > vw || X(p.start + p.duration) < 0) return;
        const label = `ไฟล์ ${i + 1}${p.label && i ? ` · ${p.label}` : ''}`;
        const w = g.measureText(label).width + 12;
        const xx = Math.max(0, x);
        g.fillStyle = C.accent;
        rounded(g, xx, y + 3, w, 17, 4);
        g.fill();
        g.fillStyle = '#fff';
        g.fillText(label, xx + 6, y + 12);
      });
    }
  }

  #main(v, r) {
    const { g, C, vw, t0, t1, X } = v;
    const d = this.data;
    const { program } = d;
    const dr = this.drag;
    const video = d.kind !== 'audio' && d.frames;
    const wanted = [];
    const selKey = d.selection?.type === 'piece' ? d.selection.key : null;
    for (const gr of this.groups) {
      const xa = X(gr.start);
      const xb = X(gr.end);
      if (xb < 0 || xa > vw) continue;
      const ghost = dr?.moved && dr.move === gr.key;
      g.save();
      if (ghost) g.globalAlpha = 0.35;
      this.#clipBody(v, r, gr, xa, xb, video, wanted);
      g.restore();
    }
    // stills: nearest to the middle first
    if (video) {
      const mid = (t0 + t1) / 2;
      wanted.sort((a, b) => Math.abs(a.T - mid) - Math.abs(b.T - mid));
      d.frames.want(wanted);
    }
    // suggestions
    for (const b of d.bands || []) {
      const xa = X(b.a);
      const xb = X(b.b);
      if (xb < 0 || xa > vw) continue;
      const w = Math.max(2, xb - xa);
      g.fillStyle = C.warn;
      g.globalAlpha = b.hot ? 0.5 : 0.3;
      g.fillRect(xa, r.y, w, r.h);
      g.globalAlpha = 1;
      g.fillRect(xa, r.y, w, 3);
    }
    // selection, with grips at the edges
    const sg = this.groups.find((x) => x.key && x.key === selKey);
    if (sg && !dr?.move) this.#outline(v, X(sg.start), X(sg.end), r.y, r.h);
    // an edge being dragged: what goes is dark, what comes back is outlined
    if (dr?.main && dr.moved) {
      const a = X(Math.min(dr.at, dr.T));
      const b = X(Math.max(dr.at, dr.T));
      const back = dr.edge === 'end' ? dr.T > dr.at : dr.T < dr.at;
      g.fillStyle = back ? C.accent : C.bg;
      g.globalAlpha = back ? 0.45 : 0.78;
      g.fillRect(a, r.y, b - a, r.h);
      g.globalAlpha = 1;
      g.fillStyle = '#fff';
      g.fillRect(X(dr.T) - 1.5, r.y - 3, 3, r.h + 6);
    }
    // a clip on its way to another place
    if (dr?.move && dr.moved) {
      const gr = this.groups.find((x) => x.key === dr.move);
      if (gr) {
        const w = Math.min(220, Math.max(40, (gr.end - gr.start) * this.pps));
        const x = X(dr.start + dr.grab) - Math.min(w / 2, dr.grab * this.pps);
        g.save();
        g.globalAlpha = 0.92;
        g.fillStyle = C.accent;
        rounded(g, x, r.y - 8, w, r.h, 6);
        g.fill();
        g.clip();
        const still = video && d.frames.nearest(gr.segs[0].srcStart, 1e6);
        if (still) { const fw = FILM * d.frames.aspect(); for (let px = x; px < x + w; px += fw) g.drawImage(still, px, r.y - 8 + NAME, fw, FILM); }
        g.restore();
        g.fillStyle = '#fff';
        g.fillRect(X(dr.line) - 1.5, r.y - 6, 3, r.h + 12);
      }
    }
    // removed stretches: a small mark under the join
    const y = r.y + r.h + 3;
    const selGap = d.selection?.type === 'gap' ? d.selection.id : null;
    for (const gap of d.gaps) {
      const x = X(gap.T);
      if (x < -8 || x > vw + 8) continue;
      g.fillStyle = gap.id === selGap || gap.id === this.hot ? C.accent : C.ink3;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + 5, y + 7);
      g.lineTo(x - 5, y + 7);
      g.fill();
    }
    if (!program.parts.length) {
      g.fillStyle = C.ink3;
      g.font = `400 12.5px ${C.font}`;
      g.fillText('ไม่มีคลิปเหลือแล้ว กด Ctrl + Z เพื่อย้อนกลับ', 12, r.y + r.h / 2);
    }
  }

  /**
   * The sound of a main clip: loudest level (light) with the mean level in it (bright), and the quiet stretches
   * as dark gaps with their length. Read through the speed changes, one stretch of the recording per pixel.
   */
  #sound({ g, C, vw, t0 }, gr, { x, w, xa, top, wh, loc }) {
    const L = this.data.layer;
    const say = (text) => {
      g.fillStyle = C.ink2;
      g.font = `400 12px ${C.font}`;
      g.fillText(text, Math.max(xa, 0) + 11, top + wh / 2 + 1, Math.max(10, x + w - Math.max(xa, 0) - 20));
    };
    if (!L?.peaks) { if (this.data.sound) say(this.data.sound); return; }
    const mute = muteAt(L, gr.segs[0].srcStart);
    if (mute) { say({ none: 'ไฟล์นี้ไม่มีเสียง', silent: 'แทร็กเสียงของไฟล์นี้ว่างเปล่า', fail: 'อ่านเสียงในไฟล์นี้ไม่ได้ ลองกด ⋯ แล้วเลือก “ฟังเสียงในไฟล์ใหม่”' }[mute.why] || this.data.sound || 'รอฟังเสียง…'); return; }

    const mid = top + wh / 2;
    const half = wh / 2 - 4;
    const px0 = Math.max(0, Math.floor(x));
    const px1 = Math.min(vw, Math.ceil(x + w));
    const quiet = quietOf(L);
    const cols = [];
    const holes = [];
    let prev = loc(Math.max(gr.start, t0 + px0 / this.pps)).src;
    let q = 0;
    for (let lo = 0, hi = quiet.length; lo < hi;) { const m = (lo + hi) >> 1; if (quiet[m].end < prev) lo = m + 1; else hi = m; q = lo; }
    for (let px = px0; px < px1; px++) {
      const src = loc(Math.min(gr.end, t0 + (px + 1) / this.pps)).src;
      const i0 = Math.max(0, Math.floor(prev * L.rate));
      cols.push(levelOf(L.peaks, i0, Math.min(L.peaks.length, Math.max(i0 + 1, Math.ceil(src * L.rate)))));
      while (q < quiet.length && quiet[q].end < (prev + src) / 2) q++;
      if (quiet[q] && quiet[q].start <= (prev + src) / 2) {
        const last = holes[holes.length - 1];
        if (last && last.b === px && last.q === q) last.b = px + 1; else holes.push({ a: px, b: px + 1, q });
      }
      prev = src;
    }
    g.fillStyle = C.quiet;
    for (const k of holes) g.fillRect(k.a, top, k.b - k.a, wh);
    // one shape per tone: columns side by side would leave seams on a scaled screen
    const shape = (key, least) => {
      g.beginPath();
      g.moveTo(px0, mid);
      cols.forEach((c, i) => g.lineTo(px0 + i + 0.5, mid - Math.max(least, c[key] * half)));
      g.lineTo(px1, mid);
      for (let i = cols.length - 1; i >= 0; i--) g.lineTo(px0 + i + 0.5, mid + Math.max(least, cols[i][key] * half));
      g.closePath();
      g.fill();
    };
    g.globalAlpha = (this.data.compose.mainVolume ?? 1) > 0 ? 1 : 0.35;
    g.fillStyle = C.waveTop;
    shape('max', 0.5);
    g.fillStyle = C.wave;
    shape('mean', 0.5);
    g.globalAlpha = 1;
    // how long a pause is, when there is room to say it
    g.font = `400 11px ${C.font}`;
    g.fillStyle = C.ink2;
    g.textAlign = 'center';
    for (const k of holes) if (k.b - k.a >= 46) g.fillText(`${((k.b - k.a) / this.pps).toFixed(1)} วิ`, (k.a + k.b) / 2, top + wh - 10);
    g.textAlign = 'left';
  }

  /** One main clip: stills, sound, name, speed. */
  #clipBody({ g, C, vw, t0, X }, r, gr, xa, xb, video, wanted) {
    const d = this.data;
    const x = Math.max(-8, xa);
    const w = Math.max(1, Math.min(vw + 8, xb) - x - 1.5); // a hair between neighbours
    g.save();
    rounded(g, x, r.y, w, r.h, 6);
    g.clip();
    g.fillStyle = C.waveBg;
    g.fillRect(x, r.y, w, r.h);
    const loc = (T) => {
      const s = gr.segs.find((k) => T <= k.progStart + k.duration + 1e-6) || gr.segs[gr.segs.length - 1];
      const inPiece = s.map.toSrc(s.outOffset + Math.max(0, Math.min(s.duration, T - s.progStart)));
      return { src: Math.min(s.srcEnd, Math.max(s.srcStart, s.pieceStart + inPiece)), speed: s.map.speed(inPiece) };
    };
    const fy = r.y + NAME;
    if (video) {
      const fw = Math.max(24, Math.round(FILM * d.frames.aspect()));
      const slot = fw / this.pps;
      for (let k = Math.max(0, Math.floor((x - xa) / fw)); xa + k * fw < x + w; k++) {
        const a = gr.start + k * slot;
        const L = loc(Math.min(gr.end - 1e-3, a + slot / 2));
        const bmp = d.frames.get(L.src);
        const shown = bmp || d.frames.nearest(L.src, slot * 3 * (L.speed || 1));
        const px = Math.round(xa + k * fw);
        if (shown) g.drawImage(shown, px, fy, fw, FILM);
        else { g.fillStyle = C.raised; g.fillRect(px, fy, fw - 1, FILM); }
        if (!bmp) wanted.push({ t: L.src, T: a, tol: (slot * (L.speed || 1)) / 2 });
      }
    }
    this.#sound({ g, C, vw, t0 }, gr, { x, w, xa, top: video ? fy + FILM : fy, wh: this.wave, loc });
    // speed over the clip: a line from 0.1× (bottom) to 10× (top), log scale
    const sp = d.compose.speed?.[gr.key];
    const fast = sp && !isNormal(sp);
    if (fast) {
      const yOf = (s) => r.y + r.h - 5 - ((Math.log10(Math.max(0.1, Math.min(10, s))) + 1) / 2) * (r.h - 10);
      g.strokeStyle = C.speed;
      g.lineWidth = 2;
      g.beginPath();
      for (let px = Math.max(0, x); px <= Math.min(vw, x + w); px += 2) g.lineTo(px, yOf(loc(t0 + px / this.pps).speed));
      g.stroke();
    }
    // left out of the result: dark and grey, still readable
    const off = !!gr.clip?.off;
    if (off) { g.fillStyle = C.offVeil; g.fillRect(x, r.y + NAME, w, r.h - NAME); }
    // number, name, length: what matters most stays when there is little room
    g.fillStyle = off ? C.offStrip : C.strip;
    g.fillRect(x, r.y, w, NAME);
    const room = Math.min(xb, vw) - Math.max(xa, 0) - 20;
    if (room > 8) {
      g.font = `400 11px ${C.font}`;
      const width = (t) => g.measureText(t).width;
      const fit = (t, max) => { if (width(t) <= max) return t; const cs = [...t]; while (cs.length && width(`${cs.join('')}…`) > max) cs.pop(); return cs.length > 1 ? `${cs.join('')}…` : ''; };
      const no = gr.clip && d.clips.length > 1 ? String(gr.clip.number) : '';
      const lead = [no, off ? 'ไม่เอา' : fast ? speedLabel(sp) : ''].filter(Boolean).join('  ');
      const name = gr.clip?.named ? gr.clip.name : (gr.segs[0].fileName || '').replace(/\.[^.]+$/, '');
      const len = formatDuration(gr.end - gr.start);
      const left = room - (lead ? width(lead) + 10 : 0);
      const long = width(name) + 10 + width(len) <= left;
      let tx = Math.max(xa, 0) + 11;
      const ty = r.y + NAME / 2 + 1.5;
      const put = (t, colour, font = '400') => { if (!t) return; g.font = `${font} 11px ${C.font}`; g.fillStyle = colour; g.fillText(t, tx, ty); tx += width(t) + 10; };
      if (!lead || width(lead) <= room) put(lead, off ? C.ink2 : fast ? C.speed : 'rgba(255,255,255,.62)');
      if (left > 24) { put(long ? name : fit(name, left), off ? C.ink2 : '#fff', gr.clip?.named ? '600' : '400'); if (long) put(len, off ? C.ink3 : 'rgba(255,255,255,.62)'); }
    }
    g.restore();
  }

  #outline({ g }, xa, xb, y, hh) {
    const x = Math.max(-6, xa);
    const w = Math.min(this.scroll.clientWidth + 6, xb) - x - 1.5;
    g.strokeStyle = '#fff';
    g.lineWidth = 2;
    rounded(g, x + 1, y + 1, w - 2, hh - 2, 6);
    g.stroke();
    const grip = Math.min(7, w / 4);
    g.fillStyle = '#fff';
    for (const px of [xa, xb - 1.5 - grip]) {
      rounded(g, px, y, grip, hh, 3);
      g.fill();
    }
    if (grip >= 5) {
      g.fillStyle = 'rgba(10,12,20,.55)';
      for (const px of [xa + grip / 2, xb - 1.5 - grip / 2]) g.fillRect(px - 0.75, y + hh / 2 - 6, 1.5, 12);
    }
  }

  #trackRow(v, r) {
    const { g, C, vw, t0, X } = v;
    const d = this.data;
    const selId = d.selection?.type === 'clip' ? d.selection.id : null;
    for (const c of d.compose.clips) {
      if (c.track !== r.id) continue;
      const xa = X(c.start);
      const xb = X(c.start + c.duration);
      if (xb < 0 || xa > vw) continue;
      const x = Math.max(-8, xa);
      const w = Math.max(2, Math.min(vw + 8, xb) - x - 1);
      const a = c.asset ? d.assets.get(c.asset) : null;
      g.save();
      rounded(g, x, r.y, w, r.h, 6);
      g.fillStyle = C[c.kind];
      g.fill();
      g.clip();
      if (c.kind === 'audio' && a?.envelope) {
        const env = a.envelope;
        const vol = Math.min(1, c.volume ?? 1);
        g.fillStyle = 'rgba(255,255,255,.34)';
        for (let px = Math.max(0, Math.floor(xa)); px < Math.min(vw, xb); px++) {
          const tm = (c.offset || 0) + (t0 + px / this.pps - c.start);
          const i = Math.max(0, Math.floor(tm * env.rate));
          const i1 = Math.max(i + 1, Math.floor((tm + 1 / this.pps) * env.rate));
          let m = 0;
          for (let k = i; k < Math.min(env.peaks.length, i1, i + 2000); k++) if (env.peaks[k] > m) m = env.peaks[k];
          const hh = Math.max(1, (m / 255) * (r.h - 6) * vol);
          g.fillRect(px, r.y + r.h - 1 - hh, 1, hh);
        }
      }
      let tx = Math.max(xa, 0) + 10;
      if (c.kind === 'image' && a) {
        const bmp = this.thumbs.get(c.asset);
        const tw = Math.min(((r.h - 6) * a.width) / a.height, 54);
        if (bmp) g.drawImage(bmp, xa + 4, r.y + 3, tw, r.h - 6);
        else if (!this.thumbs.has(c.asset)) { this.thumbs.set(c.asset, null); d.assets.bitmap(c.asset).then((b) => { this.thumbs.set(c.asset, b); this.redrawSoon(); }).catch(() => {}); }
        tx = Math.max(xa + tw + 10, 8);
      }
      // fades
      g.fillStyle = 'rgba(6,8,14,.4)';
      if (c.fadeIn > 0) { g.beginPath(); g.moveTo(xa, r.y); g.lineTo(xa + c.fadeIn * this.pps, r.y); g.lineTo(xa, r.y + r.h); g.fill(); }
      if (c.fadeOut > 0) { g.beginPath(); g.moveTo(xb, r.y); g.lineTo(xb - c.fadeOut * this.pps, r.y); g.lineTo(xb, r.y + r.h); g.fill(); }
      const name = a || c.kind === 'text' ? clipName(c, a) : `${c.name || KIND_LABEL[c.kind]} (หาไฟล์ไม่เจอ)`;
      g.fillStyle = '#fff';
      g.font = `500 11.5px ${C.font}`;
      g.fillText(name, tx, r.y + r.h / 2 + 0.5);
      g.restore();
      if (c.id === selId) this.#outline(v, xa, xb, r.y, r.h);
    }
  }

  dispose() { this.unFrames?.(); cancelAnimationFrame(this.rafDraw); }
}
