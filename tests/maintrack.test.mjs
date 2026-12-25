// The one-screen timeline: trimming, ripple delete, bringing back, reordering, and what follows along.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../js/core/cuts.js';
import * as M from '../js/core/maintrack.js';
import { emptyArrange, setClipOn, setClipName, moveClip as moveInList } from '../js/core/arrange.js';
import { emptyCompose, addClip, setSpeed, textClipFromPreset } from '../js/core/compose.js';
import { sliceSpeed, speedAt, speedMap, curvePoints } from '../js/core/speed.js';
import { pausesOf } from '../js/core/textedit.js';
import { toProgram, locate } from '../js/core/program.js';
import { Timeline } from '../js/core/timeline.js';

const tl = new Timeline([{ id: 'v', name: 'v.mp4', duration: 100 }]);
const D = 100;
const work = (edit, extra = {}) => ({ edit, arrange: emptyArrange(), compose: emptyCompose(), ...extra });
const cuts = (...ts) => { let e = C.emptyEdit(); const ids = []; for (const t of ts) { const r = C.addMark(e, t, D); e = r.edit; ids.push(r.id); } return { e, ids }; };
const shape = (w) => M.mainClips(w, D).map((c) => [c.start, c.end]);
const near = (a, b, tol = 0.02) => assert.ok(Math.abs(a - b) < tol, `${a} ≈ ${b}`);

test('trim an edge inward and back out again', () => {
  const { e, ids } = cuts(20, 60);
  let x = M.trimPiece(e, ids[0], 'end', 50, D);
  assert.deepEqual(shape(work(x)), [[0, 20], [20, 50], [60, 100]]);
  x = M.trimPiece(x, ids[0], 'end', 55, D); // partly back
  assert.deepEqual(shape(work(x)), [[0, 20], [20, 55], [60, 100]]);
  x = M.trimPiece(x, ids[0], 'end', 90, D); // no further than the next clip
  assert.deepEqual(shape(work(x)), [[0, 20], [20, 60], [60, 100]]);
  x = M.trimPiece(x, ids[0], 'start', 25, D);
  assert.deepEqual(shape(work(x)), [[0, 20], [25, 60], [60, 100]]);
  const key = M.mainClips(work(x), D)[1].key;
  assert.deepEqual(M.trimLimits(x, key, 'start', D), { min: 20, max: 59.9 });
  x = M.trimPiece(x, key, 'start', 0, D);
  assert.deepEqual(shape(work(x)), [[0, 20], [20, 60], [60, 100]]);
  // the first and last edges of the recording
  x = M.trimPiece(C.emptyEdit(), C.START, 'start', 10, D);
  assert.deepEqual(shape(work(x)), [[10, 100]]);
  x = M.trimPiece(x, M.mainClips(work(x), D)[0].key, 'end', 80, D);
  assert.deepEqual(shape(work(x)), [[10, 80]]);
  x = M.trimPiece(x, M.mainClips(work(x), D)[0].key, 'start', -5, D);
  assert.deepEqual(shape(work(x)), [[0, 80]]);
});

test('trim across several removed pieces in one go', () => {
  const { e, ids } = cuts(20, 30, 40, 60);
  let x = [ids[0], ids[1], ids[2]].reduce((a, k) => M.removePiece(a, k), e);
  assert.deepEqual(shape(work(x)), [[0, 20], [60, 100]]);
  assert.deepEqual(shape(work(M.trimPiece(x, C.START, 'end', 35, D))), [[0, 35], [60, 100]]);
  assert.deepEqual(shape(work(M.trimPiece(x, ids[3], 'start', 0, D))), [[0, 20], [20, 100]]);
  x = M.restorePieces(x, [ids[0], ids[1], ids[2]], D);
  assert.deepEqual(shape(work(x)), [[0, 100]]);
});

test('delete left / right of the playhead', () => {
  const { e } = cuts(50);
  assert.deepEqual(shape(work(M.trimToPlayhead(e, 30, 'left', D))), [[30, 50], [50, 100]]);
  assert.deepEqual(shape(work(M.trimToPlayhead(e, 30, 'right', D))), [[0, 30], [50, 100]]);
  assert.equal(M.trimToPlayhead(e, 50, 'left', D), e); // nothing before the playhead in this clip
  assert.deepEqual(shape(work(M.trimToPlayhead(e, 50, 'right', D))), [[0, 50]]);
});

test('what sits on the timeline follows its content; the playhead stays on the same picture', () => {
  const { e, ids } = cuts(20, 40);
  let compose = addClip(emptyCompose(), { ...textClipFromPreset('plain', 50), duration: 4 }).compose;       // on source 50
  compose = addClip(compose, { ...textClipFromPreset('plain', 30), duration: 4 }).compose;                  // inside what goes
  compose = addClip(compose, { kind: 'audio', asset: 'a', start: 0, duration: 100, offset: 0 }).compose;    // to the end
  const before = work(e, { compose });
  const r = M.settleMain(before, { edit: M.removePiece(e, ids[0]) }, { timeline: tl, at: 70, mediaLength: () => 300 });
  assert.deepEqual(r.work.compose.clips.map((c) => [c.start, c.duration]), [[30, 4], [20, 4], [0, 80]]);
  assert.equal(r.at, 50);
  assert.equal(r.program.duration, 80);
  // bringing it back puts everything where it was, except what was inside the removed part (it stays at the join)
  const b = M.settleMain(r.work, { edit: M.restorePieces(r.work.edit, [ids[0]], D) }, { timeline: tl, at: 50, mediaLength: () => 300 });
  assert.deepEqual(b.work.compose.clips.map((c) => [c.start, c.duration]), [[50, 4], [40, 4], [0, 100]]);
  assert.equal(b.at, 70);
});

test('two texts pushed onto the same spot get their own tracks', () => {
  const { e, ids } = cuts(20, 40);
  let compose = addClip(emptyCompose(), { ...textClipFromPreset('plain', 25), duration: 3 }).compose;
  compose = addClip(compose, { ...textClipFromPreset('plain', 30), duration: 3 }).compose;
  assert.equal(compose.tracks.length, 1);
  const r = M.settleMain(work(e, { compose }), { edit: M.removePiece(e, ids[0]) }, { timeline: tl });
  assert.deepEqual(r.work.compose.clips.map((c) => c.start), [20, 20]);
  assert.equal(new Set(r.work.compose.clips.map((c) => c.track)).size, 2);
  assert.deepEqual(r.work.compose.clips.map((c) => c.id), compose.clips.map((c) => c.id));
});

test('reorder on the timeline: plan, program and removed gaps', () => {
  const { e, ids } = cuts(20, 40);
  let w = work(e);
  w = { ...w, arrange: M.moveClipBefore(w, ids[1], C.START, D) };
  assert.deepEqual(shape(w), [[40, 100], [0, 20], [20, 40]]);
  const { program } = M.buildWork(w, tl);
  assert.equal(program.parts.length, 1);
  assert.equal(locate(program, 0).src, 40);
  near(toProgram(program, 10), 70);
  // back to the recording's order: no list kept
  assert.deepEqual(M.moveClipBefore(w, ids[1], null, D).order, []);
  // a removed clip leaves a mark at the join
  const cut = { ...w, edit: M.removePiece(e, ids[0]) };
  const p2 = M.buildWork(cut, tl).program;
  assert.deepEqual(M.removedGaps(cut, p2, D).map((g) => [g.start, g.end, g.T]), [[20, 40, 80]]);
  // text on the moved clip moves with it
  const c = addClip(emptyCompose(), { ...textClipFromPreset('plain', 45), duration: 2 }).compose;
  const r = M.settleMain(work(e, { compose: c }), { arrange: M.moveClipBefore(work(e), ids[1], C.START, D) }, { timeline: tl, at: 45 });
  assert.equal(r.work.compose.clips[0].start, 5);
  assert.equal(r.at, 5);
});

test('split keeps the speed curve; joined pieces keep the clip they came from', () => {
  const hero = { mode: 'curve', curve: 'hero', points: curvePoints('hero') };
  const l = sliceSpeed(hero, 0, 0.5);
  const r = sliceSpeed(hero, 0.5, 1);
  near(speedAt(l, 1), 0.4);
  near(speedAt(r, 0), 0.4);
  near(speedMap(l, 50).outDur + speedMap(r, 50).outDur, speedMap(hero, 100).outDur, 0.05);
  const before = work(C.emptyEdit(), { compose: setSpeed(emptyCompose(), C.START, hero) });
  const s = C.addMark(before.edit, 50, D);
  const out = M.settleMain(before, { edit: s.edit }, { timeline: tl, at: 10 });
  assert.equal(Object.keys(out.work.compose.speed).length, 2);
  near(out.program.duration, speedMap(hero, 100).outDur, 0.05);
  near(out.at, 10);
  // trimming the head gives the clip a new key: speed and name go along
  const named = { ...before, compose: setSpeed(emptyCompose(), C.START, { mode: 'constant', rate: 2 }), arrange: { ...emptyArrange(), names: { [C.START]: 'ช่วงแรก' } } };
  const t = M.settleMain(named, { edit: M.trimPiece(named.edit, C.START, 'start', 40, D) }, { timeline: tl });
  assert.equal(t.program.duration, 30);
  assert.equal(M.mainClips(t.work, D)[0].name, 'ช่วงแรก');
});

test('clips marked "ไม่เอา": on the timeline, gone from the export (one file or one per clip), text moves along', () => {
  const { e, ids } = cuts(20, 40);
  let w = work(e);
  const t = addClip(w.compose, { kind: 'text', start: 50, duration: 3, text: 'x' });
  w = { ...w, compose: t.compose, arrange: setClipName(setClipOn(w.arrange, ids[0], false), ids[0], 'คำหยาบ') };
  assert.equal(M.buildWork(w, tl).program.duration, 100, 'the timeline keeps it');
  assert.deepEqual(M.mainClips(w, D).map((c) => [c.number, c.off]), [[1, false], [2, true], [3, false]]);
  const { work: out, skipped } = M.dropSkipped(w, tl);
  assert.deepEqual(skipped.map((k) => [k.name, k.start, k.end]), [['คำหยาบ', 20, 40]]);
  assert.equal(M.buildWork(out, tl).program.duration, 80);
  assert.equal(out.compose.clips[0].start, 30);
  const { program, plan } = M.buildWork(out, tl, { separate: true });
  assert.deepEqual(program.parts.map((p) => [p.index, p.label, p.start, p.duration]), [[0, 'คลิป 1', 0, 20], [1, 'คลิป 3', 20, 60]], 'numbers as on the timeline');
  assert.equal(plan.keptDuration, 80);
  // both halves of a skipped clip stay skipped
  const cut = M.settleMain(w, { edit: C.addMark(w.edit, 30, D).edit }, { timeline: tl }).work;
  assert.deepEqual(M.mainClips(cut, D).map((c) => c.off), [false, true, true, false]);
  assert.equal(M.dropSkipped(work(e), tl).work.edit, e, 'nothing marked: nothing changes');
});

test('recordings added later: a clip of their own where they were put, everything else follows', () => {
  const file = (id, duration) => ({ id, name: `${id}.mp4`, size: 1, duration });
  const from = new Timeline([file('a', 100)]);
  const to = new Timeline([file('a', 100), file('b', 10), file('c', 5)]);
  let e = C.addMark(C.emptyEdit(), 40, 100).edit;
  const second = C.piecesOf(e, 100)[1].key;
  let w = work(e);
  let c = addClip(w.compose, { kind: 'text', start: 50, duration: 2, text: 'x' }).compose;
  c = addClip(c, { kind: 'audio', asset: 'm', start: 0, duration: 100, offset: 0 }).compose; // music to the end
  w = { ...w, compose: c };
  // in front of the second clip
  let r = M.insertFiles(w, { from, to, beforeKey: second, at: 60 });
  assert.deepEqual(M.mainClips(r.work, 115).map((x) => [x.start, x.end]), [[0, 40], [100, 110], [110, 115], [40, 100]]);
  assert.deepEqual([r.program.duration, r.at, r.keys.length], [115, 75, 2]);
  assert.deepEqual(r.work.compose.clips.map((k) => [k.start, k.duration]), [[65, 2], [0, 115]]);
  // at the end, also when the clips are in another order, and when the last one was cut out
  const turned = { ...w, arrange: M.moveClipBefore(w, second, C.START, 100) };
  assert.deepEqual(M.mainClips(M.insertFiles(turned, { from, to }).work, 115).map((x) => x.start), [40, 0, 100, 110]);
  const gone = { ...w, edit: M.removePiece(w.edit, second) };
  assert.deepEqual(M.mainClips(M.insertFiles(gone, { from, to }).work, 115).map((x) => [x.start, x.end]), [[0, 40], [100, 110], [110, 115]]);
  // cutting the new clip works like any other
  const next = M.settleMain(r.work, { edit: C.addMark(r.work.edit, 105, 115).edit }, { timeline: to }).work;
  assert.equal(M.mainClips(next, 115).length, 5);
});

test('transcript lines that belong to one recording follow it', async () => {
  const { mapLines, bindLines, mergeTranscript, fileKeyOf } = await import('../js/core/analysis.js');
  const file = (id, duration) => ({ id, name: `${id}.mp4`, size: 1, duration });
  const one = new Timeline([file('a', 60)]);
  const two = new Timeline([file('a', 60), file('b', 30)]);
  const cur = { fileName: 'a.srt', lines: [{ tau: 5, text: 'หนึ่ง', idx: 0 }, { tau: 70, text: 'เกิน', idx: 1 }] };
  const b = bindLines(cur, [{ id: 'p', tau: 5, g: 6 }], one.files[0]);
  assert.deepEqual(mapLines(b.transcript, b.anchors, 'linear', two).map((l) => [l.text, l.g]), [['หนึ่ง', 6]], 'not over the next recording');
  const m = mergeTranscript(b.transcript, { fileName: 'b.srt', lines: [{ tau: 2, tauEnd: 4, text: 'สอง', idx: 0 }] }, two.files[1], { anchors: b.anchors, mode: 'linear', timeline: two });
  assert.deepEqual(mapLines(m.transcript, m.anchors, 'linear', two).map((l) => [l.text, l.g, l.gEnd]), [['หนึ่ง', 6, undefined], ['สอง', 62, 64]]);
  assert.equal(m.transcript.fileName, 'a.srt + b.srt');
  assert.deepEqual(mapLines(m.transcript, m.anchors, 'linear', one).map((l) => l.text), ['หนึ่ง'], 'the second recording taken away');
  // the same file again replaces its lines only
  const again = mergeTranscript(m.transcript, { fileName: 'b2.srt', lines: [{ tau: 1, text: 'ใหม่', idx: 0 }] }, two.files[1], { anchors: [], mode: 'linear', timeline: two });
  assert.deepEqual(again.transcript.lines.map((l) => [l.text, l.idx, l.file]), [['หนึ่ง', 0, fileKeyOf(two.files[0])], ['เกิน', 1, fileKeyOf(two.files[0])], ['ใหม่', 2, fileKeyOf(two.files[1])]]);
});

test('captions on the picture come from the lines and follow the cuts', async () => {
  const { captionClips } = await import('../js/core/captions.js');
  const e = M.removePiece(C.deleteRange(C.emptyEdit(), 10, 20, D).edit, '-');
  const { program } = M.buildWork(work(e), tl);
  const spans = [{ start: 2, end: 5, text: 'ก' }, { start: 12, end: 15, text: 'ถูกตัด' }, { start: 25, end: 28, text: 'ข', speaker: 'สมชาย' }];
  assert.deepEqual(captionClips({ on: true }, program, spans).map((c) => [c.kind, c.text, c.start]), [['text', 'ก', 2], ['text', 'ข', 15]]);
  assert.equal(captionClips({ on: true, speakers: true }, program, spans)[1].text, 'สมชาย: ข');
  assert.deepEqual(captionClips({ on: false }, program, spans), []);
});

test('waveform kept per recording: joined for the timeline, split again, "wait" while one is still to come', async () => {
  const { default: wave } = await import('../js/plugins/layers/waveform.js');
  const two = new Timeline([{ id: 'a', name: 'a.mp4', duration: 2 }, { id: 'b', name: 'b.mp4', duration: 1 }]);
  const a = { rate: 1000, peaks: new Uint8Array(2000).fill(9), mute: [] };
  const b = { rate: 1000, peaks: new Uint8Array(1000), mute: [{ start: 0, end: 1, why: 'none' }] };
  const half = wave.join([a, null], two.files, 3);
  assert.deepEqual(half.mute, [{ start: 2, end: 3, why: 'wait' }]);
  assert.equal(wave.split(half, two.files[1]), null);
  const all = wave.join([a, b], two.files, 3);
  assert.deepEqual([all.peaks.length, all.peaks[1999], all.peaks[2000], all.mute[0].why], [3000, 9, 0, 'none']);
  const back = wave.split(all, two.files[1]);
  assert.deepEqual([back.peaks.length, back.mute], [1000, [{ start: 0, end: 1, why: 'none' }]]);
});

test('new files at a cut point also after reordering', () => {
  const { e, ids } = cuts(20, 40);
  let w = work(C.setSplit(e, ids[0], true, 'บทที่ 2'));
  assert.deepEqual(M.planOf(w, tl).parts.map((p) => [p.label, p.duration]), [['เริ่มต้น', 20], ['บทที่ 2', 80]]);
  w = { ...w, arrange: M.moveClipBefore(w, ids[1], C.START, D) };
  assert.deepEqual(M.planOf(w, tl).parts.map((p) => [p.label, p.duration]), [['เริ่มต้น', 80], ['บทที่ 2', 20]]);
});

test('files are clips of their own; nothing touched yet', () => {
  const two = new Timeline([{ id: 'a', name: 'a.mp4', duration: 60 }, { id: 'b', name: 'b.mp4', duration: 40 }]);
  const e = M.markFiles(C.emptyEdit(), two);
  assert.deepEqual(shape(work(e)), [[0, 60], [60, 100]]);
  assert.equal(M.isUntouched(work(e)), true);
  assert.equal(M.markFiles(e, two), e);
  assert.equal(M.isUntouched(work(M.removePiece(e, C.START))), false);
  // bringing a whole file back does not glue it to the other one
  assert.deepEqual(shape(work(M.restorePieces(M.removePiece(e, C.START), [C.START], D))), [[0, 60], [60, 100]]);
});

test('work from 0.8: suggestions leave the edit, the joined list becomes the timeline', () => {
  let e = C.applySuggestions(C.emptyEdit(), [{ start: 10, end: 20, confidence: 'high' }], D);
  let r = C.addMark(e, 50, D); e = r.edit;
  const up = M.upgradeWork(work(e, { arrange: { ...emptyArrange(), v: 1 } }), tl);
  assert.deepEqual(shape(up), [[0, 50], [50, 100]]);
  assert.equal(up.arrange.v, 2);
  const { e: e2, ids } = cuts(20, 40);
  let a = { ...emptyArrange(), mode: 'clips', output: 'joined', v: 1 };
  a = moveInList(a, C.piecesOf(e2, D), ids[1], 0);
  a = setClipOn(a, ids[0], false);
  const j = M.upgradeWork(work(e2, { arrange: a }), tl);
  assert.deepEqual(shape(j), [[40, 100], [0, 20]]);
  assert.deepEqual([j.arrange.mode, j.arrange.off], ['cut', {}]);
  assert.equal(M.upgradeWork(j, tl).edit, j.edit); // only once
});

test('pauses from the waveform', () => {
  const rate = 100;
  const peaks = new Uint8Array(1000);
  peaks.fill(120, 100, 300); // 1–3 s
  peaks.fill(120, 340, 500); // short breath 0.4 s before it
  peaks.fill(120, 700, 900);
  peaks.fill(120, 600, 602); // a click in the pause
  const r = pausesOf({ rate, peaks }, { min: 0.8, pad: 0.1 }).map((p) => [+p.start.toFixed(2), +p.end.toFixed(2)]);
  assert.deepEqual(r, [[0, 0.9], [5.1, 6.9], [9.1, 10]]);
  assert.equal(pausesOf({ rate, peaks }, { min: 0.3, pad: 0.1 }).length, 4);
  assert.deepEqual(pausesOf(null), []);
});

test('a voice that dips to nothing between its vibrations is not a pause', () => {
  const rate = 1000;
  const peaks = new Uint8Array(6000);
  // 100 vibrations a second from 1 to 3 s and from 4 to 6 s: loud for 4 ms, nothing for 6 ms
  for (let i = 0; i < 6000; i++) if (((i >= 1000 && i < 3000) || i >= 4000) && i % 10 < 4) peaks[i] = 200;
  peaks[3500] = 200; // a click
  const r = pausesOf({ rate, peaks }, { min: 0.3, pad: 0 }).map((p) => [+p.start.toFixed(2), +p.end.toFixed(2)]);
  assert.deepEqual(r, [[0, 1], [2.99, 4]]);
});

test('files without sound are not pauses', () => {
  const rate = 1000;
  const peaks = new Uint8Array(30000).fill(200, 0, 9000); // file 1: sound, then 1 s of quiet; file 2 (10–20 s): no sound track
  peaks.fill(200, 20000, 30000);
  const layer = { rate, peaks, mute: [{ start: 10, end: 20, why: 'none' }] };
  assert.deepEqual(pausesOf(layer, { min: 0.5, pad: 0 }), [{ start: 9, end: 10 }]);
  assert.deepEqual(pausesOf({ rate, peaks: new Uint8Array(5000), mute: [{ start: 0, end: 5, why: 'none' }] }), []);
});

test('waveform layer: names files without sound; levels work as a stand-in for silencedetect', async () => {
  const { default: wave } = await import('../js/plugins/layers/waveform.js');
  const { default: silence } = await import('../js/plugins/detectors/silence.js');
  const file = (start, duration) => ({ start, duration });
  const r = wave.combine([{ data: new Float32Array(2000).fill(0.2), file: file(0, 2) }, { data: null, file: file(2, 3) }, { data: new Float32Array(1000), file: file(5, 1) }], 6);
  assert.deepEqual(r.mute, [{ start: 2, end: 5, why: 'none' }, { start: 5, end: 6, why: 'silent' }]);
  const levels = new Float32Array(60000).fill(0.1);
  levels.fill(0.001, 10000, 40000);
  assert.deepEqual(silence.fromLevels(levels, 1000, { noiseDb: -35, minSilence: 15 }), [{ start: 10, end: 40 }]);
});
