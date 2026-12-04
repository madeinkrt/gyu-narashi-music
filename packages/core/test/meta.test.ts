// 原本のテンポ・拍子イベントの値の編集（原本チャンク方式）、編集セッション・束・書き出しとの統合。
// 期待するバイト列はこのファイル内で手組みする（核の書き出し関数で期待値を作らない）。公開入口 src/index.ts だけを使う。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  importSource, readSmf, exportSong, serializeBundle, loadBundle, sha256Hex, createManagedTrack, applyOperations,
  createEditSession, sessionApply, sessionUndo, sessionRedo, sessionCreateTrack, sessionProject, sessionHistory,
  editedSource, editedSourceBytes, sourceMetaEvents,
} from '../src/index.ts';
import type { Project, EditSession } from '../src/index.ts';

const u = (...a: number[]) => Uint8Array.from(a);
const cat = (...a: Uint8Array[]) => { const o = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
const be32 = (n: number) => u((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
const chunk = (id: string, data: Uint8Array) => cat(u(...[...id].map((c) => c.charCodeAt(0))), be32(data.length), data);
const mthd = (fmt: number, n: number, div: number) => chunk('MThd', u(0, fmt, n >> 8, n & 255, div >> 8, div & 255));
const t3 = (us: number) => [(us >> 16) & 255, (us >> 8) & 255, us & 255];
const NOW = '2026-12-04T07:00:00+09:00';

/**
 * コンダクター相当のトラック（順序：0 名前、1 テンポ@0、2 拍子@0、3 調号@0、4 テキスト@480（非最小のデルタ）、5 未知メタ 0x7f@480、
 * 6 テンポ@1920、7 拍子@1920、8 終端@3840）。値を引数で変えた版を手で組む。
 */
function conductor(o: { t0?: number; ts0?: [number, number]; t1?: number; ts1?: [number, number] } = {}): Uint8Array {
  const [n0, d0] = o.ts0 ?? [4, 2];
  const [n1, d1] = o.ts1 ?? [3, 2];
  return chunk('MTrk', u(
    0x00, 0xff, 0x03, 4, 0x43, 0x4f, 0x4e, 0x44,                  // 0 名前 "COND"
    0x00, 0xff, 0x51, 3, ...t3(o.t0 ?? 500000),                    // 1 テンポ
    0x00, 0xff, 0x58, 4, n0, d0, 24, 8,                            // 2 拍子（cc=24, bb=8）
    0x00, 0xff, 0x59, 2, 2, 0,                                     // 3 調号 D メジャー
    0x80, 0x83, 0x60, 0xff, 0x01, 2, 0x68, 0x69,                   // 4 テキスト "hi"（デルタ 480 を非最小の3バイトで）
    0x00, 0xff, 0x7f, 3, 0x7d, 0x01, 0x02,                         // 5 シーケンサ固有
    0x8b, 0x20, 0xff, 0x51, 3, ...t3(o.t1 ?? 400000),              // 6 テンポ @1920（デルタ 1440）
    0x00, 0xff, 0x58, 4, n1, d1, 36, 8,                            // 7 拍子 @1920（cc=36）
    0x8f, 0x00, 0xff, 0x2f, 0,                                     // 8 終端 @3840
  ));
}
const notes = chunk('MTrk', u(0, 0xc0, 0, 0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0x40, 0, 0xff, 0x2f, 0));
const alien = chunk('XFIH', u(1, 2, 3));
const smf = (c: Uint8Array) => cat(mthd(1, 2, 480), c, alien, notes);
const ORIG = smf(conductor());

function open(bytes = ORIG): Project {
  const r = importSource(bytes, { projectId: 'pj', title: 't', now: NOW, sourceName: 'cond.mid' });
  assert.ok(r.ok && r.project);
  return r.project;
}
const setTempo = (opId: string, target: string, usPerQuarter: unknown, extra: Record<string, unknown> = {}) => ({ opId, op: 'setTempo', target, usPerQuarter, ...extra });
const setTs = (opId: string, target: string, numerator: unknown, denominator: unknown, extra: Record<string, unknown> = {}) =>
  ({ opId, op: 'setTimeSig', target, numerator, denominator, ...extra });
const codes = (r: { results: readonly { issues?: readonly { code: string }[] }[] }) => r.results.map((x) => (x.issues ?? []).map((i) => i.code));
const tempos = (p: Project) => editedSource(p).tempoMap.map((x) => [x.tick, x.usPerQuarter]);
const sigs = (p: Project) => editedSource(p).tracks.flatMap((t) => t.events.filter((e) => e.metaType === 0x58).map((e) => [e.tick, ...e.data]));
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

test('メタ1：既存テンポの値変更は、そのデータ3バイトだけを置き換える（他チャンク・他イベント・長さ不変）', () => {
  const p0 = open();
  const s0 = createEditSession(p0);
  const r = sessionApply(s0, [setTempo('t', 'm0.1', 600000, { expect: { usPerQuarter: 500000 } })], 0);
  assert.ok(r.ok, JSON.stringify(r.results));
  const p = sessionProject(r.session);
  assert.equal(p.revision, 1);
  assert.deepEqual(p.ids, p0.ids);                         // ID の採番位置は動かない
  assert.deepEqual(p.sourceMetaEdits.map((e) => [e.ref, e.data]), [['m0.1', t3(600000)]]);
  assert.deepEqual(tempos(p), [[0, 600000], [1920, 400000]]);
  assert.deepEqual(tempos(p0), [[0, 500000], [1920, 400000]]);   // 元のスナップショットは不変
  assert.equal(p.source.sha256, sha256Hex(ORIG));          // p.source は常に原本の読み取り
  const ex = exportSong(p);
  assert.ok(ex.ok && ex.bytes, JSON.stringify(ex.selfCheck));
  const want = smf(conductor({ t0: 600000 }));             // 手組みの期待値
  assert.ok(same(ex.bytes, want));
  assert.equal(ex.bytes.length, ORIG.length);
  let diff = 0;
  for (let i = 0; i < ORIG.length; i++) if (ex.bytes[i] !== ORIG[i]) diff++;
  assert.ok(diff >= 1 && diff <= 3);
  assert.deepEqual(ex.selfCheck.items.map((x) => [x.id, x.ok]), [['SC-SOURCE-CHUNKS', true], ['SC-META-SCOPE', true], ['SC-META-EVENTS', true], ['SC-L1-EDITED', true], ['SC-CLASS', true]]);
  // 読み直した全イベントの tick・順序・種別は原本と同じ
  const a = readSmf(ORIG), b = readSmf(ex.bytes);
  assert.deepEqual(b.tracks.map((t) => t.events.map((e) => [e.tick, e.order, e.kind, e.metaType, e.deltaHex])), a.tracks.map((t) => t.events.map((e) => [e.tick, e.order, e.kind, e.metaType, e.deltaHex])));
  assert.deepEqual(b.chunks.map((c) => c.sha256).slice(1), a.chunks.map((c) => c.sha256).slice(1));
});

test('メタ2：拍子の分子・分母を変え、補助値（cc・bb）は既存値を保つ。小節の解釈に使う値が変わる', () => {
  const s = createEditSession(open());
  const r = sessionApply(s, [setTs('ts', 'm0.7', 6, 8, { expect: { numerator: 3, denominator: 4 } })], 0);
  assert.ok(r.ok, JSON.stringify(r.results));
  const p = sessionProject(r.session);
  assert.deepEqual(sigs(p), [[0, 4, 2, 24, 8], [1920, 6, 3, 36, 8]]);
  const ex = exportSong(p);
  assert.ok(ex.ok && ex.bytes && same(ex.bytes, smf(conductor({ ts1: [6, 3] }))));
});

test('メタ3：テンポと拍子を1回の確定で同時に変更→1単位。取り消しで原本と同一バイト、やり直しで編集後と同一。参照は同じ', () => {
  const p0 = open();
  let s: EditSession = createEditSession(p0);
  const r = sessionApply(s, [setTempo('a', 'm0.6', 300000), setTs('b', 'm0.2', 7, 8)], 0);
  assert.ok(r.ok);
  s = r.session;
  assert.deepEqual(sessionHistory(s), { revision: 1, canUndo: true, canRedo: false, undoDepth: 1, redoDepth: 0 });
  const edited = exportSong(sessionProject(s)).bytes as Uint8Array;
  assert.ok(same(edited, smf(conductor({ t1: 300000, ts0: [7, 3] }))));
  const refs = sessionProject(s).sourceMetaEdits.map((e) => e.ref);
  const u1 = sessionUndo(s, 1);
  assert.ok(u1.ok, JSON.stringify(u1.results));
  s = u1.session;
  const pu = sessionProject(s);
  assert.equal(pu.revision, 2);                             // 取り消しも新しい確定（巻き戻さない）
  assert.deepEqual(pu.sourceMetaEdits, []);
  const exu = exportSong(pu);
  assert.ok(exu.ok && exu.bytes && same(exu.bytes, ORIG));   // 未編集に戻れば原本と全体バイト一致
  assert.deepEqual(exu.selfCheck.items.map((x) => x.id), ['SC-L1', 'SC-CLASS']);
  assert.deepEqual(u1.results.map((x) => x.opId), ['undo:b', 'undo:a']);   // 逆順
  const r1 = sessionRedo(s, 2);
  assert.ok(r1.ok);
  s = r1.session;
  assert.equal(sessionProject(s).revision, 3);
  assert.deepEqual(sessionProject(s).sourceMetaEdits.map((e) => e.ref), refs);
  assert.ok(same(exportSong(sessionProject(s)).bytes as Uint8Array, edited));
  assert.deepEqual(sessionProject(s).ids, p0.ids);
});

test('メタ4：不正値・範囲外・非数・形の誤りは拒否し、状態・改訂・履歴を変えない（丸め・補正しない）', () => {
  const s = createEditSession(open());
  const bad: [unknown, string][] = [
    [setTempo('x', 'm0.1', 0), 'E-TEMPO'], [setTempo('x', 'm0.1', 0x1000000), 'E-TEMPO'], [setTempo('x', 'm0.1', -1), 'E-TEMPO'],
    [setTempo('x', 'm0.1', 500000.5), 'E-TEMPO'], [setTempo('x', 'm0.1', Number.NaN), 'E-TEMPO'], [setTempo('x', 'm0.1', Infinity), 'E-TEMPO'],
    [setTempo('x', 'm0.1', '500000'), 'E-TEMPO'], [setTempo('x', 'm0.1', null), 'E-TEMPO'],
    [setTs('x', 'm0.2', 0, 4), 'E-TIMESIG'], [setTs('x', 'm0.2', 256, 4), 'E-TIMESIG'], [setTs('x', 'm0.2', 3, 3), 'E-TIMESIG'],
    [setTs('x', 'm0.2', 3, 128), 'E-TIMESIG'], [setTs('x', 'm0.2', 3, 0), 'E-TIMESIG'], [setTs('x', 'm0.2', 2.5, 4), 'E-TIMESIG'],
    [setTempo('x', 'm0.2', 500000), 'E-TARGET-NOT-FOUND'],     // 拍子イベントにテンポ
    [setTs('x', 'm0.1', 3, 4), 'E-TARGET-NOT-FOUND'],          // テンポイベントに拍子
    [setTempo('x', 'm0.3', 500000), 'E-TARGET-NOT-FOUND'],     // 調号
    [setTempo('x', 'm0.99', 500000), 'E-TARGET-NOT-FOUND'], [setTempo('x', 'm5.1', 500000), 'E-TARGET-NOT-FOUND'],
    [setTempo('x', 'source:0', 500000), 'E-OP-SHAPE'], [setTempo('x', 'm0.01', 500000), 'E-OP-SHAPE'],
    [{ opId: 'x', op: 'setTempo', target: 'm0.1' }, 'E-OP-SHAPE'], [setTempo('x', 'm0.1', 500000, { tick: 0 }), 'E-OP-SHAPE'],
    [setTempo('x', 'm0.1', 600000, { expect: { bpm: 120 } }), 'E-OP-SHAPE'],
    [setTempo('x', 'm0.1', 600000, { expect: { usPerQuarter: 400000 } }), 'E-EXPECT-MISMATCH'],
    [setTs('x', 'm0.2', 3, 4, { expect: { numerator: 3 } }), 'E-EXPECT-MISMATCH'],
  ];
  for (const [op, code] of bad) {
    const r = sessionApply(s, [op], 0);
    assert.equal(r.ok, false, JSON.stringify(op));
    assert.equal(r.session, s);
    assert.ok(codes(r)[0].includes(code), `${JSON.stringify(op)} → ${JSON.stringify(codes(r))}`);
    assert.equal(r.resultRevision, 0);
  }
  // 基準改訂の不一致
  const rb = sessionApply(s, [setTempo('x', 'm0.1', 600000)], 3);
  assert.deepEqual(codes(rb), [['E-BASE-REVISION']]);
  // ノート操作と混ぜた束も全か無か：テンポは正しくても、後続が拒否なら何も適用しない
  const rm = sessionApply(s, [setTempo('ok', 'm0.1', 600000), setTs('ng', 'm0.2', 5, 5)], 0);
  assert.equal(rm.ok, false);
  assert.deepEqual(rm.results.map((x) => x.status), ['skipped', 'rejected']);
  assert.deepEqual(sessionProject(s).sourceMetaEdits, []);
  assert.deepEqual(sessionHistory(s), { revision: 0, canUndo: false, canRedo: false, undoDepth: 0, redoDepth: 0 });
  // 公開の applyOperations でも同じ検査（アプリは使わないが、確定関数は1つ）
  assert.deepEqual(codes(applyOperations(open(), [setTempo('x', 'm0.1', 0)], 0)), [['E-TEMPO']]);
});

test('メタ5：同じ tick に同種のイベントが複数ある・データ長が標準でない・保全のみの入力は編集しない（統合・削除もしない）', () => {
  const dup = chunk('MTrk', u(0, 0xff, 0x51, 3, ...t3(500000), 0, 0xff, 0x51, 3, ...t3(600000), 0, 0xff, 0x51, 4, 0, 0, 0, 1, 0x83, 0x60, 0xff, 0x2f, 0));
  const other = chunk('MTrk', u(0, 0xff, 0x58, 4, 4, 2, 24, 8, 0x83, 0x60, 0xff, 0x2f, 0));
  const other2 = chunk('MTrk', u(0, 0xff, 0x58, 4, 3, 2, 24, 8, 0x83, 0x60, 0xff, 0x2f, 0));
  const p = open(cat(mthd(1, 3, 480), dup, other, other2));
  const s = createEditSession(p);
  assert.deepEqual(codes(sessionApply(s, [setTempo('x', 'm0.0', 700000)], 0)), [['E-META-AMBIGUOUS']]);
  assert.deepEqual(codes(sessionApply(s, [setTempo('x', 'm0.1', 700000)], 0)), [['E-META-AMBIGUOUS']]);
  assert.deepEqual(codes(sessionApply(s, [setTempo('x', 'm0.2', 700000)], 0)), [['E-TARGET-NOT-FOUND']]);   // FF 51 04
  assert.deepEqual(codes(sessionApply(s, [setTs('x', 'm1.0', 3, 4)], 0)), [['E-META-AMBIGUOUS']]);          // 別トラックの同 tick
  const ev = sourceMetaEvents(p);
  assert.ok(ev.every((e) => !e.editable && e.reason));
  // 保全のみ（終端なし）
  const pres = importSource(cat(mthd(1, 1, 480), chunk('MTrk', u(0, 0xff, 0x51, 3, ...t3(500000)))), { projectId: 'q', title: 'q', now: NOW, sourceName: 'q.mid' });
  assert.ok(pres.project);
  assert.deepEqual(codes(sessionApply(createEditSession(pres.project), [setTempo('x', 'm0.0', 600000)], 0)), [['E-INPUT-PRESERVE-ONLY']]);
});

test('メタ6：元の値へ戻すと編集の記録が空になり、書き出しは原本と全体バイト一致（no-op は原本を返す）', () => {
  let s = createEditSession(open());
  s = sessionApply(s, [setTempo('a', 'm0.1', 600000)], 0).session;
  const r = sessionApply(s, [setTempo('b', 'm0.1', 500000, { expect: { usPerQuarter: 600000 } })], 1);
  assert.ok(r.ok);
  const p = sessionProject(r.session);
  assert.deepEqual(p.sourceMetaEdits, []);
  assert.equal(editedSource(p), p.source);
  assert.ok(same(exportSong(p).bytes as Uint8Array, ORIG));
  assert.ok(same(editedSourceBytes(p), ORIG));
  assert.equal(sessionHistory(r.session).undoDepth, 2);
});

test('メタ7：原本の値が値域外（分母 128）でも、編集後に取り消して原本の値へ戻せる', () => {
  const c = chunk('MTrk', u(0, 0xff, 0x58, 4, 4, 7, 24, 8, 0x83, 0x60, 0xff, 0x2f, 0));
  const orig = cat(mthd(1, 1, 480), c);
  let s = createEditSession(open(orig));
  const r = sessionApply(s, [setTs('a', 'm0.0', 4, 4)], 0);
  assert.ok(r.ok);
  s = r.session;
  const back = sessionUndo(s, 1);
  assert.ok(back.ok, JSON.stringify(back.results));
  assert.ok(same(exportSong(sessionProject(back.session)).bytes as Uint8Array, orig));
  assert.deepEqual(codes(sessionApply(back.session, [setTs('b', 'm0.0', 3, 128)], 2)), [['E-TIMESIG']]);   // 原本以外の値域外は拒否
});

test('メタ8：ノート編集と同じ履歴。メタとノートを交互に確定→取り消し・やり直しが1本の履歴で順に戻る', () => {
  const p0 = open();
  let s = createEditSession(p0);
  const tr = sessionCreateTrack(s, { name: 'Melody' }, 0);
  assert.ok(tr.ok);
  s = tr.session;
  s = sessionApply(s, [{ opId: 'n', op: 'add', trackId: 't1', note: { tick: 0, dur: 480, pitch: 74, vel: 100 } }], 1).session;
  s = sessionApply(s, [setTempo('t', 'm0.1', 450000)], 2).session;
  s = sessionApply(s, [{ opId: 'm', op: 'modify', target: 'n1', set: { pitch: 76 } }, setTs('ts', 'm0.7', 2, 4)], 3).session;   // 混合の束＝1単位
  assert.equal(sessionHistory(s).undoDepth, 4); // トラック作成も1単位（旧期待値 3 は作成で履歴が空になる前提）
  const ex = exportSong(sessionProject(s));
  assert.ok(ex.ok, JSON.stringify(ex.selfCheck));
  assert.deepEqual(ex.selfCheck.items.filter((x) => !x.ok), []);
  assert.ok(ex.selfCheck.items.some((x) => x.id === 'SC-PREFIX' && x.ok));
  // 原本部分は手組みの期待値（トラック数欄 3）
  const want = smf(conductor({ t0: 450000, ts1: [2, 2] }));
  want[11] = 3;
  assert.ok(same((ex.bytes as Uint8Array).subarray(0, want.length), want));
  s = sessionUndo(s, 4).session;
  assert.deepEqual(sessionProject(s).managed[0].notes.map((n) => [n.id, n.pitch]), [['n1', 74]]);
  assert.deepEqual(tempos(sessionProject(s)), [[0, 450000], [1920, 400000]]);
  assert.deepEqual(sigs(sessionProject(s))[1], [1920, 3, 2, 36, 8]);
  s = sessionUndo(s, 5).session;
  assert.deepEqual(tempos(sessionProject(s)), [[0, 500000], [1920, 400000]]);
  assert.deepEqual(sessionProject(s).managed[0].notes.map((n) => n.id), ['n1']);
  s = sessionRedo(s, 6).session;
  s = sessionRedo(s, 7).session;
  const p = sessionProject(s);
  assert.equal(p.revision, 8);
  assert.deepEqual(p.managed[0].notes.map((n) => [n.id, n.pitch]), [['n1', 76]]);
  assert.deepEqual(p.sourceMetaEdits.map((e) => e.ref), ['m0.1', 'm0.7']);
  assert.equal(p.ids.nextNoteSeq, 2);
  // J-a・K-6：トラック作成は履歴を空にせず、1単位として積む（旧期待値：作成で履歴が空になる）
  const t2 = sessionCreateTrack(s, { name: 'Melody', channel: 4 }, 8);
  assert.ok(t2.ok);
  assert.deepEqual(sessionHistory(t2.session), { revision: 9, canUndo: true, canRedo: false, undoDepth: 5, redoDepth: 0 });
  assert.deepEqual(sessionProject(t2.session).sourceMetaEdits.map((e) => e.ref), ['m0.1', 'm0.7']);
});

test('メタ9：束の往復（restored）・MIDI が勝つ読込でも編集値が保たれる。許容外の差・値域外の値は needs-decision', () => {
  let s = createEditSession(open());
  s = sessionCreateTrack(s, { name: 'Melody' }, 0).session;
  s = sessionApply(s, [{ opId: 'n', op: 'add', trackId: 't1', note: { tick: 0, dur: 480, pitch: 74, vel: 100 } }, setTempo('t', 'm0.6', 350000), setTs('ts', 'm0.2', 5, 4)], 1).session;
  const p = sessionProject(s);
  const b = serializeBundle(p);
  assert.ok(b.ok && b.files, JSON.stringify(b.issues));
  const back = loadBundle(b.files);
  assert.equal(back.status, 'restored');
  assert.ok(back.project);
  assert.deepEqual(back.project.sourceMetaEdits, p.sourceMetaEdits);
  assert.deepEqual(tempos(back.project), [[0, 500000], [1920, 350000]]);
  assert.ok(same(exportSong(back.project).bytes as Uint8Array, b.files['song.mid']));
  assert.ok(same(b.files['source/acc.mid'], ORIG));          // 原本は原本のまま保存
  const json = JSON.parse(new TextDecoder().decode(b.files['project.json']));
  assert.equal(JSON.stringify(json).includes('usPerQuarter'), false);   // project.json に値の正本を置かない
  // 読み戻した束から編集を続けられる（同じ参照）
  const s2 = createEditSession(back.project);
  assert.ok(sessionApply(s2, [setTempo('x', 'm0.6', 360000, { expect: { usPerQuarter: 350000 } })], back.project.revision).ok);
  // MIDI が勝つ：song.mid のテンポのデータを外部で書き換え（値域内）→ 編集として採る
  const song = b.files['song.mid'].slice();
  const r0 = readSmf(song);
  const ev = r0.tracks[0].events[6];
  const pos = r0.chunks[0].offset + 8 + ev.offset + ev.deltaHex.length / 2 + ev.bodyHex.length / 2 - 3;
  song.set(t3(250000), pos);
  const mw = loadBundle({ ...b.files, 'song.mid': song });
  assert.equal(mw.status, 'midi-wins');
  assert.deepEqual(tempos(mw.project as Project), [[0, 500000], [1920, 250000]]);
  // 値域外（0 µs）にされた song.mid は自動では採らない
  const zero = song.slice(); zero.set([0, 0, 0], pos);
  assert.deepEqual([loadBundle({ ...b.files, 'song.mid': zero }).status, loadBundle({ ...b.files, 'song.mid': zero }).issues[0].code], ['needs-decision', 'E-SOURCE-TRACKS-CHANGED']);
  // 編集できない位置（テキストイベント）の差は従来どおり needs-decision
  const txt = song.slice(); txt[r0.chunks[0].offset + 8 + r0.tracks[0].events[4].offset + 6] ^= 1;
  assert.equal(loadBundle({ ...b.files, 'song.mid': txt }).status, 'needs-decision');
  // 拍子の補助値（cc）の差も採らない
  const e2 = r0.tracks[0].events[2];
  const cc = song.slice(); cc[r0.chunks[0].offset + 8 + e2.offset + e2.deltaHex.length / 2 + e2.bodyHex.length / 2 - 2] = 25;
  assert.equal(loadBundle({ ...b.files, 'song.mid': cc }).status, 'needs-decision');
});

test('メタ10：一覧（sourceMetaEvents）は tick 順。テンポ・拍子・調号は編集可（旧：調号は表示のみ）。編集後の値と原本の値を区別する', () => {
  let s = createEditSession(open());
  s = sessionApply(s, [setTempo('t', 'm0.1', 600000)], 0).session;
  const ev = sourceMetaEvents(sessionProject(s));
  assert.deepEqual(ev.map((e) => [e.ref, e.tick, e.metaType, e.editable, e.edited]), [
    ['m0.1', 0, 0x51, true, true], ['m0.2', 0, 0x58, true, false], ['m0.3', 0, 0x59, true, false], ['m0.6', 1920, 0x51, true, false], ['m0.7', 1920, 0x58, true, false]]);
  assert.deepEqual(ev[0].data, t3(600000));
  assert.deepEqual(ev[0].originalData, t3(500000));
});

test('メタ11：管理トラックだけの追加（テンポ未編集）の書き出しは従来と同一の自己検証項目・バイト列', () => {
  const p0 = open();
  const tr = createManagedTrack(p0, { name: 'Melody' }, 0);
  const ex = exportSong(tr.project);
  assert.ok(ex.ok && ex.bytes);
  assert.deepEqual(ex.selfCheck.items.map((x) => x.id), ['SC-CLASS', 'SC-HEADER', 'SC-PREFIX', 'SC-APPENDED', 'SC-MANAGED-t1']);
  const want = cat(ORIG, chunk('MTrk', u(0, 0xff, 0x03, 6, ...[...'Melody'].map((c) => c.charCodeAt(0)), 0, 0xff, 0x2f, 0)));
  want[11] = 3;
  assert.ok(same(ex.bytes, want));
});
