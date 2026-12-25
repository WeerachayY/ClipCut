// Application state with a tiny subscribe/notify loop, plus project (de)serialisation.
// Video File objects and folder handles live only in memory; the project file stores
// names, sizes and every decision so work can be resumed later.
import { emptyArrange } from './arrange.js';
import { emptyCompose } from './compose.js';
import { defaultDetectorSettings } from './registry.js';
import { emptyEdit, fromLegacy } from './cuts.js';
import { newId } from './id.js';
export { newId };

export const PROJECT_FILE = 'clipcut.project.json';
export const PROJECT_VERSION = 2;

export function initialState() {
  return {
    step: 'home',
    jobId: null,             // the open job (see core/jobs.js), null on the home screen
    jobName: '',
    source: null,            // {kind:'folder'|'files', dir?: FileSystemDirectoryHandle, name}
    videos: [],              // [{id,name,size,lastModified,file,url,duration,keyframes,kfSource,codec}]
    transcriptFile: null,    // File
    transcript: null,        // {fileName, parserId, lines:[{tau,speaker,text,idx}], removed}
    nearby: [],              // [File] media that came with the job (its folder) but is not used in it
    anchors: [],             // [{id,tau,g,lineIdx}]
    anchorMode: 'linear',
    analysis: {},            // {detectorId: [{start,end}] global}
    analysisKey: null,       // which videos the analysis belongs to
    dismissed: [],           // [{start,end}] suggested cuts the user waved away (source time)
    measuring: null,         // {message, ratio} while the recordings are being listened to (waveform, silence)
    layers: {},              // media layers (e.g. waveform): {layerId: {key, version, ...data}}, kept with the job
    edit: emptyEdit(),       // cut points and piece states, see core/cuts.js
    detectorSettings: defaultDetectorSettings(),
    exportProfile: 'copy',
    exportOptions: {},
    exportExtras: {},        // {extraId: {on, ...options}} for side files such as captions
    arrange: emptyArrange(), // order and names of the clips, one file per clip (core/arrange.js)
    compose: emptyCompose(), // text, pictures, music and speeds (core/compose.js)
    outputBase: '',
    savedAt: null,
  };
}

export function createStore() {
  let state = initialState();
  const subs = new Set();
  let scheduled = false;
  const notify = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => { scheduled = false; subs.forEach((fn) => fn(state)); });
  };
  return {
    get: () => state,
    set(patch) { state = { ...state, ...patch }; notify(); },
    update(fn) { state = { ...state, ...fn(state) }; notify(); },
    reset(keep = {}) { state = { ...initialState(), ...keep }; notify(); },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
  };
}

export function serializeProject(s) {
  return {
    app: 'clipcut',
    version: PROJECT_VERSION,
    savedAt: new Date().toISOString(),
    jobId: s.jobId || null,
    jobName: s.jobName || '',
    videos: s.videos.map((v) => ({ name: v.name, size: v.size, duration: v.duration })),
    transcript: s.transcript ? { fileName: s.transcript.fileName } : null,
    anchors: s.anchors,
    anchorMode: s.anchorMode,
    analysis: s.analysis,
    analysisKey: s.analysisKey,
    dismissed: s.dismissed,
    edit: s.edit,
    detectorSettings: s.detectorSettings,
    exportProfile: s.exportProfile,
    exportOptions: s.exportOptions,
    exportExtras: s.exportExtras,
    arrange: s.arrange,
    compose: s.compose,
    outputBase: s.outputBase,
  };
}

/**
 * Apply a saved project to freshly loaded videos. Videos are matched by name + size;
 * returns null (and changes nothing) when the folder no longer holds the same recordings.
 */
export function restoreProject(saved, videos) {
  if (!saved || saved.app !== 'clipcut') return null;
  const ordered = [];
  for (const sv of saved.videos || []) {
    const same = videos.filter((v) => v.name === sv.name && v.size === sv.size);
    const v = same.find((x) => !ordered.includes(x)) || same[0];
    if (!v) return null;
    ordered.push(ordered.includes(v) ? { ...v, id: newId('v') } : v); // the same file can be on the timeline twice
  }
  const duration = ordered.reduce((a, v) => a + (v.duration || 0), 0) || Infinity;
  const edit = saved.edit || fromLegacy(saved.cuts || [], saved.splits || [], duration);
  return {
    videos: ordered, // other videos in the folder are offered (state.nearby), not added
    anchors: saved.anchors || [],
    anchorMode: saved.anchorMode || 'linear',
    analysis: saved.analysis || {},
    analysisKey: saved.analysisKey || null,
    dismissed: saved.dismissed || [],
    edit,
    detectorSettings: { ...defaultDetectorSettings(), ...(saved.detectorSettings || {}) },
    exportProfile: saved.exportProfile || 'copy',
    exportOptions: saved.exportOptions || {},
    exportExtras: saved.exportExtras || {},
    arrange: { ...emptyArrange(), ...(saved.arrange || {}), v: saved.arrange?.v || 1 }, // 1 = before the one-screen editor (core/maintrack.js upgradeWork)
    compose: { ...emptyCompose(), ...(saved.compose || {}) },
    outputBase: saved.outputBase || '',
  };
}

/** Identifies a set of videos in order, so cached analysis is reused only for the same input. */
export const videosKey = (videos) => videos.map((v) => `${v.name}:${v.size}`).join('|');
