// modify・delete・束の全か無か（U7）・ID（U8）・改訂・取り消し／やり直しの試験。
// 期待値は実装前に手で定義した（SMF のバイト列はこのファイル内で手組みする。核の書き出し関数で期待値を作らない）。
// 公開入口 src/index.ts だけを使う。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  importSource, createManagedTrack, applyOperations, exportSong, serializeBundle, loadBundle, MAX_END_TICK,
  createEditSession, sessionApply, sessionUndo, sessionRedo, sessionCreateTrack, sessionMarkPersisted, sessionProject, sessionHistory,
} from '../src/index.ts';
import type { Project, EditSession } from '../src/index.ts';

// ---- 手組みの SMF（core.test.ts と同じ材料）
const u = (...a: number[]) => Uint8Array.from(a);
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const be32 = (n: number) => u((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const chunk = (id: string, data: Uint8Array) => cat(u(...[...id].map((c) => c.charCodeAt(0))), be32(data.length), data);
const mthd = (fmt: number, n: number, div: number) => chunk('MThd', u(0, fmt, n >> 8, n & 255, div >> 8, div & 255));
const conductor = chunk('MTrk', u(0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, 0, 0xff, 0x2f, 0));
const ch1 = chunk('MTrk', u(0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0x40, 0, 0xff, 0x2f, 0));
const SMF = cat(mthd(1, 2, 480), conductor, ch1);
const NOW = '2026-12-03T22:40:00+09:00';
const NAME = [...'Melody'].map((c) => c.charCodeAt(0));

type Row = [string, number, number, number, number];
const rows = (p: Project, ti = 0): Row[] => p.managed[ti].notes.map((n) => [n.id, n.tick, n.dur, n.pitch, n.vel]);
const add = (opId: string, trackId: string, tick: number, dur: number, pitch: number, vel = 100) =>
  ({ opId, op: 'add', trackId, note: { tick, dur, pitch, vel } });
const mod = (opId: string, target: string, set: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ opId, op: 'modify', target, set, ...extra });
const del = (opId: string, target: string, extra: Record<string, unknown> = {}) => ({ opId, op: 'delete', target, ...extra });
const codes = (r: { results: readonly { issues?: readonly { code: string }[] }[] }) => r.results.map((x) => (x.issues ?? []).map((i) => i.code));

/** 改訂 2：t1 に n1(0,480,60) n2(480,480,62) n3(960,480,64)。 */
function base(): Project {
  const imp = importSource(SMF, { projectId: 'pj', title: 't', now: NOW, sourceName: 'acc.mid' });
  assert.ok(imp.project);
  const tr = createManagedTrack(imp.project, { name: 'Melody' }, 0);
  assert.ok(tr.ok);
  const a = applyOperations(tr.project, [add('a', 't1', 0, 480, 60), add('b', 't1', 480, 480, 62), add('c', 't1', 960, 480, 64)], 1);
  assert.ok(a.ok);
  assert.equal(a.project.revision, 2);
  assert.deepEqual(rows(a.project), [['n1', 0, 480, 60, 100], ['n2', 480, 480, 62, 100], ['n3', 960, 480, 64, 100]]);
  return a.project;
}

/** 手組みの管理トラック（正規形）：ノート [tick,dur,pitch,vel] から期待バイト列を作る。ch3 固定・プログラムなし。 */
function expectTrack(notes: [number, number, number, number][]): Uint8Array {
  const vlq = (n: number) => { const o = [n & 0x7f]; n >>>= 7; while (n > 0) { o.unshift(0x80 | (n & 0x7f)); n >>>= 7; } return o; };
  const ev: [number, number, number, number[]][] = [];
  for (const [t, d, k, v] of notes) { ev.push([t, 1, k, [0x92, k, v]]); ev.push([t + d, 0, k, [0x82, k, 0x40]]); }
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const data: number[] = [0, 0xff, 3, NAME.length, ...NAME];
  let last = 0;
  for (const [t, , , b] of ev) { data.push(...vlq(t - last), ...b); last = t; }
  data.push(0, 0xff, 0x2f, 0);
  return chunk('MTrk', u(...data));
}

function assertExportAndReload(p: Project, notes: [number, number, number, number][], ids: string[]) {
  const ex = exportSong(p);
  assert.ok(ex.ok && ex.bytes, JSON.stringify(ex.issues));
  assert.deepEqual(Array.from(ex.bytes.slice(0, SMF.length)).filter((_, i) => i !== 11), Array.from(SMF).filter((_, i) => i !== 11));
  assert.equal(ex.bytes[11], 3);
  assert.deepEqual(Array.from(ex.bytes.slice(SMF.length)), Array.from(expectTrack(notes)));
  const b = serializeBundle(p);
  assert.ok(b.ok && b.files);
  const back = loadBundle(b.files);
  assert.equal(back.status, 'restored');
  const bp = back.project as Project;
  assert.deepEqual(bp.managed[0].notes.map((n) => [n.id, n.tick, n.dur, n.pitch, n.vel]), ids.map((id, i) => [id, ...notes[i]]));
  assert.equal(bp.ids.nextNoteSeq, p.ids.nextNoteSeq);
}

/** 失敗した結果が状態を何も変えていないこと。 */
function assertUnchanged(r: { ok: boolean; resultRevision: number; project: Project }, p: Project) {
  assert.equal(r.ok, false);
  assert.equal(r.project, p);
  assert.equal(r.resultRevision, p.revision);
}

// ================================================================ modify

test('modify：音高のみ・tick のみ・dur のみ・同時変更。ID は保たれ、書き出しと再読込が期待値に一致', () => {
  const p = base();
  const a = applyOperations(p, [mod('m', 'n2', { pitch: 65 })], 2);
  assert.ok(a.ok, JSON.stringify(a.results));
  assert.equal(a.resultRevision, 3);
  assert.deepEqual(rows(a.project), [['n1', 0, 480, 60, 100], ['n2', 480, 480, 65, 100], ['n3', 960, 480, 64, 100]]);
  assert.equal(a.project.ids.nextNoteSeq, 4);
  assertExportAndReload(a.project, [[0, 480, 60, 100], [480, 480, 65, 100], [960, 480, 64, 100]], ['n1', 'n2', 'n3']);

  const b = applyOperations(p, [mod('m', 'n2', { tick: 1440 })], 2);
  assert.ok(b.ok);
  assert.deepEqual(rows(b.project), [['n1', 0, 480, 60, 100], ['n3', 960, 480, 64, 100], ['n2', 1440, 480, 62, 100]]);
  assertExportAndReload(b.project, [[0, 480, 60, 100], [960, 480, 64, 100], [1440, 480, 62, 100]], ['n1', 'n3', 'n2']);

  const c = applyOperations(p, [mod('m', 'n1', { dur: 240 })], 2);
  assert.ok(c.ok);
  assert.deepEqual(rows(c.project)[0], ['n1', 0, 240, 60, 100]);
  assertExportAndReload(c.project, [[0, 240, 60, 100], [480, 480, 62, 100], [960, 480, 64, 100]], ['n1', 'n2', 'n3']);

  const d = applyOperations(p, [mod('m', 'n3', { tick: 120, dur: 120, pitch: 72 }, { trackId: 't1', expect: { tick: 960, pitch: 64 } })], 2);
  assert.ok(d.ok, JSON.stringify(d.results));
  assert.deepEqual(rows(d.project), [['n1', 0, 480, 60, 100], ['n3', 120, 120, 72, 100], ['n2', 480, 480, 62, 100]]);
  assert.equal(d.project.ids.nextNoteSeq, 4);
  assertExportAndReload(d.project, [[0, 480, 60, 100], [120, 120, 72, 100], [480, 480, 62, 100]], ['n1', 'n3', 'n2']);
  // 隣接（終わり＝始まり）は可
  assert.ok(applyOperations(p, [mod('m', 'n2', { pitch: 60 })], 2).ok);
});

test('modify：範囲外・非整数・長さ不正・存在しない ID・原本・形の不正・expect 不一致・重なりは拒否し、何も変えない', () => {
  const p = base();
  const cases: [Record<string, unknown>, string][] = [
    [mod('m', 'n2', { pitch: 128 }), 'E-PITCH'], [mod('m', 'n2', { pitch: -1 }), 'E-PITCH'], [mod('m', 'n2', { pitch: 60.5 }), 'E-PITCH'],
    [mod('m', 'n2', { tick: -1 }), 'E-TICK'], [mod('m', 'n2', { tick: 1.5 }), 'E-TICK'], [mod('m', 'n2', { tick: '480' }), 'E-TICK'],
    [mod('m', 'n2', { dur: 0 }), 'E-DUR'], [mod('m', 'n2', { dur: 2.5 }), 'E-DUR'], [mod('m', 'n2', { dur: Number.NaN }), 'E-DUR'],
    [mod('m', 'n2', { tick: MAX_END_TICK }), 'E-TICK-RANGE'],
    [mod('m', 'n99', { pitch: 70 }), 'E-TARGET-NOT-FOUND'], [mod('m', 'n2', { pitch: 70 }, { trackId: 't9' }), 'E-TARGET-NOT-FOUND'],
    [mod('m', 'source:1', { pitch: 70 }), 'E-PROTECTED'], [mod('m', 'n2', { pitch: 70 }, { trackId: 'source:1' }), 'E-PROTECTED'],
    [mod('m', 'n2', {}), 'E-OP-SHAPE'], [mod('m', 'n2', { foo: 1 }), 'E-OP-SHAPE'], [{ opId: 'm', op: 'modify', target: 'n2' }, 'E-OP-SHAPE'],
    [{ opId: 'm', op: 'modify', set: { pitch: 70 } }, 'E-OP-SHAPE'], [mod('m', 'n2', { pitch: 70 }, { expect: 5 }), 'E-OP-SHAPE'],
    [mod('m', 'n2', { vel: 0 }), 'E-VEL'], // vel の変更は可能になった。旧期待値 E-NOT-IMPLEMENTED を値域外の拒否に置き換え
    [mod('m', 'n2', { vel: 128 }), 'E-VEL'],
    [mod('m', 'n2', { pitch: 70 }, { expect: { pitch: 61 } }), 'E-EXPECT-MISMATCH'],
    [mod('m', 'n1', { tick: 480, pitch: 62 }), 'E-OVERLAP'], [mod('m', 'n1', { dur: 481 }, {}), 'E-OK-NO-OVERLAP-DIFFERENT-PITCH'],
  ];
  for (const [op, code] of cases) {
    const r = applyOperations(p, [add('ok', 't1', 3000, 10, 50), op], 2);
    if (code === 'E-OK-NO-OVERLAP-DIFFERENT-PITCH') { assert.ok(r.ok, '音高が違えば時間が重なっても可'); continue; }
    assertUnchanged(r, p);
    assert.equal(r.results[0].status, 'skipped', JSON.stringify(op));
    assert.equal(r.results[1].status, 'rejected', JSON.stringify(op));
    assert.ok(codes(r)[1].includes(code), `${JSON.stringify(op)} → ${code}（実際 ${codes(r)[1]}）`);
    assert.equal(p.ids.nextNoteSeq, 4);
  }
});

// ================================================================ delete

test('delete：1件・複数件の削除、書き出しと再読込、削除した ID は新規ノートに割り当てない', () => {
  const p = base();
  const a = applyOperations(p, [del('d', 'n2')], 2);
  assert.ok(a.ok);
  assert.equal(a.resultRevision, 3);
  assert.deepEqual(rows(a.project), [['n1', 0, 480, 60, 100], ['n3', 960, 480, 64, 100]]);
  assert.equal(a.project.ids.nextNoteSeq, 4);
  assertExportAndReload(a.project, [[0, 480, 60, 100], [960, 480, 64, 100]], ['n1', 'n3']);
  const b = applyOperations(p, [del('d1', 'n1'), del('d3', 'n3', { trackId: 't1', expect: { tick: 960, dur: 480, pitch: 64, vel: 100 } })], 2);
  assert.ok(b.ok, JSON.stringify(b.results));
  assert.equal(b.resultRevision, 3);
  assert.deepEqual(rows(b.project), [['n2', 480, 480, 62, 100]]);
  // 削除後の新規ノートは n4（n2 を再利用しない）。同じ位置・音高に置いても別のノート
  const c = applyOperations(a.project, [add('x', 't1', 480, 480, 62)], 3);
  assert.deepEqual(rows(c.project), [['n1', 0, 480, 60, 100], ['n4', 480, 480, 62, 100], ['n3', 960, 480, 64, 100]]);
  // 全部消しても採番位置は戻らない
  const e = applyOperations(c.project, [del('a', 'n1'), del('b', 'n4'), del('c', 'n3')], 4);
  assert.ok(e.ok);
  assert.deepEqual(rows(e.project), []);
  assert.equal(applyOperations(e.project, [add('y', 't1', 0, 1, 1)], 5).project.managed[0].notes[0].id, 'n5');
  assertExportAndReload(e.project, [], []);
});

test('delete：存在しない ID・他トラックの ID・原本・同じノートの二重削除・expect 不一致は拒否し、何も変えない', () => {
  const p0 = base();
  const t2 = createManagedTrack(p0, { name: 'Two', channel: 4 }, 2);
  const p = applyOperations(t2.project, [add('x', 't2', 0, 480, 70)], 3).project;   // t2 に n4
  assert.equal(p.managed[1].notes[0].id, 'n4');
  const cases: [Record<string, unknown>[], number, string][] = [
    [[del('d', 'n99')], 0, 'E-TARGET-NOT-FOUND'],
    [[del('d', 'n4', { trackId: 't1' })], 0, 'E-TARGET-NOT-FOUND'],
    [[del('d', 'n1', { trackId: 't7' })], 0, 'E-TARGET-NOT-FOUND'],
    [[del('d', 'source:1')], 0, 'E-PROTECTED'],
    [[del('d', 'n1', { trackId: 'source:0' })], 0, 'E-PROTECTED'],
    [[del('d1', 'n1'), del('d2', 'n1')], 1, 'E-TARGET-NOT-FOUND'],
    [[del('d', 'n1', { expect: { pitch: 61 } })], 0, 'E-EXPECT-MISMATCH'],
    [[{ opId: 'd', op: 'delete' }], 0, 'E-OP-SHAPE'],
    [[del('d', 'n1', { expect: { color: 1 } })], 0, 'E-OP-SHAPE'],
  ];
  for (const [ops, idx, code] of cases) {
    const r = applyOperations(p, ops, p.revision);
    assertUnchanged(r, p);
    assert.ok(codes(r)[idx].includes(code), `${JSON.stringify(ops)} → ${code}（実際 ${JSON.stringify(codes(r))}）`);
    for (const [i, x] of r.results.entries()) if (i !== idx) assert.equal(x.status, 'skipped');
  }
  // 他トラックのノートは trackId を省けば ID だけで指せる（ID はプロジェクト全体で一意）
  const ok = applyOperations(p, [del('d', 'n4')], p.revision);
  assert.ok(ok.ok);
  assert.deepEqual(ok.project.managed[1].notes, []);
  assert.equal(ok.project.managed[0].notes.length, 3);
});

// ================================================================ U7・U8・改訂

test('U7：正常な混在束は全件反映・改訂は1だけ進む。不正を含む束は全件不適用で、ノート・改訂・ID 採番位置が変わらない', () => {
  const p = base();
  const ok = applyOperations(p, [add('a', 't1', 1440, 480, 67), mod('m', 'n1', { pitch: 59 }), del('d', 'n3'), mod('m2', 'n4', { dur: 240 })], 2);
  assert.ok(ok.ok, JSON.stringify(ok.results));
  assert.deepEqual(ok.results.map((x) => x.status), ['applied', 'applied', 'applied', 'applied']);
  assert.equal(ok.resultRevision, 3);
  assert.deepEqual(rows(ok.project), [['n1', 0, 480, 59, 100], ['n2', 480, 480, 62, 100], ['n4', 1440, 240, 67, 100]]);
  assert.equal(ok.project.ids.nextNoteSeq, 5);
  // 束の中は先頭から順に検査：先に消した位置へ置ける／後の操作が先の結果を前提にできる
  const seqOk = applyOperations(p, [del('d', 'n2'), add('a', 't1', 480, 480, 62), mod('m', 'n3', { tick: 480, pitch: 63 })], 2);
  assert.ok(seqOk.ok, JSON.stringify(seqOk.results));
  assert.deepEqual(rows(seqOk.project), [['n1', 0, 480, 60, 100], ['n4', 480, 480, 62, 100], ['n3', 480, 480, 63, 100]]);
  // 不正を含む束
  const bad = applyOperations(p, [add('a', 't1', 1440, 480, 67), mod('m', 'n1', { pitch: 59 }), del('d', 'n3'), del('x', 'n99')], 2);
  assertUnchanged(bad, p);
  assert.deepEqual(bad.results.map((x) => x.status), ['skipped', 'skipped', 'skipped', 'rejected']);
  assert.deepEqual(codes(bad), [['I-BATCH-NOT-APPLIED'], ['I-BATCH-NOT-APPLIED'], ['I-BATCH-NOT-APPLIED'], ['E-TARGET-NOT-FOUND']]);
  // 失敗の後の新規 ID は、失敗した束が無かったときと同じ（n4）。採番位置は消費されない
  assert.equal(applyOperations(p, [add('a', 't1', 1440, 480, 67)], 2).project.managed[0].notes.at(-1)?.id, 'n4');
  // 基準改訂の不一致は全件拒否
  const stale = applyOperations(p, [mod('m', 'n1', { pitch: 59 })], 1);
  assertUnchanged(stale, p);
  assert.equal(codes(stale)[0][0], 'E-BASE-REVISION');
});

test('U8：複数の管理トラックでも ID はプロジェクト全体の連番で、トラックをまたいで衝突しない', () => {
  const p = base();
  const t2 = createManagedTrack(p, { name: 'Two', channel: 4 }, 2);
  const a = applyOperations(t2.project, [add('a', 't2', 0, 10, 50), add('b', 't1', 3000, 10, 50), add('c', 't2', 20, 10, 50)], 3);
  assert.ok(a.ok);
  assert.deepEqual(a.project.managed[0].notes.map((n) => n.id), ['n1', 'n2', 'n3', 'n5']);
  assert.deepEqual(a.project.managed[1].notes.map((n) => n.id), ['n4', 'n6']);
  assert.equal(a.project.ids.nextNoteSeq, 7);
  // t2 のノートを t1 へ動かす操作は無い（modify は位置・音高・長さだけ）
  const mv = applyOperations(a.project, [mod('m', 'n4', { pitch: 51 }, { trackId: 't1' })], 4);
  assert.equal(codes(mv)[0][0], 'E-TARGET-NOT-FOUND');
});

// ================================================================ 取り消し・やり直し

function sess(): { s: EditSession; p: Project } {
  const p = base();
  return { s: createEditSession(p), p };
}
function apply(s: EditSession, ops: unknown[]) {
  const r = sessionApply(s, ops, sessionProject(s).revision);
  assert.ok(r.ok, JSON.stringify(r.results));
  return r.session;
}
function undo(s: EditSession) { const r = sessionUndo(s, sessionProject(s).revision); assert.ok(r.ok, JSON.stringify(r.results)); return r.session; }
function redo(s: EditSession) { const r = sessionRedo(s, sessionProject(s).revision); assert.ok(r.ok, JSON.stringify(r.results)); return r.session; }
const songOf = (s: EditSession) => Array.from(exportSong(sessionProject(s)).bytes as Uint8Array);

test('取り消し／やり直し：add → undo → redo（同じ ID・改訂は進むだけ・採番位置は動かない）', () => {
  const { s: s0 } = sess();
  const song0 = songOf(s0);
  const s1 = apply(s0, [add('a', 't1', 1440, 480, 67, 90)]);
  assert.deepEqual(rows(sessionProject(s1)).at(-1), ['n4', 1440, 480, 67, 90]);
  const song1 = songOf(s1);
  const s2 = undo(s1);
  assert.equal(sessionProject(s2).revision, 4);
  assert.deepEqual(rows(sessionProject(s2)), rows(sessionProject(s0)));
  assert.equal(sessionProject(s2).ids.nextNoteSeq, 5);
  assert.deepEqual(songOf(s2), song0);
  const s3 = redo(s2);
  assert.equal(sessionProject(s3).revision, 5);
  assert.deepEqual(rows(sessionProject(s3)).at(-1), ['n4', 1440, 480, 67, 90]);
  assert.equal(sessionProject(s3).ids.nextNoteSeq, 5);
  assert.deepEqual(songOf(s3), song1);
  // 再読込しても同じ ID
  assertExportAndReload(sessionProject(s3), [[0, 480, 60, 100], [480, 480, 62, 100], [960, 480, 64, 100], [1440, 480, 67, 90]], ['n1', 'n2', 'n3', 'n4']);
});

test('取り消し／やり直し：modify → undo → redo', () => {
  const { s: s0 } = sess();
  const s1 = apply(s0, [mod('m', 'n2', { tick: 1440, dur: 240, pitch: 70 })]);
  assert.deepEqual(rows(sessionProject(s1)).at(-1), ['n2', 1440, 240, 70, 100]);
  const s2 = undo(s1);
  assert.deepEqual(rows(sessionProject(s2)), rows(sessionProject(s0)));
  assert.deepEqual(songOf(s2), songOf(s0));
  const s3 = redo(s2);
  assert.deepEqual(rows(sessionProject(s3)), rows(sessionProject(s1)));
  assert.deepEqual([sessionProject(s1).revision, sessionProject(s2).revision, sessionProject(s3).revision], [3, 4, 5]);
  assert.equal(sessionProject(s3).ids.nextNoteSeq, 4);
});

test('取り消し／やり直し：delete → undo（同じ ID・同じ値で戻る）→ redo', () => {
  const { s: s0 } = sess();
  const s1 = apply(s0, [del('d', 'n2')]);
  assert.deepEqual(rows(sessionProject(s1)).map((r) => r[0]), ['n1', 'n3']);
  const s2 = undo(s1);
  assert.deepEqual(rows(sessionProject(s2)), [['n1', 0, 480, 60, 100], ['n2', 480, 480, 62, 100], ['n3', 960, 480, 64, 100]]);
  assert.equal(sessionProject(s2).ids.nextNoteSeq, 4);
  assert.deepEqual(songOf(s2), songOf(s0));
  const s3 = redo(s2);
  assert.deepEqual(rows(sessionProject(s3)), rows(sessionProject(s1)));
  // その後の新規ノートは n4（n2 は欠番のまま再利用しない）
  const s4 = apply(s3, [add('a', 't1', 480, 480, 62)]);
  assert.deepEqual(rows(sessionProject(s4)).map((r) => r[0]), ['n1', 'n4', 'n3']);
});

test('取り消し／やり直し：複数操作の束は1単位。連続 undo・連続 redo、改訂は毎回1進む', () => {
  const { s: s0 } = sess();
  const s1 = apply(s0, [add('a', 't1', 1440, 480, 67), mod('m', 'n1', { pitch: 59 }), del('d', 'n3'), mod('m2', 'n4', { dur: 240 })]);
  const s2 = apply(s1, [mod('m', 'n2', { tick: 960 })]);
  const s3 = apply(s2, [add('b', 't1', 0, 120, 72), add('c', 't1', 120, 120, 74)]);
  const states = [s0, s1, s2, s3].map((s) => rows(sessionProject(s)));
  const songs = [s0, s1, s2, s3].map(songOf);
  assert.deepEqual(states[3], [['n1', 0, 480, 59, 100], ['n5', 0, 120, 72, 100], ['n6', 120, 120, 74, 100], ['n2', 960, 480, 62, 100], ['n4', 1440, 240, 67, 100]]);
  assert.deepEqual(sessionHistory(s3), { revision: 5, canUndo: true, canRedo: false, undoDepth: 3, redoDepth: 0 });
  let s = s3;
  for (const k of [2, 1, 0]) { s = undo(s); assert.deepEqual(rows(sessionProject(s)), states[k]); assert.deepEqual(songOf(s), songs[k]); }
  assert.deepEqual(sessionHistory(s), { revision: 8, canUndo: false, canRedo: true, undoDepth: 0, redoDepth: 3 });
  assert.equal(sessionProject(s).ids.nextNoteSeq, 7);
  for (const k of [1, 2, 3]) { s = redo(s); assert.deepEqual(rows(sessionProject(s)), states[k]); assert.deepEqual(songOf(s), songs[k]); }
  assert.deepEqual(sessionHistory(s), { revision: 11, canUndo: true, canRedo: false, undoDepth: 3, redoDepth: 0 });
  assert.equal(sessionProject(s).ids.nextNoteSeq, 7);
  // 取り消しの結果は1回の確定（全操作が applied、改訂は1つ）
  const r = sessionUndo(s, 11);
  assert.ok(r.ok);
  assert.equal(r.resultRevision, 12);
  assert.deepEqual(r.results.map((x) => x.status), ['applied', 'applied']);
});

test('取り消し後の新しい編集は redo の分岐を破棄し、分岐で発行した ID を再利用しない', () => {
  const { s: s0 } = sess();
  const s1 = apply(s0, [add('a', 't1', 1440, 480, 67)]);      // n4
  const s2 = undo(s1);                                         // n4 が消える（欠番）
  assert.equal(sessionHistory(s2).canRedo, true);
  const s3 = apply(s2, [add('b', 't1', 1440, 480, 67)]);      // 同じ値でも別のノート n5
  assert.deepEqual(rows(sessionProject(s3)).at(-1), ['n5', 1440, 480, 67, 100]);
  assert.deepEqual(sessionHistory(s3), { revision: 5, canUndo: true, canRedo: false, undoDepth: 1, redoDepth: 0 });
  const rr = sessionRedo(s3, 5);
  assertUnchanged(rr, sessionProject(s3));
  assert.equal(rr.session, s3);
  assert.equal(codes(rr)[0][0], 'E-HISTORY-EMPTY');
  // n4 はこの後どの経路でも現れない
  let s = undo(s3);
  s = apply(s, [add('c', 't1', 2000, 10, 40)]);
  s = undo(s); s = redo(s);
  const all = sessionProject(s).managed.flatMap((t) => t.notes.map((n) => n.id));
  assert.ok(!all.includes('n4'));
  assert.deepEqual(all, ['n1', 'n2', 'n3', 'n6']);
  assert.equal(sessionProject(s).ids.nextNoteSeq, 7);
  // 改訂は一度も戻っていない
  assert.equal(sessionProject(s).revision, 9);
});

test('空の undo／redo、基準改訂の不一致、失敗した束は履歴・状態を変えない', () => {
  const { s: s0, p } = sess();
  for (const r of [sessionUndo(s0, 2), sessionRedo(s0, 2)]) {
    assertUnchanged(r, p);
    assert.equal(r.session, s0);
    assert.equal(codes(r)[0][0], 'E-HISTORY-EMPTY');
  }
  const s1 = apply(s0, [add('a', 't1', 1440, 480, 67)]);
  const stale = sessionUndo(s1, 2);
  assertUnchanged(stale, sessionProject(s1));
  assert.equal(stale.session, s1);
  assert.equal(codes(stale)[0][0], 'E-BASE-REVISION');
  const failed = sessionApply(s1, [mod('m', 'n1', { pitch: 59 }), del('d', 'n99')], 3);
  assertUnchanged(failed, sessionProject(s1));
  assert.equal(failed.session, s1);
  assert.deepEqual(sessionHistory(s1), { revision: 3, canUndo: true, canRedo: false, undoDepth: 1, redoDepth: 0 });
  const s2 = undo(s1);
  const failed2 = sessionApply(s2, [del('d', 'n99')], 4);
  assert.equal(failed2.session, s2);
  assert.equal(sessionHistory(s2).canRedo, true, '失敗した編集は redo の分岐を破棄しない');
  // 空の束は確定しない（履歴に積まない、redo も破棄しない）
  const empty = sessionApply(s2, [], 4);
  assert.equal(empty.ok, true);
  assert.equal(empty.session, s2);
});

test('取り消し／やり直しの途中で不正が生じたら全体を適用しない（故意の注入）', () => {
  const { s: s0 } = sess();
  const s1 = apply(s0, [add('a', 't1', 1440, 480, 67), mod('m', 'n1', { pitch: 59 }), del('d', 'n3')]);
  const p1 = sessionProject(s1);
  // 逆操作列の2件目を不正な値に差し替える → 1件目・3件目も適用されない
  const bad = sessionUndo(s1, 3, { mutateHistoryOps: (ops) => ops.map((o, i) => (i === 1 ? { ...o, set: { pitch: 999 } } : o)) });
  assertUnchanged(bad, p1);
  assert.equal(bad.session, s1);
  assert.deepEqual(bad.results.map((x) => x.status), ['skipped', 'rejected', 'skipped']);
  assert.deepEqual(sessionHistory(s1), { revision: 3, canUndo: true, canRedo: false, undoDepth: 1, redoDepth: 0 });
  // 復元対象の ID を未発行の ID に差し替える → 確定前の検査で拒否
  const forged = sessionUndo(s1, 3, { mutateHistoryOps: (ops) => ops.map((o) => (o.op === 'restore' ? { ...o, note: { ...(o.note as object), id: 'n50' } } : o)) });
  assertUnchanged(forged, p1);
  assert.ok(codes(forged).flat().includes('E-COMMIT-CHECK'));
  // 既に存在する ID への復元も拒否（同じ ID の二重化を作らない）
  const dup = sessionUndo(s1, 3, { mutateHistoryOps: (ops) => ops.map((o) => (o.op === 'restore' ? { ...o, note: { ...(o.note as object), id: 'n2' } } : o)) });
  assertUnchanged(dup, p1);
  // 注入の無い通常の取り消しはその後も成立する
  const s2 = undo(s1);
  assert.deepEqual(rows(sessionProject(s2)), rows(sessionProject(s0)));
  const badRedo = sessionRedo(s2, 4, { mutateHistoryOps: (ops) => [...ops, { opId: 'x', op: 'delete', target: 'n99' }] });
  assertUnchanged(badRedo, sessionProject(s2));
  assert.equal(sessionHistory(s2).canRedo, true);
});

test('セッション：核が作ったもの以外は受け付けない。永続化済み改訂は履歴操作で変わらない。トラック作成は1つの履歴単位（旧：履歴の境界）', () => {
  const { s: s0 } = sess();
  assert.throws(() => sessionUndo({ kind: 'edit-session' } as EditSession, 2));
  assert.throws(() => createEditSession({ ...sessionProject(s0) } as Project));
  const s1 = sessionMarkPersisted(s0, 2);
  assert.equal(sessionProject(s1).persistedRevision, 2);
  const s2 = apply(s1, [del('d', 'n1')]);
  const s3 = undo(s2);
  assert.equal(sessionProject(s3).persistedRevision, 2);
  assert.equal(sessionProject(s3).revision, 4);
  const tr = sessionCreateTrack(s3, { name: 'Two', channel: 4 }, 4);
  assert.ok(tr.ok);
  assert.equal(tr.createdTrackId, 't2');
  // J-a・K-6：作成前の履歴（d の確定）は消えず、作成が1単位として積まれる。やり直し（取り消した d）は分岐で破棄。旧期待値 undoDepth 0 を更新
  assert.deepEqual(sessionHistory(tr.session), { revision: 5, canUndo: true, canRedo: false, undoDepth: 1, redoDepth: 0 });
  const trBad = sessionCreateTrack(tr.session, { name: 'Two', channel: 4 }, 5);   // ch4 は t2 と共用 → 明示選択が無いので拒否
  assert.equal(trBad.ok, false);
  assert.equal(trBad.session, tr.session);
  // スナップショットとセッションは凍結されている
  assert.ok(Object.isFrozen(s3) && Object.isFrozen(sessionProject(s3)));
});
