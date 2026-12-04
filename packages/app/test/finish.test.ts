// S0 仕上げ：アプリ層の新規要求の単体試験（DOM を使わない部分）。
// F02・F07 支援設定（共通グリッド・移行・既定値・核での確定・履歴対象外）、F04 ベロシティ、F05 トラック作成の取り消し、F06 modifiedAt（制御できる時計）、
// F10・F11・F14 テンポ・拍子・調号シートの計画と確定。画面の操作（F01 試聴、F09 既定方式、HTTPS・SW）は通し試験（e2e）で確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serializeBundle, loadBundle, exportSong, readSmf, editedSource, decodeManagedTrack } from '../../core/src/index.ts';
import type { AssistSettings } from '../../core/src/index.ts';
import { Editor } from '../src/editor.ts';
import { OpLog } from '../src/oplog.ts';
import { Timeline } from '../src/timeline.ts';
import { metaRows, planMeta, initialInputs, parseTick } from '../src/tempo.ts';
import { defaultAssist, migrateLegacyAssist, lenTicks } from '../src/assistui.ts';
import { diffManaged } from '../src/model.ts';
import { tinyProject } from './helpers.ts';

function clock() { let t = Date.parse('2026-12-04T12:00:00Z'); return () => { const s = new Date(t).toISOString(); t += 1000; return s; }; }
const ed = (c = clock()) => new Editor(tinyProject(), new OpLog(), c);
const withTrack = () => { const e = ed(); assert.ok(e.createTrack({ channel: 3, program: null, acceptChannelShare: false }).ok); return e; };

// ------------------------------------------------------------------ F02・F07

test('F07：既定の支援設定（16分グリッド＝ppq/4、8分の入力長、刻みグリッド、スケール支援なし・主音は調号の提案）', () => {
  const p = tinyProject();
  const tl = new Timeline(p.source);
  assert.deepEqual(defaultAssist(tl.ppq, tl.keySigAt(0)), { scale: { mode: 'off', tonic: 2, kind: 'major' }, grid: { ticks: 120, step: 'grid' }, stepLength: { len: 240, dotted: false, triplet: false } });
});

test('F02（Q-1）：旧版の画面設定の移行は位置のスナップ（snapPos）を共通グリッドに採る。旧値の無い項目は既定値、別項目（長さスナップ）は使わない', () => {
  const def = defaultAssist(480, null);
  const a = migrateLegacyAssist({ snapPos: 240, snapLen: 60, len: 960, dotted: false, triplet: true, step: 'fine', scaleMode: 'snap', scale: { tonic: 9, kind: 'minor' }, mode: 'confirm' }, def);
  assert.deepEqual(a, { scale: { mode: 'snap', tonic: 9, kind: 'minor' }, grid: { ticks: 240, step: 'fine' }, stepLength: { len: 960, dotted: false, triplet: true } });
  assert.deepEqual(migrateLegacyAssist({ snapPos: 0, snapLen: 120 }, def).grid, { ticks: 0, step: 'grid' });           // オフ（0）も位置の値
  assert.deepEqual(migrateLegacyAssist({}, def), def);                                                                   // 旧値なし→既定
  assert.deepEqual(migrateLegacyAssist({ snapPos: -1, len: 0, dotted: true, triplet: true, scaleMode: 'x', scale: { tonic: 13 } }, def), def);   // 不正→既定
  // ステップ長（入力長：長さ・付点・3連）と刻み（グリッド側）は独立（Q-3）
  assert.equal(lenTicks({ ...def, stepLength: { len: 480, dotted: true, triplet: false } }), 720);
  assert.equal(lenTicks({ ...def, stepLength: { len: 480, dotted: false, triplet: true } }), 320);
});

test('F07（Q-2）：支援設定の変更は核で確定（改訂・modifiedAt が進み保存の対象）。取り消し・やり直しの履歴を変えず、取り消しで設定は戻らない', () => {
  const e = withTrack();
  const saved: number[] = [];
  e.onCommit((c) => { if (c.ok) saved.push(c.after.revision); });
  assert.ok(e.addAt('direct', 0, 60, 240).ok);
  const h0 = e.history;
  const at0 = e.project.meta.modifiedAt;
  const A: AssistSettings = { scale: { mode: 'highlight', tonic: 2, kind: 'major' }, grid: { ticks: 240, step: 'grid' }, stepLength: { len: 480, dotted: false, triplet: false } };
  const c = e.setAssist(A, 'grid');
  assert.ok(c.ok);
  assert.deepEqual(e.assist, A);
  assert.deepEqual([e.history.undoDepth, e.history.redoDepth], [h0.undoDepth, h0.redoDepth]);
  assert.equal(e.project.revision, h0.revision + 1);
  assert.ok(e.project.meta.modifiedAt > at0);
  assert.deepEqual(saved.slice(-1), [e.project.revision]);       // onCommit → 保存の依頼
  assert.ok(e.undo().ok);                                        // 直前の履歴は入力（設定ではない）
  assert.equal(e.notes.length, 0);
  assert.deepEqual(e.assist, A);
  assert.ok(e.redo().ok);
  assert.deepEqual(e.assist, A);
  // 同じ値・読み取り専用は確定しない
  assert.equal(e.setAssist(A, 'grid').ok, false);
  e.readOnly = true;
  const r = e.project.revision;
  assert.equal(e.setAssist({ ...A, grid: { ticks: 0, step: 'grid' } }, 'grid').ok, false);
  assert.equal(e.project.revision, r);
  // 束の往復で設定が残る（別のプロジェクトは独立：新しい Editor は assist なし）
  const b = serializeBundle(e.project);
  assert.ok(b.ok && b.files);
  assert.deepEqual(loadBundle(b.files).project?.assist, A);
  assert.equal(ed().assist, null);
});

// ------------------------------------------------------------------ F04

test('F04：選択ノートのベロシティ変更（setVelocity）。音高・位置・長さ・ID 不変、1確定＝1取り消し単位、再生の差分に vel、書き出しのノートオンに反映。未選択・同値は確定しない', () => {
  const e = withTrack();
  assert.ok(e.addAt('direct', 0, 60, 480).ok);
  assert.ok(e.addAt('direct', 480, 62, 480).ok);
  assert.equal(e.setVelocity(50), null);                           // 未選択
  assert.match(e.lastReject ?? '', /選択されていません/);
  e.select('n1');
  const before = e.project;
  assert.equal(e.setVelocity(100), null);                          // 同じ値は確定しない
  const c = e.setVelocity(37);
  assert.ok(c?.ok);
  assert.deepEqual(e.notes.map((n) => [n.id, n.tick, n.dur, n.pitch, n.vel]), [['n1', 0, 480, 60, 37], ['n2', 480, 480, 62, 100]]);
  assert.deepEqual([...diffManaged(before, e.project)].map(([k, v]) => [k, [...v]]), [['n1', ['vel']]]);
  const bytes = exportSong(e.project).bytes as Uint8Array;
  assert.deepEqual(decodeManagedTrack(readSmf(bytes).tracks[3]).notes.map((n) => n.vel), [37, 100]);
  for (const v of [0, 128]) { const r = e.setVelocity(v); assert.equal(r?.ok, false); assert.match(e.lastReject ?? '', /E-VEL/); }
  assert.ok(e.undo().ok);
  assert.equal(e.note('n1')?.vel, 100);
  assert.ok(e.redo().ok);
  assert.equal(e.note('n1')?.vel, 37);
});

// ------------------------------------------------------------------ F05・F06

test('F05：トラック作成の取り消しで編集対象・選択・未確定・置いた音の記録を外し、やり直しで同じトラックを編集対象に戻す', () => {
  const e = ed();
  assert.ok(e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 400000, expect: 500000 }]).ok);   // 作成前の履歴
  assert.ok(e.createTrack({ channel: 3, program: null, acceptChannelShare: false }).ok);
  assert.ok(e.addAt('direct', 0, 60, 240).ok);
  e.select('n1'); e.setPending(64);
  assert.ok(e.undo().ok);                     // 入力の取り消し
  assert.ok(e.undo().ok);                     // 作成の取り消し
  assert.deepEqual([e.trackId, e.track, e.selected, e.pending, e.placed.length, e.notes.length], [null, null, null, null, 0, 0]);
  assert.equal(e.history.undoDepth, 1);       // 作成前の履歴（テンポ）は残る
  assert.ok(e.redo().ok);
  assert.equal(e.trackId, 't1');
  assert.ok(e.redo().ok);
  assert.deepEqual(e.notes.map((n) => n.id), ['n1']);
});

test('F06：modifiedAt は核が確定ごとに更新（アプリの時計を渡す）。全削除は1回、取り消し・拒否・選択・保存の確認では変えない', () => {
  const e = withTrack();
  const t1 = e.project.meta.modifiedAt;
  assert.equal(t1, '2026-12-04T12:00:00.000Z');
  for (const [t, p] of [[0, 60], [240, 62], [480, 64]]) assert.ok(e.addAt('direct', t, p, 240).ok);
  const t2 = e.project.meta.modifiedAt;
  e.select('n2'); e.setPending(70); e.setCursor(960);
  assert.equal(e.project.meta.modifiedAt, t2);                     // 選択・未確定・カーソルでは変えない
  assert.equal(e.addAt('direct', 0, 60, 240).ok, false);           // 重なり：拒否
  assert.equal(e.project.meta.modifiedAt, t2);
  const plan = e.deleteAllPlan();
  assert.ok(plan);
  const c = e.deleteAll(plan as NonNullable<typeof plan>, 0);
  assert.ok(c?.ok);
  const t3 = e.project.meta.modifiedAt;
  assert.ok(t3 > t2);
  assert.equal(e.deleteAll(e.deleteAllPlan() as NonNullable<typeof plan>, 0), null);   // 0件：確定なし
  assert.equal(e.project.meta.modifiedAt, t3);
  assert.ok(e.undo().ok);
  assert.ok(e.project.meta.modifiedAt > t3);                       // 取り消しも新しい確定の時刻（旧日時へ戻さない）
  const r = e.project.revision;
  const tm = e.project.meta.modifiedAt;
  assert.ok(e.markPersisted(r));
  assert.equal(e.project.meta.modifiedAt, tm);                     // 保存の確認では変えない
  const b = serializeBundle(e.project);
  assert.ok(b.ok && b.files);
  assert.equal(JSON.parse(new TextDecoder().decode(b.files['project.json'])).project.modifiedAt, e.project.meta.modifiedAt);
});

// ------------------------------------------------------------------ F10・F11・F14

test('F10・F11：シートの計画：調号の値、テンポ・拍子の移動・削除・追加。触らない行は変えない。不正な位置は確定させない', () => {
  const e = ed();
  const rows = metaRows(e.project);
  const init = initialInputs(rows);
  assert.deepEqual(rows.map((r) => [r.ref, r.kind, r.editable, r.structural]), [['m0.0', 'tempo', true, true], ['m0.1', 'timesig', true, true], ['m0.2', 'keysig', true, false]]);
  const pl = planMeta(rows, { ...init, 'm0.1': { ...init['m0.1'], tick: '1920' }, 'm0.2': { sf: '-1' } }, init,
    [{ key: 'add1', kind: 'tempo', tick: '960', bpm: '90' }, { key: 'add2', kind: 'timesig', tick: '3840', num: '6', den: '8' }]);
  assert.equal(pl.valid, true);
  assert.deepEqual(pl.changes, [
    { ref: 'm0.1', kind: 'move', tick: 1920, expect: 0 },
    { ref: 'm0.2', kind: 'keysig', sharpsFlats: -1, expect: 2 },
    { ref: null, kind: 'addTempo', tick: 960, usPerQuarter: 666667 },
    { ref: null, kind: 'addTimeSig', tick: 3840, numerator: 6, denominator: 8 }]);
  const del = planMeta(rows, { ...init, 'm0.0': { ...init['m0.0'], bpm: '200', del: true } }, init);
  assert.deepEqual(del.changes, [{ ref: 'm0.0', kind: 'delete', expect: 0 }]);   // 削除の行は値の入力を使わない
  for (const t of ['-1', '1.5', 'x', '']) {
    const bad = planMeta(rows, { ...init, 'm0.0': { ...init['m0.0'], tick: t } }, init);
    assert.equal(bad.valid, false, t);
    assert.deepEqual(bad.changes, []);
  }
  assert.deepEqual(parseTick(' 960 '), { ok: true, tick: 960 });
  // F14：同じ BPM（格納値が同じ）の行は変更に含めない
  assert.deepEqual(planMeta(rows, { ...init, 'm0.0': { ...init['m0.0'], bpm: '120.0' } }, init).changes, []);
});

test('F10・F11：シートの確定は1束＝1取り消し単位。時間軸（tempoMap・小節）・調号表示が編集後の MIDI に基づき、取り消しで原本に戻る。拒否では何も変えない', () => {
  const e = withTrack();
  const r0 = e.project.revision;
  const c = e.setMeta([
    { ref: null, kind: 'addTempo', tick: 1920, usPerQuarter: 250000 },
    { ref: 'm0.1', kind: 'move', tick: 1920, expect: 0 },
    { ref: 'm0.2', kind: 'keysig', sharpsFlats: -3, expect: 2 },
  ]);
  assert.ok(c.ok, e.lastReject ?? '');
  assert.ok(c.timelineChanged);
  assert.equal(e.project.revision, r0 + 1);
  assert.equal(e.history.undoDepth, 2);
  const tl = e.timeline;
  assert.deepEqual(tl.tempos.map((t) => [t.tick, t.usPerQuarter]), [[0, 500000], [1920, 250000]]);
  assert.equal(tl.tickToSec(1920), 2);            // ♩=120：1920 tick＝2 秒
  assert.equal(tl.tickToSec(1920 + 480), 2.25);    // 以後 ♩=240：480 tick＝0.25 秒
  assert.equal(tl.keySigAt(0)?.sf, -3);
  assert.deepEqual(tl.timeSigs.map((t) => [t.tick, t.num, t.den]), [[1920, 4, 4]]);
  // 拒否（同 tick 同種の重複）：何も変えない
  const before = e.project;
  const bad = e.setMeta([{ ref: null, kind: 'addTempo', tick: 1920, usPerQuarter: 300000 }]);
  assert.equal(bad.ok, false);
  assert.match(e.lastReject ?? '', /E-META-DUPLICATE/);
  assert.equal(e.project, before);
  // F14：同じテンポ値は核でも拒否
  const same = e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 500000, expect: 500000 }]);
  assert.equal(same.ok, false);
  assert.match(e.lastReject ?? '', /E-META-NO-CHANGE/);
  assert.ok(e.undo().ok);
  assert.deepEqual(editedSource(e.project), e.project.source);
  assert.ok(e.redo().ok);
  const b = serializeBundle(e.project);
  assert.ok(b.ok && b.files);
  const back = loadBundle(b.files);
  assert.equal(back.status, 'restored');
  assert.deepEqual(new Timeline(editedSource(back.project as NonNullable<typeof back.project>)).tempos.map((t) => [t.tick, t.usPerQuarter]), [[0, 500000], [1920, 250000]]);
});
