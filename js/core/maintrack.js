// Editing the main track the way a clip editor does: split, trim an edge, delete (what follows closes up),
// bring back, reorder. The recordings stay as they are; everything is a change to the cut-point model
// (core/cuts.js), the order (core/arrange.js) and the composition (core/compose.js).
//
// A "work" object is the part of the state these functions change together: { edit, arrange, compose }.
import * as C from './cuts.js';
import { emptyArrange, clipList, isReordered, isOff } from './arrange.js';
import { buildPlan, buildClipPlan } from './plan.js';
import { buildProgram, locate, toProgram } from './program.js';
import { sliceSpeed, isNormal } from './speed.js';
import { rippleClips, prunePieces, emptyCompose } from './compose.js';

const EPS = 1e-3;
const GAP = 0.1; // s: shortest clip / shortest removed stretch next to a clip

const arrangeOf = (work) => ({ ...emptyArrange(), ...(work.arrange || {}) });
export const isGone = (p) => p.status === 'delete';

/** Clips of the main track in the order they play: [{key, start, end, name, named, split, ...}] (source times). */
export function mainClips(work, duration) {
  const pieces = C.piecesOf(work.edit, duration);
  const byKey = new Map(pieces.map((p) => [p.key, p]));
  return clipList(arrangeOf(work), pieces)
    .filter((c) => !isGone(byKey.get(c.key)))
    // numbered by their place on the timeline, the way the person sees them
    .map((c, i) => { const p = byKey.get(c.key); return { ...c, number: i + 1, name: c.named ? c.name : work.arrange?.labels?.[c.key] || `คลิป ${i + 1}`, on: true, off: isOff(work.arrange, c.key), split: !!p.leftMark?.split, splitLabel: p.leftMark?.label || '', piece: p }; });
}

/**
 * Plan of the main track (core/plan.js).
 * @param {{snap?:boolean, separate?:boolean}} o  separate = every clip its own file
 */
export function planOf(work, timeline, { snap = false, separate = false } = {}) {
  const D = timeline.duration;
  const clips = mainClips(work, D);
  if (separate) return buildClipPlan(timeline, clips, { snap, joined: false });
  if (isReordered(clips)) return buildClipPlan(timeline, clips, { snap, joined: true });
  const { cuts, splits } = C.toPlanInput(work.edit, D);
  return buildPlan(timeline, cuts, splits, { snap });
}

/** Plan and program (core/program.js) of a work object, clips marked "ไม่เอา" included (dropSkipped takes them out). */
export function buildWork(work, timeline, { snap = false, separate = false } = {}) {
  const plan = planOf(work, timeline, { snap, separate });
  const program = buildProgram(plan, { pieces: C.piecesOf(work.edit, timeline.duration), speed: work.compose?.speed || {} });
  return { plan, program };
}

/**
 * The work as it is exported: clips marked "ไม่เอา" removed, exactly as if they had been deleted (text and music
 * move along). Clips without a name keep the number they have on the timeline.
 * @returns {{work, skipped:{key,name,start,end}[]}}
 */
export function dropSkipped(work, timeline, { mediaLength } = {}) {
  const clips = mainClips(work, timeline.duration);
  const skipped = clips.filter((c) => c.off).map(({ key, name, start, end }) => ({ key, name, start, end }));
  if (!skipped.length) return { work, skipped };
  const labels = Object.fromEntries(clips.map((c) => [c.key, c.name]));
  const r = settleMain({ ...work, arrange: { ...arrangeOf(work), labels } }, { edit: skipped.reduce((e, c) => removePiece(e, c.key), work.edit) }, { timeline, mediaLength });
  return { work: r.work, skipped };
}

/** Carry speeds and names over to the pieces of a changed edit (a split or trimmed clip keeps its look). */
function carry(before, after, duration) {
  const old = C.piecesOf(before.edit, duration);
  const now = C.piecesOf(after.edit, duration);
  const speed = { ...(after.compose?.speed || {}) };
  const names = { ...arrangeOf(after).names };
  const off = { ...arrangeOf(after).off };
  let order = arrangeOf(after).order;
  for (const p of now) {
    const inside = old.find((o) => p.start >= o.start - EPS && p.end <= o.end + EPS);
    if (inside) {
      // a part of an old clip: its part of the speed curve, and its name (the first part keeps the name)
      const sp = before.compose?.speed?.[inside.key];
      if (sp && !isNormal(sp)) {
        const L = inside.end - inside.start || 1;
        const s = sliceSpeed(sp, (p.start - inside.start) / L, (p.end - inside.start) / L);
        if (isNormal(s)) delete speed[p.key]; else speed[p.key] = s;
      }
      if (inside.key !== p.key && isOff(before.arrange, inside.key)) off[p.key] = true; // both halves of a skipped clip
      const name = arrangeOf(before).names[inside.key];
      if (name && !isGone(p) && isGone(now.find((x) => x.key === inside.key) || p) && !names[p.key]) names[p.key] = name;
      continue;
    }
    // grown over its neighbour: the kept clip inside it gives speed, name and place in the order
    const host = old.filter((o) => !isGone(o) && o.start >= p.start - EPS && o.end <= p.end + EPS);
    if (host.length !== 1 || host[0].key === p.key) continue;
    const from = host[0].key;
    if (before.compose?.speed?.[from] && !speed[p.key]) speed[p.key] = before.compose.speed[from];
    if (arrangeOf(before).names[from]) names[p.key] = arrangeOf(before).names[from];
    if (isOff(before.arrange, from)) off[p.key] = true;
    if (order.includes(from)) order = order.filter((k) => k !== p.key).map((k) => (k === from ? p.key : k));
  }
  return { ...after, arrange: { ...arrangeOf(after), names, off, order }, compose: { ...(after.compose || emptyCompose()), speed } };
}

/**
 * Finish a change to the main track: speeds and names follow their clips, overlays and music follow the
 * content they were placed on, and the playhead stays on the same picture.
 * @param {object} before  work before the change
 * @param {object} patch   {edit?, arrange?, compose?}
 * @param {{timeline, at?:number, mediaLength?:(clip)=>number}} o   at = playhead (program time) before
 * @returns {{work, program, at:number}}
 */
export function settleMain(before, patch, { timeline, at = 0, mediaLength } = {}) {
  const D = timeline.duration;
  let work = { ...before, ...patch };
  if (patch.edit && patch.edit !== before.edit) work = carry(before, work, D);
  work = { ...work, compose: prunePieces(work.compose || emptyCompose(), C.piecesOf(work.edit, D).map((p) => p.key)) };
  const oldP = buildWork(before, timeline).program;
  const newP = buildWork(work, timeline).program;
  const map = (T) => follow(oldP, newP, T);
  work = { ...work, compose: rippleClips(work.compose, map, { oldEnd: oldP.duration, newEnd: newP.duration, mediaLength }) };
  return { work, program: newP, at: map(at) };
}

/** Where program time T of the old program is in the new one; content that is gone maps to the join. */
export function follow(oldP, newP, T) {
  if (T >= oldP.duration - EPS) return Math.max(0, T - oldP.duration + newP.duration);
  const loc = locate(oldP, T);
  if (!loc) return Math.min(T, newP.duration);
  const direct = toProgram(newP, loc.src);
  if (direct != null) return direct;
  const olds = oldP.parts.flatMap((p) => p.segments);
  const news = newP.parts.flatMap((p) => p.segments);
  for (let i = olds.indexOf(loc.seg); i < olds.length; i++) {
    const s = olds[i];
    const from = s === loc.seg ? loc.src : s.srcStart;
    let best = null;
    for (const n of news) {
      if (n.srcEnd <= from + EPS || n.srcStart >= s.srcEnd - EPS) continue;
      const g = Math.max(n.srcStart, from);
      if (best == null || g < best) best = g;
    }
    if (best != null) return toProgram(newP, best) ?? newP.duration;
  }
  return newP.duration;
}

// ---------- edits (each returns a new cut-point edit) ----------

/** Remove one clip. */
export const removePiece = (edit, key) => C.setPieceStatus(edit, key, 'delete');

/**
 * Drag one edge of a clip to source time t. Inward: the rest is thrown away. Outward: thrown-away material
 * next to the clip comes back, up to the next clip that is still in use.
 */
export function trimPiece(edit, key, side, t, duration) {
  const ps = C.piecesOf(edit, duration);
  const i = ps.findIndex((p) => p.key === key);
  if (i < 0) return edit;
  const p = ps[i];
  if (side === 'end') {
    const to = Math.min(duration, Math.max(p.start + GAP, t));
    if (Math.abs(to - p.end) < EPS) return edit;
    const next = ps[i + 1];
    if (to < p.end) {
      if (next && isGone(next)) return C.moveMark(edit, p.rightMark.id, to, duration);
      const r = C.addMark(edit, to, duration);
      return r.id && r.id !== p.rightMark?.id ? C.setPieceStatus(r.edit, r.id, 'delete') : edit;
    }
    if (!next || !isGone(next)) return edit;
    if (to < next.end - GAP) return C.moveMark(edit, p.rightMark.id, to, duration);
    // the whole removed stretch comes back; carry on into the one after it, if that is removed too
    return trimPiece(joinKeep(edit, p.rightMark.id, key), key, side, Math.max(to, next.end), duration);
  }
  const to = Math.max(0, Math.min(p.end - GAP, t));
  if (Math.abs(to - p.start) < EPS) return edit;
  const prev = ps[i - 1];
  if (to > p.start) {
    if (prev && isGone(prev)) return C.moveMark(edit, p.leftMark.id, to, duration);
    const r = C.addMark(edit, to, duration);
    return r.id && r.id !== p.leftMark?.id ? C.setPieceStatus(r.edit, key, 'delete') : edit;
  }
  if (!prev || !isGone(prev)) return edit;
  if (to > prev.start + GAP) return C.moveMark(edit, p.leftMark.id, to, duration);
  return trimPiece(joinKeep(edit, p.leftMark.id, prev.key), prev.key, side, Math.min(to, prev.start), duration);
}

const joinKeep = (edit, markId) => C.removeMark(edit, markId); // a join always keeps the merged piece

/** How far an edge can go, in source time: {min, max}. */
export function trimLimits(edit, key, side, duration) {
  const ps = C.piecesOf(edit, duration);
  const i = ps.findIndex((p) => p.key === key);
  if (i < 0) return { min: 0, max: duration };
  if (side === 'end') {
    let j = i + 1;
    while (j < ps.length && isGone(ps[j])) j++;
    return { min: ps[i].start + GAP, max: ps[j - 1].end };
  }
  let j = i - 1;
  while (j >= 0 && isGone(ps[j])) j--;
  return { min: ps[j + 1].start, max: ps[i].end - GAP };
}

/** Throw away the part of the clip at source time t that lies before ('left') or after ('right') it. */
export function trimToPlayhead(edit, t, side, duration) {
  const p = C.pieceAt(edit, duration, Math.min(t, duration - EPS));
  if (!p || isGone(p)) return edit;
  if (side === 'left') return t - p.start < GAP ? edit : p.end - t < GAP ? removePiece(edit, p.key) : trimPiece(edit, p.key, 'start', t, duration);
  return p.end - t < GAP ? edit : t - p.start < GAP ? removePiece(edit, p.key) : trimPiece(edit, p.key, 'end', t, duration);
}

/** Bring back removed pieces, and close the cut points around them so one whole clip is left. */
export function restorePieces(edit, keys, duration, { speed = {} } = {}) {
  let e = edit;
  const want = new Set(keys);
  const ps = C.piecesOf(edit, duration);
  const run = ps.filter((p) => want.has(p.key));
  if (!run.length) return edit;
  for (const p of run) e = C.setPieceStatus(e, p.key, 'keep');
  const marks = [run[0].leftMark, ...run.map((p) => p.rightMark)].filter(Boolean);
  for (const m of marks) {
    if (m.split || m.origin === 'file') continue;
    const now = C.piecesOf(e, duration);
    const l = now.find((p) => p.rightMark?.id === m.id);
    const r = now.find((p) => p.leftMark?.id === m.id);
    if (!l || !r || isGone(l) || isGone(r) || speed[r.key] || (speed[l.key] && !want.has(l.key))) continue;
    e = C.removeMark(e, m.id);
  }
  return e;
}

/**
 * Stretches that were removed, each with the place on the program clock where it used to be.
 * @returns {{id, keys, start, end, T}[]}   start/end = source time, T = program time of the join
 */
export function removedGaps(work, program, duration) {
  const ps = C.piecesOf(work.edit, duration);
  const out = [];
  for (let i = 0; i < ps.length; i++) {
    if (!isGone(ps[i])) continue;
    let j = i;
    while (j + 1 < ps.length && isGone(ps[j + 1])) j++;
    const start = ps[i].start;
    const end = ps[j].end;
    let T = null;
    if (i > 0) {
      const before = program.parts.flatMap((p) => p.segments).find((s) => Math.abs(s.srcEnd - start) < 0.01);
      if (before) T = before.progStart + before.duration;
    }
    if (T == null && j + 1 < ps.length) T = toProgram(program, end);
    if (T != null) out.push({ id: ps[i].key, keys: ps.slice(i, j + 1).map((p) => p.key), start, end, T });
    i = j;
  }
  return out;
}

/** Put a clip in front of another (null = at the end). */
export function moveClipBefore(work, key, beforeKey, duration) {
  const pieces = C.piecesOf(work.edit, duration);
  const a = arrangeOf(work);
  const order = clipList(a, pieces).map((c) => c.key).filter((k) => k !== key);
  const kept = new Set(mainClips(work, duration).map((c) => c.key));
  let to = beforeKey ? order.indexOf(beforeKey) : -1;
  if (to < 0) { to = order.length; while (to > 0 && !kept.has(order[to - 1])) to--; }
  order.splice(to, 0, key);
  // the recording's own order needs no list at all
  const natural = pieces.map((p) => p.key);
  const same = order.filter((k) => kept.has(k)).every((k, i, l) => i === 0 || natural.indexOf(l[i - 1]) < natural.indexOf(k));
  return { ...a, order: same ? [] : order };
}

/** Cut points where one recording ends and the next begins, so every file is its own clip. */
export function markFiles(edit, timeline) {
  let e = edit;
  for (const f of timeline.files.slice(1)) {
    if (e.marks.some((m) => Math.abs(m.at - f.start) < 0.05)) continue;
    e = C.addMark(e, f.start, timeline.duration, { origin: 'file' }).edit;
  }
  return e;
}

/**
 * Recordings were added at the end of the source timeline (so no cut point changes its time): make each one a
 * clip of its own and put them in front of clip `beforeKey` (null = at the end). Text and music move along.
 * @param {object} before  work on the timeline `from`
 * @param {{from, to, beforeKey?:string|null, at?:number, mediaLength?:(clip)=>number}} o  `to` = `from` + the new files
 * @returns {{work, program, at:number, keys:string[]}}  keys = the new clips
 */
export function insertFiles(before, { from, to, beforeKey = null, at = 0, mediaLength } = {}) {
  const D = to.duration;
  let { edit } = before;
  const keys = [];
  for (const f of to.files.slice(from.files.length)) {
    if (f.start > 0) edit = C.addMark(edit, f.start, D, { origin: 'file' }).edit;
    const p = C.piecesOf(edit, D).find((x) => Math.abs(x.start - f.start) < 0.06);
    if (!p) continue;
    // a new cut point copies the state of the piece it cuts, and that one may be deleted
    edit = C.setPieceStatus(edit, p.key, 'keep');
    keys.push(p.key);
  }
  let work = { ...before, edit };
  for (const key of keys) work = { ...work, arrange: moveClipBefore(work, key, beforeKey, D) };
  const oldP = buildWork(before, from).program;
  const newP = buildWork(work, to).program;
  const map = (T) => follow(oldP, newP, T);
  work = { ...work, compose: rippleClips(work.compose || emptyCompose(), map, { oldEnd: oldP.duration, newEnd: newP.duration, mediaLength }) };
  return { work, program: newP, at: map(at), keys };
}

/** Nothing decided yet (only the cut points between files). */
export const isUntouched = (work) => work.edit.marks.every((m) => m.origin === 'file' && !m.split)
  && Object.values(work.edit.pieces).every((r) => r.status === 'keep')
  && !(work.arrange?.order || []).length && !Object.values(work.arrange?.off || {}).some(Boolean) && !(work.compose?.clips || []).length && !Object.keys(work.compose?.speed || {}).length;

/**
 * Bring work saved by 0.8 and earlier to the one-screen model: undecided suggestions are no longer stored in
 * the edit, the "pick and arrange" list becomes the timeline itself.
 */
export function upgradeWork(saved, timeline) {
  const a = arrangeOf(saved);
  if (a.v >= 2) return { edit: saved.edit, arrange: a, compose: saved.compose };
  const D = timeline.duration;
  let edit = C.applySuggestions(saved.edit, [], D);
  let arrange = { ...a, v: 2 };
  if (a.mode !== 'clips') arrange = { ...arrange, order: [], off: {} };
  else if (a.output === 'joined') {
    // ticks of the joined list become clips that are there or not
    for (const c of clipList(a, C.piecesOf(edit, D))) edit = C.setPieceStatus(edit, c.key, c.on ? 'keep' : 'delete');
    arrange = { ...arrange, mode: 'cut', off: {} };
  }
  return { edit: markFiles(edit, timeline), arrange, compose: saved.compose };
}
