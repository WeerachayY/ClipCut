// The panels on the left of the editor: what can be put on the timeline, and the two helpers that find what
// to cut (pauses, transcript). Each panel: { id, label, icon, video?: only for video jobs, mount(body, ed) }
// where mount returns { update?(), time?(T) }. `ed` is the editor (js/ui/editor.js).
// To add a panel: write one here and add it to PANELS.
import { h, clear, icon, toast } from './dom.js';
import { section, fold, segmented, slider, tick, choice } from './controls.js';
import { detectors } from '../core/registry.js';
import { formatTime, formatDuration, formatBytes } from '../core/time.js';
import { TEXT_PRESETS } from '../core/compose.js';
import { mapLines, proposeAnchors } from '../core/analysis.js';
import { lineSpans, lineStates, rangeOfLines, quietestNear, pausesOf } from '../core/textedit.js';
import { deleteRange, keepRange, piecesOf } from '../core/cuts.js';
import { toProgram } from '../core/program.js';
import { isUntouched } from '../core/maintrack.js';
import { newId } from '../core/id.js';
import { TRANSCRIPT_EXT } from '../io/folder.js';

const addTile = (ic, label, hint, onclick) => h('button.add-tile', { type: 'button', onclick }, icon(ic, 20), h('strong', label), hint ? h('span', hint) : null);
/** Not one of the files has anything to hear. */
const soundless = (l) => !!l.mute?.length && l.mute.reduce((a, m) => a + m.end - m.start, 0) >= l.peaks.length / l.rate - 0.5;
const head = (title, ...right) => h('header.panel-head', h('h2', title), right);

/** Overlay or audio clips already on the timeline: click to pick. */
function clipRows(ed, kinds) {
  const list = ed.compose().clips.filter((c) => kinds.includes(c.kind)).sort((a, b) => a.start - b.start);
  if (!list.length) return null;
  const picked = ed.selection();
  return h('ul.rows', list.map((c) => {
    const a = c.asset ? ed.assets.get(c.asset) : null;
    const name = c.kind === 'text' ? String(c.text || '').split('\n')[0] : a?.name || 'หาไฟล์ไม่เจอ';
    return h(`li${picked?.type === 'clip' && picked.id === c.id ? '.on' : ''}`, h('button.row', { type: 'button', onclick: () => { ed.select({ type: 'clip', id: c.id }); ed.seek(c.start + 0.01); } },
      icon({ text: 'text', image: 'image', video: 'film', audio: 'music' }[c.kind], 15), h('span.grow', name), h('span.num', formatTime(c.start, { short: true }))));
  }));
}

// ---------- สื่อ ----------
const media = {
  id: 'media', label: 'สื่อ', icon: 'media',
  mount(body, ed) {
    function update() {
      const st = ed.app.store.get();
      const { videos } = st;
      const free = isUntouched(ed.work());
      const bad = videos.filter((v) => !v.playable);
      const file = (v, i) => h('li', h('div.row.static',
        icon(ed.audioOnly ? 'music' : 'film', 15),
        h('span.grow', h('span.name', { title: v.name }, v.name), h('span.sub', `${formatTime(v.duration)} · ${formatBytes(v.size)}`)),
        videos.length > 1 && free ? h('span.updown',
          h('button.tool.sm', { type: 'button', disabled: i === 0, 'aria-label': `เลื่อน ${v.name} ขึ้น`, onclick: () => ed.app.moveVideo(v.id, -1) }, icon('arrowUp', 14)),
          h('button.tool.sm', { type: 'button', disabled: i === videos.length - 1, 'aria-label': `เลื่อน ${v.name} ลง`, onclick: () => ed.app.moveVideo(v.id, 1) }, icon('arrowDown', 14))) : null));
      clear(body,
        head('สื่อ'),
        ed.audioOnly ? null : h('div.tiles',
          addTile('image', 'รูป / โลโก้', 'png, jpg', () => ed.pick('image')),
          addTile('film', 'วิดีโอซ้อน', 'mp4, mov', () => ed.pick('video'))),
        ed.audioOnly ? null : clipRows(ed, ['image', 'video']),
        section(ed.audioOnly ? 'ไฟล์ของงานนี้' : 'วิดีโอหลัก',
          h('ul.rows', videos.map(file)),
          videos.length > 1 ? h('p.hint', free ? 'เรียงตามเวลาที่บันทึก' : 'สลับลำดับได้โดยลากคลิปบน timeline') : null,
          bad.length ? h('p.note.warn', `browser เล่นไฟล์นี้ไม่ได้: ${bad.map((v) => v.name).join(', ')}`) : null));
    }
    update();
    return { update };
  },
};

// ---------- ข้อความ ----------
/** A tile that looks like the text preset (colours and weight). */
export function presetTile(p, onclick, on = false) {
  const st = p.style;
  const box = st.bg && st.bg !== 'none';
  return h(`button.preset${on ? '.on' : ''}`, { type: 'button', onclick, 'aria-pressed': on ? 'true' : null },
    h('span.preset-face', h('span', {
      style: {
        fontFamily: `"${st.font}", "Plex Thai", sans-serif`, fontWeight: String(st.weight), color: st.color,
        background: box ? st.bgColor : 'none', padding: box ? '3px 9px' : '0', borderRadius: st.bg === 'box' ? '5px' : '0',
        webkitTextStroke: st.stroke && st.strokeWidth ? `${(st.strokeWidth * 14).toFixed(1)}px ${st.stroke}` : 'none', paintOrder: 'stroke fill',
        borderLeft: st.bg === 'bar' ? '3px solid #FFD60A' : 'none',
      },
    }, 'ตัวอย่าง')),
    h('span.preset-name', p.label));
}

const text = {
  id: 'text', label: 'ข้อความ', icon: 'text', video: true,
  mount(body, ed) {
    const list = h('div');
    clear(body, head('ข้อความ'),
      h('div.presets', TEXT_PRESETS.map((p) => presetTile(p, () => ed.addText(p.id)))),
      list);
    const update = () => { const rows = clipRows(ed, ['text']); clear(list, rows ? section('บน timeline', rows) : null); };
    update();
    return { update };
  },
};

// ---------- เสียง ----------
const audio = {
  id: 'audio', label: 'เสียง', icon: 'music',
  mount(body, ed) {
    const list = h('div');
    clear(body, head('เสียง'),
      h('div.tiles.one', addTile('plus', 'เพลง / เสียงบรรยาย', 'mp3, m4a, wav', () => ed.pick('audio'))),
      h('p.hint', 'เพลงจะเบาลงเองตอนมีคนพูด'),
      list);
    const update = () => { const rows = clipRows(ed, ['audio']); clear(list, rows ? section('บน timeline', rows) : null); };
    update();
    return { update };
  },
};

// ---------- ตัดเงียบ ----------
let pauseMode = null; // 'long' | 'short'; until chosen: long when there are any
let pauseMin = 1;

/** Settings of the detectors (driven by each plugin's `settings` list). */
function detectorForm(ed, changed) {
  const { store } = ed.app;
  const set = (id, patch) => {
    const cur = store.get().detectorSettings;
    store.set({ detectorSettings: { ...cur, [id]: { ...cur[id], ...patch } } });
    changed();
  };
  return detectors().map((d) => {
    const p = { ...(d.defaults || {}), ...(store.get().detectorSettings[d.id] || {}) };
    return h('div.det', tick(d.label, p.enabled !== false, (on) => set(d.id, { enabled: on })),
      p.enabled === false ? null : (d.settings || []).map((f) => h('label.field', h('span.lab', h('span', f.label)),
        f.type === 'text'
          ? h('textarea', { rows: 2, value: p[f.key], onchange: (e) => set(d.id, { [f.key]: e.target.value }) }, p[f.key])
          : h('span.unit-in', h('input', { type: 'number', value: String(p[f.key]), min: f.min, max: f.max, step: f.step || 1, onchange: (e) => set(d.id, { [f.key]: Number(e.target.value) }) }), f.unit || null))));
  });
}

const silence = {
  id: 'silence', label: 'ตัดเงียบ', icon: 'silence',
  mount(body, ed) {
    const { app } = ed;
    const box = h('div.stack');
    const D = ed.tl.duration;
    if (!pauseMode && !app.store.get().measuring) pauseMode = app.openSuggestions().length ? 'long' : 'short';
    pauseMode ||= 'long';

    /** Suggested stretches that are still (mostly) on the timeline and were not waved away. */
    function found() {
      const st = app.store.get();
      const list = pauseMode === 'long' ? app.suggestions() : pausesOf(ed.layer(), { min: pauseMin });
      const gone = piecesOf(st.edit, D).filter((p) => p.status === 'delete');
      const over = (rs, s) => rs.reduce((a, r) => a + Math.max(0, Math.min(r.end, s.end) - Math.max(r.start, s.start)), 0);
      return list.filter((s) => over(gone, s) < (s.end - s.start) * 0.7 && (pauseMode === 'short' || over(st.dismissed || [], s) < (s.end - s.start) * 0.7));
    }
    function cut(list) {
      const before = ed.program().duration;
      ed.main((w) => ({ edit: list.reduce((e, s) => deleteRange(e, s.start, s.end, D).edit, w.edit) }));
      toast(`ตัดออก ${list.length} ช่วง · สั้นลง ${formatDuration(before - ed.program().duration)} · Ctrl+Z ย้อนกลับ`);
    }
    function row(s) {
      const at = () => toProgram(ed.program(), s.start) ?? toProgram(ed.program(), s.end - 0.05);
      return h('li.sug', { onpointerenter: () => ed.bands(found(), s), onpointerleave: () => ed.bands(found()) },
        h('button.row', { type: 'button', onclick: () => { const T = at(); if (T != null) ed.play(Math.max(0, T - 2)); }, 'data-tip': 'ฟังตรงนี้' },
          icon('play', 13), h('span.grow', h('span.name.num', `${formatTime(s.start)} – ${formatTime(s.end)}`), h('span.sub', (s.reasons || []).join(' · ')))),
        h('span.sug-do', h('span.num', formatDuration(s.end - s.start)),
          h('button.btn.sm', { type: 'button', onclick: () => cut([s]) }, 'ตัด'),
          h('button.tool.sm', { type: 'button', 'aria-label': 'ไม่ตัดช่วงนี้', 'data-tip': 'ไม่ตัด เอาออกจากรายการ', onclick: () => { app.store.set({ dismissed: [...(app.store.get().dismissed || []), { start: s.start, end: s.end }] }); } }, icon('x', 14))));
    }
    function progress(what) {
      const p = app.store.get().measuring;
      return h('div.measuring', h('p', what), h('div.bar.on', h('div.bar-fill', { style: { width: `${Math.round((p?.ratio || 0) * 100)}%` } })));
    }

    function update() {
      const st = app.store.get();
      const list = found();
      ed.bands(list);
      const total = list.reduce((a, s) => a + s.end - s.start, 0);
      const waiting = pauseMode === 'long' ? !st.analysis?.silence && st.measuring : !ed.layer() && st.measuring;
      const all = list.length ? h('button.btn.primary.wide', { type: 'button', onclick: () => cut(found()) }, icon('scissors', 16), `ตัดทั้งหมด ${list.length} ช่วง · ${formatDuration(total)}`) : null;
      clear(box, waiting ? progress('กำลังฟังทั้งไฟล์เพื่อหาช่วงเงียบ…') : pauseMode === 'long'
        ? [
          list.length ? all : h('p.empty', st.measuring ? 'กำลังหา…' : 'ไม่พบช่วงพักยาว ลอง “เงียบสั้น ๆ”'),
          list.length ? h('ul.rows', list.map(row)) : null,
          fold('detectors', 'ตั้งค่าการหา', detectorForm(ed, () => app.measure())),
        ]
        : [
          slider({ label: 'เงียบนานกว่า', min: 0.3, max: 5, step: 0.1, value: pauseMin, fmt: (v) => `${v.toFixed(1)} วิ`, set: (v) => { pauseMin = v; soon(); } }),
          list.length ? all : h('p.empty', ed.layer() && !soundless(ed.layer()) ? 'ไม่พบช่วงที่เงียบนานขนาดนั้น' : 'ไฟล์นี้ไม่มีเสียง'),
          h('p.hint', 'เว้นหัวท้ายไว้ให้เล็กน้อย เสียงพูดไม่ขาด'),
        ]);
    }
    // while the slider moves only the button and the bands change: rebuilding the slider would drop the drag
    let timer = 0;
    const soon = () => { clearTimeout(timer); ed.bands(found()); timer = setTimeout(() => { if (!box.querySelector('input[type=range]:active')) update(); }, 200); };
    const refresh = () => {
      clear(body, head('ตัดเงียบ'), segmented(pauseMode, [['long', 'ช่วงพักยาว'], ['short', 'เงียบสั้น ๆ']], (v) => { pauseMode = v; refresh(); }, 'ชนิดของช่วงเงียบ'), box);
      update();
    };
    refresh();
    body.addEventListener('pointerup', () => { if (pauseMode === 'short') soon(); });
    return { update, dispose: () => { clearTimeout(timer); ed.bands([]); } };
  },
};

// ---------- บทพูด ----------
let syncing = false;
let follow = true;

const words = {
  id: 'words', label: 'บทพูด', icon: 'words',
  mount(body, ed) {
    const { app } = ed;
    const { store } = app;
    const D = ed.tl.duration;
    let spans = [];
    let lines = [];
    let els = [];
    let sel = null; // {a, b}: picked lines
    let now = -1;
    let proposals = null;
    let seen = null;
    const bar = h('div.words-bar');
    const input = h('input', { type: 'file', accept: TRANSCRIPT_EXT.join(','), hidden: true, onchange: async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) await app.setTranscript(f); } });

    const setAnchors = (list) => store.set({ anchors: list });
    const goLine = (i, play) => {
      const s = spans[i];
      const prog = ed.program();
      let T = null;
      for (let t = s.start; T == null && t <= s.end; t += 0.25) T = toProgram(prog, t);
      if (T == null) { for (let t = s.end; T == null && t < D; t += 0.5) T = toProgram(prog, t); }
      if (T == null) return;
      if (play) ed.play(T); else ed.seek(T);
    };

    function build() {
      const st = store.get();
      seen = [st.transcript, st.anchors, st.anchorMode, st.transcriptCandidates];
      const t = st.transcript;
      if (!t) {
        const cands = st.transcriptCandidates || [];
        lines = []; spans = []; els = [];
        clear(body, head('บทพูด'),
          h('p.hint', 'ใส่ไฟล์ถอดความที่มีเวลากำกับ แล้วตัดวิดีโอได้โดยเลือกข้อความ'),
          h('div.tiles.one', addTile('plus', 'เลือกไฟล์ถอดความ', 'docx, vtt, srt, txt', () => input.click())),
          cands.map((f) => h('button.btn.wide', { type: 'button', onclick: () => app.setTranscript(f) }, `ใช้ ${f.name}`)), input);
        return;
      }
      lines = mapLines(t, st.anchors, st.anchorMode);
      spans = lineSpans(lines, D);
      if (sel && Math.max(sel.a, sel.b) >= lines.length) sel = null;
      now = -1;
      const pin = (l) => {
        const g = Math.round(ed.source() * 10) / 10;
        setAnchors([...store.get().anchors.filter((a) => a.tau !== l.tau), { id: newId('a'), tau: l.tau, g, lineIdx: l.idx }]);
        toast(`ปรับเวลาแล้ว: บรรทัดนี้เริ่มที่ ${formatTime(g)}`);
      };
      els = lines.map((l, i) => h('li.line', { dataset: { i } },
        h('button.num', { type: 'button', onclick: () => goLine(i, true), 'aria-label': `เล่นจาก ${formatTime(l.g)}` }, formatTime(l.g, { short: D < 3600 })),
        h('div.line-text', l.speaker ? h('b', `${l.speaker} `) : null, l.text),
        syncing ? h('button.tool.sm', { type: 'button', 'aria-label': 'บรรทัดนี้เริ่มพูดตรงตำแหน่งเล่น', 'data-tip-left': 'เริ่มพูดตรงตำแหน่งเล่นตอนนี้', onclick: () => pin(l) }, icon('pin', 15)) : null));
      const list = h('ol.lines', els);
      list.addEventListener('pointerdown', (e) => {
        const li = e.target.closest('.line');
        if (!li || e.button !== 0 || e.target.closest('button')) return;
        e.preventDefault();
        document.activeElement?.blur?.();
        const i = Number(li.dataset.i);
        sel = e.shiftKey && sel ? { a: sel.a, b: i } : { a: i, b: i };
        ed.select(null);
        if (!e.shiftKey) goLine(i, false);
        paint();
        const move = (ev) => {
          const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.('.line');
          if (!el || !list.contains(el) || !sel) return;
          const j = Number(el.dataset.i);
          if (j !== sel.b) { sel = { a: sel.a, b: j }; paint(); }
        };
        const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      });
      const last = lines[lines.length - 1];
      clear(body,
        head('บทพูด', h('button.tool', { type: 'button', 'aria-pressed': String(syncing), 'aria-label': 'ปรับเวลาให้ตรงเสียง', 'data-tip-left': 'ปรับเวลาให้ตรงเสียง', onclick: () => { syncing = !syncing; proposals = null; build(); } }, icon('target', 17))),
        syncing ? syncBox(st) : null,
        last && last.g > D + 60 ? h('p.note.warn', 'บทพูดยาวกว่าวิดีโอ อาจเป็นคนละไฟล์กัน') : null,
        bar, list,
        h('div.line-foot', tick('เลื่อนตามเสียง', follow, (v) => { follow = v; }), h('button.link', { type: 'button', onclick: () => input.click() }, 'เปลี่ยนไฟล์'), h('button.link', { type: 'button', onclick: () => app.setTranscript(null) }, 'ไม่ใช้'), input));
      paint();
    }

    /** Matching the transcript's clock to the sound: pins, and a guess from where sound comes back. */
    function syncBox(st) {
      const anchors = [...st.anchors].sort((a, b) => a.tau - b.tau);
      const sil = st.analysis?.silence;
      const shift = (d) => `${d >= 0 ? '+' : '−'}${Math.abs(d).toFixed(1)} วิ`;
      return h('div.sync',
        h('p.hint', 'เล่นวิดีโอ พอได้ยินประโยคไหนเริ่ม ให้กดหมุดท้ายบรรทัดนั้น'),
        anchors.length ? h('ul.rows', anchors.map((a) => h('li', h('div.row.static', h('span.num.grow', `${formatTime(a.tau)} → ${formatTime(a.g, { decimals: 1 })}`), h('span.num', shift(a.g - a.tau)),
          h('button.tool.sm', { type: 'button', 'aria-label': 'ลบหมุด', onclick: () => setAnchors(store.get().anchors.filter((x) => x.id !== a.id)) }, icon('x', 14)))))) : null,
        anchors.length > 1 ? choice({ label: 'ระหว่างหมุด', value: st.anchorMode, options: [['linear', 'ไล่เวลาทีละน้อย'], ['step', 'กระโดดที่หมุด (หยุดบันทึกแล้วเริ่มใหม่)']], set: (v) => store.set({ anchorMode: v }) }) : null,
        sil ? h('button.btn.sm', { type: 'button', onclick: () => { proposals = proposeAnchors({ transcript: st.transcript, anchors: st.anchors, anchorMode: st.anchorMode, silence: sil }); build(); } }, 'เดาจากจุดที่เสียงกลับมา') : null,
        proposals ? (proposals.length ? h('ul.rows', proposals.map((p) => h('li', h('div.row.static', h('span.num.grow', `${formatTime(p.tau)} → ${formatTime(p.g, { decimals: 1 })}`), h('span.num', shift(p.shift)),
          h('button.btn.sm', { type: 'button', onclick: () => { proposals = proposals.filter((x) => x !== p); setAnchors([...store.get().anchors.filter((a) => a.tau !== p.tau), { id: newId('a'), tau: p.tau, g: p.g, lineIdx: p.lineIdx }]); } }, 'ใช้')))))
          : h('p.hint', 'ไม่พบจุดที่จับคู่ได้ชัดเจน')) : null);
    }

    /** Line marks (cut, picked) and the bar, without rebuilding the list. */
    function paint() {
      if (!els.length) return;
      const states = lineStates(spans, piecesOf(store.get().edit, D));
      const lo = sel ? Math.min(sel.a, sel.b) : -1;
      const hi = sel ? Math.max(sel.a, sel.b) : -2;
      els.forEach((el, i) => {
        el.classList.toggle('gone', states[i] === 'gone');
        el.classList.toggle('partly', states[i] === 'partly');
        el.classList.toggle('sel', i >= lo && i <= hi);
      });
      if (!sel) { clear(bar, h('span.hint', 'คลิกหรือลากเลือกบรรทัด แล้วกด ', h('kbd', 'Delete'))); return; }
      const r = rangeOfLines(spans, lo, hi);
      const gone = states.slice(lo, hi + 1).some((x) => x === 'gone' || x === 'partly');
      const kept = states.slice(lo, hi + 1).some((x) => x !== 'gone');
      clear(bar, h('span.grow', `${r.count} บรรทัด · ${formatDuration(r.end - r.start)}`),
        gone ? h('button.btn.sm', { type: 'button', onclick: bring }, 'นำกลับ') : null,
        kept ? h('button.btn.sm.danger', { type: 'button', onclick: remove }, icon('scissors', 14), 'ตัด') : null);
    }
    /** The picked lines as source time, both ends moved into the nearest pause when there is a waveform. */
    function range() {
      const r = rangeOfLines(spans, sel.a, sel.b);
      return { start: ed.grid(quietestNear(ed.layer(), r.start)), end: ed.grid(quietestNear(ed.layer(), r.end)) };
    }
    function remove() {
      if (!sel) return false;
      const { start, end } = range();
      sel = null;
      ed.main((w) => ({ edit: deleteRange(w.edit, start, end, D).edit }));
      return true;
    }
    function bring() {
      const { start, end } = range();
      sel = null;
      ed.main((w) => ({ edit: keepRange(w.edit, start, end, D) }));
    }

    build();
    return {
      update() {
        const st = store.get();
        const next = [st.transcript, st.anchors, st.anchorMode, st.transcriptCandidates];
        if (next.some((v, i) => v !== seen[i])) build(); else paint();
      },
      time() {
        if (!els.length) return;
        const g = ed.source();
        let lo = 0; let hi = lines.length - 1; let i = -1;
        while (lo <= hi) { const m = (lo + hi) >> 1; if (lines[m].g <= g + 0.05) { i = m; lo = m + 1; } else hi = m - 1; }
        if (i === now) return;
        els[now]?.classList.remove('now');
        now = i;
        const el = els[i];
        if (!el) return;
        el.classList.add('now');
        // no auto-scroll while lines are being picked: the list would move under the mouse
        if (!follow || sel) return;
        const box = body.getBoundingClientRect();
        const r = el.getBoundingClientRect();
        if (r.top < box.top + 60 || r.bottom > box.bottom - 40) body.scrollTop += r.top - box.top - box.height * 0.35;
      },
      /** Delete key: cut the picked lines. Returns whether there were any. */
      remove,
      escape() { if (!sel) return false; sel = null; paint(); return true; },
    };
  },
};

export const PANELS = [media, text, audio, silence, words];
