import './plugins/index.js';
import { APP_VERSION } from './version.js';
import { createStore, newId, serializeProject, restoreProject, videosKey, PROJECT_FILE } from './core/store.js';
import { Timeline } from './core/timeline.js';
import { findTranscriptParser, detectors, mediaLayers } from './core/registry.js';
import { suggestCuts } from './core/analysis.js';
import { emptyEdit, piecesOf } from './core/cuts.js';
import { dedupeLines } from './plugins/transcript/common.js';
import { mediaKind, classifyFiles, pickFolder, pickFiles, pickFilesWithInput, listDirFiles, filesFromDrop, writeFileTo, downloadBlob, ensurePermission, canWriteNow, canOpenFolder, canPickFiles } from './io/folder.js';
import * as jobsDb from './io/jobs-db.js';
import { autoJobName, cleanJobName, duplicateName, jobSummary, matchFiles, relativeTime, lastActive, sortJobs } from './core/jobs.js';
import { captureThumbnail } from './media/thumbnail.js';
import { safeName } from './media/export.js';
import { probeVideo } from './media/probe.js';
import { runMediaAnalysis, readStreamInfo, compatSignature, isMediaDetector, keyframesViaFfprobe } from './media/analyze.js';
import { ffmpeg, isCancelled } from './media/ffmpeg.js';
import { h, clear, toast, ask, busy } from './ui/dom.js';
import { formatTime } from './core/time.js';
import { isEmpty as nothingMade } from './core/compose.js';
import { buildWork, upgradeWork, markFiles } from './core/maintrack.js';
import { AssetLibrary } from './render/assets.js';
import * as homeScreen from './ui/screen-home.js';
import * as editor from './ui/editor.js';

const store = createStore();
const SCREENS = { home: homeScreen, edit: editor };

let tlCache = { key: null, tl: null };
// undo/redo history of the work: cut points, order of the clips, and what is laid over them
const history = { past: [], future: [] };
const snap = () => { const s = store.get(); return { edit: s.edit, arrange: s.arrange, compose: s.compose }; };
const HISTORY_MAX = 200;
let dragging = false; // a drag in progress: its changes are one undo step
let suggested = { key: null, list: [] };
const app = {
  store,

  /** Timeline for the current video order (cached). */
  timeline() {
    const s = store.get();
    const key = s.videos.map((v) => `${v.id}:${v.duration}:${v.keyframes ? v.keyframes.length : 0}:${v.fps || 0}:${v.kind || ''}`).join('|');
    if (key !== tlCache.key) {
      tlCache = { key, tl: new Timeline(s.videos.map((v) => ({ id: v.id, name: v.name, size: v.size, duration: v.duration || 0, keyframes: v.keyframes, fps: v.fps, kind: v.kind }))) };
    }
    return tlCache.tl;
  },

  go(step) { store.set({ step }); window.scrollTo(0, 0); },

  // ---------- jobs ----------

  /** Job list for the home screen, most recently used first. */
  async listJobs() {
    try { return sortJobs(await jobsDb.listJobs()); } catch (e) {
      console.warn('jobs', e);
      if (!warnedStorage) { warnedStorage = true; toast('browser นี้เก็บรายการงานไม่ได้ (อาจเป็นหน้าต่างส่วนตัว) งานจะหายเมื่อปิดหน้า', 'error', 9000); }
      return [];
    }
  },

  async newFromFolder() {
    let picked;
    try { picked = await pickFolder(); } catch (e) { if (e.name !== 'AbortError') toast(`เปิดโฟลเดอร์ไม่ได้: ${e.message}`, 'error'); return; }
    await app.startJob(picked.files, { kind: 'folder', dir: picked.dir, name: picked.dir.name });
  },

  /** `fileList` comes from a plain file input (browsers without file handles). */
  async newFromFiles(fileList = null) {
    if (fileList) { await app.startJob([...fileList], { kind: 'files', name: '' }); return; }
    let picked;
    try { picked = await pickFiles(); } catch (e) { if (e.name !== 'AbortError') toast(`เปิดไฟล์ไม่ได้: ${e.message}`, 'error'); return; }
    await app.startJob(picked.files, { kind: 'files', name: '', handles: picked.handles });
  },

  async newFromDrop(dataTransfer) {
    const { files, dir, handles } = await filesFromDrop(dataTransfer);
    await app.startJob(files, dir ? { kind: 'folder', dir, name: dir.name } : { kind: 'files', name: '', handles });
  },

  /** New job from picked files, or the existing job when these are the same folder / files. */
  async startJob(files, src) {
    const c = classifyFiles(files);
    if (!c.videos.length) { toast('ไม่พบไฟล์วิดีโอ (.mp4 / .mov) หรือไฟล์เสียง (.mp3 / .m4a / .wav) ในสิ่งที่เลือก', 'error'); return; }
    let saved = null;
    if (c.project) { try { saved = JSON.parse(await c.project.text()); } catch { /* broken file */ } }
    if (saved?.app !== 'clipcut') saved = null;
    const jobs = await app.listJobs();

    let existing = null;
    if (src.kind === 'folder') {
      existing = (saved?.jobId && jobs.find((j) => j.id === saved.jobId && !j.missing)) || null;
      for (const j of jobs) {
        if (existing) break;
        if (j.dir && await j.dir.isSameEntry(src.dir).catch(() => false)) existing = j;
      }
    } else {
      const key = videosKey(c.videos);
      const twin = jobs.find((j) => !j.dir && videosKey(j.videos || []) === key);
      if (twin) {
        const choice = await ask({
          title: 'มีงานจากไฟล์ชุดนี้อยู่แล้ว',
          body: `“${twin.name}” ใช้ไฟล์ชุดเดียวกัน แก้ล่าสุด${relativeTime(lastActive(twin))}`,
          buttons: [{ label: 'ยกเลิก', value: null }, { label: 'สร้างงานใหม่', value: 'new' }, { label: 'เปิดงานเดิม', value: 'open', kind: 'primary' }],
        });
        if (choice === null) return;
        if (choice === 'open') existing = twin;
      }
    }
    if (existing) {
      // the user just picked these files, so remember where they are now
      const where = src.kind === 'folder' ? { dir: src.dir, handles: null, source: { kind: 'folder', name: src.name } } : { dir: null, handles: src.handles || existing.handles || null };
      toast(`เปิดงานเดิม “${existing.name}”`);
      await app.loadJob({ ...existing, ...where, missing: false }, files);
      return;
    }

    const now = Date.now();
    const job = {
      id: newId('j'), name: autoJobName(src, c.videos.map((f) => f.name)),
      createdAt: now, editedAt: now, openedAt: now, exportedAt: null,
      source: { kind: src.kind, name: src.name || '' }, dir: src.dir || null, handles: src.handles || null,
      videos: c.videos.map((f) => ({ name: f.name, size: f.size })), project: null, transcript: null, step: 'edit',
      thumb: null, summary: null, missing: false,
    };
    // a project file left in the folder by earlier work (another computer, or a cleared browser)
    if (saved && !matchFiles(saved.videos || [], c.videos).missing.length) {
      const choice = await ask({
        title: 'พบงานที่ทำค้างไว้ในโฟลเดอร์นี้',
        body: `${saved.jobName ? `“${saved.jobName}” ` : ''}บันทึกล่าสุด ${saved.savedAt ? new Date(saved.savedAt).toLocaleString('th-TH') : ''}`,
        buttons: [{ label: 'เริ่มใหม่', value: 'new' }, { label: 'ทำต่อจากเดิม', value: 'resume', kind: 'primary' }],
      });
      if (choice === 'resume') {
        job.project = saved;
        if (saved.jobName) job.name = saved.jobName;
        if (saved.jobId && !jobs.some((j) => j.id === saved.jobId)) job.id = saved.jobId;
      }
    }
    jobsDb.keepStorage();
    await app.loadJob(job, files);
  },

  /** Open a job from the home screen. Call straight from the click: the browser may ask for access. */
  async openJob(rec) {
    let files = null;
    let lost = false;
    try {
      if (rec.dir) {
        if (!(await ensurePermission(rec.dir, 'readwrite'))) { toast('ต้องอนุญาตให้เข้าถึงโฟลเดอร์ก่อน จึงจะเปิดงานนี้ได้', 'error', 7000); return; }
        files = await listDirFiles(rec.dir);
      } else if (rec.handles?.length) {
        files = [];
        for (const fh of rec.handles) {
          if (!(await ensurePermission(fh, 'read'))) { toast('ต้องอนุญาตให้อ่านไฟล์ก่อน จึงจะเปิดงานนี้ได้', 'error', 7000); return; }
          try { files.push(await fh.getFile()); } catch { /* this one was moved; the check below decides */ }
        }
      }
    } catch (e) {
      console.warn('open job', e);
      files = null;
      lost = true;
    }
    const missing = files ? matchFiles(rec.videos, classifyFiles(files).videos).missing : rec.videos.map((v) => v.name);
    if (files && !missing.length) { await app.loadJob({ ...rec, missing: false }, files); return; }
    if (files || lost) await jobsDb.putJob({ ...rec, missing: true }).catch(() => {});
    await app.relink({ ...rec, missing: !!(files || lost) }, missing);
  },

  /** The job's videos were moved, or this browser cannot remember files: let the user point to them. */
  async relink(rec, missing) {
    const found = rec.missing;
    const choice = await ask({
      title: found ? 'หาไฟล์ของงานนี้ไม่เจอ' : 'เลือกไฟล์ของงานนี้อีกครั้ง',
      body: h('div.relink',
        h('p', found ? 'ไฟล์อาจถูกย้ายหรือเปลี่ยนชื่อ เลือกไฟล์เดิมอีกครั้ง แอปจะจับคู่จากชื่อและขนาดไฟล์ จุดตัดที่ทำไว้ยังอยู่ครบ'
          : 'browser นี้จำตำแหน่งไฟล์ไว้ไม่ได้ เลือกไฟล์เดิมอีกครั้ง แอปจะจับคู่จากชื่อและขนาดไฟล์ จุดตัดที่ทำไว้ยังอยู่ครบ'),
        h('ul', missing.map((n) => h('li', n)))),
      buttons: [{ label: 'ยกเลิก', value: null }, canOpenFolder() ? { label: 'เลือกโฟลเดอร์', value: 'folder' } : null, { label: 'เลือกไฟล์', value: 'files', kind: 'primary' }].filter(Boolean),
    });
    if (!choice) return false;
    let files = [];
    let where;
    try {
      if (choice === 'folder') {
        const p = await pickFolder();
        files = p.files;
        where = { dir: p.dir, handles: null, source: { kind: 'folder', name: p.dir.name } };
      } else if (canPickFiles()) {
        const p = await pickFiles();
        files = p.files;
        where = { dir: null, handles: p.handles, source: { kind: 'files', name: rec.source?.kind === 'files' ? rec.source.name : '' } };
      } else {
        files = await pickFilesWithInput();
        where = { dir: null, handles: null, source: { kind: 'files', name: '' } };
      }
    } catch (e) { if (e.name !== 'AbortError') toast(e.message, 'error'); return false; }
    if (!files.length) return false;
    const still = matchFiles(rec.videos, classifyFiles(files).videos).missing;
    if (still.length) { toast(`ยังไม่พบ: ${still.join(', ')}`, 'error', 9000); return false; }
    await app.loadJob({ ...rec, ...where, missing: false }, files);
    return true;
  },

  /** Load a job's files and its saved work, then open it at the step the user left. */
  async loadJob(rec, files) {
    const c = classifyFiles(files);
    const b = busy('กำลังอ่านไฟล์…');
    loading = true;
    try {
      for (const v of store.get().videos) URL.revokeObjectURL(v.url);
      const videos = c.videos.map((file) => ({ id: newId('v'), kind: mediaKind(file.name), name: file.name, size: file.size, lastModified: file.lastModified, file, url: URL.createObjectURL(file) }));
      await Promise.all(videos.map(async (v) => Object.assign(v, await probeVideo(v))));
      const source = rec.dir ? { kind: 'folder', dir: rec.dir, name: rec.source?.name || rec.dir.name } : { kind: 'files', name: rec.source?.name || '' };
      store.reset({ step: 'home', source, videos, transcriptCandidates: c.transcripts, otherFiles: c.ignored.map((f) => f.name), jobId: rec.id, jobName: rec.name });
      history.past = [];
      history.future = [];

      // the transcript saved with the job first, otherwise the best candidate among the files
      if (rec.transcript) store.set({ transcript: rec.transcript });
      else for (const t of c.transcripts) { if (await app.setTranscript(t, { quiet: true })) break; }
      if (rec.layers) store.set({ layers: rec.layers });
      // music, pictures and videos put on the timeline (kept in this browser)
      app.assets.dispose();
      const assetIds = [...new Set((rec.project?.compose?.clips || []).map((x) => x.asset).filter(Boolean))];
      if (assetIds.length) {
        const missing = await app.assets.load(assetIds);
        if (missing.length) toast(`หาเพลงหรือภาพที่ใส่ไว้ไม่เจอ ${missing.length} ไฟล์ คลิกคลิปนั้นบน timeline เพื่อเลือกไฟล์อีกครั้ง`, 'error', 9000);
      }

      const restored = rec.project ? restoreProject(rec.project, videos) : null;
      if (restored) store.set(restored);
      const tl = app.timeline();
      const cur = store.get();
      // work saved by 0.8 and earlier, and new jobs (every file becomes a clip of its own)
      if (restored) store.set(upgradeWork({ edit: cur.edit, arrange: cur.arrange, compose: cur.compose }, tl));
      else store.set({ edit: markFiles(cur.edit, tl) });
      const s = store.get();
      job = { ...rec, source: { kind: source.kind, name: source.name }, openedAt: Date.now(), missing: false, videos: s.videos.map(videoFacts) };
      baseline(s);
      loading = false;
      await saveJob();

      // start downloading/initialising ffmpeg while the user checks the files
      ffmpeg.load().catch((e) => console.warn('ffmpeg preload', e));
      const unplayable = videos.filter((v) => !v.playable);
      if (unplayable.length) toast(`browser เล่นไฟล์นี้ไม่ได้: ${unplayable.map((v) => v.name).join(', ')}`, 'error', 9000);
      app.go('edit');
      if (!job.thumb && s.videos[0]?.playable) {
        const id = job.id;
        captureThumbnail(s.videos[0].url).then((thumb) => {
          if (!thumb || job?.id !== id) return;
          job.thumb = thumb;
          saveJob();
        });
      }
    } catch (e) {
      console.error(e);
      toast(`อ่านไฟล์ไม่สำเร็จ: ${e.message}`, 'error');
    } finally {
      loading = false;
      b.close();
    }
  },

  /** Save and close the open job, back to the job list. */
  async goHome() {
    if (app.measuring && !app.exporting) ffmpeg.cancel(); // a pass over this job's recordings: not needed any more
    if (store.get().step === 'home') return;
    if (app.exporting) {
      const ok = await ask({ title: 'กำลังส่งออกอยู่', body: 'ถ้ากลับไปหน้ารายการงาน การส่งออกจะถูกยกเลิก', buttons: [{ label: 'ส่งออกต่อ', value: false }, { label: 'ยกเลิกการส่งออก', value: true, kind: 'danger' }] });
      if (!ok) return;
      ffmpeg.cancel();
    }
    const saved = await saveJob();
    for (const v of store.get().videos) URL.revokeObjectURL(v.url);
    app.assets.dispose();
    // media taken out of the composition (and not used by another job) is deleted from this browser;
    // only once the job is safely saved, so nothing it still uses can go
    if (saved) jobsDb.pruneAssets().catch((e) => console.warn('assets', e));
    job = null;
    history.past = [];
    history.future = [];
    store.reset({ step: 'home' });
    window.scrollTo(0, 0);
  },

  async renameJob(rec, typed) {
    const name = cleanJobName(typed, rec.name);
    if (name === rec.name) return rec;
    if (job && job.id === rec.id) { store.set({ jobName: name }); return { ...rec, name }; }
    const next = { ...rec, name, project: rec.project ? { ...rec.project, jobName: name } : null };
    await jobsDb.putJob(next);
    return next;
  },

  async duplicateJob(rec) {
    const now = Date.now();
    const id = newId('j');
    const name = duplicateName(rec.name);
    const copy = { ...rec, id, name, createdAt: now, openedAt: now, editedAt: now, exportedAt: null, project: rec.project ? { ...rec.project, jobId: id, jobName: name } : null };
    await jobsDb.putJob(copy);
    return copy;
  },

  /** Removes the job from this browser's list only. Videos, exports and the folder's project file stay. */
  async removeJob(rec) {
    await jobsDb.deleteJob(rec.id);
    await jobsDb.pruneAssets().catch((e) => console.warn('assets', e));
  },

  /** The job's work as a file, to keep a copy or move it to another computer. */
  downloadJobFile(rec) {
    const data = { ...(rec.project || {}), app: 'clipcut', jobId: rec.id, jobName: rec.name, transcript: rec.transcript ? { fileName: rec.transcript.fileName } : null };
    if (!data.videos) data.videos = rec.videos;
    downloadBlob(`${safeName(rec.name) || 'clipcut'}.clipcut.json`, JSON.stringify(data, null, 1), 'application/json');
  },

  markExported() {
    if (!job) return;
    job.exportedAt = Date.now();
    saveJob();
  },
  exporting: false,

  /** Parse a transcript file. Returns true on success. */
  async setTranscript(file, { quiet = false } = {}) {
    if (!file) { store.set({ transcript: null, transcriptFile: null }); return true; }
    try {
      const sniff = file.name.toLowerCase().endsWith('.txt') ? await file.text() : null;
      const parser = findTranscriptParser(file.name, sniff);
      if (!parser) throw new Error('ไม่รู้จักรูปแบบไฟล์นี้');
      const { lines } = await parser.parse(file);
      const d = dedupeLines(lines);
      store.set({ transcriptFile: file, transcript: { fileName: file.name, parserId: parser.id, parserLabel: parser.label, lines: d.lines, removed: d.removed } });
      return true;
    } catch (e) {
      if (!quiet) toast(`อ่าน ${file.name} ไม่ได้: ${e.message}`, 'error');
      return false;
    }
  },

  /** Change the order of the recordings. Only before any editing: cut points count from the first file. */
  moveVideo(id, delta) {
    const videos = [...store.get().videos];
    const i = videos.findIndex((v) => v.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= videos.length) return;
    [videos[i], videos[j]] = [videos[j], videos[i]];
    history.past = [];
    history.future = [];
    store.set({ videos, edit: emptyEdit() });
    store.set({ edit: markFiles(emptyEdit(), app.timeline()) });
    if (app.measuring) ffmpeg.cancel();
    current.step = null; // a new timeline: open the editor again
  },

  /** Media layers that belong to the current videos (others are stale: files changed or plugin updated). */
  validLayers() {
    const s = store.get();
    const key = videosKey(s.videos);
    const out = {};
    for (const l of mediaLayers()) {
      const d = s.layers?.[l.id];
      if (d && d.key === key && d.version === l.version) out[l.id] = d;
    }
    return out;
  },

  /** Set while the recordings are being listened to; resolves when that is over. */
  measuring: null,

  /**
   * Listen to the recordings once, in the background: waveform, silence, and what exporting needs to know
   * (keyframes, whether the files can be joined). Does only what is missing; safe to call any time.
   */
  measure() {
    if (app.measuring) { measureAgain = true; return app.measuring; }
    const s = store.get();
    const key = videosKey(s.videos);
    if (!s.videos.length || !s.videos.every((v) => v.duration)) return Promise.resolve();
    const analysis = s.analysisKey === key ? { ...s.analysis } : {};
    // which settings each stored result was computed with
    const paramsOf = (d) => {
      const p = { ...(d.defaults || {}), ...(s.detectorSettings[d.id] || {}) };
      return JSON.stringify([d.version || 1, ...(d.analysisKeys || Object.keys(d.defaults || {})).map((k) => p[k])]);
    };
    const used = analysis._params || {};
    const only = detectors().filter((d) => isMediaDetector(d) && s.detectorSettings[d.id]?.enabled !== false && (!analysis[d.id] || used[d.id] !== paramsOf(d))).map((d) => d.id);
    const have = app.validLayers();
    const layers = mediaLayers().map((l) => l.id).filter((id) => !have[id]);
    const noKeyframes = s.videos.some((v) => v.kind !== 'audio' && !v.keyframes && !v.kfTried);
    if (!only.length && !layers.length && s.compat && !noKeyframes) return Promise.resolve();

    const jobId = s.jobId;
    const same = () => store.get().jobId === jobId && videosKey(store.get().videos) === key;
    const ff = ffmpeg.session();
    let stopped = false;
    let shown = -1;
    const say = (ratio) => { if (same() && Math.abs(ratio - shown) >= 0.01) { shown = ratio; store.set({ measuring: { ratio } }); } };
    measureAgain = false;
    app.measureFailed = false;
    app.measuring = (async () => {
      try {
        if (only.length || layers.length) {
          say(0);
          const r = await runMediaAnalysis({ videos: s.videos, timeline: app.timeline(), settings: s.detectorSettings, only, layers, ff, onProgress: ({ ratio }) => { if (ratio != null) say(ratio); } });
          if (!same()) return;
          const now = store.get();
          const params = { ...used, ...Object.fromEntries(only.map((id) => [id, paramsOf(detectors().find((d) => d.id === id))])) };
          store.set({ analysis: { ...analysis, ...r.analysis, _params: params }, analysisKey: key, layers: { ...now.layers, ...stampLayers(r.layers, key) }, measuring: null });
        }
        if (noKeyframes) {
          const paths = await ff.mountInputs(s.videos.map((v) => v.file));
          const videos = await Promise.all(s.videos.map(async (v, i) => {
            if (v.keyframes || v.kfTried) return v;
            const r = await keyframesViaFfprobe(paths[i], ff).catch((e) => { if (isCancelled(e)) throw e; return null; });
            return { ...v, keyframes: r?.keyframes || null, kfSource: r ? 'ffprobe' : null, kfTried: true };
          }));
          if (same()) store.set({ videos });
        }
        if (same() && !store.get().compat) {
          const sigs = s.videos.length > 1 ? (await readStreamInfo(s.videos.map((v) => v.file), ff)).map(compatSignature) : [];
          if (same()) store.set({ compat: { ok: sigs.every((x) => x === sigs[0]), sigs } });
        }
      } catch (e) {
        stopped = isCancelled(e);
        if (stopped) return;
        if (same()) app.measureFailed = true;
        if (same() && !app.exporting) { console.warn('measure', e); toast('ฟังเสียงในไฟล์ไม่สำเร็จ คลื่นเสียงและการหาช่วงเงียบจะใช้ไม่ได้', 'error', 8000); }
      } finally {
        app.measuring = null;
        if (same()) store.set({ measuring: null });
        // asked for something else meanwhile (a setting changed, another job was opened)
        if (measureAgain || (store.get().step === 'edit' && (stopped || !same()))) app.measure();
      }
    })();
    return app.measuring;
  },

  /** ffmpeg is loaded (the first time it is a 32 MB download). */
  get earsReady() { return ffmpeg.isLoaded; },

  /** Listen to the recordings again from the start. */
  remeasure() {
    if (app.measuring) return;
    store.set({ layers: {}, analysis: {}, analysisKey: null });
    app.measure();
  },

  /** Stretches the detectors suggest cutting (source time), from the current transcript, sound and settings. */
  suggestions() {
    const s = store.get();
    const key = [s.videos, s.transcript, s.anchors, s.anchorMode, s.analysis, s.detectorSettings];
    if (!suggested.key || key.some((v, i) => v !== suggested.key[i])) {
      suggested = { key, list: suggestCuts({ timeline: app.timeline(), transcript: s.transcript, anchors: s.anchors, anchorMode: s.anchorMode, analysis: s.analysis, settings: s.detectorSettings }).suggestions };
    }
    return suggested.list;
  },

  /** Suggestions that are neither cut yet nor waved away. */
  openSuggestions() {
    const s = store.get();
    const done = [...piecesOf(s.edit, app.timeline().duration).filter((p) => p.status === 'delete'), ...(s.dismissed || [])];
    return app.suggestions().filter((x) => done.reduce((a, r) => a + Math.max(0, Math.min(r.end, x.end) - Math.max(r.start, x.start)), 0) < (x.end - x.start) * 0.7);
  },

  /**
   * Change the work: any of {edit, arrange, compose}. One undo step; with `live` (while dragging) the change is
   * shown at once but only the state before the drag is remembered, until a change without `live` or endDrag().
   */
  commitWork(patch, { live = false } = {}) {
    const cur = store.get();
    const next = Object.fromEntries(Object.entries(patch).filter(([k, v]) => v !== cur[k]));
    if (!Object.keys(next).length) { dragging = live && dragging; return; }
    if (!dragging) {
      history.past.push(snap());
      if (history.past.length > HISTORY_MAX) history.past.shift();
      history.future = [];
    }
    dragging = live;
    store.set(next);
  },
  /** End of a drag that had no final change. */
  endDrag() { dragging = false; },
  undo() {
    if (!history.past.length) return false;
    dragging = false;
    history.future.push(snap());
    store.set(history.past.pop());
    return true;
  },
  redo() {
    if (!history.future.length) return false;
    dragging = false;
    history.past.push(snap());
    store.set(history.future.pop());
    return true;
  },
  canUndo: () => history.past.length > 0,
  canRedo: () => history.future.length > 0,

  /** Media laid over the main track (music, pictures, overlay video) for the open job. */
  assets: new AssetLibrary(),

  /**
   * What the timeline gives: { plan (core/plan.js), program (core/program.js) }.
   * snap = starts moved to keyframes (lossless copy); separate = every ticked clip its own file.
   */
  build({ snap: toKeyframes = false, separate = false } = {}) {
    const s = store.get();
    return buildWork({ edit: s.edit, arrange: s.arrange, compose: s.compose }, app.timeline(), { snap: toKeyframes, separate });
  },

  setJobName(typed) { store.set({ jobName: cleanJobName(typed, store.get().jobName) }); },

  /** Write the open job now (normally autosaved). */
  saveNow() { return saveJob(); },

  showHelp,
};

// ---------- saving the open job ----------
// The job record (minus the work, which lives in the store) for the open job.
let job = null;
let measureAgain = false;
const stampLayers = (layers, key) => Object.fromEntries(Object.entries(layers).map(([id, d]) => [id, { ...d, key }]));
let loading = false;
let warnedStorage = false;
let warnedSave = false;
const videoFacts = (v) => ({ name: v.name, size: v.size, duration: v.duration || 0, fps: v.fps || null });
// state that is part of the work; changes to all but `analysis` count as edits (for "แก้หลังส่งออก")
const PERSISTED = ['videos', 'transcript', 'anchors', 'anchorMode', 'analysis', 'layers', 'dismissed', 'edit', 'detectorSettings', 'exportProfile', 'exportOptions', 'exportExtras', 'arrange', 'compose', 'outputBase'];
const NOT_EDITS = new Set(['analysis', 'layers', 'dismissed']);
let snapshot = null;
let lastStep = null;
let lastName = null;
let saveTimer = 0;

function baseline(s) {
  snapshot = PERSISTED.map((k) => s[k]);
  lastStep = s.step;
  lastName = s.jobName;
}

store.subscribe((s) => {
  if (!job || loading || s.jobId !== job.id) return;
  const snap = PERSISTED.map((k) => s[k]);
  const edited = snapshot && PERSISTED.some((k, i) => !NOT_EDITS.has(k) && snap[i] !== snapshot[i]);
  const changed = !snapshot || snap.some((v, i) => v !== snapshot[i]);
  if (!changed && s.step === lastStep && s.jobName === lastName) return;
  if (edited) job.editedAt = Date.now();
  baseline(s);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveJob, 500);
});

/** @returns {Promise<boolean>} whether the job list in this browser has the work as it is now */
async function saveJob() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  const s = store.get();
  if (!job || s.jobId !== job.id) return false;
  const project = serializeProject(s);
  job = {
    ...job,
    name: s.jobName || job.name,
    step: s.step === 'home' ? job.step : s.step,
    videos: s.videos.map(videoFacts),
    project,
    transcript: s.transcript || null,
    layers: s.layers || {},
    summary: { ...jobSummary(s), made: !nothingMade(s.compose) },
  };
  let saved = true;
  try {
    await jobsDb.putJob(job);
  } catch (e) {
    saved = false;
    console.warn('save job', e);
    if (!warnedSave) { warnedSave = true; toast(`บันทึกงานไม่สำเร็จ: ${e.message}`, 'error', 9000); }
  }
  // a copy in the folder too, so the work survives a cleared browser and can move to another computer
  if (s.source?.kind === 'folder' && await canWriteNow(s.source.dir)) {
    await writeFileTo(s.source.dir, PROJECT_FILE, JSON.stringify(project, null, 1)).catch((e) => console.warn('project file', e));
  }
  if (store.get().jobId === job.id) store.set({ savedAt: new Date() });
  return saved;
}

// save before the page goes away (IndexedDB usually finishes in time)
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && saveTimer) saveJob(); });
window.addEventListener('pagehide', () => { if (saveTimer) saveJob(); });

// ---------- help ----------
function showHelp() {
  ask({
    title: 'ใช้ ClipCut',
    body: h('div.help',
      h('h3', 'เริ่มงานใหม่'),
      h('p', 'เปิดโฟลเดอร์ที่มีวิดีโอ หรือเลือกไฟล์ หรือลากมาวาง ใส่ได้:'),
      h('ul',
        h('li', h('strong', 'วิดีโอ .mp4 หรือ .mov'), ' ไฟล์เดียว หรือหลายไฟล์ที่บันทึกต่อกัน แอปจะต่อตามลำดับชื่อไฟล์ (เปลี่ยนลำดับได้)'),
        h('li', h('strong', 'ไฟล์เสียง .mp3, .m4a หรือ .wav'), ' ตัด แบ่ง และเรียงต่อได้เหมือนวิดีโอ (งานหนึ่งเป็นวิดีโอหรือเสียงอย่างใดอย่างหนึ่ง)'),
        h('li', h('strong', 'transcript ที่มีเวลากำกับ'), ' (.docx, .vtt, .srt หรือ .txt) ไม่มีก็ได้ แอปจะหาจากเสียงเงียบอย่างเดียว')),
      h('h3', 'งานถูกเก็บไว้ที่ไหน'),
      h('p', 'รายการงานเก็บใน browser เครื่องนี้ ไม่คัดลอกวิดีโอ งานที่เปิดจากโฟลเดอร์จะมีไฟล์ clipcut.project.json ในโฟลเดอร์นั้นด้วย เปิดโฟลเดอร์เดิมบนเครื่องอื่นก็ทำต่อได้ ผลลัพธ์อยู่ในโฟลเดอร์ output'),
      h('p', 'Edge และ Chrome บนคอมพิวเตอร์จำตำแหน่งไฟล์ได้ คลิกงานแล้วกดอนุญาตก็เปิดต่อได้ทันที browser อื่นต้องเลือกไฟล์เดิมอีกครั้ง'),
      h('h3', 'ไฟล์ไม่ออกจากเครื่อง'),
      h('p', 'ทุกอย่างประมวลผลใน browser บนคอมพิวเตอร์นี้ ไม่มีการอัปโหลดและไม่ใช้ AI'),
      h('h3', 'ปุ่มลัด'),
      h('p', 'กด ', h('kbd', '?'), ' ในหน้าตัดต่อเพื่อดูปุ่มลัดทั้งหมด')),
    buttons: [{ label: 'ปิด', value: true, kind: 'primary' }],
  });
}

// ---------- shell ----------
const root = document.getElementById('app');
let current = { step: null, unmount: null };
function renderShell(s) {
  document.title = s.step === 'home' ? 'ClipCut' : `${s.jobName || 'งาน'} — ClipCut`;
  if (s.step === current.step) return;
  current.unmount?.();
  clear(root);
  document.body.dataset.screen = s.step;
  current = { step: s.step, unmount: null };
  current.unmount = SCREENS[s.step].mount(root, app);
}
store.subscribe(renderShell);
renderShell(store.get());

// dropping files or a folder anywhere on the job list starts a job
let dragDepth = 0;
const showDrop = (on) => document.body.classList.toggle('dragging', on && store.get().step === 'home');
window.addEventListener('dragenter', (e) => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; showDrop(true); } });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) showDrop(false); });
window.addEventListener('dragover', (e) => { e.preventDefault(); });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  showDrop(false);
  if (store.get().step === 'home' && e.dataTransfer?.files?.length) app.newFromDrop(e.dataTransfer);
});

// service worker for offline use
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW', e));
}

// for debugging in the console
window.clipcut = { ...window.clipcut, app, store, formatTime, version: APP_VERSION, jobsDb };
