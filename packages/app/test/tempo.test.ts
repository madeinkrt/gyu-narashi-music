// テンポ・拍子の編集（画面の入力規則・コマンド・時間軸・取り消し・保存と束・再生中の確定）。
// 入力は合成コーパス（読み取り専用）と helpers の小さな SMF。期待値は手計算（核の書き出しで期待値を作らない）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readSmf, exportSong, loadBundle, serializeBundle, FILE_SONG, FILE_SOURCE, editedSource } from '../../core/src/index.ts';
import { Editor } from '../src/editor.ts';
import { OpLog } from '../src/oplog.ts';
import { Timeline } from '../src/timeline.ts';
import { metaRows, planMeta, initialInputs, parseBpm, parseTimeSig } from '../src/tempo.ts';
import { Saver } from '../src/saver.ts';
import type { Persister } from '../src/saver.ts';
import type { StoredProject, SaveOutcome } from '../src/storage.ts';
import { zipStore, unzipStore } from '../src/zip.ts';
import { PlaybackEngine, timbreFor } from '../src/playback.ts';
import type { AudioPort, Voice, Snapshot, Timbre } from '../src/playback.ts';
import { sourceNotes, managedNotes, channelPrograms, managedEnd } from '../src/model.ts';
import { load, tinyProject, tinySmf, corpus } from './helpers.ts';

const ed = (p = tinyProject()) => new Editor(p, new OpLog());
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

test('テンポ1：BPM 入力→格納値の変換は決定的（round(60e6/BPM)）。範囲・形式の不正は理由つきで拒否、丸めた値を明示', () => {
  assert.deepEqual(parseBpm('120'), { ok: true, us: 500000, stored: '120.000', differs: false });
  assert.deepEqual(parseBpm(' 96.5 '), { ok: true, us: 621762, stored: '96.500', differs: true });   // 60e6/96.5=621761.66 → 621762
  assert.equal((parseBpm('121.5') as { us: number }).us, 493827);
  for (const bad of ['', 'abc', '120bpm', '-120', '3.99', '1000', '120.1234', '1e2', 'NaN', 'Infinity', '0']) assert.equal(parseBpm(bad).ok, false, bad);
  assert.equal(parseBpm('4').ok, true);
  assert.equal(parseBpm('999.999').ok, true);
  assert.deepEqual(parseTimeSig('6', '8'), { ok: true, numerator: 6, denominator: 8 });
  for (const [n, d] of [['0', '4'], ['256', '4'], ['3', '3'], ['3', '128'], ['x', '4'], ['3.5', '4'], ['', '4']]) assert.equal(parseTimeSig(n, d).ok, false, `${n}/${d}`);
});

test('テンポ2：シートの行（S-1 と同じ構成の小さな SMF）：テンポ・拍子・調号は編集可（旧：調号は表示のみ）。触っていない行は変更にしない', () => {
  const e = ed();
  const rows = metaRows(e.project);
  assert.deepEqual(rows.map((r) => [r.ref, r.kind, r.editable, r.current]), [['m0.0', 'tempo', true, '♩=120.000（500000 µs）'], ['m0.1', 'timesig', true, '4/4'], ['m0.2', 'keysig', true, 'D major']]);
  const init = initialInputs(rows);
  // テンポ・拍子は位置（tick）も編集できる、調号はシャープ・フラットの数（sf）を持つ（旧：bpm／num・den だけ）
  assert.deepEqual(init, { 'm0.0': { bpm: '120', tick: '0' }, 'm0.1': { num: '4', den: '4', tick: '0' }, 'm0.2': { sf: '2' } });
  assert.deepEqual(planMeta(rows, init, init), { changes: [], errors: {}, preview: {}, valid: true });
  const pl = planMeta(rows, { ...init, 'm0.0': { bpm: '150' }, 'm0.1': { num: '3', den: '4' } }, init);
  assert.equal(pl.valid, true);
  assert.deepEqual(pl.changes, [{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 400000, expect: 500000 }, { ref: 'm0.1', kind: 'timesig', numerator: 3, denominator: 4, expect: { numerator: 4, denominator: 4 } }]);
  const bad = planMeta(rows, { ...init, 'm0.0': { bpm: '2' } }, init);
  assert.equal(bad.valid, false);
  assert.deepEqual(bad.changes, []);
  assert.match(bad.errors['m0.0'], /4〜999.999/);
});

test('テンポ3：テンポの確定→表示・tempoMap・tick→秒・再生用の時間軸に反映。1コマンド＝1改訂・1取り消し単位、ID 採番は不変', () => {
  const e = ed();
  const tl0 = e.timeline;
  assert.equal(tl0.tickToSec(1920), 2);
  const seq = e.project.ids.nextNoteSeq;
  const c = e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 400000, expect: 500000 }]);
  assert.ok(c.ok, e.lastReject ?? '');
  assert.equal(c.timelineChanged, true);
  assert.equal(e.project.revision, 1);
  assert.equal(e.history.undoDepth, 1);
  assert.equal(e.project.ids.nextNoteSeq, seq);
  const tl = e.timeline;
  assert.notEqual(tl, tl0);
  assert.equal(tl.bpmAt(0), 150);
  assert.equal(tl.tickToSec(1920), 1.6);                 // 4拍 × 0.4 秒
  assert.deepEqual(editedSource(e.project).tempoMap.map((x) => [x.tick, x.usPerQuarter]), [[0, 400000]]);
  assert.equal(e.timeline, tl);                          // 編集が変わらなければ作り直さない
  assert.equal(metaRows(e.project)[0].current, '♩=150.000（400000 µs）');
  assert.match(metaRows(e.project)[0].original, /500000/);
});

test('テンポ4：拍子の確定→小節・拍・ルーラー（barStarts）・位置表示に反映（3/4：小節 1440 tick）', () => {
  const e = ed();
  assert.deepEqual(e.timeline.barStarts(3840), [0, 1920, 3840]);
  const c = e.setMeta([{ ref: 'm0.1', kind: 'timesig', numerator: 3, denominator: 4, expect: { numerator: 4, denominator: 4 } }]);
  assert.ok(c.ok);
  assert.deepEqual(e.timeline.barStarts(3840), [0, 1440, 2880]);
  assert.equal(e.timeline.formatPos(1440 + 480 + 10), '2.2.010');
  assert.deepEqual(e.timeline.timeSigAt(0), { num: 3, den: 4 });
  // 6/8：拍は8分（240 tick）、小節 1440
  e.setMeta([{ ref: 'm0.1', kind: 'timesig', numerator: 6, denominator: 8, expect: { numerator: 3, denominator: 4 } }]);
  assert.equal(e.timeline.beatLen(0), 240);
  assert.equal(e.timeline.formatPos(1440 + 250), '2.2.010');
  // ループ範囲（再生・全体表示）は伴奏の終端 3840 を含む小節単位：0,1440,2880 → 4320
  assert.equal(e.timeline.loopRange(managedEnd(e.project)).end, 4320);
});

test('テンポ5：複数の変化点（str-tempo-changes）：1点だけ変えると、他の点の値・絶対 tick・順序と、他のイベントは原本のまま', () => {
  const p = load('str-tempo-changes.mid');
  const e = ed(p);
  const before = editedSource(p).tempoMap.map((x) => [x.tick, x.usPerQuarter]);
  assert.equal(before.length, 4);
  const target = metaRows(p).filter((r) => r.kind === 'tempo')[2];
  const cur = Number(target.ev.data[0] << 16 | target.ev.data[1] << 8 | target.ev.data[2]);
  assert.ok(e.setMeta([{ ref: target.ref, kind: 'tempo', usPerQuarter: 333333, expect: cur }]).ok);
  const after = editedSource(e.project).tempoMap.map((x) => [x.tick, x.usPerQuarter]);
  assert.deepEqual(after, before.map((x, i) => (i === 2 ? [x[0], 333333] : x)));
  // 書き出し→読み直し：イベント列（tick・順序・種別・デルタ）と、テンポ以外の生バイトは同一。チャンク0以外はバイト同一
  const ex = exportSong(e.project);
  assert.ok(ex.ok && ex.bytes);
  const a = readSmf(corpus('str-tempo-changes.mid')), b = readSmf(ex.bytes);
  assert.deepEqual(b.tracks.map((t) => t.events.map((x) => [x.tick, x.order, x.kind, x.deltaHex])), a.tracks.map((t) => t.events.map((x) => [x.tick, x.order, x.kind, x.deltaHex])));
  assert.deepEqual(b.chunks.slice(1).map((c) => c.sha256), a.chunks.slice(1).map((c) => c.sha256));
  assert.deepEqual(b.tempoMap.map((x) => [x.tick, x.usPerQuarter]), after);
  const diffEv = b.tracks[0].events.filter((x, i) => x.bodyHex !== a.tracks[0].events[i].bodyHex).map((x) => x.order);
  assert.deepEqual(diffEv, [target.ev.order]);
});

test('テンポ6：テンポと拍子を同時に確定→1単位で原子的。取り消しで原本の値・原本とバイト同一、やり直しで編集後。参照は同じ', () => {
  const e = ed();
  const c = e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 600000, expect: 500000 }, { ref: 'm0.1', kind: 'timesig', numerator: 7, denominator: 8, expect: { numerator: 4, denominator: 4 } }]);
  assert.ok(c.ok);
  assert.equal(e.history.undoDepth, 1);
  const edited = exportSong(e.project).bytes as Uint8Array;
  const refs = e.project.sourceMetaEdits.map((x) => x.ref);
  assert.deepEqual(refs, ['m0.0', 'm0.1']);
  const u = e.undo();
  assert.ok(u.ok && u.timelineChanged);
  assert.equal(e.timeline.bpmAt(0), 120);
  assert.deepEqual(e.timeline.timeSigAt(0), { num: 4, den: 4 });
  assert.ok(same(exportSong(e.project).bytes as Uint8Array, tinySmf()));
  const r = e.redo();
  assert.ok(r.ok && r.timelineChanged);
  assert.deepEqual(e.project.sourceMetaEdits.map((x) => x.ref), refs);
  assert.ok(same(exportSong(e.project).bytes as Uint8Array, edited));
  assert.equal(e.project.revision, 3);
  // 1件でも拒否される束は何も変えない（拍子の分母 3 は核が拒否）
  const rev = e.project.revision, depth = e.history.undoDepth, snap = e.project;
  const bad = e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 400000, expect: 600000 }, { ref: 'm0.1', kind: 'timesig', numerator: 3, denominator: 3, expect: { numerator: 7, denominator: 8 } }]);
  assert.equal(bad.ok, false);
  assert.match(e.lastReject ?? '', /E-TIMESIG/);
  assert.equal(e.project, snap);
  assert.equal(e.project.revision, rev);
  assert.equal(e.history.undoDepth, depth);
  // 画面が古い（expect 不一致）
  const stale = e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 400000, expect: 500000 }]);
  assert.equal(stale.ok, false);
  assert.match(e.lastReject ?? '', /E-EXPECT-MISMATCH/);
  assert.equal(e.project.revision, rev);
});

test('テンポ7：ノート編集と同じ履歴：ノート→テンポ→ノートの後の取り消し3回が逆順に戻る。読み取り専用では拒否', () => {
  const e = ed();
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  e.setPending(74); e.place(480);
  e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 450000, expect: 500000 }]);
  e.setPending(76); e.place(480);
  assert.equal(e.history.undoDepth, 4); // トラック作成も1単位（旧期待値 3）
  e.undo();
  assert.deepEqual(e.notes.map((n) => n.id), ['n1']);
  assert.equal(e.timeline.tempoAt(0), 450000);
  e.undo();
  assert.equal(e.timeline.tempoAt(0), 500000);
  assert.deepEqual(e.notes.map((n) => n.id), ['n1']);
  e.undo();
  assert.deepEqual(e.notes, []);
  e.readOnly = true;
  const ro = e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 450000, expect: 500000 }]);
  assert.equal(ro.ok, false);
  assert.equal(e.timeline.tempoAt(0), 500000);
});

class FakeStore implements Persister {
  rec: StoredProject | null = null;
  async save(rec: StoredProject, expected: number | null): Promise<SaveOutcome> {
    const stored = this.rec ? this.rec.revision : null;
    if (stored !== expected) return { kind: 'conflict', stored, expected };
    this.rec = rec;
    return { kind: 'ok' };
  }
}

test('テンポ8：自動保存→再読込（loadBundle）→束の持ち出し・取り込み（zip）を経ても編集値が保たれる。原本ファイルは原本のまま', async () => {
  const log = new OpLog();
  const e = new Editor(tinyProject(), log);
  const st = new FakeStore();
  const s = new Saver(st, log, null, false);
  s.onPersisted = (r) => { e.markPersisted(r); };
  e.onCommit((c) => { if (c.ok) s.request(c.after); });
  s.request(e.project);
  await s.idle();
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  e.setPending(74); e.place(480);
  e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 400000, expect: 500000 }, { ref: 'm0.1', kind: 'timesig', numerator: 3, denominator: 4, expect: { numerator: 4, denominator: 4 } }]);
  await s.idle();
  assert.equal(s.persisted, e.project.revision);
  const rec = st.rec as StoredProject;
  assert.ok(same(rec.files[FILE_SOURCE], tinySmf()));
  // 再読込（保存領域から）
  const back = loadBundle(rec.files);
  assert.equal(back.status, 'restored');
  const e2 = ed(back.project!);
  assert.equal(e2.timeline.bpmAt(0), 150);
  assert.deepEqual(e2.timeline.timeSigAt(0), { num: 3, den: 4 });
  assert.deepEqual(e2.notes.map((n) => [n.id, n.tick, n.pitch]), [['n1', 0, 74]]);
  // 束（zip）の持ち出し・取り込み
  const b = serializeBundle(e2.project);
  assert.ok(b.ok && b.files);
  const z = unzipStore(zipStore(b.files));
  assert.ok(z.ok);
  const imp = loadBundle(z.files);
  assert.equal(imp.status, 'restored');
  assert.deepEqual(imp.project!.sourceMetaEdits, e.project.sourceMetaEdits);
  // 書き出し→読み直しの格納値
  const r = readSmf(b.files[FILE_SONG]);
  assert.deepEqual(r.tempoMap.map((x) => [x.tick, x.usPerQuarter]), [[0, 400000]]);
  assert.deepEqual(r.tracks[0].events.find((x) => x.metaType === 0x58)?.data, [3, 2, 24, 8]);
  // 取り込んだ後も続けて取り消せる対象は無い（履歴は保存しない：既存の扱い）
  assert.equal(ed(imp.project!).history.canUndo, false);
});

// ---- 再生：偽の音声時計（予約ログの水準）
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
  /** その時刻に鳴っている（取り消し・リリースされず、開始〜終了の間）音。 */
  alive(): FakeVoice[] { return this.voices.filter((v) => v.state === 'scheduled' && v.p.start <= this.t && this.t < v.p.end); }
}
function snapOf(e: Editor): Snapshot {
  const p = e.project;
  const timbres = new Map<number, Timbre>();
  for (const [ch, prog] of channelPrograms(p)) timbres.set(ch, timbreFor(prog, p.managed.some((t) => t.channel === ch)));
  return { revision: p.revision, notes: [...sourceNotes(p), ...managedNotes(p)], timbres, timeline: e.timeline, loop: e.timeline.loopRange(managedEnd(p)) };
}

test('テンポ9：再生中のテンポ確定・取り消し・やり直し：現在の tick から新しい時間軸で予約し直す。二重0・遅延0・停止後の残留0', () => {
  const log = new OpLog();
  const e = new Editor(tinyProject(), log);
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  for (const [p, l] of [[74, 480], [76, 480], [78, 960]] as const) { e.setPending(p); e.place(l); }
  const a = new FakeAudio();
  const eng = new PlaybackEngine(() => a, log, { muteSource: false, muteManaged: false, loop: true });
  eng.interval = 0;
  eng.setSnapshot(snapOf(e));
  e.onCommit((c) => { if (c.ok) { if (c.timelineChanged) eng.onTimeline(snapOf(e)); else eng.onEdit(snapOf(e), c.changes); } });
  const runTo = (t: number) => { while (a.t < t) { a.t = Math.round((a.t + 0.025) * 1e6) / 1e6; eng.pump(); } };
  eng.play(0);
  runTo(1.3);                                              // ♩=120：tick 1248 付近（n2 の発音中）
  const posBefore = eng.positionTick() as number;
  assert.ok(Math.abs(posBefore - 1.25 * 960) < 30, String(posBefore));
  assert.ok(e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 250000, expect: 500000 }]).ok);   // ♩=240
  assert.equal(a.alive().length, 0);                       // 発音中の音はリリース（残留なし）
  // 同じ位置から続ける：既存の play() と同じく 50 ms 先（t0）から鳴らすので、t0 の時点の位置が変更前の位置と一致する
  const posAtNow = eng.positionTick() as number;
  assert.ok(posBefore - posAtNow > 0 && posBefore - posAtNow <= 96 + 1, `${posBefore} → ${posAtNow}`);   // 240 BPM の 50 ms＝96 tick 手前
  a.t = Math.round((a.t + 0.05) * 1e6) / 1e6;
  const posAfter = eng.positionTick() as number;
  assert.ok(Math.abs(posAfter - posBefore) < 1, `${posBefore} → ${posAfter}`);
  runTo(5);
  // 変更後に予約した n3（tick 960… ではなく、管理ノート n3 は tick 960）以降の音は新しい時間軸（1拍 0.25 秒）の間隔で並ぶ
  const after = a.voices.filter((v) => v.state !== 'cancelled' && v.p.start > 1.3);
  const starts = [...new Set(after.map((v) => Math.round(v.p.start * 1000)))].sort((x, y) => x - y);
  assert.ok(starts.length >= 3);
  // ループ長（3840 tick）は 240 BPM で 2.0 秒：同じ音の周回間隔が 2.0 秒
  const n1s = after.filter((v) => v.p.pitch === 74).map((v) => v.p.start).sort((x, y) => x - y);
  assert.ok(n1s.length >= 2 && Math.abs(n1s[1] - n1s[0] - 2.0) < 1e-6, JSON.stringify(n1s));
  assert.ok(e.undo().ok);
  runTo(6);
  assert.ok(e.redo().ok);
  runTo(9);
  eng.stop('user');
  a.t += 0.01;
  assert.equal(a.alive().length, 0);
  assert.equal(eng.table.size, 0);
  assert.equal(eng.stats.duplicates, 0);
  assert.equal(eng.stats.late, 0);
  // 同じ（ノート, 周回）を有効なまま二重に予約していない：重なる時刻に同じ音高の有効な声が2つ無い
  const live = a.voices.filter((v) => v.state !== 'cancelled');
  for (const v of live) assert.equal(live.filter((w) => w !== v && w.p.pitch === v.p.pitch && w.p.start === v.p.start).length, 0);
  assert.ok(log.entries.some((x) => x.kind === 'sched' && x.ev === 'timeline'));
});

test('テンポ10：停止中の確定は時間軸だけ差し替える（予約を作らない）。読み込んだ Timeline は核の tempoMap をそのまま使う', () => {
  const e = ed();
  const a = new FakeAudio();
  const eng = new PlaybackEngine(() => a, new OpLog(), { muteSource: false, muteManaged: false, loop: true });
  eng.interval = 0;
  eng.setSnapshot(snapOf(e));
  e.setMeta([{ ref: 'm0.0', kind: 'tempo', usPerQuarter: 400000, expect: 500000 }]);
  eng.onTimeline(snapOf(e));
  assert.equal(a.voices.length, 0);
  assert.equal(eng.current?.timeline.bpmAt(0), 150);
  const tl = new Timeline(editedSource(e.project));
  assert.equal(tl.tempos, editedSource(e.project).tempoMap);
});
