import './plugins/index.js';
import { APP_VERSION } from './version.js';
import { createStore, newId, serializeProject, restoreProject, videosKey, PROJECT_FILE } from './core/store.js';
import { Timeline } from './core/timeline.js';
import { findTranscriptParser, detectors, mediaLayers } from './core/registry.js';
import { suggestCuts, bindLines, mergeTranscript, mapLines } from './core/analysis.js';
import { captionClips } from './core/captions.js';
import { lineSpans } from './core/textedit.js';
import { mergeRanges } from './core/plan.js';
import { emptyEdit, piecesOf } from './core/cuts.js';
import { dedupeLines } from './plugins/transcript/common.js';
import { mediaKind, classifyFiles, isRecording, pickFolder, pickFiles, pickFilesWithInput, listDirFiles, filesFromDrop, writeFileTo, downloadBlob, ensurePermission, canWriteNow, canOpenFolder, canPickFiles } from './io/folder.js';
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
import { buildWork, upgradeWork, markFiles, insertFiles, dropSkipped, follow } from './core/maintrack.js';
import { AssetLibrary, kindOfFile } from './render/assets.js';
import * as homeScreen from './ui/screen-home.js';
import * as editor from './ui/editor.js';

const store = createStore();
const SCREENS = { home: homeScreen, edit: editor };

let tlCache = { key: null, tl: null };
// undo/redo history of the work: cut points, order of the clips, what is laid over them, and which recordings
// are on the timeline (by id; `known` has every recording of this session, so undo can bring one back)
const history = { past: [], future: [] };
const known = new Map();   // video id -> video
const handles = new Map(); // video id -> FileSystemFileHandle, for recordings added to an open job
const snap = () => { const s = store.get(); return { edit: s.edit, arrange: s.arrange, compose: s.compose, videos: s.videos.map((v) => v.id) }; };
/** New facts about recordings (keyframes): the state and `known` go together. */
const setVideos = (videos) => { videos.forEach((v) => known.set(v.id, v)); store.set({ videos }); };
const forgetVideos = () => {
  for (const v of known.values()) URL.revokeObjectURL(v.url);
  known.clear();
  handles.clear();
  ears.clear();
};
// what was heard in each recording: file -> {layers: {id: data}, analysis: {id: {params, ranges}}, sig, failed}
const ears = new Map();
const earKey = (v) => `${v.name}:${v.size}`;
const earOf = (v) => { if (!ears.has(earKey(v))) ears.set(earKey(v), { layers: {}, analysis: {}, sig: null, failed: false }); return ears.get(earKey(v)); };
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
    const left = saved ? matchFiles(saved.videos || [], c.videos) : null;
    if (left?.matched.length) {
      const choice = await ask({
        title: 'พบงานที่ทำค้างไว้ในโฟลเดอร์นี้',
        body: `${saved.jobName ? `“${saved.jobName}” ` : ''}บันทึกล่าสุด ${saved.savedAt ? new Date(saved.savedAt).toLocaleString('th-TH') : ''}`,
        buttons: [{ label: 'เริ่มใหม่', value: 'new' }, { label: 'ทำต่อจากเดิม', value: 'resume', kind: 'primary' }],
      });
      if (choice === 'resume') {
        job.project = saved;
        if (saved.jobName) job.name = saved.jobName;
        if (saved.jobId && !jobs.some((j) => j.id === saved.jobId)) job.id = saved.jobId;
        // clips added from outside the folder: ask where they are
        if (left.missing.length) { await app.relink({ ...job, videos: saved.videos, missing: true }, left.missing, files); return; }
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
      }
      if (rec.handles?.length) {
        files ||= [];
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
    await app.relink({ ...rec, missing: !!(files || lost) }, missing, files || []);
  },

  /** The job's videos were moved, or this browser cannot remember files: let the user point to them. `have` = files found already. */
  async relink(rec, missing, have = []) {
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
    // only some were missing: keep the ones that were found, and where they are
    const found2 = matchFiles(rec.videos, classifyFiles(have).videos).matched.length;
    if (found2) {
      files = [...have, ...files.filter((f) => !have.some((x) => x.name === f.name && x.size === f.size))];
      if (choice === 'files') where = { dir: rec.dir || null, handles: [...(rec.handles || []), ...(where.handles || [])], source: rec.source };
      else if (rec.dir) where = { dir: rec.dir, handles: rec.handles || null, source: rec.source };
      else where.handles = rec.handles || null;
    }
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
      forgetVideos();
      const videos = c.videos.map((file) => ({ id: newId('v'), kind: mediaKind(file.name), name: file.name, size: file.size, lastModified: file.lastModified, file, url: URL.createObjectURL(file) }));
      await Promise.all(videos.map(async (v) => Object.assign(v, await probeVideo(v))));
      const source = rec.dir ? { kind: 'folder', dir: rec.dir, name: rec.source?.name || rec.dir.name } : { kind: 'files', name: rec.source?.name || '' };
      store.reset({ step: 'home', source, videos, transcriptCandidates: c.transcripts, jobId: rec.id, jobName: rec.name });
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
      // media in the folder that this job does not use is offered in the "สื่อ" panel
      const inUse = new Set(store.get().videos.map((v) => v.file));
      const nearby = [...videos.filter((v) => !inUse.has(v.file)), ...c.ignored.filter((f) => kindOfFile(f)).map((file) => ({ file }))];
      nearby.forEach((v) => { if (v.url) URL.revokeObjectURL(v.url); });
      store.set({ nearby: nearby.map((v) => v.file) });
      setVideos(store.get().videos);
      const tl = app.timeline();
      const cur = store.get();
      // work saved by 0.8 and earlier, and new jobs (every file becomes a clip of its own)
      if (restored) store.set(upgradeWork({ edit: cur.edit, arrange: cur.arrange, compose: cur.compose }, tl));
      else store.set({ edit: markFiles(cur.edit, tl) });
      recallSound();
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
    forgetVideos();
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

  /** Use a transcript file for the whole timeline, instead of what is there. Returns true on success. */
  async setTranscript(file, { quiet = false } = {}) {
    if (!file) { store.set({ transcript: null, transcriptFile: null }); return true; }
    const t = await readTranscript(file, quiet);
    if (t) store.set({ transcriptFile: file, transcript: t });
    return !!t;
  },

  /**
   * Add a transcript or captions file to the open job. With several recordings it belongs to the one with the
   * same name, or `at` (a recording's id), or the user says which. Returns how many lines were read.
   */
  async addTranscript(file, { at = null, guess = null } = {}) {
    const next = await readTranscript(file);
    if (!next) return 0;
    const s = store.get();
    const tl = app.timeline();
    const stem = (n) => n.replace(/\.[^.]+$/, '').toLowerCase();
    const mine = stem(file.name);
    const named = s.videos.findIndex((v) => mine === stem(v.name) || mine.startsWith(`${stem(v.name)}.`));
    let i = s.videos.length < 2 ? -1 : named >= 0 ? named : s.videos.findIndex((v) => v.id === at);
    if (s.videos.length > 1 && i < 0) {
      const pick = h('select', { 'aria-label': 'ไฟล์' }, s.videos.map((v, k) => h('option', { value: k, selected: v.id === guess }, v.name)), h('option', { value: -1 }, 'ทั้งงาน (นับเวลาตั้งแต่ไฟล์แรก)'));
      const ok = await ask({ title: `${file.name} เป็นของไฟล์ไหน`, body: h('div', h('label.field', h('span.lab', h('span', 'เวลาในไฟล์นี้เริ่มนับจาก')), pick)), buttons: [{ label: 'ยกเลิก', value: false }, { label: 'ใส่', value: true, kind: 'primary' }] });
      if (!ok) return 0;
      i = Number(pick.value);
    }
    if (i < 0) {
      if (s.transcript) {
        const ok = await ask({ title: 'มีบทพูดอยู่แล้ว', body: `ใช้ “${file.name}” แทน “${s.transcript.fileName}” ไหม จุดที่ตัดไว้แล้วไม่เปลี่ยน`, buttons: [{ label: 'ยกเลิก', value: false }, { label: 'ใช้ไฟล์ใหม่', value: true, kind: 'primary' }] });
        if (!ok) return 0;
      }
      store.set({ transcriptFile: file, transcript: next, anchors: [] });
    } else {
      const m = mergeTranscript(s.transcript, next, tl.files[i], { anchors: s.anchors, mode: s.anchorMode, timeline: tl });
      store.set({ transcriptFile: file, ...m });
    }
    return next.lines.length;
  },

  /**
   * Put more recordings on the main track of the open job.
   * @param {{file:File, handle?:FileSystemFileHandle}[]} items
   * @param {{before?:string|null}} o  in front of this clip; null = at the end
   * @returns {Promise<string[]>} keys of the new clips
   */
  async addRecordings(items, { before = null } = {}) {
    const from = app.timeline();
    const kind = from.kind;
    const fresh = [];
    for (const { file, handle } of items) {
      if (!isRecording(file.name, kind)) { toast(kind === 'audio' ? `งานเสียงต่อได้เฉพาะ mp3, m4a, wav (${file.name})` : `คลิปหลักใช้ได้เฉพาะ mp4, mov (${file.name})`, 'error', 7000); continue; }
      const v = { id: newId('v'), kind, name: file.name, size: file.size, lastModified: file.lastModified, file, url: URL.createObjectURL(file) };
      Object.assign(v, await probeVideo(v));
      if (!v.duration) { URL.revokeObjectURL(v.url); toast(`เปิด ${file.name} ไม่ได้: ${v.error || 'ไม่รู้ความยาว'}`, 'error', 9000); continue; }
      if (!v.playable) toast(`browser เล่น ${file.name} ไม่ได้ แต่ยังส่งออกแบบไม่บีบอัดได้`, 'error', 9000);
      if (handle) handles.set(v.id, handle);
      fresh.push(v);
    }
    if (!fresh.length) return [];
    const s = store.get();
    // a transcript that counted from 0:00 belongs to the one recording there was
    const bound = s.videos.length === 1 && (s.transcript || s.anchors.length) ? bindLines(s.transcript, s.anchors, from.files[0]) : {};
    history.past.push(snap());
    if (history.past.length > HISTORY_MAX) history.past.shift();
    history.future = [];
    dragging = false;
    const view = current.unmount?.view?.() || { T: 0 };
    const work = { edit: s.edit, arrange: s.arrange, compose: s.compose };
    setVideos([...s.videos, ...fresh]);
    const r = insertFiles(work, { from, to: app.timeline(), beforeKey: before, at: view.T, mediaLength: app.mediaLength });
    store.set({ ...r.work, ...bound });
    const first = r.program.parts.flatMap((p) => p.segments).find((x) => x.pieceKey === r.keys[0]);
    reopen({ ...view, T: first?.progStart ?? r.at, sel: { type: 'piece', key: r.keys[0] } });
    return r.keys;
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
    store.set({ videos });
    store.set({ edit: markFiles(emptyEdit(), app.timeline()) });
    reopen();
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
   * Listen to the recordings in the background, one after the other: waveform, silence, and what exporting needs
   * to know (keyframes, codec). Does only what is missing, so a clip that is added later is the only one heard.
   * Safe to call any time; a pass that is under way takes up whatever is new when it gets there.
   */
  measure() {
    if (app.measuring) return app.measuring;
    const missing = () => store.get().videos.filter((v) => v.duration && !heard(v));
    if (!missing().length) { showSound(); return Promise.resolve(); }
    const { jobId } = store.get();
    const here = () => store.get().jobId === jobId;
    const ff = ffmpeg.session();
    let stopped = false;
    app.measuring = (async () => {
      let done = 0; // seconds of sound heard so far
      let shown = -1;
      const say = (sec) => {
        const total = done + missing().reduce((a, v) => a + v.duration, 0) || 1;
        const ratio = Math.min(1, (done + sec) / total);
        if (here() && Math.abs(ratio - shown) >= 0.01) { shown = ratio; store.set({ measuring: { ratio } }); }
      };
      try {
        for (let v = missing()[0]; v && here(); v = missing()[0]) {
          say(0);
          await listenTo(v, ff, here, say);
          done += v.duration;
          if (here()) showSound();
        }
      } catch (e) {
        stopped = true; // cancelled
      } finally {
        app.measuring = null;
        if (here()) store.set({ measuring: null });
        // another job was opened meanwhile
        if (store.get().step === 'edit' && (stopped || !here())) app.measure();
      }
    })();
    return app.measuring;
  },

  /** ffmpeg is loaded (the first time it is a 32 MB download). */
  get earsReady() { return ffmpeg.isLoaded; },

  /** Listen to the recordings again from the start. */
  remeasure() {
    if (app.measuring) return;
    ears.clear();
    showSound();
    app.measure();
  },

  /** Codec, size and sample rate of a recording, as far as known. Files that differ cannot be joined without re-encoding. */
  signature: (index) => { const v = store.get().videos[index]; return v ? ears.get(earKey(v))?.sig || null : null; },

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
    bringBack(history.past.pop());
    return true;
  },
  redo() {
    if (!history.future.length) return false;
    dragging = false;
    history.past.push(snap());
    bringBack(history.future.pop());
    return true;
  },
  canUndo: () => history.past.length > 0,
  canRedo: () => history.future.length > 0,

  /** Media laid over the main track (music, pictures, overlay video) for the open job. */
  assets: new AssetLibrary(),

  /** How long the media of a clip laid over the main track is. */
  mediaLength: (c) => (c.kind === 'video' || c.kind === 'audio' ? app.assets.get(c.asset)?.duration ?? Infinity : Infinity),

  /** Transcript lines as stretches of source time (core/textedit.js lineSpans). */
  spans() {
    const s = store.get();
    return s.transcript ? lineSpans(mapLines(s.transcript, s.anchors, s.anchorMode, app.timeline()), app.timeline().duration) : [];
  },

  /**
   * What is exported: { plan (core/plan.js), program (core/program.js), compose, skipped }. Clips marked "ไม่เอา"
   * are gone from it, captions on the picture are in `compose` as text clips.
   * snap = starts moved to keyframes (lossless copy); separate = every clip its own file.
   */
  build({ snap: toKeyframes = false, separate = false } = {}) {
    const s = store.get();
    const tl = app.timeline();
    const { work, skipped } = dropSkipped({ edit: s.edit, arrange: s.arrange, compose: s.compose }, tl, { mediaLength: app.mediaLength });
    const { plan, program } = buildWork(work, tl, { snap: toKeyframes, separate });
    const captions = tl.kind === 'video' ? captionClips(work.compose?.captions, program, work.compose?.captions?.on ? app.spans() : []) : [];
    return { plan, program, skipped, compose: captions.length ? { ...work.compose, clips: [...work.compose.clips, ...captions] } : work.compose };
  },

  setJobName(typed) { store.set({ jobName: cleanJobName(typed, store.get().jobName) }); },

  /** Write the open job now (normally autosaved). */
  saveNow() { return saveJob(); },

  showHelp,
};

// ---------- saving the open job ----------
// The job record (minus the work, which lives in the store) for the open job.
let job = null;

async function readTranscript(file, quiet = false) {
  try {
    const sniff = file.name.toLowerCase().endsWith('.txt') ? await file.text() : null;
    const parser = findTranscriptParser(file.name, sniff);
    if (!parser) throw new Error('ไม่รู้จักรูปแบบไฟล์นี้');
    const { lines } = await parser.parse(file);
    const d = dedupeLines(lines);
    return { fileName: file.name, parserId: parser.id, parserLabel: parser.label, lines: d.lines, removed: d.removed };
  } catch (e) {
    if (!quiet) toast(`อ่าน ${file.name} ไม่ได้: ${e.message}`, 'error');
    return null;
  }
}

/** Open the editor again (its timeline is for one set of recordings), where it was. */
function reopen(view = null) {
  app.resume = view;
  current.step = null;
}

/** Undo or redo to a snapshot of the work. */
function bringBack({ videos: ids, ...work }) {
  const cur = store.get().videos;
  if (!ids || ids.join() === cur.map((v) => v.id).join()) { store.set(work); return; }
  const view = current.unmount?.view?.() || { T: 0 };
  const before = buildWork(snap(), app.timeline()).program;
  store.set({ ...work, videos: ids.map((id) => known.get(id)) });
  reopen({ ...view, sel: null, T: follow(before, buildWork(work, app.timeline()).program, view.T) });
}

// ---------- listening ----------
const mediaDetectors = () => detectors().filter((d) => isMediaDetector(d) && store.get().detectorSettings[d.id]?.enabled !== false);
/** The settings a result was computed with, as text. */
function paramsOf(d) {
  const p = { ...(d.defaults || {}), ...(store.get().detectorSettings[d.id] || {}) };
  return JSON.stringify([d.version || 1, ...(d.analysisKeys || Object.keys(d.defaults || {})).map((k) => p[k])]);
}
const lacking = (v) => {
  const e = earOf(v);
  return { layers: mediaLayers().filter((l) => e.layers[l.id]?.version !== l.version).map((l) => l.id), only: mediaDetectors().filter((d) => e.analysis[d.id]?.params !== paramsOf(d)).map((d) => d.id) };
};
const needsKeyframes = (v) => v.kind !== 'audio' && !v.keyframes && !v.kfTried;
function heard(v) {
  if (needsKeyframes(v)) return false;
  const e = earOf(v);
  const l = lacking(v);
  return !!e.sig && (e.failed || (!l.layers.length && !l.only.length));
}

/** Everything still unknown about one recording. Throws only when cancelled. */
async function listenTo(v, ff, here, say) {
  const e = earOf(v);
  const { layers, only } = lacking(v);
  if (!e.failed && (layers.length || only.length)) {
    const params = Object.fromEntries(only.map((id) => [id, paramsOf(detectors().find((d) => d.id === id))]));
    try {
      const alone = new Timeline([{ id: v.id, name: v.name, size: v.size, duration: v.duration, kind: v.kind }]);
      const r = await runMediaAnalysis({ videos: [v], timeline: alone, settings: store.get().detectorSettings, only, layers, ff, onProgress: ({ ratio }) => { if (ratio != null) say(ratio * v.duration); } });
      Object.assign(e.layers, r.layers);
      for (const id of only) e.analysis[id] = { params: params[id], ranges: r.analysis[id] || [] };
      if (here()) showSound();
    } catch (err) {
      if (isCancelled(err)) throw err;
      e.failed = true;
      console.warn('measure', v.name, err);
      if (here() && !app.exporting) toast(`ฟังเสียงใน ${v.name} ไม่สำเร็จ คลื่นเสียงและการหาช่วงเงียบของไฟล์นี้จะใช้ไม่ได้`, 'error', 8000);
    }
  }
  if (needsKeyframes(v)) {
    const [path] = await ff.mountInputs([v.file]);
    const r = await keyframesViaFfprobe(path, ff).catch((err) => { if (isCancelled(err)) throw err; return null; });
    const facts = { keyframes: r?.keyframes || null, kfSource: r ? 'ffprobe' : null, kfTried: true };
    if (known.has(v.id)) known.set(v.id, { ...known.get(v.id), ...facts });
    if (here()) store.set({ videos: store.get().videos.map((x) => (x.id === v.id ? { ...x, ...facts } : x)) });
  }
  if (!e.sig) e.sig = await readStreamInfo([v.file], ff).then((x) => compatSignature(x[0]) || '?', (err) => { if (isCancelled(err)) throw err; return '?'; });
}

/** Put what was heard in each recording together for the timeline as it is now. */
function showSound() {
  const s = store.get();
  const tl = app.timeline();
  const key = videosKey(s.videos);
  const each = s.videos.map((v) => ears.get(earKey(v)) || { layers: {}, analysis: {} });
  const sign = [key, ...each.map((e) => `${Object.keys(e.layers)}/${JSON.stringify(Object.entries(e.analysis).map(([k, a]) => [k, a.params]))}/${e.sig}/${!!e.failed}`)].join('#');
  if (sign === shownSound.sign && s.layers === shownSound.layers) return;
  const failed = { peaks: new Uint8Array(0), mute: null };
  const layers = Object.fromEntries(mediaLayers().map((l) => {
    const list = each.map((e, i) => (e.layers[l.id]?.version === l.version ? e.layers[l.id] : e.failed ? { ...failed, mute: [{ start: 0, end: tl.files[i].duration, why: 'fail' }] } : null));
    return [l.id, { ...l.join(list, tl.files, tl.duration), version: l.version, key }];
  }));
  const analysis = { _params: {}, _files: {} };
  for (const d of mediaDetectors()) {
    const p = paramsOf(d);
    const ok = each.map((e) => e.analysis[d.id]?.params === p);
    if (!ok.some(Boolean)) continue;
    analysis[d.id] = mergeRanges(each.flatMap((e, i) => (ok[i] ? e.analysis[d.id].ranges.map((x) => ({ start: tl.files[i].start + x.start, end: tl.files[i].start + x.end })) : [])), 0.5);
    analysis._params[d.id] = p;
    analysis._files[d.id] = s.videos.filter((_, i) => ok[i]).map(earKey);
  }
  shownSound = { sign, layers };
  store.set({ layers, analysis, analysisKey: key });
}
let shownSound = { sign: null, layers: null };

/** What was kept with the job, back into one result per recording. */
function recallSound() {
  const s = store.get();
  const tl = app.timeline();
  const key = videosKey(s.videos);
  for (const l of mediaLayers()) {
    const d = s.layers?.[l.id];
    if (!d || d.key !== key || d.version !== l.version) continue;
    s.videos.forEach((v, i) => { const mine = l.split(d, tl.files[i]); if (mine && !mine.mute.some((m) => m.why === 'fail')) earOf(v).layers[l.id] = { ...mine, version: l.version }; });
  }
  if (s.analysisKey === key) {
    for (const d of mediaDetectors()) {
      const list = s.analysis?.[d.id];
      const params = s.analysis?._params?.[d.id];
      if (!list || !params) continue;
      const files = s.analysis._files?.[d.id];
      s.videos.forEach((v, i) => {
        if (files && !files.includes(earKey(v))) return;
        const f = tl.files[i];
        earOf(v).analysis[d.id] = { params, ranges: list.map((x) => ({ start: Math.max(0, x.start - f.start), end: Math.min(f.duration, x.end - f.start) })).filter((x) => x.end - x.start > 0.05) };
      });
    }
  }
  showSound();
}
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

const withAdded = (list, videos) => { const more = videos.map((v) => handles.get(v.id)).filter((x) => x && !(list || []).includes(x)); return more.length ? [...(list || []), ...more] : list; };

/** @returns {Promise<boolean>} whether the job list in this browser has the work as it is now */
async function saveJob() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  const s = store.get();
  if (!job || s.jobId !== job.id) return false;
  const { id } = job; // the job may be closed while this is writing
  const project = serializeProject(s);
  job = {
    ...job,
    name: s.jobName || job.name,
    step: s.step === 'home' ? job.step : s.step,
    videos: s.videos.map(videoFacts),
    project,
    transcript: s.transcript || null,
    layers: s.layers || {},
    // files of the job that are not in its folder, or picked one by one
    handles: withAdded(job.handles, s.videos),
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
  if (store.get().jobId === id) store.set({ savedAt: new Date() });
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
        h('li', h('strong', 'ไฟล์เสียง .mp3, .m4a หรือ .wav'), ' ตัด แบ่ง และเรียงต่อได้เหมือนวิดีโอ (งานเสียงมีแต่ไฟล์เสียง ไม่มีภาพ)'),
        h('li', h('strong', 'transcript ที่มีเวลากำกับ'), ' (.docx, .vtt, .srt หรือ .txt) ไม่มีก็ได้ แอปจะหาจากเสียงเงียบอย่างเดียว')),
      h('h3', 'เพิ่มไฟล์ทีหลัง'),
      h('p', 'กด “เพิ่มไฟล์” ในแผงสื่อ หรือลากไฟล์มาวางบน timeline ได้ทุกเมื่อ: วิดีโอ mp3 m4a wav รูป และ srt วางวิดีโอระหว่างคลิปไหนก็แทรกตรงนั้น'),
      h('h3', 'ตั้งชื่อ และไม่เอา'),
      h('p', 'ดับเบิลคลิกชื่อคลิปเพื่อตั้งชื่อ ท่อนที่ไม่ใช้กด “ไม่เอา” (', h('kbd', 'X'), ') คลิปจะเป็นสีเทา ยังอยู่บน timeline แต่ไม่ถูกส่งออก'),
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
