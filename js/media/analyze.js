// Media analysis that needs ffmpeg: runs every enabled detector with needs:'audio' or 'video'
// over each file (one ffmpeg pass per detector per file) and converts results to global time.
import { detectors, mediaLayers } from '../core/registry.js';
import { mergeRanges } from '../core/plan.js';
import { ffmpeg, isCancelled } from './ffmpeg.js';
import { listenInBrowser } from './levels.js';

/** ffmpeg's "Stream #0:1 …" lines for a file. Throws when it could not open it: that must never pass for "no sound". */
async function streamLines(ff, path) {
  const { log } = await ff.run(['-hide_banner', '-i', path]);
  const lines = log.filter((l) => /Stream #\d+:\d+/.test(l));
  if (!lines.length) throw new Error(`เปิดไฟล์ไม่ได้: ${log.filter((l) => l.trim()).slice(-2).join(' / ') || path}`);
  return lines;
}

/** Codec summary lines ("Stream #0:0 ... Video: h264 ...") so we can warn when files differ. */
export async function readStreamInfo(files, ff = ffmpeg.session()) {
  const paths = await ff.mountInputs(files);
  const out = [];
  for (const p of paths) {
    const streams = (await streamLines(ff, p)).filter((l) => /(Video|Audio):/.test(l)).map((l) => l.replace(/^.*?(Video|Audio):/, '$1:').replace(/\(\[.*?\]\s*\/\s*0x[0-9a-f]+\)/gi, '').trim());
    out.push(streams);
  }
  return out;
}

/**
 * Keyframe times by listing packets with ffprobe (no decoding). Fallback for files the
 * MP4 index reader cannot handle, e.g. fragmented MP4.
 * @returns {Promise<{keyframes:number[], packets:number}|null>}
 */
export async function keyframesViaFfprobe(path, ff = ffmpeg.session()) {
  const out = '/keyframes.txt';
  await ff.probe(['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', path, '-o', out]);
  let text = '';
  try { text = new TextDecoder().decode(await ff.readFile(out)); } catch { return null; }
  await ff.deleteFile(out);
  const rows = text.split('\n').filter((l) => /^-?[\d.]+,/.test(l));
  const kf = rows.filter((l) => /,\s*K/.test(l)).map((l) => Number(l.split(',')[0])).filter(Number.isFinite).sort((a, b) => a - b);
  return kf.length ? { keyframes: kf, packets: rows.length } : null;
}

/** Signature of what concat -c copy cares about: codec, profile, size, sample rate, channels. */
export function compatSignature(streams) {
  return streams.map((s) => {
    if (s.startsWith('Video:')) {
      const codec = s.match(/^Video:\s*(\w+)/)?.[1];
      const size = s.match(/(\d{2,5}x\d{2,5})/)?.[1];
      const pix = s.match(/\b(yuv\w+|nv12|rgb\w*)/)?.[1];
      return `V:${codec}:${size}:${pix}`;
    }
    const codec = s.match(/^Audio:\s*(\w+)/)?.[1];
    const rate = s.match(/(\d+) Hz/)?.[1];
    const ch = s.match(/Hz,\s*([^,]+)/)?.[1];
    return `A:${codec}:${rate}:${ch}`;
  }).join(' ');
}

export const isMediaDetector = (d) => d.needs === 'audio' || d.needs === 'video';

const hasAudioStream = async (ff, path) => (await streamLines(ff, path)).some((l) => /Audio:/.test(l));

/**
 * Measure the recordings: media detectors (e.g. silence) and media layers (e.g. the waveform).
 * Everything that has `ffmpegOutput` shares one ffmpeg pass per file, so the audio is decoded once.
 * @param {{videos:{file:File}[], timeline, settings:object, only?:string[], layers?:string[], onProgress?:(info)=>void}} args
 *   only = detector ids to run (default: every enabled media detector), layers = media layer ids to build
 * @returns {Promise<{analysis: object, layers: object}>} analysis = {detectorId: [{start,end}]}, layers = {layerId: data}, global time
 */
export async function runMediaAnalysis({ videos, timeline, settings, only, layers: layerIds = [], onProgress, ff = ffmpeg.session() }) {
  const dets = detectors().filter((d) => isMediaDetector(d) && (settings[d.id]?.enabled ?? d.enabledByDefault !== false) && (!only || only.includes(d.id)));
  const lays = mediaLayers().filter((l) => layerIds.includes(l.id));
  const analysis = {};
  const layers = {};
  if (!dets.length && !lays.length) return { analysis, layers };
  await ff.load((msg) => onProgress?.({ message: msg, ratio: 0 }));
  const files = videos.map((v) => v.file);
  let paths = await ff.mountInputs(files);
  const total = timeline.duration || 1;
  const params = (d) => ({ ...(d.defaults || {}), ...(settings[d.id] || {}) });
  const ranges = Object.fromEntries(dets.map((d) => [d.id, []]));
  const perFile = Object.fromEntries(lays.map((l) => [l.id, []]));
  const what = [...dets, ...lays].map((x) => x.label).join(' และ ');

  for (let i = 0; i < videos.length; i++) {
    const f = timeline.files[i];
    const message = videos.length > 1 ? `${what}: ไฟล์ ${i + 1}/${videos.length}` : what;
    const progress = (t) => onProgress?.({ message, ratio: Math.min(1, (f.start + Math.min(t, f.duration)) / total) });
    progress(0);
    // true / false, or null when ffmpeg cannot open the file (after a second try with the files mounted again)
    const audio = await hasAudioStream(ff, paths[i]).catch(async (e) => {
      if (isCancelled(e)) throw e;
      console.warn('measure: trying again,', e.message);
      paths = await ff.mountInputs(files, { fresh: true });
      return hasAudioStream(ff, paths[i]).catch((e2) => { if (isCancelled(e2)) throw e2; return null; });
    });
    const usable = (x) => x.needs !== 'audio' || audio;
    const shared = dets.filter((d) => d.ffmpegOutput && usable(d));
    const alone = dets.filter((d) => !d.ffmpegOutput && usable(d));
    const outPath = (l) => `/layer-${l.id}.bin`;
    const layHere = lays.filter(usable);
    const outs = [...shared.flatMap((d) => d.ffmpegOutput(params(d))), ...layHere.flatMap((l) => l.ffmpegOutput(outPath(l)))];
    const data = {};
    let log = [];
    let read = false; // ffmpeg got through the file
    if (outs.length) {
      const res = await ff.run(['-hide_banner', '-i', paths[i], ...outs], { onTime: progress });
      log = res.log;
      read = res.code === 0;
      if (read) {
        for (const l of layHere) {
          data[l.id] = l.collect({ bytes: await ff.readFile(outPath(l)), file: f });
          await ff.deleteFile(outPath(l));
        }
      }
    }
    // ffmpeg says there is no sound, hears only silence, or cannot read it: ask the browser before believing that
    const level = lays.find((l) => l.isSilent);
    const rate = level?.rate || 1000;
    const silent = (x) => !x || (level?.isSilent(x) ?? false);
    let heard = null;
    if (!audio || !read || (level && silent(data[level.id]))) {
      const own = await listenInBrowser(files[i], rate, { onTime: (t) => { ff.check(); progress(t); } }).catch((e) => { if (isCancelled(e)) throw e; console.warn('measure: browser', e); return null; });
      ff.check();
      if (own?.levels && !silent(own.levels)) heard = own.levels;
      const known = heard || (audio === false && !own?.track) || (audio && read && !(own?.track && !own.levels)) || own?.levels;
      if (!known) throw new Error(`อ่านเสียงใน ${f.name} ไม่ได้ (${log.slice(-1)[0] || 'เปิดไฟล์ไม่ได้'})`);
      if (level && own?.levels && !(audio && read && !heard)) data[level.id] = own.levels;
    }
    const nothing = !heard && (!audio || (level && silent(data[level.id]))); // an empty sound track is not one long pause
    for (const d of dets.filter((x) => x.ffmpegOutput)) {
      if (!heard && !shared.includes(d)) continue;
      const found = heard ? d.fromLevels?.(heard, rate, params(d)) || [] : nothing && d.needs === 'audio' ? [] : read ? d.parseLog(log, f.duration) : [];
      ranges[d.id].push(...toGlobal(found, f));
    }
    for (const l of lays) perFile[l.id].push({ data: data[l.id] || null, file: f });
    for (const d of alone) {
      const res = await ff.run(d.ffmpegArgs(paths[i], params(d)), { onTime: progress });
      if (res.code !== 0) throw new Error(`วิเคราะห์ ${f.name} ไม่สำเร็จ (ffmpeg code ${res.code})`);
      ranges[d.id].push(...toGlobal(d.parseLog(res.log, f.duration), f));
    }
  }
  for (const d of dets) analysis[d.id] = mergeRanges(ranges[d.id], 0.5);
  for (const l of lays) layers[l.id] = { ...l.combine(perFile[l.id], timeline.duration), version: l.version };
  onProgress?.({ message: 'วิเคราะห์เสร็จ', ratio: 1 });
  return { analysis, layers };
}

const toGlobal = (rs, f) => rs.map((r) => ({ start: f.start + r.start, end: f.start + Math.min(r.end, f.duration) }));
