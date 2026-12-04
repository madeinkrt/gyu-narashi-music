// 全削除の試験（制作者決定 2026-12-04 D-1a〜D-1f）。核の編集セッションを通した結果（ノート・ID・改訂・履歴）で確かめる。
// 試験 ID は作業指示書 §4.3 の DA-xx（単体で確かめる部分）。確認の表示・取消・画面の状態は通し確認（work/S0-2-delete-all/e2e）で扱う。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Editor } from '../src/editor.ts';
import { OpLog } from '../src/oplog.ts';
import { PlaybackEngine, timbreFor } from '../src/playback.ts';
import type { AudioPort, Voice, Snapshot, Timbre } from '../src/playback.ts';
import { sourceNotes, managedNotes, channelPrograms, managedEnd } from '../src/model.ts';
import { serializeBundle, loadBundle } from '../../core/src/index.ts';
import type { Project } from '../../core/src/index.ts';
import { tinyProject } from './helpers.ts';

/** 管理トラック2本（A=ch3：編集対象、B=ch4：他トラック）と、テンポの編集1件を持つ状態。A には複数小節・音高・長さのノート。 */
function setup2(log = new OpLog()): { e: Editor; a: string; b: string; log: OpLog } {
  const e = new Editor(tinyProject(), log);
  assert.equal(e.createTrack({ channel: 3, program: null, acceptChannelShare: false }).ok, true);
  const a = e.trackId as string;
  assert.equal(e.createTrack({ channel: 4, program: 5, acceptChannelShare: false }).ok, true);
  const b = e.trackId as string;
  assert.notEqual(a, b);
  // B（他トラック）に2音
  e.addAt('add', 0, 60, 480); e.addAt('add', 1920, 64, 960);
  // テンポの編集（ノート以外の情報）
  assert.equal(e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 400000, expect: 500000 }]).ok, true);
  // 編集対象を A へ（トラック切替の機能は作らない。Editor の編集対象＝trackId の経路を使う）
  e.trackId = a;
  for (const [t, p, l] of [[0, 72, 240], [240, 74, 480], [1920, 79, 120], [3840, 50, 1920], [7680, 96, 7]] as const) assert.equal(e.addAt('add', t, p, l).ok, true);
  return { e, a, b, log };
}
const vals = (p: Project, tid: string) => (p.managed.find((t) => t.trackId === tid)?.notes ?? []).map((n) => ({ ...n }));
// J-d：modifiedAt は確定ごとに核が更新するので「ノート以外不変」の比較から除く（id・title・createdAt は比べる。旧：meta 全体）
const nonNote = (p: Project) => ({ source: p.source, sourceMetaEdits: p.sourceMetaEdits, meta: { id: p.meta.id, title: p.meta.title, createdAt: p.meta.createdAt },
  tracks: p.managed.map((t) => ({ trackId: t.trackId, name: t.name, channel: t.channel, program: t.program })) });

test('DA-01/04 対象＝編集対象トラックの確定済みノート全件（表示外・非選択・複数小節を含む）。1束＝1確定、他トラック・ノート以外は不変、事前の確定は残る', () => {
  const { e, a, b } = setup2();
  const p0 = e.project;
  const h0 = e.history;
  const bBefore = vals(p0, b);
  const plan = e.deleteAllPlan();
  assert.ok(plan);
  assert.equal(plan.trackId, a);
  assert.equal(plan.trackName, 'Melody');
  assert.equal(plan.ids.length, 5);
  assert.deepEqual(plan.ids, vals(p0, a).map((n) => n.id));
  const c = e.deleteAll(plan, 0);
  assert.equal(c?.ok, true);
  assert.equal(e.notes.length, 0);
  assert.equal(vals(e.project, a).length, 0);
  assert.deepEqual(vals(e.project, b), bBefore);                       // 他トラックのノートは不変
  assert.deepEqual(nonNote(e.project), nonNote(p0));                   // 原本・テンポ編集・メタ・トラック自体は不変
  assert.equal(e.project.managed.length, 2);                           // トラックは消さない
  assert.equal(e.project.revision, p0.revision + 1);                   // 1回の確定＝改訂1つ
  assert.equal(e.history.undoDepth, h0.undoDepth + 1);                 // 履歴の単位が1つ増えるだけ
  assert.equal(c?.changes.size, 5);
  assert.ok([...(c?.changes.values() ?? [])].every((k) => k.has('delete')));
  // 事前の確定（A の5音の追加）は消えず、統合もされない：取り消し2回目で A の最後の追加が取り消される
  e.undo();
  assert.equal(e.notes.length, 5);
  e.undo();
  assert.equal(e.notes.length, 4);
});

test('DA-05 取り消し1回で全ノートが ID・音高・位置・長さ・ベロシティごと戻り、やり直し1回で再び空。繰り返しても他トラック・他イベントは不変', () => {
  const { e, a, b } = setup2();
  const before = vals(e.project, a);
  const bBefore = vals(e.project, b);
  const other0 = nonNote(e.project);
  const nextSeq = e.project.ids.nextNoteSeq;
  const plan = e.deleteAllPlan();
  assert.ok(plan);
  assert.equal(e.deleteAll(plan, 0)?.ok, true);
  for (let i = 0; i < 3; i++) {
    const u = e.undo();
    assert.equal(u.ok, true);
    assert.deepEqual([...vals(e.project, a)].sort((x, y) => x.id.localeCompare(y.id)), [...before].sort((x, y) => x.id.localeCompare(y.id)));
    assert.deepEqual(e.notes.map((n) => n.id).sort(), plan.ids.slice().sort());
    assert.deepEqual(vals(e.project, b), bBefore);
    assert.deepEqual(nonNote(e.project), other0);
    assert.equal(e.project.ids.nextNoteSeq, nextSeq);                  // ID を新しく発行しない
    const r = e.redo();
    assert.equal(r.ok, true);
    assert.equal(e.notes.length, 0);
    assert.deepEqual(vals(e.project, b), bBefore);
    assert.deepEqual(nonNote(e.project), other0);
  }
});

test('DA-06 成功後：選択を解除、カーソルを編集範囲の先頭（timeline.loopRange の start）へ、置いた音の記録を空に。未確定（モデル外）は件数に含めない', () => {
  const { e } = setup2();
  e.select(e.notes[2].id);
  e.setCursor(5000);
  e.setPending(80);                                                    // 確定方式の未確定（モデル外）
  const plan = e.deleteAllPlan();
  assert.ok(plan);
  assert.equal(plan.ids.length, 5);                                    // 未確定は数えない
  const start = e.timeline.loopRange(managedEnd(e.project)).start;
  assert.equal(start, 0);
  assert.equal(e.deleteAll(plan, start)?.ok, true);
  assert.equal(e.selected, null);
  assert.equal(e.cursor, start);
  assert.deepEqual(e.placed, []);
  // 未確定は既存の流儀のまま（モデル外。削除済みノートへの参照ではない）。扱いの新仕様は判断事項（報告書）
  assert.deepEqual(e.pending, { pitch: 80 });
});

test('DA-08 0件：案内だけ。確定・改訂・履歴・カーソル・選択・置いた音の記録は変わらない（全削除の直後にもう一度でも同じ）', () => {
  const log = new OpLog();
  const e = new Editor(tinyProject(), log);
  assert.equal(e.deleteAllPlan(), null);                               // トラック未作成：対象なし
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  const check = () => {
    const p0 = e.project, h0 = e.history, cur0 = e.cursor, sel0 = e.selected;
    const plan = e.deleteAllPlan();
    assert.ok(plan);
    assert.equal(plan.ids.length, 0);
    const applied0 = log.counters.applied, cmds0 = log.counters.commands;
    assert.equal(e.deleteAll(plan, 0), null);
    assert.match(e.lastReject ?? '', /トラック「Melody」にノートがないため/);
    assert.equal(e.project, p0);                                       // 同じプロジェクト（確定なし）
    assert.deepEqual(e.history, h0);
    assert.equal(e.cursor, cur0);
    assert.equal(e.selected, sel0);
    assert.equal(log.counters.applied, applied0);
    assert.equal(log.counters.commands, cmds0);
  };
  e.setCursor(960);
  check();
  // ノートを置いて全削除→もう一度
  e.addAt('add', 480, 70, 240); e.addAt('add', 960, 72, 240);
  const plan = e.deleteAllPlan();
  assert.ok(plan);
  assert.equal(e.deleteAll(plan, 0)?.ok, true);
  e.setCursor(480);
  check();
});

test('DA-03/09 確認後に内容が変わった（改訂・ノート・トラックの差）・読み取り専用・核の拒否では何も変えない。二重の確定もしない', () => {
  // (a) 確認の後に1音追加された → 計画と不一致で実行しない
  {
    const { e } = setup2();
    const plan = e.deleteAllPlan();
    assert.ok(plan);
    e.addAt('add', 9600, 60, 240);
    const p0 = e.project, h0 = e.history;
    e.select(e.notes[0].id); e.setCursor(100);
    assert.equal(e.deleteAll(plan, 0), null);
    assert.match(e.lastReject ?? '', /確認した後に内容が変わった/);
    assert.equal(e.project, p0); assert.deepEqual(e.history, h0);
    assert.equal(e.selected, e.notes[0].id); assert.equal(e.cursor, 100);
  }
  // (b) 編集対象トラックが変わった
  {
    const { e, b } = setup2();
    const plan = e.deleteAllPlan();
    assert.ok(plan);
    e.trackId = b;
    const p0 = e.project;
    assert.equal(e.deleteAll(plan, 0), null);
    assert.equal(e.project, p0);
  }
  // (c) 取り消しで改訂が進んだ（ノート集合も変わる）
  {
    const { e } = setup2();
    const plan = e.deleteAllPlan();
    assert.ok(plan);
    e.undo();
    const p0 = e.project;
    assert.equal(e.deleteAll(plan, 0), null);
    assert.equal(e.project, p0);
  }
  // (d) 読み取り専用（書き込み権を失った）：既存の拒否経路。部分削除なし・成功扱いなし
  {
    const { e } = setup2();
    const plan = e.deleteAllPlan();
    assert.ok(plan);
    e.readOnly = true;
    e.select(e.notes[1].id); e.setCursor(700);
    const p0 = e.project, h0 = e.history;
    const c = e.deleteAll(plan, 0);
    assert.equal(c?.ok, false);
    assert.equal(e.project, p0); assert.deepEqual(e.history, h0);
    assert.equal(e.notes.length, 5);
    assert.equal(e.selected, e.notes[1].id); assert.equal(e.cursor, 700);
    assert.match(e.lastReject ?? '', /読み取り専用/);
  }
  // (e) 同じ計画で2回確定しても2回目は不一致（改訂が進んでいる）で何もしない＝二重の確定なし
  {
    const { e } = setup2();
    const plan = e.deleteAllPlan();
    assert.ok(plan);
    assert.equal(e.deleteAll(plan, 0)?.ok, true);
    const p1 = e.project, h1 = e.history;
    assert.equal(e.deleteAll(plan, 0), null);
    assert.equal(e.project, p1); assert.deepEqual(e.history, h1);
    assert.equal(e.history.undoDepth, h1.undoDepth);
  }
});

test('DA-09 核の束は全か無か：同じ ID 群の delete 束の1件が拒否されると何も消えない（既存 API の性質の確認）', () => {
  // 核の公開入口に、全削除と同じ形の束（最後の1件だけ expect が違う）を渡し、全か無かを確かめる。本番の全削除はこの束を照合済みの値で作る。
  const { e } = setup2();
  const p0 = e.project;
  const ops = e.notes.map((n, i) => ({ opId: `deleteAll#${i}`, op: 'delete', trackId: e.trackId, target: n.id,
    expect: { tick: n.tick, dur: n.dur, pitch: n.pitch, vel: i === e.notes.length - 1 ? n.vel + 1 : n.vel } }));
  const c = (e as unknown as { apply(cmd: string, ops: unknown[]): { ok: boolean } }).apply('deleteAll', ops);
  assert.equal(c.ok, false);
  assert.equal(e.project, p0);
  assert.equal(e.notes.length, 5);
  assert.match(e.lastReject ?? '', /E-EXPECT-MISMATCH/);
});

test('DA-10 全削除後・取り消し後・やり直し後の通常編集（入力・選択・1音削除・⌫・＋伸ばす）が現行の意味で動き、古い ID で例外や誤編集がない', () => {
  const { e } = setup2();
  const plan = e.deleteAllPlan();
  assert.ok(plan);
  const oldIds = plan.ids;
  e.deleteAll(plan, 0);
  // 古い ID は記録・選択に残らない
  assert.equal(e.back(), null);                                        // 置いた音の記録は空：案内だけ
  assert.equal(e.lastReject, '戻せる音がありません');
  assert.equal(e.extend(240), null);
  e.select(oldIds[0]);                                                 // 古い ID を選んでも何も起きない
  assert.equal(e.deleteSelected(), null);
  assert.equal(e.nudgeTick(10), null);
  assert.equal(e.notes.length, 0);
  // 新規入力（確定方式・即置き相当）
  e.setPending(67); assert.equal(e.place(480)?.ok, true);
  assert.equal(e.addAt('add', e.cursor, 69, 480).ok, true);
  assert.equal(e.cursor, 960);
  assert.ok(e.notes.every((n) => !oldIds.includes(n.id)));            // 新しい ID（再利用しない）
  assert.equal(e.extend(240)?.ok, true);                               // ＋伸ばす：最後に置いた音
  assert.equal(e.notes.find((n) => n.pitch === 69)?.dur, 720);
  assert.equal(e.back()?.ok, true);                                    // ⌫：最後に置いた音
  assert.deepEqual(e.notes.map((n) => n.pitch), [67]);
  e.selectAdjacent(1); assert.equal(e.note(e.selected)?.pitch, 67);    // 選択・1音削除
  assert.equal(e.deleteSelected()?.ok, true);
  assert.equal(e.notes.length, 0);
  // 取り消しで戻した音（全削除前の音）も通常どおり選んで直せる
  const { e: f } = setup2();
  const pl = f.deleteAllPlan(); assert.ok(pl);
  f.deleteAll(pl, 0);
  f.undo();
  assert.equal(f.notes.length, 5);
  f.selectAdjacent(1);
  const sel = f.note(f.selected); assert.ok(sel);
  assert.equal(f.nudgeTick(10)?.ok, true);
  assert.equal(f.deleteSelected()?.ok, true);
  assert.equal(f.notes.length, 4);
  // 取り消し→やり直し（再び空）→⌫ は案内だけ、新規入力は動く
  const { e: g } = setup2();
  const pg = g.deleteAllPlan(); assert.ok(pg);
  g.deleteAll(pg, 0); g.undo(); g.redo();
  assert.equal(g.notes.length, 0);
  assert.equal(g.back(), null);
  assert.equal(g.addAt('add', 0, 60, 240).ok, true);
});

test('DA-11 全削除後・取り消し後・やり直し後の確定結果が束（自動保存と同じ serializeBundle）→ loadBundle で同じノート・ID・他トラックに戻る。未確定は入らない', () => {
  const { e, a, b } = setup2();
  const plan = e.deleteAllPlan(); assert.ok(plan);
  e.setPending(81);
  const round = (p: Project) => {
    const r = loadBundle(serializeBundle(p).files as Record<string, Uint8Array>);
    assert.ok(r.ok && r.project, r.status);
    return r.project as Project;
  };
  e.deleteAll(plan, 0);
  const s1 = round(e.project);
  assert.equal(vals(s1, a).length, 0);
  assert.deepEqual(vals(s1, b), vals(e.project, b));
  assert.deepEqual(s1.sourceMetaEdits, e.project.sourceMetaEdits);
  assert.equal(s1.revision, e.project.revision);
  assert.ok(!managedNotes(s1).some((n) => n.pitch === 81));
  e.undo();
  const s2 = round(e.project);
  assert.deepEqual(vals(s2, a), vals(e.project, a));
  assert.equal(vals(s2, a).length, 5);
  e.redo();
  const s3 = round(e.project);
  assert.equal(vals(s3, a).length, 0);
  assert.equal(s3.revision, e.project.revision);
});

// ------------------------------------------------------------------------------------------ 再生（偽の音声時計、予約ログの水準）

class FakeVoice implements Voice {
  state: 'scheduled' | 'released' | 'cancelled' = 'scheduled';
  readonly p: { pitch: number; start: number; end: number; gain: number; timbre: Timbre };
  readonly audio: FakeAudio;
  constructor(p: { pitch: number; start: number; end: number; gain: number; timbre: Timbre }, audio: FakeAudio) { this.p = p; this.audio = audio; }
  get done(): boolean { return this.state !== 'scheduled' || this.audio.t > this.p.end + 0.5; }
  retime(end: number): void { this.p.end = Math.max(end, this.audio.t); }
  release(at: number): void { this.state = 'released'; this.p.end = Math.min(this.p.end, at); }
  cancel(): void { this.state = 'cancelled'; }
}
class FakeAudio implements AudioPort {
  t = 0;
  voices: FakeVoice[] = [];
  now(): number { return this.t; }
  voice(p: { pitch: number; start: number; end: number; gain: number; timbre: Timbre }): Voice { const v = new FakeVoice({ ...p }, this); this.voices.push(v); return v; }
}
function snap(e: Editor): Snapshot {
  const p = e.project;
  const timbres = new Map<number, Timbre>();
  for (const [ch, prog] of channelPrograms(p)) timbres.set(ch, timbreFor(prog, p.managed.some((t) => t.channel === ch)));
  for (const t of p.managed) if (!timbres.has(t.channel)) timbres.set(t.channel, timbreFor(t.program, true));
  return { revision: p.revision, notes: [...sourceNotes(p), ...managedNotes(p)], timbres, timeline: e.timeline, loop: e.timeline.loopRange(managedEnd(p)) };
}

test('DA-07 再生中の全削除：画面と同じ順（確定→onCommit 相当の onEdit→既存の stop）で予約表0・発音中0。拒否・0件では再生を止めず、停止中の全削除は再生を始めない', () => {
  const log = new OpLog();
  const { e } = setup2(log);
  const a = new FakeAudio();
  const eng = new PlaybackEngine(() => a, log, { muteSource: false, muteManaged: false, loop: true });
  eng.interval = 0;
  eng.setSnapshot(snap(e));
  eng.play(0);
  for (let i = 0; i < 20; i++) { a.t += 0.025; eng.pump(); }
  assert.ok(eng.table.size > 0);
  // 拒否（計画の不一致）では止めない
  const stale = e.deleteAllPlan(); assert.ok(stale);
  e.addAt('add', 9600, 61, 120); eng.onEdit(snap(e), new Map());
  assert.equal(e.deleteAll(stale, 0), null);
  assert.equal(eng.playing, true);
  // 成功
  const plan = e.deleteAllPlan(); assert.ok(plan);
  const c = e.deleteAll(plan, 0);
  assert.equal(c?.ok, true);
  eng.onEdit(snap(e), c?.changes ?? new Map());
  if (eng.playing) eng.stop('delete-all');
  assert.equal(eng.playing, false);
  assert.equal(eng.table.size, 0);
  assert.equal(a.voices.filter((v) => v.state === 'scheduled' && v.p.end > a.t).length, 0);
  assert.ok(log.of('sched').some((x) => x.ev === 'stop' && x.reason === 'delete-all'));
  // 停止中の全削除（取り消し→全削除）は再生を始めない
  e.undo(); eng.setSnapshot(snap(e));
  const n0 = a.voices.length;
  const p2 = e.deleteAllPlan(); assert.ok(p2);
  assert.equal(e.deleteAll(p2, 0)?.ok, true);
  assert.equal(eng.playing, false);
  assert.equal(a.voices.length, n0);
  // 0件の全削除は再生中でも止めない（案内だけ）
  eng.setSnapshot(snap(e)); eng.play(0);
  for (let i = 0; i < 4; i++) { a.t += 0.025; eng.pump(); }
  const p3 = e.deleteAllPlan(); assert.ok(p3);
  assert.equal(p3.ids.length, 0);
  assert.equal(e.deleteAll(p3, 0), null);
  assert.equal(eng.playing, true);
  eng.stop('user');
});
