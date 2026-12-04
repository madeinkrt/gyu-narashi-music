// 試作（S0-P）操作パリティの試験。期待値は試作 HTML（work/S0-P/prototype/index.html）の動作から手で書いたもの。
// 入力方式3種・共通操作・選択と修正・指操作の判定順を、核の編集セッションを通した結果（ノート・カーソル・改訂）で確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Editor } from '../src/editor.ts';
import { OpLog } from '../src/oplog.ts';
import { pitchTap, rollEmptyTap, snapFloor, cursorStep, editStep, resizeDur, MODE_NAME, INPUT_MODES } from '../src/input.ts';
import { Roll, KEY_W } from '../src/roll.ts';
import type { RollModel } from '../src/roll.ts';
import { Timeline } from '../src/timeline.ts';
import { serializeBundle, loadBundle } from '../../core/src/index.ts';
import { tinyProject } from './helpers.ts';

function setup(): Editor {
  const e = new Editor(tinyProject(), new OpLog());
  assert.equal(e.createTrack({ channel: 3, program: null, acceptChannelShare: false }).ok, true);
  return e;
}
const notes = (e: Editor) => e.notes.map((n) => [n.tick, n.dur, n.pitch]);

// ------------------------------------------------------------------------------------------ 入力方式

test('UT-M1 入力方式は3つの独立した選択肢（確定方式・即置き・ロール直接タップ）', () => {
  assert.deepEqual([...INPUT_MODES], ['confirm', 'immediate', 'direct']);
  assert.deepEqual(INPUT_MODES.map((m) => MODE_NAME[m]), ['確定方式', '即置き', 'ロール直接タップ']);
});

test('UT-A1/A2/A3 確定方式：音高で未確定（差し替え可、モデル外）→［置く］で押した時点のカーソル・長さで確定、カーソル前進、選択しない', () => {
  const e = setup();
  const r1 = pitchTap(e, 'confirm', 74, 240);
  assert.deepEqual([r1.kind, r1.sound, r1.commit], ['pending', true, null]);
  assert.deepEqual(e.pending, { pitch: 74 });
  pitchTap(e, 'confirm', 76, 240);                         // 未確定中の別の音高で差し替え
  assert.deepEqual(e.pending, { pitch: 76 });
  assert.equal(e.notes.length, 0);                          // まだモデルに入らない
  assert.equal(e.project.revision, 1);
  const c = e.place(480);                                   // 長さを選び直してから置く（押した時点の長さ）
  assert.equal(c?.ok, true);
  assert.deepEqual(notes(e), [[0, 480, 76]]);
  assert.equal(e.cursor, 480);
  assert.equal(e.pending, null);
  assert.equal(e.selected, null);                           // 置いた音は選択しない（S0-P placePending）
  assert.equal(e.project.revision, 2);
});

test('UT-A3b 確定方式：未確定が無いときの［置く］は何もせず案内', () => {
  const e = setup();
  assert.equal(e.place(240), null);
  assert.match(e.lastReject ?? '', /未確定の音がありません/);
  assert.equal(e.project.revision, 1);
});

test('UT-A4 確定方式：ロール行のタップは置く時刻にカーソルを使い、タップの横位置は使わない', () => {
  const e = setup();
  e.setCursor(960);
  const r = rollEmptyTap(e, 'confirm', 72, 3000, 240, 120);
  assert.equal(r.kind, 'pending');
  assert.equal(e.place(240)?.ok, true);
  assert.deepEqual(notes(e), [[960, 240, 72]]);
  assert.equal(e.cursor, 1200);
});

test('UT-B1 即置き：音高タップでカーソル位置へ即確定・カーソル前進（1音1タップ、未確定なし）。鍵盤でもロール行でも同じ', () => {
  const e = setup();
  const r1 = pitchTap(e, 'immediate', 74, 240);
  assert.deepEqual([r1.kind, r1.sound, r1.commit?.ok], ['placed', true, true]);
  assert.equal(e.pending, null);
  rollEmptyTap(e, 'immediate', 76, 5000, 240, 120);         // ロール行：横位置は使わない
  pitchTap(e, 'immediate', 78, 480);
  assert.deepEqual(notes(e), [[0, 240, 74], [240, 240, 76], [480, 480, 78]]);
  assert.equal(e.cursor, 960);
  assert.equal(e.history.undoDepth, 4); // 各音が1つの確定（＋トラック作成の1単位。旧期待値 3）
});

test('UT-B1b 即置き：重なりで拒否されたら未確定を残さず、カーソルも進めない（改訂不変）', () => {
  const e = setup();
  pitchTap(e, 'immediate', 74, 480);
  e.setCursor(240);
  const rev = e.project.revision;
  const r = pitchTap(e, 'immediate', 74, 480);
  assert.equal(r.kind, 'rejected');
  assert.ok(r.commit?.issues.some((i) => i.code === 'E-OVERLAP'));
  assert.deepEqual([e.cursor, e.pending, e.project.revision], [240, null, rev]);
});

test('UT-C1 ロール直接タップ：タップ位置（スナップで切り捨て）・行の音高・選択中の長さで確定、カーソル＝置いた音の終わり', () => {
  const e = setup();
  e.setCursor(0);
  const r = rollEmptyTap(e, 'direct', 79, 1000.7, 240, 120);   // 1000.7 → 960（16分で切り捨て）
  assert.deepEqual([r.kind, r.sound], ['placed', true]);
  assert.deepEqual(notes(e), [[960, 240, 79]]);
  assert.equal(e.cursor, 1200);
  rollEmptyTap(e, 'direct', 81, 479.9, 480, 480);              // 4分スナップ：479.9 → 0
  assert.deepEqual(notes(e), [[0, 480, 81], [960, 240, 79]]);
  assert.equal(e.cursor, 480);
  rollEmptyTap(e, 'direct', 83, 1777.9, 120, 0);               // スナップ オフ：1 tick で切り捨て
  assert.deepEqual(notes(e).at(-1), [1777, 120, 83]);
  assert.equal(e.pending, null);
});

test('UT-C1b ロール直接タップ：拒否（重なり）では試聴しない・カーソル不変', () => {
  const e = setup();
  rollEmptyTap(e, 'direct', 79, 0, 480, 120);
  e.setCursor(2000);
  const r = rollEmptyTap(e, 'direct', 79, 250, 240, 120);
  assert.deepEqual([r.kind, r.sound, e.cursor, e.notes.length], ['rejected', false, 2000, 1]);
});

test('UT-C2 ロール直接タップ中の鍵盤は試聴だけ（ノート・カーソル・未確定を変えない）', () => {
  const e = setup();
  e.setCursor(480);
  const r = pitchTap(e, 'direct', 74, 240);
  assert.deepEqual([r.kind, r.sound], ['audition', true]);
  assert.deepEqual([e.notes.length, e.cursor, e.pending, e.project.revision], [0, 480, null, 1]);
});

test('UT-M3 3方式で同じ短い音列を入力：音高・開始・長さ・カーソルの比較（違いは置く位置の決め方だけ）', () => {
  const seq: [number, number][] = [[74, 480], [76, 240], [78, 240]];
  const a = setup(); for (const [p, l] of seq) { pitchTap(a, 'confirm', p, l); a.place(l); }
  const b = setup(); for (const [p, l] of seq) pitchTap(b, 'immediate', p, l);
  const c = setup(); let t = 0; for (const [p, l] of seq) { rollEmptyTap(c, 'direct', p, t + 30, l, 120); t += l; }
  const want = [[0, 480, 74], [480, 240, 76], [720, 240, 78]];
  assert.deepEqual(notes(a), want); assert.deepEqual(notes(b), want); assert.deepEqual(notes(c), want);
  assert.deepEqual([a.cursor, b.cursor, c.cursor], [960, 960, 960]);
  // 直接タップはカーソルと無関係な位置にも置ける（即置きとの違い）
  const d = setup(); d.setCursor(0); rollEmptyTap(d, 'direct', 74, 1930, 240, 120);
  const f = setup(); f.setCursor(0); rollEmptyTap(f, 'immediate', 74, 1930, 240, 120);
  assert.deepEqual([notes(d)[0][0], notes(f)[0][0]], [1920, 0]);
});

// ------------------------------------------------------------------------------------------ 共通操作

test('UT-K1 休符：ノートを作らず長さ分カーソルを進める（未確定はカーソルに付いて動く）', () => {
  const e = setup();
  pitchTap(e, 'confirm', 74, 240);
  e.rest(480);
  assert.deepEqual([e.cursor, e.notes.length, e.project.revision], [480, 0, 1]);
  assert.equal(e.place(240)?.ok, true);
  assert.deepEqual(notes(e), [[480, 240, 74]]);
});

test('UT-K2 ⌫：置いた音の記録の最後を消してカーソルをその始まりへ。記録が尽きたら何もしない（カーソルも戻さない）', () => {
  const e = setup();
  pitchTap(e, 'immediate', 74, 240);                  // n1 0
  rollEmptyTap(e, 'direct', 76, 1920, 240, 120);      // n2 1920（直接タップ）
  pitchTap(e, 'immediate', 78, 240);                  // n3 2160（カーソルは n2 の終わり）
  e.setCursor(5000);                                   // カーソルが離れていても対象は「最後に置いた音」
  pitchTap(e, 'confirm', 60, 240);                     // 未確定を作っておく
  assert.equal(e.back()?.ok, true);
  assert.deepEqual([notes(e), e.cursor, e.pending], [[[0, 240, 74], [1920, 240, 76]], 2160, null]);
  assert.equal(e.back()?.ok, true);
  assert.equal(e.cursor, 1920);
  assert.equal(e.back()?.ok, true);
  assert.deepEqual([e.notes.length, e.cursor], [0, 0]);
  e.setCursor(960);
  assert.equal(e.back(), null);                        // 記録なし
  assert.match(e.lastReject ?? '', /戻せる音がありません/);
  assert.equal(e.cursor, 960);
});

test('UT-K2b ⌫：取り消し等で既に無い音は記録から飛ばし、その前に置いた音を対象にする。修正タブの削除とは別', () => {
  const e = setup();
  pitchTap(e, 'immediate', 74, 240);                  // n1
  pitchTap(e, 'immediate', 76, 240);                  // n2
  e.undo();                                            // n2 の追加を取り消す
  assert.equal(e.back()?.ok, true);                    // n1 が対象
  assert.deepEqual([e.notes.length, e.cursor], [0, 0]);
  // 手で選んで消した音（修正タブの削除）も記録から外れる
  pitchTap(e, 'immediate', 74, 240); pitchTap(e, 'immediate', 76, 240);
  e.select(e.notes[1].id); e.deleteSelected();
  assert.equal(e.back()?.ok, true);
  assert.equal(e.notes.length, 0);
});

test('UT-K3 ＋伸ばす：最後に置いた音を選択中の長さだけ延長し、カーソル＝新しい終わり。記録が無ければ何もしない', () => {
  const e = setup();
  assert.equal(e.extend(240), null);
  assert.match(e.lastReject ?? '', /伸ばせる音がありません/);
  pitchTap(e, 'immediate', 74, 480);
  e.setCursor(3000);
  assert.equal(e.extend(240)?.ok, true);
  assert.deepEqual([notes(e), e.cursor], [[[0, 720, 74]], 720]);
  assert.equal(e.extend(480)?.ok, true);               // 続けて伸ばせる
  assert.deepEqual([notes(e), e.cursor], [[[0, 1200, 74]], 1200]);
});

test('UT-K4/K6 カーソルの刻みとルーラーの切り捨て：スナップ単位（オフは 1 tick）、0 未満にしない', () => {
  assert.equal(cursorStep(120), 120);
  assert.equal(cursorStep(0), 1);
  assert.equal(snapFloor(359, 120), 240);
  assert.equal(snapFloor(360, 120), 360);
  assert.equal(snapFloor(359.9, 0), 359);
  assert.equal(snapFloor(-5, 120), 0);
  const e = setup();
  e.moveCursor(-cursorStep(120));
  assert.equal(e.cursor, 0);
  e.moveCursor(cursorStep(120)); e.moveCursor(cursorStep(120));
  assert.equal(e.cursor, 240);
});

// ------------------------------------------------------------------------------------------ 選択・修正

test('UT-S2 前の音／次の音：開始時刻→音高の順、未選択なら次＝最初・前＝最後、端で止まる', () => {
  const e = setup();
  rollEmptyTap(e, 'direct', 70, 480, 240, 120);   // n1
  rollEmptyTap(e, 'direct', 75, 0, 240, 120);     // n2
  rollEmptyTap(e, 'direct', 72, 0, 240, 120);     // n3（同時刻・低い）
  e.selectAdjacent(1); assert.equal(e.selected, 'n3');
  e.selectAdjacent(1); assert.equal(e.selected, 'n2');
  e.selectAdjacent(1); assert.equal(e.selected, 'n1');
  e.selectAdjacent(1); assert.equal(e.selected, 'n1');
  e.select(null); e.selectAdjacent(-1); assert.equal(e.selected, 'n1');
});

test('UT-S3 削除：選択中の1音だけ。未選択なら案内して何もしない', () => {
  const e = setup();
  pitchTap(e, 'immediate', 74, 240); pitchTap(e, 'immediate', 76, 240);
  const rev = e.project.revision;
  assert.equal(e.deleteSelected(), null);
  assert.match(e.lastReject ?? '', /選択されていません/);
  assert.equal(e.project.revision, rev);
  e.select('n1');
  assert.equal(e.deleteSelected()?.ok, true);
  assert.deepEqual(notes(e), [[240, 240, 76]]);
});

test('UT-S4/S5 修正 ±：音高は±1、位置・長さはグリッド＝スナップ（オフは 1 tick）、細かく＝1 tick。ID・vel 保持', () => {
  assert.equal(editStep('grid', 120), 120);
  assert.equal(editStep('grid', 0), 1);
  assert.equal(editStep('fine', 120), 1);
  const e = setup();
  pitchTap(e, 'immediate', 74, 480);
  e.select('n1');
  e.nudgePitch(-1, 'off', { tonic: 0, kind: 'major' }, false);
  e.nudgeTick(editStep('grid', 120));
  e.nudgeTick(editStep('fine', 120));
  e.nudgeDur(-editStep('grid', 120));
  e.nudgeDur(editStep('grid', 0));
  assert.deepEqual(e.note('n1'), { id: 'n1', tick: 121, dur: 361, pitch: 73, vel: 100 });
});

test('UT-S9 つまみの長さ：終わりの位置をスナップで四捨五入、始まり＋スナップ以上（オフは 1 tick）', () => {
  assert.equal(resizeDur(130, 240, 100, 120), 480 - 130);   // 終わり 370+100=470 → 480
  assert.equal(resizeDur(0, 240, -1000, 120), 120);         // 下限＝始まり＋120
  assert.equal(resizeDur(0, 240, 10.4, 0), 250);
  assert.equal(resizeDur(5, 10, -100, 0), 1);
});

// ------------------------------------------------------------------------------------------ 指操作の判定順（Roll を最小の代用品で駆動）

type Ev = { pointerId: number; clientX: number; clientY: number; preventDefault(): void };
function fakeCanvas(width: number, height: number) {
  const h: Record<string, (e: Ev) => void> = {};
  const ctx = new Proxy({}, { get: () => () => ({ width: 0 }), set: () => true });
  return { h, el: { getContext: () => ctx, addEventListener: (k: string, f: (e: Ev) => void) => { h[k] = f; }, setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }), width: 0, height: 0 } };
}
function rollFor(e: Editor) {
  const cv = fakeCanvas(600, 300), rl = fakeCanvas(600, 24);
  const calls: [string, ...unknown[]][] = [];
  const model: RollModel = { timeline: new Timeline(e.project.source), source: [], managed: e.notes, managedChannel: 3, selected: e.selected, cursor: e.cursor,
    pending: null, pendingLen: 240, scaleMode: 'off', scale: { tonic: 0, kind: 'major' }, playTick: null, loopEnd: 3840, preview: null };
  const roll = new Roll(cv.el as unknown as HTMLCanvasElement, rl.el as unknown as HTMLCanvasElement, model, {
    tapRuler: (t) => calls.push(['ruler', t]), tapNote: (id) => calls.push(['note', id]), tapEmpty: (p, t) => calls.push(['empty', p, t]),
    tapKeys: (p) => calls.push(['keys', p]), dragMove: (id, dt, dp, fin) => calls.push(['move', id, dt, dp, fin]),
    dragResize: (id, dt, fin) => calls.push(['resize', id, dt, fin]), dragCancel: (r) => calls.push(['cancel', r]), log: () => {},
  });
  Object.assign(roll as unknown as { w: number; h: number }, { w: 600, h: 300 });
  roll.ppt = 0.5; roll.rowH = 20; roll.scrollX = 0; roll.scrollY = (127 - 80) * 20;   // 行 80 が y=0、74 が y=120
  const ev = (id: number, x: number, y: number): Ev => ({ pointerId: id, clientX: x, clientY: y, preventDefault() {} });
  const sync = () => { roll.model = { ...roll.model, managed: e.notes, selected: e.selected }; };
  const tap = (x: number, y: number, x2 = x, y2 = y) => { sync(); cv.h.pointerdown(ev(1, x, y)); if (x2 !== x || y2 !== y) cv.h.pointermove(ev(1, x2, y2)); cv.h.pointerup(ev(1, x2, y2)); };
  return { roll, calls, cv, rl, ev, tap, sync };
}

test('UT-G6/G7 タップ：ノート（広げた判定を含む）は選択、空白は（指を置いた位置の）行の音高と tick を渡す', () => {
  const e = setup();
  rollEmptyTap(e, 'direct', 74, 0, 240, 120);                 // n1：x 34〜154、y 120〜140
  const r = rollFor(e);
  r.tap(80, 130);                                              // 見た目の中
  r.tap(80, 148);                                              // 見た目の外・広げた判定（中心 130±22）の中
  r.tap(400, 61, 404, 63);                                     // 空白（閾値未満の動きはタップ、位置は指を置いた所）
  assert.deepEqual(r.calls, [['note', 'n1'], ['note', 'n1'], ['empty', 77, (400 - KEY_W) / 0.5]]);
});

test('UT-S1 当たり判定：見た目の中が最優先（重なりは短い方）、無ければ広げた判定の中で中心線（横の線分）に最も近いノート', () => {
  const e = setup();
  rollEmptyTap(e, 'direct', 74, 0, 960, 120);                  // n1 長い：x 34〜514、y 120〜140（中心線 y130）
  rollEmptyTap(e, 'direct', 72, 0, 120, 120);                  // n2 短い・2行下：x 34〜94、y 160〜180（中心線 y170）
  rollEmptyTap(e, 'direct', 76, 0, 1920, 120);                 // n3 長い
  rollEmptyTap(e, 'direct', 76, 1920, 60, 120);                // n4 短い（n3 の直後、同じ行）
  const r = rollFor(e);
  assert.equal(r.roll.hitNote(60, 130)?.id, 'n1');             // 見た目の中
  // 見た目の外・両方の広げた判定の中：中心線までの距離（n1 19、n2 21）で n1。中心点までの距離なら n2 になる位置
  assert.equal(r.roll.hitNote(60, 149)?.id, 'n1');
  assert.equal(r.roll.hitNote(60, 151)?.id, 'n2');             // n1 21、n2 19
  assert.equal(r.roll.hitNote(300, 155), null);                // どの広げた判定にも入らない
  // 見た目が重なる場合は短い方（n3 の終わり＝n4 の始まりの境界線上）
  const x = r.roll.tickToX(1920), y = r.roll.pitchToY(76) + 10;
  assert.equal(r.roll.hitNote(x, y)?.id, 'n4');
});

test('UT-G2/G3/G4 ドラッグ：選択中のつまみ＝長さ、選択中ノートの広げた矩形＝移動、それ以外（未選択ノート上を含む）＝スクロール。離したとき1回だけ確定', () => {
  const e = setup();
  rollEmptyTap(e, 'direct', 74, 0, 240, 120);                  // n1：x 34〜154、つまみ x 154〜182
  rollEmptyTap(e, 'direct', 76, 480, 240, 120);                // n2：x 274〜394、y 80〜100
  e.select('n1');
  const r = rollFor(e);
  r.tap(168, 130, 168 + 60, 130);                              // つまみ → 長さ +120 tick
  r.tap(80, 147, 140, 107);                                    // 本体（広げた矩形）→ 移動 +120 tick、+2 行
  const sx0 = r.roll.scrollX;
  r.tap(300, 90, 250, 90);                                     // 未選択の n2 の上から → スクロール
  const kinds = r.calls.map((c) => c[0]);
  assert.deepEqual(kinds.filter((k) => k !== 'move' && k !== 'resize'), []);   // 選択・入力は起きない
  assert.deepEqual(r.calls.filter((c) => c.at(-1) === true), [['resize', 'n1', 120, true], ['move', 'n1', 120, 2, true]]);
  assert.ok(r.roll.scrollX > sx0);
  assert.equal(e.project.revision, 3);                         // Roll 自体はデータを変えない
});

test('UT-G1 2本指：ピンチ（中点を保って拡縮）。進行中のドラッグは取り消し、指が残ってもタップにしない', () => {
  const e = setup();
  rollEmptyTap(e, 'direct', 74, 0, 240, 120);
  e.select('n1');
  const r = rollFor(e);
  r.sync();
  r.cv.h.pointerdown(r.ev(1, 80, 130));
  r.cv.h.pointermove(r.ev(1, 100, 130));                       // 本体の移動が始まる
  r.cv.h.pointerdown(r.ev(2, 300, 130));                       // 2本目 → ピンチ
  const mid = (100 + 300) / 2, anchor = (mid - KEY_W + r.roll.scrollX) / r.roll.ppt;   // ピンチ開始時点の値（scrollX=0）
  r.cv.h.pointermove(r.ev(2, 520, 130));                       // 指の間隔 220 → 420
  r.cv.h.pointerup(r.ev(2, 520, 130));
  r.cv.h.pointerup(r.ev(1, 100, 130));
  assert.deepEqual(r.calls.map((c) => c[0]), ['move', 'cancel']);
  assert.ok(r.roll.ppt > 0.9);
  assert.ok(Math.abs((mid - KEY_W + r.roll.scrollX) / r.roll.ppt - anchor) < 1e-6);
});

test('UT-G5 左の鍵盤列のタップは試聴だけ（選択・入力にしない）', () => {
  const e = setup();
  const r = rollFor(e);
  r.tap(10, 125);
  assert.deepEqual(r.calls, [['keys', 74]]);
});

test('UT-G8 ルーラー：タップ＝その位置の tick（呼び出し側で切り捨て）、8px 以上のドラッグ＝横スクロール（カーソルを動かさない）', () => {
  const e = setup();
  const r = rollFor(e);
  r.rl.h.pointerdown(r.ev(5, 254, 10)); r.rl.h.pointerup(r.ev(5, 256, 10));
  r.roll.scrollX = 100;
  r.rl.h.pointerdown(r.ev(6, 300, 10)); r.rl.h.pointermove(r.ev(6, 260, 10)); r.rl.h.pointerup(r.ev(6, 260, 10));
  r.rl.h.pointerdown(r.ev(7, 20, 10)); r.rl.h.pointerup(r.ev(7, 20, 10));   // 鍵盤列の上は無視
  assert.deepEqual(r.calls, [['ruler', (254 - KEY_W) / 0.5]]);
  assert.equal(r.roll.scrollX, 140);
});

// ------------------------------------------------------------------------------------------ 保存との接点

test('UT-SV 3方式・⌫・＋伸ばす・修正の結果は核のプロジェクトにあり、束の往復で同じノート・ID に戻る（未確定は入らない）', () => {
  const e = setup();
  pitchTap(e, 'confirm', 74, 480); e.place(480);
  pitchTap(e, 'immediate', 76, 240);
  rollEmptyTap(e, 'direct', 79, 1930, 240, 120);
  e.extend(240);
  pitchTap(e, 'immediate', 60, 240); e.back();
  e.select('n2'); e.nudgeTick(1);
  pitchTap(e, 'confirm', 90, 240);                              // 未確定のまま
  const b = serializeBundle(e.project);
  assert.equal(b.ok, true);
  const back = loadBundle(b.files as Record<string, Uint8Array>);
  assert.equal(back.ok, true);
  const t = back.project?.managed[0];
  assert.deepEqual(t?.notes.map((n) => [n.id, n.tick, n.dur, n.pitch]), [['n1', 0, 480, 74], ['n2', 481, 240, 76], ['n3', 1920, 480, 79]]);
  assert.equal(back.project?.revision, e.project.revision);
});
