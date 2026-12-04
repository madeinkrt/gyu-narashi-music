// 編集コマンド層：すべて編集セッションの公開 API を通り、履歴に残ること。U7（全か無か）・U8（ID 非再利用）・改訂の単調。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Editor } from '../src/editor.ts';
import { OpLog } from '../src/oplog.ts';
import { tinyProject } from './helpers.ts';

function setup(): Editor {
  const e = new Editor(tinyProject(), new OpLog());
  const c = e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  assert.equal(c.ok, true);
  return e;
}

test('トラック作成：名前 Melody・ch3・プログラムなし。作成は1つの取り消し単位（J-a。旧：履歴は空・取り消し対象外）', () => {
  const e = setup();
  assert.equal(e.track?.name, 'Melody');
  assert.equal(e.track?.channel, 3);
  assert.equal(e.track?.program, null);
  assert.equal(e.project.revision, 1);
  assert.deepEqual([e.history.canUndo, e.history.canRedo, e.history.undoDepth], [true, false, 1]);
  assert.equal(e.undo().ok, true);    // 作成の取り消し：トラックが無くなり、編集対象も外れる
  assert.deepEqual([e.project.managed.length, e.trackId, e.project.revision, e.history.canRedo], [0, null, 2, true]);
  assert.equal(e.undo().ok, false);   // E-HISTORY-EMPTY
  assert.match(e.lastReject ?? '', /E-HISTORY-EMPTY/);
  assert.equal(e.redo().ok, true);    // やり直し：同じ ID のトラックが戻り、編集対象になる
  assert.deepEqual([e.project.managed[0].trackId, e.trackId, e.project.revision], ['t1', 't1', 3]);
});

test('チャンネル共用は明示の選択が要る（E-CHANNEL-CONFIRM）、ch10 は警告', () => {
  const e = new Editor(tinyProject(), new OpLog());
  const r1 = e.createTrack({ channel: 1, program: null, acceptChannelShare: false });
  assert.equal(r1.ok, false);
  assert.ok(r1.issues.some((i) => i.code === 'E-CHANNEL-CONFIRM'));
  assert.equal(e.project.revision, 0);
  const r2 = e.createTrack({ channel: 10, program: 5, acceptChannelShare: false });
  assert.equal(r2.ok, true);
  assert.ok(r2.issues.some((i) => i.code === 'W-CHANNEL-10'));
  assert.equal(e.track?.program, 5);
});

test('ステップ入力：置く・休符・戻る・伸ばす。各確定は履歴に1単位として残る', () => {
  const e = setup();
  e.setPending(74); assert.equal(e.place(480)?.ok, true);
  e.setPending(76); assert.equal(e.place(240)?.ok, true);
  e.rest(240);
  e.setPending(78); assert.equal(e.place(480)?.ok, true);
  assert.deepEqual(e.notes.map((n) => [n.id, n.tick, n.dur, n.pitch, n.vel]), [['n1', 0, 480, 74, 100], ['n2', 480, 240, 76, 100], ['n3', 960, 480, 78, 100]]);
  assert.equal(e.cursor, 1440);
  assert.equal(e.history.undoDepth, 4); // トラック作成も1単位（旧期待値 3）
  assert.equal(e.extend(240)?.ok, true);                 // 伸ばす：n3 を 720 に
  assert.equal(e.note('n3')?.dur, 720);
  assert.equal(e.cursor, 1680);
  assert.equal(e.back(240)?.ok, true);                   // 戻る：n3 を消してカーソルを 960 へ
  assert.equal(e.note('n3'), null);
  assert.equal(e.cursor, 960);
  e.setPending(79); assert.equal(e.place(480)?.ok, true);
  assert.equal(e.notes[2].id, 'n4');                       // U8：消した n3 は再発行しない
  assert.equal(e.project.ids.nextNoteSeq, 5);
  assert.equal(e.history.undoDepth, 7); // トラック作成も1単位（旧期待値 6）
});

test('未確定ノートはモデルに入らない（保存・書出・再生本線に出ない）', () => {
  const e = setup();
  e.setPending(70);
  assert.equal(e.notes.length, 0);
  assert.equal(e.project.revision, 1);
});

test('修正：音高・位置・長さ（グリッド／1tick）、削除。vel と ID は保持', () => {
  const e = setup();
  e.setPending(74); e.place(480);
  e.select('n1');
  assert.equal(e.nudgePitch(1, 'off', { tonic: 2, kind: 'major' }, false)?.ok, true);
  assert.equal(e.note('n1')?.pitch, 75);
  assert.equal(e.nudgePitch(1, 'snap', { tonic: 2, kind: 'major' }, false)?.ok, true);   // D メジャー吸着：75→76
  assert.equal(e.note('n1')?.pitch, 76);
  assert.equal(e.nudgePitch(1, 'snap', { tonic: 2, kind: 'major' }, true)?.ok, true);    // 半音切替：76→77（スケール外）
  assert.equal(e.note('n1')?.pitch, 77);
  assert.equal(e.nudgeTick(120)?.ok, true);
  assert.equal(e.nudgeTick(1)?.ok, true);
  assert.equal(e.nudgeDur(-1)?.ok, true);
  const n = e.note('n1');
  assert.deepEqual([n?.id, n?.tick, n?.dur, n?.vel], ['n1', 121, 479, 100]);
  assert.equal(e.nudgeTick(-500)?.ok, false);            // tick < 0 は核が拒否
  assert.match(e.lastReject ?? '', /E-TICK/);
  assert.equal(e.note('n1')?.tick, 121);
  assert.equal(e.deleteSelected()?.ok, true);
  assert.equal(e.notes.length, 0);
  assert.equal(e.selected, null);
});

test('拒否時の原子性：重なりは E-OVERLAP で拒否、改訂・履歴・ノートは変わらない', () => {
  const e = setup();
  e.setPending(74); e.place(480);
  const rev = e.project.revision, depth = e.history.undoDepth, seq = e.project.ids.nextNoteSeq;
  e.setCursor(240); e.setPending(74);
  const c = e.place(480);
  assert.equal(c?.ok, false);
  assert.ok(c?.issues.some((i) => i.code === 'E-OVERLAP'));
  assert.equal(e.project.revision, rev);
  assert.equal(e.history.undoDepth, depth);
  assert.equal(e.project.ids.nextNoteSeq, seq);
  assert.equal(e.notes.length, 1);
  assert.equal(e.cursor, 240);                            // 失敗したのでカーソルは進まない
  assert.ok(e.pending);                                   // 未確定ノートは残る
  assert.doesNotMatch(e.lastReject ?? '', /n2/);          // 拒否された束の仮 ID を表示しない
});

test('取り消し・やり直し：改訂は新しい確定として進む。同じ論理ノートを同じ ID で戻す。分岐でやり直しは破棄', () => {
  const e = setup();
  e.setPending(74); e.place(480);
  e.setPending(76); e.place(480);
  e.select('n2'); e.nudgePitch(-1, 'off', { tonic: 0, kind: 'major' }, false);
  assert.equal(e.project.revision, 4);
  assert.equal(e.undo().ok, true);   // 音高の変更を戻す
  assert.equal(e.note('n2')?.pitch, 76);
  assert.equal(e.project.revision, 5);
  assert.equal(e.undo().ok, true);   // n2 の追加を戻す
  assert.equal(e.note('n2'), null);
  assert.equal(e.redo().ok, true);   // n2 を同じ ID・同じ値で戻す
  assert.deepEqual(e.note('n2'), { id: 'n2', tick: 480, dur: 480, pitch: 76, vel: 100 });
  assert.equal(e.project.revision, 7);
  assert.equal(e.history.canRedo, true);
  e.setCursor(1920); e.setPending(80); e.place(240);   // 新しい編集でやり直しの分岐を破棄
  assert.equal(e.history.canRedo, false);
  assert.equal(e.notes.find((n) => n.pitch === 80)?.id, 'n3');
  assert.equal(e.redo().ok, false);
  assert.match(e.lastReject ?? '', /E-HISTORY-EMPTY/);
  assert.equal(e.project.ids.nextNoteSeq, 4);
});

test('読み取り専用では編集しない（改訂は進まない）', () => {
  const e = setup();
  e.readOnly = true;
  e.setPending(74);
  assert.equal(e.place(480)?.ok, false);
  assert.equal(e.project.revision, 1);
});

test('操作記録：コマンド種別・対象 ID・改訂・結果・所要時間', () => {
  const log = new OpLog();
  const e = new Editor(tinyProject(), log);
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  e.setPending(74); e.place(480);
  e.undo();
  const cmds = log.of('cmd');
  assert.deepEqual(cmds.map((c) => c.ev), ['createTrack', 'place', 'undo']);
  assert.deepEqual(cmds[1].ids, ['n1']);
  assert.equal(cmds[1].baseRev, 1); assert.equal(cmds[1].resultRev, 2);
  assert.equal(typeof cmds[1].ms, 'number');
  assert.equal(log.counters.undo, 1);
});
