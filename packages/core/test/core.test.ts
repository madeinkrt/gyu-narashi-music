// 核の補助試験（契約の試験）。SMF のバイト列はこのファイル内で手組みする（核の書き出し関数で作らない）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sha256Hex, readSmf, importSource, createManagedTrack, applyOperations, exportSong, serializeBundle, loadBundle,
  sourceBytes, FILE_JSON, FILE_SONG, FILE_SOURCE, MAX_END_TICK,
} from '../src/index.ts';
import type { Project, BundleFiles } from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));

// ---- 手組みの SMF
const u = (...a: number[]) => Uint8Array.from(a);
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const be32 = (n: number) => u((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const chunk = (id: string, data: Uint8Array) => cat(u(...[...id].map((c) => c.charCodeAt(0))), be32(data.length), data);
const mthd = (fmt: number, n: number, div: number) => chunk('MThd', u(0, fmt, n >> 8, n & 255, div >> 8, div & 255));
const conductor = chunk('MTrk', u(0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, 0x83, 0x60, 0xff, 0x51, 3, 0x0f, 0x42, 0x40, 0, 0xff, 0x2f, 0));
const ch1 = chunk('MTrk', u(0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0x40, 0, 0xff, 0x2f, 0));
const ch3 = chunk('MTrk', u(0, 0x92, 64, 100, 0x83, 0x60, 0x82, 64, 0x40, 0, 0xff, 0x2f, 0));
const SMF = cat(mthd(1, 2, 480), conductor, ch1);
const SMF_CH3 = cat(mthd(1, 3, 480), conductor, ch1, ch3);
const NOW = '2026-12-03T18:00:00+09:00';

function imp(b: Uint8Array = SMF): Project {
  const r = importSource(b, { projectId: 'pj1', title: 't', now: NOW, sourceName: 'acc.mid' });
  assert.ok(r.ok && r.project);
  return r.project;
}
function withTrack(opts: Parameters<typeof createManagedTrack>[1] = { name: 'Melody' }, b: Uint8Array = SMF) {
  const p = imp(b);
  const r = createManagedTrack(p, opts, p.revision);
  return r;
}
const add = (opId: string, trackId: string, tick: number, dur: number, pitch: number, vel: number) =>
  ({ opId, op: 'add', trackId, note: { tick, dur, pitch, vel } });

test('sha256 の既知値', () => {
  assert.equal(sha256Hex(u()), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex(u(0x61, 0x62, 0x63)), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const big = new Uint8Array(1000000).fill(0x61);
  assert.equal(sha256Hex(big), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0');
});

test('テンポマップを取得する', () => {
  const r = readSmf(SMF);
  assert.equal(r.classification.inputClass, 'accept');
  assert.deepEqual(r.tempoMap.map((t) => [t.tick, t.usPerQuarter]), [[0, 500000], [480, 1000000]]);
});

test('管理トラック：既定 ch3、名前あり、プログラムなし、正規形のバイト列', () => {
  const r = withTrack();
  assert.ok(r.ok);
  const t = r.project.managed[0];
  assert.equal(t.channel, 3);
  assert.equal(t.program, null);
  const a = applyOperations(r.project, [
    add('a', 't1', 480, 480, 67, 90), add('b', 't1', 0, 480, 64, 100), add('c', 't1', 0, 480, 60, 100), add('d', 't1', 480, 240, 64, 80),
  ], r.project.revision);
  assert.ok(a.ok, JSON.stringify(a.results));
  const ex = exportSong(a.project);
  assert.ok(ex.ok && ex.bytes);
  const tail = ex.bytes.slice(SMF.length);
  // 手書きの期待バイト列：名前→ tick0: on60 on64 → tick480: off60 off64 → on64 on67 → tick720: off64 → tick960: off67 → EOT
  const data = u(0, 0xff, 3, 6, ...[...'Melody'].map((c) => c.charCodeAt(0)),
    0, 0x92, 60, 100, 0, 0x92, 64, 100,
    0x83, 0x60, 0x82, 60, 0x40, 0, 0x82, 64, 0x40, 0, 0x92, 64, 80, 0, 0x92, 67, 90,
    0x81, 0x70, 0x82, 64, 0x40, 0x81, 0x70, 0x82, 67, 0x40, 0, 0xff, 0x2f, 0);
  assert.deepEqual(Array.from(tail), Array.from(chunk('MTrk', data)));
  assert.equal(ex.bytes[11], 3);
});

test('管理トラック：プログラム明示・別チャンネル、決定的な出力', () => {
  const r = withTrack({ name: 'Lead', channel: 5, program: 40 });
  assert.ok(r.ok);
  const ops1 = [add('a', 't1', 0, 10, 70, 1), add('b', 't1', 10, 10, 70, 127), add('c', 't1', 5, 1, 0, 64), add('d', 't1', 5, 1, 127, 64)];
  const ops2 = [...ops1].reverse();
  const x = exportSong(applyOperations(r.project, ops1, 1).project);
  const y = exportSong(applyOperations(r.project, ops2, 1).project);
  assert.ok(x.ok && y.ok);
  assert.equal(x.sha256, y.sha256);
  const tail = Array.from((x.bytes as Uint8Array).slice(SMF.length + 8));
  assert.deepEqual(tail.slice(0, 7 + 4), [0, 0xff, 3, 4, 76, 101, 97, 100, 0, 0xc4, 40]);
});

test('チャンネル共用：明示選択なしは拒否、ありは適用＋警告。ch10 は警告', () => {
  const r1 = withTrack({ name: 'Melody' }, SMF_CH3);
  assert.equal(r1.ok, false);
  const codes1 = r1.results[0].issues?.map((i) => i.code);
  assert.deepEqual(codes1, ['W-CHANNEL-SHARED', 'E-CHANNEL-CONFIRM']);
  assert.equal(r1.resultRevision, 0);
  const r2 = withTrack({ name: 'Melody', acceptChannelShare: true }, SMF_CH3);
  assert.ok(r2.ok);
  assert.deepEqual(r2.results[0].issues?.map((i) => i.code), ['W-CHANNEL-SHARED']);
  const r3 = withTrack({ name: 'Melody', channel: 10 });
  assert.ok(r3.ok);
  assert.deepEqual(r3.results[0].issues?.map((i) => i.code), ['W-CHANNEL-10']);
});

test('値域の端は受理、範囲外・非整数・重なりは拒否（束は全か無か）', () => {
  const r = withTrack();
  const p = r.project;
  const ok = applyOperations(p, [add('a', 't1', 0, 1, 0, 1), add('b', 't1', 1, 1, 0, 127), add('c', 't1', 0, MAX_END_TICK, 127, 64)], p.revision);
  assert.ok(ok.ok, JSON.stringify(ok.results));
  const bad: [unknown, string][] = [
    [{ tick: -1, dur: 1, pitch: 60, vel: 64 }, 'E-TICK'], [{ tick: 1.5, dur: 1, pitch: 60, vel: 64 }, 'E-TICK'],
    [{ tick: 0, dur: 0, pitch: 60, vel: 64 }, 'E-DUR'], [{ tick: 0, dur: Number.NaN, pitch: 60, vel: 64 }, 'E-DUR'],
    [{ tick: 0, dur: 1, pitch: 128, vel: 64 }, 'E-PITCH'], [{ tick: 0, dur: 1, pitch: '60', vel: 64 }, 'E-PITCH'],
    [{ tick: 0, dur: 1, pitch: 60, vel: 0 }, 'E-VEL'], [{ tick: 0, dur: 1, pitch: 60, vel: 128 }, 'E-VEL'],
    [{ tick: 2 ** 53, dur: 1, pitch: 60, vel: 64 }, 'E-TICK'], [{ tick: MAX_END_TICK, dur: 1, pitch: 60, vel: 64 }, 'E-TICK-RANGE'],
  ];
  for (const [note, code] of bad) {
    const x = applyOperations(p, [add('ok', 't1', 0, 10, 50, 64), { opId: 'bad', op: 'add', trackId: 't1', note }], p.revision);
    assert.equal(x.ok, false);
    assert.equal(x.resultRevision, p.revision);
    assert.equal(x.results[0].status, 'skipped');
    assert.equal(x.results[1].status, 'rejected');
    assert.ok(x.results[1].issues?.some((i) => i.code === code), `${JSON.stringify(note)} → ${code}`);
  }
  const ov = applyOperations(p, [add('a', 't1', 0, 10, 60, 64), add('b', 't1', 9, 10, 60, 64)], p.revision);
  assert.equal(ov.results[1].issues?.[0].code, 'E-OVERLAP');
  const adj = applyOperations(p, [add('a', 't1', 0, 10, 60, 64), add('b', 't1', 10, 10, 60, 64), add('c', 't1', 0, 20, 61, 64)], p.revision);
  assert.ok(adj.ok);
  const ov2 = applyOperations(adj.project, [add('d', 't1', 15, 1, 60, 64)], adj.project.revision);
  assert.equal(ov2.results[0].issues?.[0].code, 'E-OVERLAP');
});

// 旧「未実装操作（delete・modify）は E-NOT-IMPLEMENTED」の期待を、実装後の拒否条件（存在しないノート・原本・未知の操作）に置き換えた。
// modify・delete・取り消し／やり直しの正常動作と拒否条件の網羅は test/edit.test.ts。
test('原本トラックへの操作・存在しないノートへの変更削除・未知の操作・基準改訂の不一致・保全のみへの追加は拒否', () => {
  const r = withTrack();
  const p = r.project;
  assert.equal(applyOperations(p, [add('a', 'source:1', 0, 1, 60, 64)], p.revision).results[0].issues?.[0].code, 'E-PROTECTED');
  assert.equal(applyOperations(p, [{ opId: 'd', op: 'delete', target: 'n1' }], p.revision).results[0].issues?.[0].code, 'E-TARGET-NOT-FOUND');
  assert.equal(applyOperations(p, [{ opId: 'm', op: 'modify', target: 'n1', set: { dur: 1 } }], p.revision).results[0].issues?.[0].code, 'E-TARGET-NOT-FOUND');
  assert.equal(applyOperations(p, [{ opId: 'x', op: 'restore', trackId: 't1', note: { id: 'n1', tick: 0, dur: 1, pitch: 60, vel: 64 } }], p.revision).results[0].issues?.[0].code, 'E-OP-UNKNOWN');
  const stale = applyOperations(p, [add('a', 't1', 0, 1, 60, 64)], p.revision - 1);
  assert.equal(stale.ok, false);
  assert.equal(stale.results[0].issues?.[0].code, 'E-BASE-REVISION');
  assert.equal(createManagedTrack(p, { name: 'X', channel: 4 }, 0).results[0].issues?.[0].code, 'E-BASE-REVISION');
  const po = imp(cat(SMF, u(0, 1)));
  assert.equal(po.source.classification.inputClass, 'preserve-only');
  const r2 = createManagedTrack(po, { name: 'Melody' }, 0);
  assert.equal(r2.results[0].issues?.[0].code, 'E-INPUT-PRESERVE-ONLY');
  const ex = exportSong(po);
  assert.ok(ex.ok);
  assert.deepEqual(Array.from(ex.bytes as Uint8Array), Array.from(cat(SMF, u(0, 1))));
  for (const [opts, code] of [[{ name: '' }, 'E-NAME'], [{ name: 'メロディ' }, 'E-NAME'], [{ name: 'M', channel: 0 }, 'E-CHANNEL'],
    [{ name: 'M', channel: 17 }, 'E-CHANNEL'], [{ name: 'M', program: 128 }, 'E-PROGRAM'], [{ name: 'M', program: 1.5 }, 'E-PROGRAM']] as const) {
    assert.equal(createManagedTrack(imp(), opts as never, 0).results[0].issues?.[0].code, code);
  }
});

test('拒否入力はプロジェクトを作らない', () => {
  const r = importSource(cat(mthd(0, 1, 480), ch1), { projectId: 'p', title: 't', now: NOW, sourceName: 'a' });
  assert.equal(r.ok, false);
  assert.equal(r.project, null);
  assert.deepEqual(r.classification.reasons, ['format-0']);
});

test('原本の不変：入力配列・写しを書き換えても内部は変わらない', () => {
  const b = SMF.slice();
  const p = imp(b);
  b[20] ^= 0xff;
  const c = sourceBytes(p);
  c[21] ^= 0xff;
  assert.deepEqual(Array.from(sourceBytes(p)), Array.from(SMF));
  assert.ok(Object.isFrozen(p) && Object.isFrozen(p.source.chunks));
  assert.throws(() => { (p as { revision: number }).revision = 9; });
});

test('無編集は L1、自己検証は故意の破損を検知して出力を渡さない', () => {
  const p0 = imp();
  const l1 = exportSong(p0);
  assert.ok(l1.ok);
  assert.deepEqual(Array.from(l1.bytes as Uint8Array), Array.from(SMF));
  const r = withTrack();
  const p = applyOperations(r.project, [add('a', 't1', 0, 480, 72, 100), add('b', 't1', 480, 480, 74, 90)], 1).project;
  const faults: [string, (b: Uint8Array) => Uint8Array][] = [
    ['既存トラックの1バイト', (b) => { b[30] ^= 1; return b; }],
    ['トラック数', (b) => { b[11] += 1; return b; }],
    ['形式', (b) => { b[9] = 0; return b; }],
    ['分解能', (b) => { b[13] ^= 1; return b; }],
    ['ノート値', (b) => { b[b.length - 6] ^= 1; return b; }],
    ['末尾の余り', (b) => cat(b, u(0))],
    ['終端の欠落', (b) => b.slice(0, b.length - 4)],
    ['L1 の1バイト（無編集）', (b) => b],
  ];
  for (const [label, f] of faults.slice(0, -1)) {
    const ex = exportSong(p, { mutateOutput: f });
    assert.equal(ex.ok, false, label);
    assert.equal(ex.bytes, null, label);
    assert.equal(ex.issues[0].code, 'E-SELF-CHECK-FAILED');
  }
  const ex0 = exportSong(p0, { mutateOutput: (b) => { b[b.length - 2] ^= 1; return b; } });
  assert.equal(ex0.ok, false);
  assert.equal(exportSong(p).ok, true);
});

function bundleOf(p: Project): BundleFiles {
  const b = serializeBundle(p);
  assert.ok(b.ok && b.files, JSON.stringify(b.issues));
  return b.files;
}
const jsonOf = (f: BundleFiles) => JSON.parse(new TextDecoder().decode(f[FILE_JSON]));
const withJson = (f: BundleFiles, j: unknown): BundleFiles => ({ ...f, [FILE_JSON]: new TextEncoder().encode(JSON.stringify(j)) });

test('束：正常往復、ID の復元、整数 tick、ハッシュ', () => {
  const r = withTrack();
  const p = applyOperations(r.project, [add('a', 't1', 7, 13, 72, 100), add('b', 't1', 0, 480, 74, 90)], 1).project;
  const f = bundleOf(p);
  const j = jsonOf(f);
  assert.equal(j.format, 'midi-design-project');
  assert.equal(j.formatVersion, '0.2.0'); // （K-1・B-1）：0.1.0 → 0.2.0（小番号を上げる）。旧期待値 0.1.0 を決定により更新
  assert.equal(j.project.revision, 2);
  assert.equal(j.midi.sha256, sha256Hex(f[FILE_SONG]));
  assert.equal(j.source.sha256, sha256Hex(SMF));
  assert.deepEqual(j.tracks[2].noteIndex.map((n: { id: string; tick: number }) => [n.id, n.tick]), [['n2', 0], ['n1', 7]]);
  assert.deepEqual(Array.from(f[FILE_SOURCE]), Array.from(SMF));
  const back = loadBundle(f);
  assert.equal(back.status, 'restored');
  assert.equal(back.project?.persistedRevision, 2);
  assert.deepEqual(back.project?.managed[0].notes.map((n) => n.id), ['n2', 'n1']);
  // 再読込後の新規割当は過去 ID を再利用しない
  const q = applyOperations(back.project as Project, [add('c', 't1', 1000, 1, 60, 1)], 2);
  assert.deepEqual(q.project.managed[0].notes.map((n) => n.id), ['n2', 'n1', 'n3']);
  // 2本目の管理トラックでも ID は衝突しない
  const t2 = createManagedTrack(q.project, { name: 'Two', channel: 4 }, 3);
  const q2 = applyOperations(t2.project, [add('d', 't2', 0, 1, 60, 1)], 4);
  assert.equal(q2.project.managed[1].notes[0].id, 'n4');
  assert.equal(q2.project.managed[1].trackId, 't2');
});

test('束：未知の大番号は拒否、未知項目はネストも含め書き戻す、新しい小番号は保持', () => {
  const p = applyOperations(withTrack().project, [add('a', 't1', 0, 1, 60, 1)], 1).project;
  const f = bundleOf(p);
  const j = jsonOf(f);
  assert.equal(loadBundle(withJson(f, { ...j, formatVersion: '1.0.0' })).issues[0].code, 'E-FORMAT-MAJOR');
  assert.equal(loadBundle(withJson(f, { ...j, formatVersion: '0.1' })).issues[0].code, 'E-FORMAT-VERSION');
  j.formatVersion = '0.2.5';
  j.futureTop = { a: [1, { b: 2 }] };
  j.project.futureNested = { deep: true };
  j.tracks[0].futureTrackField = 'x';
  j.tracks[2].futureManaged = 7;
  j.tracks[2].noteIndex[0].origin = 'human';
  j.tracks[2].noteIndex[0].futureNote = { k: 1 };
  const back = loadBundle(withJson(f, j));
  assert.equal(back.status, 'restored', JSON.stringify(back.issues));
  const again = jsonOf(bundleOf(back.project as Project));
  assert.equal(again.formatVersion, '0.2.5');
  assert.deepEqual(again.futureTop, { a: [1, { b: 2 }] });
  assert.deepEqual(again.project.futureNested, { deep: true });
  assert.equal(again.tracks[0].futureTrackField, 'x');
  assert.equal(again.tracks[2].futureManaged, 7);
  assert.equal(again.tracks[2].noteIndex[0].origin, 'human');
  assert.deepEqual(again.tracks[2].noteIndex[0].futureNote, { k: 1 });
});

test('束：MIDI が勝つ（推定対応・新 ID・欠番）、原本の変更は判断を要する', () => {
  const r = withTrack();
  const p = applyOperations(r.project, [add('a', 't1', 0, 480, 60, 100), add('b', 't1', 480, 480, 62, 100), add('c', 't1', 960, 480, 64, 100)], 1).project;
  const f = bundleOf(p);
  // 外部で編集された song.mid：n1 はそのまま、n2 は長さだけ変更、n3 を削除、新しいノートを追加
  const ext = applyOperations(createManagedTrack(imp(), { name: 'Melody' }, 0).project,
    [add('a', 't1', 0, 480, 60, 100), add('b', 't1', 480, 240, 62, 100), add('x', 't1', 1440, 480, 67, 100)], 1).project;
  const song = exportSong(ext).bytes as Uint8Array;
  const back = loadBundle({ ...f, [FILE_SONG]: song });
  assert.equal(back.status, 'midi-wins', JSON.stringify(back.issues));
  assert.equal(back.issues[0].code, 'W-MIDI-WINS');
  const b = back.bindings[0];
  assert.deepEqual([b.exact, b.tickPitch, b.newIds, b.retired], [['n1'], ['n2'], ['n4'], ['n3']]);
  const notes = (back.project as Project).managed[0].notes;
  assert.deepEqual(notes.map((n) => [n.id, n.idBinding ?? null]), [['n1', 'inferred'], ['n2', 'inferred'], ['n4', null]]);
  assert.equal(back.project?.revision, 3);
  assert.equal(back.project?.persistedRevision, null);
  // 欠番 n3 は再利用しない
  const nx = applyOperations(back.project as Project, [add('y', 't1', 3000, 1, 70, 1)], 3);
  assert.equal(nx.project.managed[0].notes.at(-1)?.id, 'n5');
  // 原本の変更
  const changedSrc = SMF.slice(); changedSrc[30] ^= 1;
  assert.equal(loadBundle({ ...f, [FILE_SOURCE]: changedSrc }).status, 'needs-decision');
  assert.equal(loadBundle({ ...f, [FILE_SOURCE]: changedSrc }).issues[0].code, 'E-SOURCE-CHANGED');
  const songBad = f[FILE_SONG].slice(); songBad[30] ^= 1;
  assert.equal(loadBundle({ ...f, [FILE_SONG]: songBad }).issues[0].code, 'E-SOURCE-TRACKS-CHANGED');
});

test('依存・ライセンス検査：実行時依存ゼロ、核はプラットフォーム API を使わない', () => {
  const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.deepEqual(pkg.devDependencies ?? {}, {});
  assert.equal(pkg.peerDependencies, undefined);
  const srcDir = join(here, '..', 'src');
  for (const f of readdirSync(srcDir)) {
    const s = readFileSync(join(srcDir, f), 'utf8');
    for (const m of s.matchAll(/from\s+'([^']+)'/g)) assert.ok(m[1].startsWith('./'), `${f}: 外部の import ${m[1]}`);
    for (const bad of ['window', 'document', 'indexedDB', 'AudioContext', 'fetch(', 'require(', 'process.', 'Date.now', 'new Date', 'TextEncoder', 'TextDecoder', 'crypto.']) {
      assert.ok(!s.includes(bad), `${f}: ${bad}`);
    }
  }
});
