// Runs all enabled detectors against the current project and returns cut suggestions.
// Pure function of its inputs: media analysis (e.g. silence) is computed elsewhere and passed in.
import { detectors } from './registry.js';
import { combineCandidates } from './suggest.js';
import { createTimeMap } from './timemap.js';

/** How a transcript line or a pin says which recording it belongs to (absent = the whole timeline from 0:00). */
export const fileKeyOf = (f) => `${f.name}|${f.size}`;

/**
 * Transcript lines with their position on the joined timeline (g). A line with `file` counts from the start of
 * that recording, and is left out while the recording is not on the timeline. Pins (anchors) work per recording.
 */
export function mapLines(transcript, anchors, mode, timeline = null) {
  if (!transcript || !transcript.lines) return [];
  const clocks = new Map();
  const clockOf = (key) => {
    if (!clocks.has(key)) {
      const own = (anchors || []).filter((a) => (a.file || '') === key);
      const f = key ? timeline?.files.find((x) => fileKeyOf(x) === key) : null;
      const to = own.length || !key ? createTimeMap(own, mode).toTimeline : f && ((t) => f.start + t);
      clocks.set(key, key && !f ? null : { to, end: f ? f.end : Infinity });
    }
    return clocks.get(key);
  };
  const out = [];
  for (const l of transcript.lines) {
    const c = clockOf(l.file || '');
    if (!c) continue;
    const g = c.to(l.tau);
    if (g >= c.end) continue; // past the end of its own recording: not over the next one
    out.push({ ...l, g, ...(Number.isFinite(l.tauEnd) ? { gEnd: Math.min(c.end, c.to(l.tauEnd)) } : {}) });
  }
  return out.sort((a, b) => a.g - b.g);
}

/** Tie lines and pins that count from 0:00 to the only recording so far, before another one joins it. */
export function bindLines(transcript, anchors, file) {
  const key = fileKeyOf(file);
  const bind = (list) => list.map((x) => (x.file ? x : { ...x, file: key }));
  return { transcript: transcript ? { ...transcript, lines: bind(transcript.lines) } : transcript, anchors: bind(anchors || []) };
}

/**
 * Add the transcript of one recording to what is there. Lines that were over that recording give way.
 * @param {object|null} cur     transcript in use
 * @param {object} next         parsed file
 * @param {object} file         timeline file it belongs to
 */
export function mergeTranscript(cur, next, file, { anchors, mode, timeline }) {
  const key = fileKeyOf(file);
  const over = new Set(mapLines(cur, anchors, mode, timeline).filter((l) => l.g >= file.start && l.g < file.end).map((l) => l.idx));
  const kept = (cur?.lines || []).filter((l) => l.file !== key && !over.has(l.idx));
  const lines = [...kept, ...next.lines.map((l) => ({ ...l, file: key }))].map((l, idx) => ({ ...l, idx }));
  return {
    transcript: { ...next, fileName: [...new Set([kept.length ? cur.fileName : null, next.fileName].filter(Boolean))].join(' + '), lines },
    anchors: (anchors || []).filter((a) => a.file !== key),
  };
}

/**
 * @returns {{suggestions: object[], candidates: object[]}}
 */
export function suggestCuts({ timeline, transcript, anchors = [], anchorMode = 'linear', analysis = {}, settings = {} }) {
  const lines = mapLines(transcript, anchors, anchorMode, timeline);
  const ctx = { timeline, duration: timeline.duration, lines: lines.length ? lines : null, analysis };
  const candidates = [];
  let combineOpts = { duration: timeline.duration };
  for (const d of detectors()) {
    const p = { ...(d.defaults || {}), ...(settings[d.id] || {}) };
    if (p.enabled === false) continue;
    if (d.needs === 'transcript' && !ctx.lines) continue;
    if ((d.needs === 'audio' || d.needs === 'video') && !analysis[d.id]) continue;
    const found = d.detect(ctx, p) || [];
    candidates.push(...found);
    if (d.combineOptions) combineOpts = { ...combineOpts, ...d.combineOptions(p) };
  }
  return { suggestions: combineCandidates(candidates, combineOpts), candidates };
}

/**
 * Proposes sync anchors: the first line after each long quiet stretch in the transcript is matched
 * with the nearest end of an audio silence (that is where speech audibly resumes).
 */
export function proposeAnchors({ transcript, anchors = [], anchorMode = 'linear', silence = [], minGap = 60, window = 90, timeline = null }) {
  const lines = mapLines(transcript, anchors, anchorMode, timeline);
  if (!lines.length || !silence.length) return [];
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const quietBefore = i === 0 ? lines[0].g : lines[i].g - lines[i - 1].g;
    if (quietBefore < minGap) continue;
    let best = null;
    for (const s of silence) {
      const d = Math.abs(s.end - lines[i].g);
      if (d <= window && (!best || d < Math.abs(best.end - lines[i].g))) best = s;
    }
    if (best) out.push({ tau: lines[i].tau, file: lines[i].file, g: best.end, lineIdx: lines[i].idx, text: lines[i].text, shift: best.end - lines[i].g });
  }
  return out;
}
