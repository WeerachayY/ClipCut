// Export, as a dialog over the editor: name, how to make the file, one file or one per clip, side files.
import { h, clear, icon, toast } from './dom.js';
import { fold, segmented, choice, tick } from './controls.js';
import { exportProfiles, exportExtras } from '../core/registry.js';
import { estimatePartBytes } from '../core/plan.js';
import { exportProgram, needsOf, isMixed } from '../render/export-program.js';
import { gpuSupport } from '../render/gpu.js';
import { emptyArrange, setClipOn, setClipName } from '../core/arrange.js';
import { mainClips } from '../core/maintrack.js';
import { formatTime, formatBytes, formatDuration } from '../core/time.js';
import { runExport, partFileName, safeName, outputExtension, profilesFor, MAX_OUTPUT_BYTES } from '../media/export.js';
import { ffmpeg } from '../media/ffmpeg.js';
import { ensureWritable, outputDir, writeFileTo } from '../io/folder.js';

const defaultBase = (videos) => `${(videos[0]?.name || 'video').replace(/\.[^.]+$/, '')}_ตัดแล้ว`;
const MIME = { mp4: 'video/mp4', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', txt: 'text/plain', srt: 'application/x-subrip' };
const CANCELLED = 'ยกเลิกแล้ว ไฟล์ที่ยังสร้างไม่เสร็จจะไม่ถูกบันทึก';

/** Options of a profile: its defaults, then what the user picked for it. */
const optionsOf = (st, profile) => ({ ...Object.fromEntries((profile.options || []).map((x) => [x.key, x.default])), ...(st.exportProfile === profile.id ? st.exportOptions || {} : {}) });

/**
 * The export profile in use (one that fits this job and what is on the timeline) and what will be made with it.
 * `viaProgram` = rendered by render/export-program.js.
 */
export function currentExport(app) {
  const st = app.store.get();
  const tl = app.timeline();
  const profs = profilesFor(exportProfiles(), tl);
  const separate = st.arrange?.mode === 'clips';
  const as = app.build({ separate });
  const needs = [...needsOf(as.compose, as.program, tl.kind), ...(isMixed(as.plan, app.signature) ? ['mixed'] : [])];
  const fits = (p) => needs.every((n) => (p.handles || []).includes(n));
  const wanted = profs.find((p) => p.id === st.exportProfile);
  const profile = wanted && fits(wanted) ? wanted : profs.find(fits) || profs[0];
  const { plan, program, compose, skipped } = app.build({ snap: profile.snapToKeyframes !== false, separate });
  const viaProgram = needs.some((n) => n !== 'mixed') || !!profile.renderOnly;
  const options = optionsOf(st, profile);
  return { st, tl, profs, profile, plan, program, compose, skipped, needs, fits, viaProgram, options, separate, ext: outputExtension(profile, tl, options) };
}

/** Side files (captions, report…): which are on, with their options. */
function extrasState(st, ctx) {
  return exportExtras().map((x) => {
    const saved = st.exportExtras?.[x.id] || {};
    const options = { ...Object.fromEntries((x.options || []).map((o) => [o.key, o.default])), ...saved };
    const available = x.available ? x.available(ctx) : true;
    return { x, available, on: available && (saved.on ?? x.defaultOn !== false), options };
  });
}

/** `program`: given when speed changes moved the times (captions follow the program, not the plain plan). */
function extrasContext(app, st, tl, plan, base, names, { program = null, skipped = [] } = {}) {
  return { plan, program, skipped, timeline: tl, base, fileBase: safeName(base) || 'video', names, spans: app.spans(), transcript: st.transcript };
}

/** Opens the dialog; resolves when it is closed. */
export function openExport(app, { poster } = {}) {
  const { store } = app;
  const tl = app.timeline();
  const audio = tl.kind === 'audio';
  let running = false;
  let results = null;
  let progress = null;
  let error = null;
  let blobUrls = [];
  let signal = null;
  let gpu = null;      // {ok, reason} once checked
  let settling = null; // end of the last run, clean-up included (a cancelled render stops at its next frame)

  const facts = h('div.facts');
  const form = h('div.ex-form');
  const foot = h('footer.ex-foot');
  const thumb = h('canvas.ex-poster', { width: 480, height: 270 });
  const shot = poster?.();
  if (shot?.width) {
    thumb.height = Math.round((480 * shot.height) / shot.width);
    thumb.getContext('2d').drawImage(shot, 0, 0, thumb.width, thumb.height);
  }
  const closeBtn = h('button.tool', { type: 'button', 'aria-label': 'ปิด', onclick: () => close() }, icon('x', 18));
  const dlg = h('dialog.export',
    h('header.ex-head', h('h2', 'ส่งออก'), closeBtn),
    h('div.ex-body', h('div.ex-side', shot ? thumb : h('div.ex-poster.sound', icon('music', 34)), facts), form),
    foot);

  const set = (patch) => store.set(patch);
  const arrange = () => ({ ...emptyArrange(), ...(store.get().arrange || {}) });
  const setArrange = (fn) => app.commitWork({ arrange: fn(arrange()) });

  // ---------- what will be made ----------
  function renderFacts(c) {
    const parts = c.viaProgram ? c.program.parts : c.plan.parts;
    const total = parts.reduce((a, p) => a + p.duration, 0);
    const bytes = c.profile.speed === 'fast' && !c.profile.render ? c.plan.parts.reduce((a, p) => a + estimatePartBytes(p, tl), 0) : null;
    const row = (k, v) => h('div.fact', h('span', k), h('b', v));
    clear(facts, row('ความยาว', formatTime(total)), parts.length !== 1 ? row('จำนวน', `${parts.length} ไฟล์`) : null, bytes ? row('ขนาดประมาณ', formatBytes(bytes)) : null);
  }

  function warnings(c) {
    const { plan, profile } = c;
    const out = [];
    const exact = c.profs.find((p) => p.id === (audio ? 'audio-exact' : 'gpu-h264'));
    const short = plan.warnings.filter((w) => w.type === 'ineffective-cut').length;
    if (short) out.push(h('p.note.warn', `มี ${short} ช่วงที่สั้นเกินกว่าจะตัดแบบไม่บีบอัด จะยังอยู่ในไฟล์ `, exact ? h('button.link', { type: 'button', onclick: () => set({ exportProfile: exact.id, exportOptions: {} }) }, `ใช้ “${exact.label}” แทน`) : null));
    plan.warnings.filter((w) => w.type !== 'ineffective-cut').forEach((w) => out.push(h('p.note.warn', w.message)));
    if (!audio && !tl.hasKeyframes && plan.snapped === false && profile.speed === 'fast' && !profile.render) out.push(h('p.note.warn', 'อ่านตำแหน่ง keyframe ไม่ได้ ภาพอาจกระตุกสั้น ๆ ที่รอยตัด'));
    if (profile.render === 'gpu' && gpu && !gpu.ok) out.push(h('p.note.warn', gpu.reason));
    if (profile.speed === 'fast' && !profile.render && plan.parts.some((p) => estimatePartBytes(p, tl) > MAX_OUTPUT_BYTES)) out.push(h('p.note.warn', 'บางไฟล์จะใหญ่เกิน 1.9 GB ซึ่ง browser สร้างไม่ได้ แบ่งเป็นหลายไฟล์ หรือเลือกแบบตัดเป๊ะ'));
    return out;
  }

  function clipList(c) {
    const clips = mainClips(store.get(), tl.duration);
    const { off } = arrange();
    return h('ul.ex-clips', clips.map((k) => h(`li${off[k.key] ? '.off' : ''}`,
      h('input', { type: 'checkbox', checked: !off[k.key], 'aria-label': `ส่งออก ${k.name}`, onchange: (e) => setArrange((a) => setClipOn(a, k.key, e.target.checked)) }),
      h('input', { type: 'text', value: k.named ? k.name : '', placeholder: k.name, maxlength: 60, 'aria-label': `ชื่อไฟล์ของ ${k.name}`, onchange: (e) => setArrange((a) => setClipName(a, k.key, e.target.value)) }),
      h('span.num', formatDuration(k.end - k.start)))));
  }

  function renderForm(c) {
    const { st, profs, profile, needs, options, separate } = c;
    const base = st.outputBase || defaultBase(st.videos);
    const pickOption = (key, value) => set(st.exportProfile === profile.id
      ? { exportOptions: { ...st.exportOptions, [key]: value } }
      : { exportProfile: profile.id, exportOptions: { [key]: value } });
    const files = mainClips(st, tl.duration).length;
    const names = c.plan.parts.map((p) => partFileName(base, p, c.plan.parts.length, c.ext));
    const extras = extrasState(st, extrasContext(app, st, tl, c.plan, base, names));
    const setExtra = (id, patch) => set({ exportExtras: { ...(st.exportExtras || {}), [id]: { ...(st.exportExtras?.[id] || {}), ...patch } } });
    const top = form.scrollTop;
    clear(form,
      h('label.field', h('span.lab', h('span', 'ชื่อไฟล์')), h('input', { type: 'text', value: base, onchange: (e) => set({ outputBase: e.target.value.trim() }) })),
      h('div.profiles', { role: 'radiogroup', 'aria-label': 'วิธีสร้างไฟล์' }, profs.map((p) => {
        const ok = c.fits(p);
        const on = p.id === profile.id;
        return h(`label.profile${on ? '.on' : ''}${ok ? '' : '.off'}`,
          h('input', { type: 'radio', name: 'profile', value: p.id, checked: on, disabled: !ok, onchange: () => set({ exportProfile: p.id, exportOptions: {} }) }),
          h('span', h('strong', p.label), h('small', ok ? p.description : `ใช้ไม่ได้กับ${needs.filter((n) => !(p.handles || []).includes(n)).map((n) => ({ audio: 'เพลงและระดับเสียง', speed: 'ความเร็วที่ปรับไว้', visual: 'ข้อความ ซับ หรือภาพซ้อน', mixed: 'คลิปที่ขนาดภาพหรือชนิดไฟล์ต่างกัน' }[n])).join(' และ ')}`)));
      })),
      c.skipped.length && !separate ? h('p.hint.skips', `ข้าม ${c.skipped.length} ท่อนที่ไม่เอา: ${c.skipped.map((k) => k.name).join(', ')}`) : null,
      c.skipped.length && profile.snapToKeyframes && profile.speed === 'fast' && !audio ? h('p.note.warn', 'แบบนี้จุดตัดคลาดได้ 1–2 วินาที ท่อนที่ไม่เอาอาจติดมานิดหน่อย ถ้าต้องไม่หลุดเลยให้ใช้ “ตัดเป๊ะ”') : null,
      profile.options?.length ? h('div.two', profile.options.map((o) => choice({ label: o.label, value: options[o.key], options: o.choices.map((x) => [x.value, x.label]), set: (v) => pickOption(o.key, v) }))) : null,
      files > 1 ? h('div.field', h('span.lab', h('span', 'ไฟล์')), segmented(separate ? 'each' : 'one', [['one', app.build().program.parts.length > 1 ? `ตามจุดที่แบ่งไว้ (${app.build().program.parts.length} ไฟล์)` : 'รวมเป็นไฟล์เดียว'], ['each', 'แยกคลิปละไฟล์']], (v) => setArrange((a) => ({ ...a, mode: v === 'each' ? 'clips' : 'cut' })), 'ไฟล์'), separate ? clipList(c) : null) : null,
      extras.length ? fold('ex-extras', `ไฟล์เสริม${extras.some((e) => e.on) ? ` · ${extras.filter((e) => e.on).length}` : ''}`, extras.map(({ x, available, on, options: o }) => h('div.extra',
        tick(`${x.label}${!available && x.unavailableHint ? ` (${x.unavailableHint})` : ''}`, on, (v) => setExtra(x.id, { on: v }), { disabled: !available }),
        on ? (x.options || []).map((opt) => (opt.type === 'checkbox' ? tick(opt.label, o[opt.key] !== false, (v) => setExtra(x.id, { [opt.key]: v })) : null)) : null))) : null,
      warnings(c));
    form.scrollTop = top;
  }

  // ---------- running ----------
  let live = null; // the progress row while running: updated in place, so a click on "ยกเลิก" always lands
  function renderProgress() {
    const p = progress || { message: 'เริ่ม…', ratio: 0 };
    const speed = p.speed ? ` · ${p.speed.toFixed(p.speed >= 10 ? 0 : 1)}× ของเวลาจริง` : '';
    const pct = `${Math.round((p.ratio || 0) * 100)}%`;
    if (!live?.msg.isConnected) {
      live = { msg: h('span.progress-msg'), pct: h('b.num'), fill: h('div.bar-fill') };
      clear(foot, h('div.ex-progress', h('p', live.msg, live.pct), h('div.bar.on', live.fill)),
        h('button.btn', { type: 'button', onclick: cancel }, 'ยกเลิก'));
    }
    live.msg.textContent = `${p.message}${p.parts > 1 ? ` (${p.part + 1}/${p.parts})` : ''}${speed}`;
    live.pct.textContent = pct;
    live.fill.style.width = pct;
  }

  function renderFoot(c = null) {
    const where = store.get().source?.kind === 'folder' ? `บันทึกใน ${store.get().source.name}/output` : 'บันทึกผ่าน browser';
    if (running) { renderProgress(); return; }
    if (results) {
      clear(foot, h('div.ex-results',
        h('p', icon('check', 17), h('strong', results.where ? `เสร็จแล้ว อยู่ใน ${results.where}` : 'เสร็จแล้ว กดบันทึกทีละไฟล์')),
        h('ul', results.files.map((r) => {
          const dl = blobUrls.find((b) => b.name === r.name);
          return h('li', h('span.grow', r.name), h('span.num', formatBytes(r.bytes)), dl ? h('a.btn.sm.primary', { href: dl.url, download: r.name }, icon('download', 14), 'บันทึก') : null);
        }))),
      h('button.btn', { type: 'button', onclick: () => { results = null; render(); } }, 'ส่งออกอีกครั้ง'));
      return;
    }
    const blocked = c.plan.parts.length === 0 || (c.profile.render === 'gpu' && gpu && !gpu.ok);
    clear(foot, error ? h('p.note.bad', error) : h('p.hint', where),
      h('button.btn.primary.go', { type: 'button', disabled: blocked, onclick: start }, icon('share', 16), c.plan.parts.length > 1 ? `ส่งออก ${c.plan.parts.length} ไฟล์` : 'ส่งออก'));
  }

  function render() {
    const c = currentExport(app);
    dlg.classList.toggle('running', running);
    closeBtn.disabled = running;
    form.inert = running;
    renderFacts(c);
    renderForm(c);
    renderFoot(c);
  }

  async function start() {
    error = null;
    results = null;
    running = true;
    app.exporting = true;
    progress = { message: 'เริ่ม…', ratio: 0, part: 0, parts: 1 };
    render();
    const mine = { aborted: false };
    signal = mine;
    const st = store.get();
    const opened = [];
    let outDir = null;
    const show = (p) => { if (signal !== mine) return; progress = p; renderFoot(); };
    // pressed again right after "ยกเลิก": let the old run finish removing its half file first (same file name)
    if (settling) { show({ message: 'รอให้การส่งออกครั้งก่อนหยุด…', ratio: 0 }); await settling; }
    let settle;
    settling = new Promise((r) => { settle = r; });
    try {
      // ffmpeg does one thing at a time: the measuring of the sound may still be going on
      while (app.measuring && !mine.aborted) {
        show({ message: 'รอฟังเสียงทั้งไฟล์ให้เสร็จก่อน…', ratio: store.get().measuring?.ratio || 0 });
        await Promise.race([app.measuring, new Promise((r) => setTimeout(r, 400))]);
      }
      if (mine.aborted) throw Object.assign(new Error(CANCELLED), { name: 'AbortError' });
      const { profile, plan, program, compose, skipped, viaProgram, options, needs } = currentExport(app);
      const base = st.outputBase || defaultBase(st.videos);
      let writeOutput;
      let where = null;
      let openOutput = null;
      if (st.source?.kind === 'folder' && await ensureWritable(st.source.dir).catch(() => false)) {
        const out = await outputDir(st.source.dir);
        outDir = out;
        writeOutput = (name, data) => writeFileTo(out, name, data);
        // rendered video goes straight to disk as it is made (no size limit from memory)
        openOutput = async (name) => {
          const fh = await out.getFileHandle(name, { create: true });
          const writable = await fh.createWritable();
          opened.push({ name, writable });
          return { writable, size: async () => (await fh.getFile()).size };
        };
        where = `${st.source.name}/output`;
      } else {
        // No folder: keep results in memory and let the user click to save each one
        // (browsers block several automatic downloads in a row).
        blobUrls.forEach((u) => URL.revokeObjectURL(u.url));
        blobUrls = [];
        writeOutput = async (name, data) => { blobUrls.push({ name, url: URL.createObjectURL(new Blob([data], { type: MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream' })) }); };
      }
      const files = st.videos.map((v) => v.file);
      const res = viaProgram
        ? await exportProgram({ mode: profile.render || 'copy-mix', program, plan, timeline: tl, files, compose, assets: app.assets, profile, options, outputBase: base, writeOutput, openOutput, onProgress: show, signal: mine })
        : await runExport({ plan, timeline: tl, files, profile, options, outputBase: base, writeOutput, onProgress: show });
      const ctx = extrasContext(app, st, tl, plan, base, res.map((r) => r.name), { program: viaProgram && needs.includes('speed') ? program : null, skipped });
      const side = [];
      for (const ex of extrasState(st, ctx).filter((e) => e.on)) {
        for (const f of ex.x.build({ ...ctx, options: ex.options })) {
          const bytes = typeof f.data === 'string' ? new TextEncoder().encode(f.data) : f.data;
          await writeOutput(f.name, bytes);
          side.push({ name: f.name, bytes: bytes.byteLength });
        }
      }
      results = { files: [...res, ...side], where };
      toast('ส่งออกเสร็จแล้ว', 'success');
      app.markExported();
    } catch (e) {
      const stopped = mine.aborted || e.name === 'AbortError';
      if (!stopped) { console.error(e); error = e.message; }
      // a video that was being written to the folder: do not leave half a file behind
      for (const o of opened) {
        await o.writable.abort?.().catch(() => {});
        await outDir?.removeEntry(o.name).catch(() => {});
      }
    } finally {
      settling = null;
      settle();
      // a run started after this one was cancelled owns the screen now
      if (signal === mine || !signal) { signal = null; running = false; app.exporting = false; progress = null; render(); }
    }
  }

  function cancel() {
    if (signal) signal.aborted = true;
    signal = null;
    running = false;
    app.exporting = false;
    if (!app.measuring) ffmpeg.cancel();
    error = CANCELLED;
    render();
  }

  // ---------- opening and closing ----------
  let resolveClosed;
  const closed = new Promise((r) => { resolveClosed = r; });
  // only what this dialog shows: an autosave tick must not rebuild a field being typed in
  const WATCH = ['edit', 'arrange', 'compose', 'exportProfile', 'exportOptions', 'exportExtras', 'outputBase', 'layers', 'videos'];
  let seen = WATCH.map((k) => store.get()[k]);
  const unsub = store.subscribe((st) => {
    const now = WATCH.map((k) => st[k]);
    if (now.every((v, i) => v === seen[i])) return;
    seen = now;
    if (!running) { results = null; error = null; render(); }
  });
  function close() {
    if (running) return;
    unsub();
    blobUrls.forEach((u) => URL.revokeObjectURL(u.url));
    dlg.close();
    dlg.remove();
    resolveClosed();
  }
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  document.body.append(dlg);
  render();
  dlg.showModal();
  gpuSupport().then((r) => { gpu = r; if (!running && !r.ok) render(); }).catch(() => {});
  return closed;
}
