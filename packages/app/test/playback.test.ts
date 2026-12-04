// 再生エンジン：偽の音声時計で予約表の振る舞いを確かめる（予約ログの水準。実際に鳴ったかは言えない）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlaybackEngine, timbreFor, velGain } from '../src/playback.ts';
import type { AudioPort, Voice, Snapshot, Timbre } from '../src/playback.ts';
import { Editor } from '../src/editor.ts';
import { OpLog } from '../src/oplog.ts';
import { sourceNotes, managedNotes, channelPrograms, managedEnd } from '../src/model.ts';
import { tinyProject } from './helpers.ts';

class FakeVoice implements Voice {
  state: 'scheduled' | 'released' | 'cancelled' = 'scheduled';
  releasedAt: number | null = null;
  readonly p: { pitch: number; start: number; end: number; gain: number; timbre: Timbre };
  readonly audio: FakeAudio;
  constructor(p: { pitch: number; start: number; end: number; gain: number; timbre: Timbre }, audio: FakeAudio) { this.p = p; this.audio = audio; }
  get done(): boolean { return this.state !== 'scheduled' || this.audio.t > this.p.end + 0.5; }
  retime(end: number): void { this.p.end = Math.max(end, this.audio.t); }
  release(at: number): void { this.state = 'released'; this.releasedAt = at; this.p.end = Math.min(this.p.end, at); }
  cancel(): void { this.state = 'cancelled'; }
}
class FakeAudio implements AudioPort {
  t = 0;
  voices: FakeVoice[] = [];
  now(): number { return this.t; }
  voice(p: { pitch: number; start: number; end: number; gain: number; timbre: Timbre }): Voice { const v = new FakeVoice({ ...p }, this); this.voices.push(v); return v; }
  /** 実際に発音した（取り消されずに開始時刻を迎えた）音。 */
  sounded(): FakeVoice[] { return this.voices.filter((v) => v.state !== 'cancelled' && v.p.start <= this.t && (v.releasedAt === null || v.releasedAt >= v.p.start)); }
}

function snap(e: Editor): Snapshot {
  const p = e.project;
  const progs = channelPrograms(p);
  const timbres = new Map<number, Timbre>();
  for (const [ch, prog] of progs) timbres.set(ch, timbreFor(prog, p.managed.some((t) => t.channel === ch)));
  return { revision: p.revision, notes: [...sourceNotes(p), ...managedNotes(p)], timbres, timeline: e.timeline, loop: e.timeline.loopRange(managedEnd(p)) };
}

function setup() {
  const log = new OpLog();
  const e = new Editor(tinyProject(), log);
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  for (const [p, l] of [[74, 480], [76, 480], [78, 960]] as const) { e.setPending(p); e.place(l); }
  const a = new FakeAudio();
  const eng = new PlaybackEngine(() => a, log, { muteSource: false, muteManaged: false, loop: true });
  eng.interval = 0;
  eng.setSnapshot(snap(e));
  return { e, a, eng, log };
}

/** 時計を step 秒ずつ進めながらスケジューラを回す。 */
function run(a: FakeAudio, eng: PlaybackEngine, until: number, step = 0.025): void {
  while (a.t < until) { a.t = Math.round((a.t + step) * 1e6) / 1e6; eng.pump(); }
}

test('H27 (B)：プログラムの系統から合成音色（ch1 プログラム0→ピアノ系、ch2 プログラム33→ベース系、管理トラック無指定→リード系）', () => {
  assert.equal(timbreFor(0, false), 'piano');
  assert.equal(timbreFor(33, false), 'bass');
  assert.equal(timbreFor(null, true), 'lead');
  assert.equal(timbreFor(null, false), 'piano');
  const { e } = setup();
  const s = snap(e);
  assert.deepEqual([...s.timbres].sort((x, y) => x[0] - y[0]), [[1, 'piano'], [2, 'bass'], [3, 'lead']]);
});

test('ベロシティ→音量：(vel/127)^2 で単調増加（二値化しない）', () => {
  let prev = -1;
  for (let v = 1; v <= 127; v++) { const g = velGain(v); assert.ok(g > prev); prev = g; }
  assert.equal(velGain(127), 1);
  assert.ok(Math.abs(velGain(64) - 0.254) < 0.001);
  const { a, eng } = setup();
  eng.play(0); run(a, eng, 1);
  const g62 = a.voices.find((v) => v.p.pitch === 62)?.p.gain, g66 = a.voices.find((v) => v.p.pitch === 66)?.p.gain;
  assert.ok(g62 && g66 && g62 > g66);   // 原本の vel 100 と 50
});

test('P-1：4小節ループ20周で欠落ゼロ・二重予約ゼロ・遅延予約ゼロ（予約ログ）', () => {
  const { e, a, eng, log } = setup();
  const s = snap(e);
  const loopSec = s.timeline.tickToSec(s.loop.end);
  assert.equal(s.loop.end, 3840);           // 2小節（tiny は 2 小節の伴奏）
  eng.play(0);
  run(a, eng, 0.05 + loopSec * 20 - 0.001);
  const reserves = log.of('sched').filter((x) => x.ev === 'reserve');
  const ids = s.notes.map((n) => n.id).sort();
  for (let c = 0; c < 20; c++) {
    const got = reserves.filter((x) => String(x.key).endsWith(`#${c}`)).map((x) => String(x.key).split('#')[0]).sort();
    assert.deepEqual(got, ids, `cycle ${c}`);
  }
  assert.equal(eng.stats.duplicates, 0);
  assert.equal(eng.stats.late, 0);
  assert.equal(reserves.filter((x) => Number(String(x.key).split('#')[1]) < 20).length, ids.length * 20);
});

test('P-2：再生中に、これから鳴る音を削除すると予約を取り消し、その周回で鳴らない', () => {
  const { e, a, eng, log } = setup();
  eng.play(0); run(a, eng, 0.3);
  const s0 = snap(e);
  const start2 = 0.05 + s0.timeline.tickToSec(480);       // n2 の開始（0.55s）
  run(a, eng, start2 - 0.06);                               // 先読み窓で予約済み・未発音の状態
  assert.equal(eng.table.get('n2#0')?.state, 'scheduled');
  e.select('n2'); const c = e.deleteSelected();
  eng.onEdit(snap(e), c?.changes ?? new Map());
  assert.ok(log.of('sched').some((x) => x.ev === 'cancel' && x.key === 'n2#0'));
  run(a, eng, start2 + 0.3);
  assert.ok(!a.sounded().some((v) => v.p.pitch === 76 && v.p.start < 1.5));
});

test('P-3：発音中の音を削除するとリリースで止まり、鳴らし直さない', () => {
  const { e, a, eng, log } = setup();
  eng.play(0); run(a, eng, 0.2);                            // n1（0.05〜0.55s）が発音中
  e.select('n1'); const c = e.deleteSelected();
  eng.onEdit(snap(e), c?.changes ?? new Map());
  assert.ok(log.of('sched').some((x) => x.ev === 'release' && x.key === 'n1#0'));
  const v = a.voices.find((x) => x.p.pitch === 74);
  assert.equal(v?.state, 'released');
  run(a, eng, 1.5);
  assert.equal(a.voices.filter((x) => x.p.pitch === 74 && x.p.start < 1.5).length, 1);
});

test('P-4：発音中の音の長さを短く／長くすると終了時刻だけ付け替える', () => {
  const { e, a, eng, log } = setup();
  eng.play(0); run(a, eng, 0.2);
  e.select('n1');
  let c = e.nudgeDur(480);                                   // 480→960
  eng.onEdit(snap(e), c?.changes ?? new Map());
  const v = a.voices.find((x) => x.p.pitch === 74) as FakeVoice;
  assert.ok(Math.abs(v.p.end - (0.05 + 1.0)) < 1e-9);
  c = e.nudgeDur(-900);                                      // 960→60：新しい終了は過去→即時
  eng.onEdit(snap(e), c?.changes ?? new Map());
  assert.ok(v.p.end <= a.t + 1e-9);
  assert.equal(log.of('sched').filter((x) => x.ev === 'retime').length, 2);
  assert.equal(v.state, 'scheduled');                        // 鳴らし直しも中断もしていない（終了の付け替えだけ）
});

test('P-5：ループ境界をまたぐ次周期の予約を編集すると、次周期分を取り消して作り直す（二重発音なし）', () => {
  const { e, a, eng } = setup();
  eng.play(0);
  const s = snap(e);
  const L = s.timeline.tickToSec(s.loop.end);
  run(a, eng, 0.05 + L - 0.06);                              // 周回0の終わり。n1#1 は次周期として予約済み
  assert.equal(eng.table.get('n1#1')?.state, 'scheduled');
  assert.ok(eng.classify().nextCycle >= 1);
  e.select('n1'); const c = e.nudgePitch(1, 'off', { tonic: 0, kind: 'major' }, false);   // 74→75
  eng.onEdit(snap(e), c?.changes ?? new Map());
  run(a, eng, 0.05 + L + 0.3);
  const c1 = a.voices.filter((v) => v.state !== 'cancelled' && Math.abs(v.p.start - (0.05 + L)) < 1e-6 && (v.p.pitch === 74 || v.p.pitch === 75));
  assert.deepEqual(c1.map((v) => v.p.pitch), [75]);
  assert.equal(eng.stats.duplicates, 0);
});

test('P-6：再生中に音を追加すると次に通るときに鳴る', () => {
  const { e, a, eng } = setup();
  eng.play(0); run(a, eng, 1.2);
  e.setCursor(2880); e.setPending(81); const c = e.place(240);
  eng.onEdit(snap(e), c?.changes ?? new Map());
  run(a, eng, 0.05 + 3.0 + 0.2);                             // tick 2880 = 3.0s（120 BPM）
  assert.ok(a.sounded().some((v) => v.p.pitch === 81 && Math.abs(v.p.start - 3.05) < 1e-6));
});

test('停止・ミュート・ループ切替：全予約を解放し、残留なし。ミュート中のトラックは予約しない', () => {
  const { a, eng } = setup();
  eng.play(0); run(a, eng, 0.3);
  eng.settings.muteSource = true; eng.settingsChanged('mute-source');
  run(a, eng, 2.5);
  const after = a.voices.filter((v) => v.p.start > 0.4 && v.state !== 'cancelled');
  assert.ok(after.length > 0);
  assert.ok(after.every((v) => [74, 76, 78].includes(v.p.pitch)));
  eng.stop('user');
  assert.equal(eng.table.size, 0);
  assert.equal(eng.playing, false);
  const live = a.voices.filter((v) => v.state === 'scheduled' && v.p.end > a.t);
  assert.equal(live.length, 0);
});

test('停止：発音中の長い音もリリースする（残留なし）', () => {
  const { e, a, eng, log } = setup();
  e.setCursor(1920); e.setPending(70); e.place(1920);        // 2小節目の全音符（2.05s〜4.05s）
  eng.setSnapshot(snap(e));
  eng.play(0); run(a, eng, 2.5);
  const v = a.voices.find((x) => x.p.pitch === 70) as FakeVoice;
  assert.equal(eng.table.get(`${e.notes.find((n) => n.pitch === 70)?.id}#0`)?.state, 'sounding');
  eng.stop('user');
  assert.equal(v.state, 'released');
  assert.ok(log.of('sched').some((x) => x.ev === 'release' && x.reason === 'user'));
  const ringing = a.voices.filter((x) => x.state === 'scheduled' && x.p.start <= a.t && x.p.end > a.t);
  assert.equal(ringing.length, 0);
});

test('画面非表示相当の中断のあと、再開できる', () => {
  const { a, eng } = setup();
  eng.play(0); run(a, eng, 0.5);
  eng.stop('hidden');
  a.t += 5;
  eng.play(0); run(a, eng, a.t + 0.5);
  assert.equal(eng.playing, true);
  assert.ok(eng.stats.scheduled > 0);
  assert.equal(eng.stats.duplicates, 0);
});
