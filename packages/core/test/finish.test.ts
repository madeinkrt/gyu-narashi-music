// S0 仕上げ：核の新規要求の単体試験。
// F04 ベロシティ、F05 トラック作成の取り消し・やり直し、F06 modifiedAt、F07 支援設定、F10 テンポ・拍子の追加・削除・移動、F11 調号、F12 形式番号、F14 同じテンポ値の拒否。
// 期待するバイト列はこのファイル内で手組みする（核の書き出し・作り直しの関数で期待値を作らない）。公開入口 src/index.ts だけを使う。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  importSource, readSmf, exportSong, serializeBundle, loadBundle, applyOperations, createManagedTrack,
  createEditSession, sessionApply, sessionUndo, sessionRedo, sessionCreateTrack, sessionSetAssist, sessionProject, sessionHistory, sessionMarkPersisted,
  editedSource, editedSourceBytes, sourceMetaEvents, sha256Hex, FORMAT_VERSION, decodeManagedTrack,
} from '../src/index.ts';
import type { Project, EditSession, AssistSettings } from '../src/index.ts';

const u = (...a: number[]) => Uint8Array.from(a);
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const be32 = (n: number) => u((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const chunk = (id: string, data: Uint8Array) => cat(u(...[...id].map((c) => c.charCodeAt(0))), be32(data.length), data);
const mthd = (fmt: number, n: number, div: number) => chunk('MThd', u(0, fmt, n >> 8, n & 255, div >> 8, div & 255));
const t3 = (us: number) => [(us >> 16) & 255, (us >> 8) & 255, us & 255];
const NOW = '2026-12-04T07:00:00+09:00';
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const codes = (r: { results: readonly { issues?: readonly { code: string }[] }[] }) => r.results.map((x) => (x.issues ?? []).map((i) => i.code));

// 順序：0 名前、1 テンポ@0、2 拍子@0、3 調号@0（D メジャー）、4 テキスト@480（非最小デルタ 80 83 60）、5 0x7f@480、6 テンポ@1920、7 拍子@1920（cc=36）、8 終端@3840
const HEAD = [0x00, 0xff, 0x03, 4, 0x43, 0x4f, 0x4e, 0x44, 0x00, 0xff, 0x51, 3, ...t3(500000), 0x00, 0xff, 0x58, 4, 4, 2, 24, 8, 0x00, 0xff, 0x59, 2, 2, 0];
const MID = [0x80, 0x83, 0x60, 0xff, 0x01, 2, 0x68, 0x69, 0x00, 0xff, 0x7f, 3, 0x7d, 0x01, 0x02];
const T6 = (d: number[]) => [...d, 0xff, 0x51, 3, ...t3(400000)];
const S7 = (d: number[]) => [...d, 0xff, 0x58, 4, 3, 2, 36, 8];
const EOT = (d: number[]) => [...d, 0xff, 0x2f, 0];
const conductor = (...body: number[]) => chunk('MTrk', u(...body));
const COND = conductor(...HEAD, ...MID, ...T6([0x8b, 0x20]), ...S7([0x00]), ...EOT([0x8f, 0x00]));
const NOTES = chunk('MTrk', u(0, 0xc0, 0, 0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0x40, 0, 0xff, 0x2f, 0));
const ALIEN = chunk('XFIH', u(1, 2, 3));
const smf = (c: Uint8Array) => cat(mthd(1, 2, 480), c, ALIEN, NOTES);
const ORIG = smf(COND);

function open(bytes = ORIG, assist?: AssistSettings): Project {
  const r = importSource(bytes, { projectId: 'pj', title: 't', now: NOW, sourceName: 'cond.mid', ...(assist ? { assist } : {}) });
  assert.ok(r.ok && r.project);
  return r.project;
}
/** 制御できる時計：呼ぶたびに 1 秒進む。 */
function clock(start = Date.parse('2026-12-04T10:00:00Z')) {
  let t = start;
  const c = () => { const s = new Date(t).toISOString(); t += 1000; return s; };
  c.peek = () => new Date(t).toISOString();
  return c;
}
const ok = (r: { ok: boolean; session: EditSession }) => { assert.ok(r.ok, JSON.stringify(r)); return r.session; };
const exportOk = (p: Project) => { const ex = exportSong(p); assert.ok(ex.ok && ex.bytes, JSON.stringify(ex.selfCheck.items.filter((x) => !x.ok))); return ex.bytes as Uint8Array; };
const sourcePart = (b: Uint8Array, n: number) => { const r = readSmf(b); const c = r.chunks[n - 1]; return b.subarray(0, c.offset + 8 + c.dataLength); };

// ------------------------------------------------------------------ F12 形式番号

test('F12：formatVersion は 0.2.0（大.小.修の小番号を上げた）。新しい束に書き、0.1.0 の束も読める。未知の大番号は拒否', () => {
  assert.equal(FORMAT_VERSION, '0.2.0');
  const b = serializeBundle(open());
  assert.ok(b.ok && b.files);
  const j = JSON.parse(new TextDecoder().decode(b.files['project.json']));
  assert.equal(j.formatVersion, '0.2.0');
  const old = { ...j, formatVersion: '0.1.0' };
  delete old.assist;
  const r = loadBundle({ ...b.files, 'project.json': new TextEncoder().encode(JSON.stringify(old)) });
  assert.equal(r.status, 'restored');
  assert.equal(r.project?.assist, null);
  const bad = loadBundle({ ...b.files, 'project.json': new TextEncoder().encode(JSON.stringify({ ...j, formatVersion: '1.0.0' })) });
  assert.deepEqual([bad.status, bad.issues.map((i) => i.code)], ['rejected', ['E-FORMAT-MAJOR']]);
});

// ------------------------------------------------------------------ F04 ベロシティ

test('F04：選択ノートのベロシティ変更は modify の vel。1確定＝1履歴、取り消し・やり直しで同じ ID の値が戻る、書き出しのノートオンに反映、値域外は拒否', () => {
  let s = createEditSession(open());
  s = ok(sessionCreateTrack(s, { name: 'Melody' }, 0));
  s = ok(sessionApply(s, [{ opId: 'a', op: 'add', trackId: 't1', note: { tick: 0, dur: 480, pitch: 60, vel: 100 } }, { opId: 'b', op: 'add', trackId: 't1', note: { tick: 480, dur: 480, pitch: 62, vel: 100 } }], 1));
  for (const v of [0, 128, 1.5, '64']) assert.deepEqual(codes(sessionApply(s, [{ opId: 'v', op: 'modify', target: 'n1', set: { vel: v } }], 2)), [['E-VEL']]);
  assert.equal(sessionProject(s).revision, 2);
  s = ok(sessionApply(s, [{ opId: 'v', op: 'modify', target: 'n1', set: { vel: 1 }, expect: { vel: 100 } }], 2));
  const p = sessionProject(s);
  assert.deepEqual(p.managed[0].notes.map((n) => [n.id, n.tick, n.dur, n.pitch, n.vel]), [['n1', 0, 480, 60, 1], ['n2', 480, 480, 62, 100]]);
  const bytes = exportOk(p);
  const d = decodeManagedTrack(readSmf(bytes).tracks[2]);
  assert.deepEqual(d.notes.map((n) => [n.pitch, n.vel]), [[60, 1], [62, 100]]);
  s = ok(sessionApply(s, [{ opId: 'v2', op: 'modify', target: 'n2', set: { vel: 127 } }], 3));
  s = ok(sessionUndo(s, 4));
  s = ok(sessionUndo(s, 5));
  assert.deepEqual(sessionProject(s).managed[0].notes.map((n) => n.vel), [100, 100]);
  s = ok(sessionRedo(s, 6));
  assert.deepEqual(sessionProject(s).managed[0].notes.map((n) => [n.id, n.vel]), [['n1', 1], ['n2', 100]]);
  // 束の原子性：ベロシティと重なる追加の混合は全か無か
  const mixed = sessionApply(s, [{ opId: 'v', op: 'modify', target: 'n2', set: { vel: 50 } }, { opId: 'x', op: 'add', trackId: 't1', note: { tick: 0, dur: 10, pitch: 60, vel: 1 } }], 7);
  assert.equal(mixed.ok, false);
  assert.equal(sessionProject(s).managed[0].notes[1].vel, 100);
  // 束の往復で値が残る
  const b = serializeBundle(sessionProject(s));
  assert.ok(b.ok && b.files);
  assert.deepEqual(loadBundle(b.files).project?.managed[0].notes.map((n) => n.vel), [1, 100]);
});

// ------------------------------------------------------------------ F05 トラック作成

test('F05：トラック作成は1つの履歴単位。作成前の履歴を保ち、作成→入力→取り消し2回で作成前、やり直し2回で同じ ID（t・n）のトラック・ノートが戻る', () => {
  const p0 = open();
  let s = createEditSession(p0);
  s = ok(sessionApply(s, [{ opId: 't', op: 'setTempo', target: 'm0.1', usPerQuarter: 600000 }], 0));   // 作成前の履歴
  s = ok(sessionCreateTrack(s, { name: 'Melody' }, 1));
  assert.deepEqual(sessionHistory(s), { revision: 2, canUndo: true, canRedo: false, undoDepth: 2, redoDepth: 0 });
  s = ok(sessionApply(s, [{ opId: 'a', op: 'add', trackId: 't1', note: { tick: 0, dur: 480, pitch: 60, vel: 100 } }], 2));
  s = ok(sessionUndo(s, 3));      // 入力の取り消し（順序どおり後の編集が先）
  s = ok(sessionUndo(s, 4));      // 作成の取り消し
  let p = sessionProject(s);
  assert.deepEqual(p.managed, []);
  assert.deepEqual(p.ids, { nextNoteSeq: 2, nextTrackSeq: 2 });   // 採番位置は戻さない（再利用しない）
  assert.ok(same(exportOk(p), editedSourceBytes(p)));            // 管理トラックなし＝原本（テンポ編集のみ）
  assert.equal(p.sourceMetaEdits.length, 1);                      // 作成前の編集は残る
  s = ok(sessionRedo(s, 5));
  s = ok(sessionRedo(s, 6));
  p = sessionProject(s);
  assert.deepEqual(p.managed.map((t) => [t.trackId, t.name, t.channel, t.program, t.notes.map((n) => n.id)]), [['t1', 'Melody', 3, null, ['n1']]]);
  // 取り消し後の分岐：新しいトラックは新しい ID（t2）。消費済みの t1 は再利用しない
  s = ok(sessionUndo(s, 7)); s = ok(sessionUndo(s, 8));
  const r = sessionCreateTrack(s, { name: 'Melody' }, 9);
  assert.equal(r.createdTrackId, 't2');
  assert.deepEqual(sessionHistory(r.session).redoDepth, 0);
  // ノートの残るトラックは作成の取り消しで外さない（注入：入力の取り消しを飛ばした逆操作）
  let s2 = createEditSession(open());
  s2 = ok(sessionCreateTrack(s2, { name: 'Melody' }, 0));
  s2 = ok(sessionApply(s2, [{ opId: 'a', op: 'add', trackId: 't1', note: { tick: 0, dur: 480, pitch: 60, vel: 100 } }], 1));
  const bad = sessionUndo(s2, 2, { mutateHistoryOps: () => [{ opId: 'x', op: 'dropTrack', trackId: 't1' }] });
  assert.deepEqual(codes(bad), [['E-COMMIT-CHECK']]);
  assert.equal(bad.session, s2);
  // 履歴専用の語彙は公開の束では受け付けない
  assert.deepEqual(codes(applyOperations(sessionProject(s2), [{ opId: 'x', op: 'dropTrack', trackId: 't1' }], 2)), [['E-OP-UNKNOWN']]);
  // 拒否（チャンネル共用の未確認・古い基準）では何も変えない
  const c1 = sessionCreateTrack(s2, { name: 'Two', channel: 1 }, 2);   // ch1 は伴奏が使用
  assert.deepEqual([c1.ok, c1.session === s2], [false, true]);
  const c2 = sessionCreateTrack(s2, { name: 'Two', channel: 4 }, 1);
  assert.deepEqual([c2.ok, codes(c2)], [false, [['E-BASE-REVISION']]]);
});

test('F05：作成の取り消し・やり直し後の束・書き出しは管理トラック正規形のまま往復する', () => {
  let s = createEditSession(open());
  s = ok(sessionCreateTrack(s, { name: 'Melody', channel: 5, program: 10 }, 0));
  s = ok(sessionApply(s, [{ opId: 'a', op: 'add', trackId: 't1', note: { tick: 0, dur: 480, pitch: 72, vel: 90 } }], 1));
  s = ok(sessionUndo(s, 2)); s = ok(sessionUndo(s, 3)); s = ok(sessionRedo(s, 4)); s = ok(sessionRedo(s, 5));
  const p = sessionProject(s);
  const want = cat(ORIG, chunk('MTrk', u(0, 0xff, 0x03, 6, ...[...'Melody'].map((c) => c.charCodeAt(0)), 0, 0xc4, 10, 0, 0x94, 72, 90, 0x83, 0x60, 0x84, 72, 0x40, 0, 0xff, 0x2f, 0)));
  want[11] = 3;
  assert.ok(same(exportOk(p), want));
  const b = serializeBundle(p);
  assert.ok(b.ok && b.files);
  const back = loadBundle(b.files);
  assert.equal(back.status, 'restored');
  assert.deepEqual(back.project?.managed[0].notes.map((n) => n.id), ['n1']);
});

// ------------------------------------------------------------------ F06 modifiedAt

test('F06：成功した確定（編集・取り消し・やり直し・トラック作成・支援設定・メタ）ごとに核が modifiedAt を時計の値で更新し、拒否・保存の確認では変えない', () => {
  const c = clock();
  const p0 = open();
  let s = createEditSession(p0, { clock: c });
  const at = () => sessionProject(s).meta.modifiedAt;
  assert.equal(at(), NOW);
  s = ok(sessionCreateTrack(s, { name: 'Melody' }, 0));
  assert.equal(at(), '2026-12-04T10:00:00.000Z');
  s = ok(sessionApply(s, [{ opId: 'a', op: 'add', trackId: 't1', note: { tick: 0, dur: 480, pitch: 60, vel: 100 } }, { opId: 'b', op: 'add', trackId: 't1', note: { tick: 480, dur: 480, pitch: 62, vel: 100 } }], 1));
  assert.equal(at(), '2026-12-04T10:00:01.000Z');
  // 拒否：重なり・古い基準改訂・同じテンポ値 → 時刻・改訂不変（時計は呼ばれても状態に入らない）
  const before = sessionProject(s);
  for (const r of [sessionApply(s, [{ opId: 'x', op: 'add', trackId: 't1', note: { tick: 0, dur: 10, pitch: 60, vel: 1 } }], 2),
    sessionApply(s, [{ opId: 'x', op: 'delete', target: 'n1' }], 1), sessionApply(s, [{ opId: 'x', op: 'setTempo', target: 'm0.1', usPerQuarter: 500000 }], 2)]) {
    assert.equal(r.ok, false);
    assert.equal(r.session, s);
  }
  assert.equal(sessionProject(s), before);
  // 全削除と同じ形（delete の1束）は1回の更新
  s = ok(sessionApply(s, [{ opId: 'd0', op: 'delete', target: 'n1' }, { opId: 'd1', op: 'delete', target: 'n2' }], 2));
  const tDel = at();
  assert.notEqual(tDel, before.meta.modifiedAt);
  s = ok(sessionUndo(s, 3));
  const tUndo = at();
  assert.ok(tUndo > tDel);       // 取り消しで旧日時へ戻さない（新しい確定の時刻）
  s = ok(sessionRedo(s, 4));
  assert.ok(at() > tUndo);
  // 支援設定（履歴対象外）でも更新
  const t5 = at();
  s = ok(sessionSetAssist(s, ASSIST, 5));
  assert.ok(at() > t5);
  // 保存の確認（永続化済み改訂の記録）では変えない
  const t6 = at();
  s = sessionMarkPersisted(s, 6);
  assert.equal(at(), t6);
  // JSON と核の値が一致する
  const b = serializeBundle(sessionProject(s));
  assert.ok(b.ok && b.files);
  const j = JSON.parse(new TextDecoder().decode(b.files['project.json']));
  assert.equal(j.project.modifiedAt, t6);
  assert.equal(j.project.createdAt, NOW);
  assert.equal(loadBundle(b.files).project?.meta.modifiedAt, t6);
  // 時計の値の形が不正なら確定しない
  const sBad = createEditSession(open(), { clock: () => 'yesterday' });
  assert.deepEqual(codes(sessionCreateTrack(sBad, { name: 'Melody' }, 0)), [['E-NOW']]);
  assert.deepEqual(codes(applyOperations(open(), [{ opId: 'x', op: 'setTempo', target: 'm0.1', usPerQuarter: 1 }], 0, { now: '2026-13' })), [['E-NOW']]);
  // 時計を渡さない呼び出し（試験・移行用）は従来どおり modifiedAt を変えない
  assert.equal(applyOperations(open(), [{ opId: 'x', op: 'setTempo', target: 'm0.1', usPerQuarter: 1 }], 0).project.meta.modifiedAt, NOW);
});

// ------------------------------------------------------------------ F07 支援設定

const ASSIST: AssistSettings = { scale: { mode: 'snap', tonic: 2, kind: 'major' }, grid: { ticks: 240, step: 'grid' }, stepLength: { len: 480, dotted: true, triplet: false } };

test('F07：支援設定は project.json の assist。核で検査・確定し、履歴（取り消し・やり直し）を変えず、取り消し・やり直しでも巻き戻らない', () => {
  let s = createEditSession(open(), { clock: clock() });
  s = ok(sessionCreateTrack(s, { name: 'Melody' }, 0));
  s = ok(sessionApply(s, [{ opId: 'a', op: 'add', trackId: 't1', note: { tick: 0, dur: 480, pitch: 60, vel: 100 } }], 1));
  s = ok(sessionUndo(s, 2));
  const h0 = sessionHistory(s);
  s = ok(sessionSetAssist(s, ASSIST, 3));
  const h1 = sessionHistory(s);
  assert.deepEqual([h1.undoDepth, h1.redoDepth, h1.revision], [h0.undoDepth, h0.redoDepth, 4]);   // 履歴は変えない（やり直しの分岐も破棄しない）
  assert.deepEqual(sessionProject(s).assist, ASSIST);
  s = ok(sessionRedo(s, 4));
  assert.deepEqual(sessionProject(s).assist, ASSIST);
  s = ok(sessionUndo(s, 5)); s = ok(sessionUndo(s, 6));
  assert.deepEqual(sessionProject(s).assist, ASSIST);              // 取り消しでも設定は戻らない
  // 同じ値・不正値・古い基準は拒否（状態不変）
  const p = sessionProject(s);
  for (const [a, code] of [[ASSIST, 'E-ASSIST-NO-CHANGE'], [{ ...ASSIST, grid: { ticks: -1, step: 'grid' } }, 'E-ASSIST'], [{ ...ASSIST, stepLength: { len: 480, dotted: true, triplet: true } }, 'E-ASSIST'],
    [{ ...ASSIST, scale: { mode: 'off', tonic: 12, kind: 'major' } }, 'E-ASSIST'], [{ ...ASSIST, extra: 1 }, 'E-ASSIST']] as [unknown, string][]) {
    const r = sessionSetAssist(s, a, p.revision);
    assert.equal(r.ok, false);
    assert.ok(codes(r)[0].includes(code), JSON.stringify(codes(r)));
    assert.equal(sessionProject(r.session), p);
  }
  assert.deepEqual(codes(sessionSetAssist(s, { ...ASSIST, grid: { ticks: 0, step: 'fine' } }, p.revision - 1)), [['E-BASE-REVISION']]);
  // 入力長（len・dotted・triplet）と刻み（grid.step）は独立に変えられる
  s = ok(sessionSetAssist(s, { ...ASSIST, grid: { ticks: 240, step: 'fine' } }, p.revision));
  assert.deepEqual(sessionProject(s).assist?.stepLength, ASSIST.stepLength);
  s = ok(sessionSetAssist(s, { ...ASSIST, grid: { ticks: 240, step: 'fine' }, stepLength: { len: 240, dotted: false, triplet: true } }, p.revision + 1));
  assert.deepEqual(sessionProject(s).assist?.grid, { ticks: 240, step: 'fine' });
  // 束の往復・JSON の形（MIDI には何も足さない）
  const pp = sessionProject(s);
  const b = serializeBundle(pp);
  assert.ok(b.ok && b.files);
  const j = JSON.parse(new TextDecoder().decode(b.files['project.json']));
  assert.deepEqual(j.assist, { scale: { mode: 'snap', tonic: 2, kind: 'major' }, grid: { ticks: 240, step: 'fine' }, stepLength: { len: 240, dotted: false, triplet: true } });
  assert.ok(same(b.files['song.mid'], exportOk(pp)));
  assert.deepEqual(loadBundle(b.files).project?.assist, pp.assist);
  // 不正な assist の束は取り込まない
  const bad = loadBundle({ ...b.files, 'project.json': new TextEncoder().encode(JSON.stringify({ ...j, assist: { ...j.assist, grid: { ticks: 'x', step: 'grid' } } })) });
  assert.deepEqual([bad.status, bad.issues.map((i) => i.code)], ['rejected', ['E-ASSIST']]);
  // 新規読込で渡した支援設定はそのまま持つ。プロジェクトごとに独立
  assert.deepEqual(open(ORIG, ASSIST).assist, ASSIST);
  assert.equal(open().assist, null);
});

// ------------------------------------------------------------------ F10 テンポ・拍子の追加・削除・移動

const pj = (ops: unknown[], p = open()) => { const r = applyOperations(p, ops, p.revision); assert.ok(r.ok, JSON.stringify(codes(r))); return r.project; };

test('F10：移動はそのイベントだけを新しい tick へ移し、影響を受けるデルタだけを最小表現で符号化、チャンク長を書き直す。他チャンクはバイト同一', () => {
  const p = pj([{ opId: 'm', op: 'moveMeta', target: 'm0.6', tick: 960, expect: { tick: 1920 } }]);
  // 期待：…5 0x7f@480、テンポ@960（デルタ 480 = 83 60）、7 拍子@1920（デルタ 960 = 87 40）、終端@3840（デルタ 1920 は原本の 8f 00 のまま）
  const want = smf(conductor(...HEAD, ...MID, 0x83, 0x60, 0xff, 0x51, 3, ...t3(400000), ...S7([0x87, 0x40]), ...EOT([0x8f, 0x00])));
  assert.ok(same(editedSourceBytes(p), want));
  assert.ok(same(exportOk(p), want));
  assert.deepEqual(editedSource(p).tempoMap.map((x) => [x.tick, x.usPerQuarter]), [[0, 500000], [960, 400000]]);
  assert.deepEqual(sourceMetaEvents(p).filter((e) => e.metaType === 0x51).map((e) => [e.ref, e.tick, e.originalTick, e.edited]), [['m0.1', 0, 0, false], ['m0.6', 960, 1920, true]]);
  // 原本へ戻す移動で記録が空になり全体バイト一致
  const back = pj([{ opId: 'b', op: 'moveMeta', target: 'm0.6', tick: 1920 }], p);
  assert.deepEqual(back.sourceMetaEdits, []);
  assert.ok(same(exportOk(back), ORIG));
  const ex = exportSong(back);
  assert.deepEqual(ex.selfCheck.items.map((x) => x.id), ['SC-L1', 'SC-CLASS']);
});

test('F10：追加（テンポ・拍子）は最初の MTrk の、その tick より後の最初のイベント（または終端）の直前に置く。既定値しかない曲にも追加できる', () => {
  const p = pj([{ opId: 'a', op: 'addTempo', tick: 2880, usPerQuarter: 300000 }, { opId: 'b', op: 'addTimeSig', tick: 2880, numerator: 5, denominator: 8 }]);
  // 拍子の補助値は 2880 で有効な拍子（7：cc=36 bb=8）を写す。同 tick はテンポ→拍子の順
  const want = smf(conductor(...HEAD, ...MID, ...T6([0x8b, 0x20]), ...S7([0x00]), 0x87, 0x40, 0xff, 0x51, 3, ...t3(300000), 0x00, 0xff, 0x58, 4, 5, 3, 36, 8, ...EOT([0x87, 0x40])));
  assert.ok(same(editedSourceBytes(p), want));
  assert.deepEqual(p.sourceMetaEdits.map((e) => [e.ref, e.tick]), [['a1', 2880], ['a2', 2880]]);
  const ex = exportSong(p);
  assert.ok(ex.ok);
  assert.deepEqual(ex.selfCheck.items.map((x) => [x.id, x.ok]), [['SC-SOURCE-CHUNKS', true], ['SC-META-SCOPE', true], ['SC-META-EVENTS', true], ['SC-L1-EDITED', true], ['SC-CLASS', true]]);
  // テンポ・拍子イベントの無い曲
  const bare = smf(conductor(0x00, 0xff, 0x03, 1, 0x41, 0x83, 0x60, 0xff, 0x2f, 0));   // 名前、終端@480
  const q = pj([{ opId: 'a', op: 'addTempo', tick: 0, usPerQuarter: 400000 }, { opId: 'b', op: 'addTimeSig', tick: 0, numerator: 3, denominator: 4 }], open(bare));
  // tick 0 の追加は「tick が 0 より大きい最初のイベント」＝終端の直前（名前の後）。補助値は既定 24・8
  const wantQ = smf(conductor(0x00, 0xff, 0x03, 1, 0x41, 0x00, 0xff, 0x51, 3, ...t3(400000), 0x00, 0xff, 0x58, 4, 3, 2, 24, 8, 0x83, 0x60, 0xff, 0x2f, 0));
  assert.ok(same(editedSourceBytes(q), wantQ));
  // 追加の取り消し＝削除で記録が消え、原本と全体バイト一致
  const q2 = pj([{ opId: 'x', op: 'deleteMeta', target: 'a1' }, { opId: 'y', op: 'deleteMeta', target: 'a2' }], q);
  assert.deepEqual(q2.sourceMetaEdits, []);
  assert.ok(same(exportOk(q2), bare));
  assert.equal(q2.metaSeq, 3);   // 参照番号は再利用しない
});

test('F10：削除。唯一のテンポ・拍子も削除できる（SMF の既定 ♩=120・4/4 に戻る）。デルタは次のイベントへ合算する', () => {
  const p = pj([{ opId: 'd', op: 'deleteMeta', target: 'm0.6', expect: { tick: 1920 } }]);
  const want = smf(conductor(...HEAD, ...MID, ...S7([0x8b, 0x20]), ...EOT([0x8f, 0x00])));
  assert.ok(same(editedSourceBytes(p), want));
  assert.ok(same(exportOk(p), want));
  const p2 = pj([{ opId: 'd', op: 'deleteMeta', target: 'm0.1' }], p);
  assert.deepEqual(editedSource(p2).tempoMap, []);
  assert.deepEqual(sourceMetaEvents(p2).filter((e) => e.metaType === 0x51), []);
  // 削除したイベントは値の変更・移動・二重削除の対象にならない
  assert.deepEqual(codes(applyOperations(p2, [{ opId: 'x', op: 'setTempo', target: 'm0.1', usPerQuarter: 1 }], 2)), [['E-TARGET-NOT-FOUND']]);
  assert.deepEqual(codes(applyOperations(p2, [{ opId: 'x', op: 'deleteMeta', target: 'm0.6' }], 2)), [['E-TARGET-NOT-FOUND']]);
});

test('F10：拒否（終端より後ろ・同 tick 同種の重複・ランニングステータスの直前・調号の構造編集・保全のみ・同じ位置への移動・expect 不一致）。何も変えない', () => {
  const p = open();
  const rej = (ops: unknown[], code: string) => { const r = applyOperations(p, ops, 0); assert.equal(r.ok, false); assert.ok(codes(r).flat().includes(code), `${code}: ${JSON.stringify(codes(r))}`); assert.equal(r.project, p); };
  rej([{ opId: 'a', op: 'addTempo', tick: 3841, usPerQuarter: 400000 }], 'E-META-POSITION');
  rej([{ opId: 'a', op: 'moveMeta', target: 'm0.6', tick: 99999 }], 'E-META-POSITION');
  rej([{ opId: 'a', op: 'addTempo', tick: 1920, usPerQuarter: 300000 }], 'E-META-DUPLICATE');
  rej([{ opId: 'a', op: 'moveMeta', target: 'm0.1', tick: 1920 }], 'E-META-DUPLICATE');
  rej([{ opId: 'a', op: 'moveMeta', target: 'm0.3', tick: 960 }], 'E-NOT-IMPLEMENTED');
  rej([{ opId: 'a', op: 'deleteMeta', target: 'm0.3' }], 'E-NOT-IMPLEMENTED');
  rej([{ opId: 'a', op: 'moveMeta', target: 'm0.6', tick: 1920 }], 'E-META-NO-CHANGE');
  rej([{ opId: 'a', op: 'moveMeta', target: 'm0.6', tick: 960, expect: { tick: 0 } }], 'E-EXPECT-MISMATCH');
  rej([{ opId: 'a', op: 'addTempo', tick: -1, usPerQuarter: 400000 }], 'E-TICK');
  rej([{ opId: 'a', op: 'addTempo', tick: 0.5, usPerQuarter: 400000 }], 'E-TICK');
  rej([{ opId: 'a', op: 'addTempo', tick: 100, usPerQuarter: 0 }], 'E-TEMPO');
  rej([{ opId: 'a', op: 'addTimeSig', tick: 100, numerator: 4, denominator: 3 }], 'E-TIMESIG');
  rej([{ opId: 'a', op: 'moveMeta', target: 'm0.0', tick: 10 }], 'E-TARGET-NOT-FOUND');   // トラック名は対象外
  // 束の全か無か：正しい追加と終端より後ろの追加
  const r = applyOperations(p, [{ opId: 'a', op: 'addTempo', tick: 100, usPerQuarter: 400000 }, { opId: 'b', op: 'addTempo', tick: 9999, usPerQuarter: 400000 }], 0);
  assert.equal(r.ok, false);
  assert.equal(r.project, p);
  // ランニングステータス：最初の MTrk に ステータス省略のノートオフがある曲
  const rs = smf(conductor(0x00, 0xff, 0x51, 3, ...t3(500000), 0x00, 0x90, 60, 100, 0x83, 0x60, 60, 0, 0x00, 0xff, 0x2f, 0));
  const q = open(rs);
  const r1 = applyOperations(q, [{ opId: 'a', op: 'addTempo', tick: 240, usPerQuarter: 400000 }], 0);
  assert.deepEqual(codes(r1), [['E-META-POSITION']]);
  const r2 = applyOperations(q, [{ opId: 'a', op: 'addTempo', tick: 480, usPerQuarter: 400000 }], 0);   // 省略形の後ろ（終端の前）は可
  assert.ok(r2.ok);
  const want = smf(conductor(0x00, 0xff, 0x51, 3, ...t3(500000), 0x00, 0x90, 60, 100, 0x83, 0x60, 60, 0, 0x00, 0xff, 0x51, 3, ...t3(400000), 0x00, 0xff, 0x2f, 0));
  assert.ok(same(editedSourceBytes(r2.project), want));
});

test('F10：取り消し・やり直し・束の再読込。追加→移動→値の変更→削除を1本の履歴で戻し、原本へ戻ると全体バイト一致。束は MIDI から構造の編集を復元する', () => {
  let s = createEditSession(open(), { clock: clock() });
  s = ok(sessionCreateTrack(s, { name: 'Melody' }, 0));
  s = ok(sessionApply(s, [{ opId: 'a', op: 'addTempo', tick: 960, usPerQuarter: 450000 }], 1));
  s = ok(sessionApply(s, [{ opId: 'm', op: 'moveMeta', target: 'm0.7', tick: 2880 }, { opId: 'n', op: 'add', trackId: 't1', note: { tick: 0, dur: 480, pitch: 60, vel: 100 } }], 2));
  s = ok(sessionApply(s, [{ opId: 'v', op: 'setTempo', target: 'a1', usPerQuarter: 420000, expect: { usPerQuarter: 450000 } }, { opId: 'k', op: 'setTimeSig', target: 'm0.7', numerator: 7, denominator: 8 }], 3));
  s = ok(sessionApply(s, [{ opId: 'd', op: 'deleteMeta', target: 'm0.6' }], 4));
  const p = sessionProject(s);
  assert.deepEqual(sourceMetaEvents(p).filter((e) => e.metaType !== 0x59).map((e) => [e.ref, e.tick, e.data.join('.')]),
    [['m0.1', 0, t3(500000).join('.')], ['m0.2', 0, '4.2.24.8'], ['a1', 960, t3(420000).join('.')], ['m0.7', 2880, '7.3.36.8']]);
  // 束：保存→読み込みで同じ編集後の原本・同じイベント（参照 a<k> は振り直し）
  const b = serializeBundle(p);
  assert.ok(b.ok && b.files, JSON.stringify(b.issues));
  const back = loadBundle(b.files);
  assert.equal(back.status, 'restored');
  const bp = back.project as Project;
  assert.ok(same(editedSourceBytes(bp), editedSourceBytes(p)));
  // MIDI が正本：同じ種類の「削除＋追加」は読み込み後は「移動」として復元される（バイト列・各イベントの tick・値は同じ。参照は振り直し）
  assert.deepEqual(sourceMetaEvents(bp).map((e) => [e.tick, e.metaType, e.data]), sourceMetaEvents(p).map((e) => [e.tick, e.metaType, e.data]));
  assert.deepEqual(bp.sourceMetaEdits.map((e) => [e.ref, e.tick, e.deleted ?? false]), [['m0.6', 960, false], ['m0.7', 2880, false]]);
  // 読み込んだ状態から続けて編集できる（追加の参照番号は既存と重ならない）
  const more = applyOperations(bp, [{ opId: 'a', op: 'addTempo', tick: 3000, usPerQuarter: 400000 }], bp.revision);
  assert.ok(more.ok);
  assert.deepEqual(more.project.sourceMetaEdits.filter((e) => e.order < 0).map((e) => e.ref), ['a1']);
  // 全部取り消す → 原本と全体バイト一致（管理トラックも取り消し）
  for (let i = 0; i < 5; i++) s = ok(sessionUndo(s, sessionProject(s).revision));
  assert.deepEqual(sessionProject(s).sourceMetaEdits, []);
  assert.ok(same(exportOk(sessionProject(s)), ORIG));
  for (let i = 0; i < 5; i++) s = ok(sessionRedo(s, sessionProject(s).revision));
  assert.ok(same(editedSourceBytes(sessionProject(s)), editedSourceBytes(p)));
  assert.deepEqual(sessionProject(s).sourceMetaEdits, p.sourceMetaEdits);
});

test('F10：束の伴奏部分の不正な差（固定イベントの変更・追加位置の不一致・最初以外のトラックへの追加）は needs-decision（任意のイベントに割り当てない）', () => {
  const p = pj([{ opId: 'a', op: 'addTempo', tick: 960, usPerQuarter: 450000 }]);
  const b = serializeBundle(p);
  assert.ok(b.ok && b.files);
  const song = b.files['song.mid'];
  const r = readSmf(song);
  // テキスト（固定イベント）の1バイトを変える
  const ev4 = r.tracks[0].events[4];
  const c1 = song.slice(); c1[r.chunks[0].offset + 8 + ev4.offset + ev4.deltaHex.length / 2 + 3] = 0x6a;
  assert.equal(loadBundle({ ...b.files, 'song.mid': c1 }).status, 'needs-decision');
  // 2 番目の MTrk にテンポを足した列（核は作らない）
  const odd = cat(mthd(1, 2, 480), COND, ALIEN, chunk('MTrk', u(0, 0xff, 0x51, 3, ...t3(450000), 0, 0xc0, 0, 0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0x40, 0, 0xff, 0x2f, 0)));
  const j = JSON.parse(new TextDecoder().decode(b.files['project.json']));
  const r2 = loadBundle({ ...b.files, 'song.mid': odd, 'project.json': new TextEncoder().encode(JSON.stringify({ ...j, midi: { ...j.midi, sha256: sha256Hex(odd) } })) });
  assert.equal(r2.status, 'needs-decision');
});

test('F10：自己検証は構造の編集の破損（イベントの位置・欠落・他チャンク）を遮断する', () => {
  const p = pj([{ opId: 'm', op: 'moveMeta', target: 'm0.6', tick: 960 }]);
  const flip = (f: (b: Uint8Array, r: ReturnType<typeof readSmf>) => void) => (b: Uint8Array) => { const r = readSmf(b); f(b, r); return b; };
  // 移動したテンポのデルタを 1 ずらす（83 60 → 83 61）
  const e1 = exportSong(p, { mutateOutput: flip((b, r) => { const ev = r.tracks[0].events[6]; b[r.chunks[0].offset + 8 + ev.offset + 1] = 0x61; }) });
  assert.equal(e1.ok, false);
  assert.ok(e1.selfCheck.items.some((x) => x.id === 'SC-META-EVENTS' && !x.ok));
  // 別チャンク（XFIH）の1バイト
  const e2 = exportSong(p, { mutateOutput: flip((b, r) => { b[r.chunks[1].offset + 8] = 9; }) });
  assert.ok(e2.selfCheck.items.some((x) => x.id === 'SC-SOURCE-CHUNKS' && !x.ok));
  // テキストの本体
  const e3 = exportSong(p, { mutateOutput: flip((b, r) => { const ev = r.tracks[0].events[4]; b[r.chunks[0].offset + 8 + ev.offset + 3 + 3] = 0x6a; }) });
  assert.ok(e3.selfCheck.items.some((x) => x.id === 'SC-META-EVENTS' && !x.ok));
});

// ------------------------------------------------------------------ F11 調号

test('F11：調号はシャープ・フラットの数（−7〜7）だけを変える。長調／短調の値は保つ。値の置き換えだけ（長さ・位置不変）。取り消し・束の往復', () => {
  let s = createEditSession(open());
  const r0 = sessionApply(s, [{ opId: 'k', op: 'setKeySig', target: 'm0.3', sharpsFlats: -3, expect: { sharpsFlats: 2 } }], 0);
  s = ok(r0);
  const p = sessionProject(s);
  const want = smf(conductor(...HEAD.slice(0, -2), 0xfd, 0, ...MID, ...T6([0x8b, 0x20]), ...S7([0x00]), ...EOT([0x8f, 0x00])));
  assert.ok(same(exportOk(p), want));
  assert.equal(sourceMetaEvents(p).find((e) => e.ref === 'm0.3')?.data.join(','), '253,0');
  for (const v of [8, -8, 1.5]) assert.deepEqual(codes(sessionApply(s, [{ opId: 'k', op: 'setKeySig', target: 'm0.3', sharpsFlats: v }], 1)), [['E-KEYSIG']]);
  assert.deepEqual(codes(sessionApply(s, [{ opId: 'k', op: 'setKeySig', target: 'm0.1', sharpsFlats: 1 }], 1)), [['E-TARGET-NOT-FOUND']]);
  const b = serializeBundle(p);
  assert.ok(b.ok && b.files);
  const back = loadBundle(b.files);
  assert.equal(back.status, 'restored');
  assert.deepEqual(back.project?.sourceMetaEdits, p.sourceMetaEdits);
  s = ok(sessionUndo(s, 1));
  assert.ok(same(exportOk(sessionProject(s)), ORIG));
  // 長調／短調の値を変えた song.mid は取り込まない（調号の差は sf だけ）
  const song = b.files['song.mid'].slice();
  const rr = readSmf(song);
  const ev3 = rr.tracks[0].events[3];
  song[rr.chunks[0].offset + 8 + ev3.offset + ev3.deltaHex.length / 2 + 4] = 1;
  assert.equal(loadBundle({ ...b.files, 'song.mid': song }).status, 'needs-decision');
});

// ------------------------------------------------------------------ F14 同じテンポ値

test('F14：現在の格納値（µs）と同じテンポへの変更は核で拒否（履歴・改訂・日時不変）。原本値への復帰・追加は区別する', () => {
  let s = createEditSession(open(), { clock: clock() });
  const r = sessionApply(s, [{ opId: 't', op: 'setTempo', target: 'm0.1', usPerQuarter: 500000 }], 0);
  assert.deepEqual(codes(r), [['E-META-NO-CHANGE']]);
  assert.equal(r.session, s);
  s = ok(sessionApply(s, [{ opId: 't', op: 'setTempo', target: 'm0.1', usPerQuarter: 600000 }], 0));
  assert.deepEqual(codes(sessionApply(s, [{ opId: 't', op: 'setTempo', target: 'm0.1', usPerQuarter: 600000 }], 1)), [['E-META-NO-CHANGE']]);
  s = ok(sessionApply(s, [{ opId: 't', op: 'setTempo', target: 'm0.1', usPerQuarter: 500000 }], 1));   // 原本値への復帰は可
  assert.deepEqual(sessionProject(s).sourceMetaEdits, []);
  assert.equal(sessionHistory(s).undoDepth, 2);
  // 混合の束に同値が含まれると全体を拒否
  const m = sessionApply(s, [{ opId: 'a', op: 'setTimeSig', target: 'm0.2', numerator: 3, denominator: 4 }, { opId: 'b', op: 'setTempo', target: 'm0.6', usPerQuarter: 400000 }], 2);
  assert.deepEqual(codes(m), [['I-BATCH-NOT-APPLIED'], ['E-META-NO-CHANGE']]);
  assert.equal(m.results[0].status, 'skipped');
  // 同じ値のテンポを別の tick へ追加するのは同値変更ではない
  assert.ok(applyOperations(sessionProject(s), [{ opId: 'a', op: 'addTempo', tick: 960, usPerQuarter: 500000 }], 2).ok);
});

test('混合：トラック作成→ノート→ベロシティ→テンポ追加→拍子移動→調号を順に確定し、途中で支援設定を変えても履歴の数・順序が保たれ、順に戻る', () => {
  let s = createEditSession(open(), { clock: clock() });
  s = ok(sessionCreateTrack(s, { name: 'Melody' }, 0));
  s = ok(sessionApply(s, [{ opId: 'n', op: 'add', trackId: 't1', note: { tick: 0, dur: 480, pitch: 60, vel: 100 } }], 1));
  s = ok(sessionSetAssist(s, ASSIST, 2));
  s = ok(sessionApply(s, [{ opId: 'v', op: 'modify', target: 'n1', set: { vel: 70 } }], 3));
  s = ok(sessionApply(s, [{ opId: 't', op: 'addTempo', tick: 960, usPerQuarter: 450000 }], 4));
  s = ok(sessionSetAssist(s, { ...ASSIST, grid: { ticks: 120, step: 'grid' } }, 5));
  s = ok(sessionApply(s, [{ opId: 's', op: 'moveMeta', target: 'm0.7', tick: 2400 }], 6));
  s = ok(sessionApply(s, [{ opId: 'k', op: 'setKeySig', target: 'm0.3', sharpsFlats: 0 }], 7));
  assert.equal(sessionHistory(s).undoDepth, 6);
  const order: string[] = [];
  while (sessionHistory(s).canUndo) {
    const r = sessionUndo(s, sessionProject(s).revision);
    order.push(r.results.map((x) => x.opId).join(','));
    s = ok(r);
    assert.deepEqual(sessionProject(s).assist?.grid, { ticks: 120, step: 'grid' });
  }
  assert.deepEqual(order, ['undo:k', 'undo:s', 'undo:t', 'undo:v', 'undo:n', 'undo:track']);
  assert.deepEqual(sessionProject(s).managed, []);
  assert.ok(same(editedSourceBytes(sessionProject(s)), ORIG));
  while (sessionHistory(s).canRedo) s = ok(sessionRedo(s, sessionProject(s).revision));
  const p = sessionProject(s);
  assert.deepEqual(p.managed[0].notes.map((n) => [n.id, n.vel]), [['n1', 70]]);
  assert.equal(p.sourceMetaEdits.length, 3);
  exportOk(p);
});
