// 保存と書き出し（設計 §3.5、A10）。保存領域は偽物（試験専用の領域）で、失敗・競合を注入する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportSong, loadBundle, readSmf, FILE_SONG, FILE_JSON, FILE_SOURCE, sha256Hex } from '../../core/src/index.ts';
import { Saver, planExport } from '../src/saver.ts';
import type { Persister } from '../src/saver.ts';
import type { StoredProject, SaveOutcome } from '../src/storage.ts';
import { Editor } from '../src/editor.ts';
import { OpLog } from '../src/oplog.ts';
import { tinyProject, tinySmf } from './helpers.ts';

class FakeStore implements Persister {
  rec: StoredProject | null = null;
  fail = false;
  delayMs = 0;
  calls: number[] = [];
  async save(rec: StoredProject, expected: number | null): Promise<SaveOutcome> {
    this.calls.push(rec.revision);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.fail) return { kind: 'error', message: 'QuotaExceededError: 注入した失敗' };
    const stored = this.rec ? this.rec.revision : null;
    if (stored !== expected) return { kind: 'conflict', stored, expected };
    this.rec = rec;
    return { kind: 'ok' };
  }
}

function setup() {
  const log = new OpLog();
  const e = new Editor(tinyProject(), log);
  const st = new FakeStore();
  const s = new Saver(st, log, null, false);
  s.onPersisted = (r) => { e.markPersisted(r); };
  e.onCommit((c) => { if (c.ok) s.request(c.after); });
  return { e, st, s, log };
}

test('自動保存：確定のたびに保存。song.mid と project.json と原本を同じ改訂で書き、完了後にだけ永続化済みを更新', async () => {
  const { e, st, s } = setup();
  s.request(e.project);
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  e.setPending(74); e.place(480);
  await s.idle();
  assert.equal(s.state, 'saved');
  assert.equal(s.persisted, 2);
  assert.equal(st.rec?.revision, 2);
  const files = st.rec?.files as Record<string, Uint8Array>;
  assert.equal(sha256Hex(files[FILE_SOURCE]), sha256Hex(tinySmf()));          // 原本はバイト列のまま
  const back = loadBundle(files);
  assert.equal(back.status, 'restored');
  assert.equal(back.project?.revision, 2);
  assert.deepEqual(back.project?.managed[0].notes, e.notes);
  assert.equal(JSON.parse(new TextDecoder().decode(files[FILE_JSON])).midi.sha256, sha256Hex(files[FILE_SONG]));
  assert.equal(e.project.persistedRevision, 2);
});

test('保存すべき改訂が無い要求（画面非表示時の補助保存など）の後も、次の編集は保存される', async () => {
  const { e, s, st } = setup();
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  await s.idle();
  assert.equal(s.persisted, 1);
  s.request(e.project);                 // 既に保存済みの改訂（何もしないで終わる）
  await s.idle();
  s.request(e.project);
  e.setPending(74); e.place(480);
  await s.idle();
  assert.equal(s.persisted, 2);
  assert.equal(st.rec?.revision, 2);
});

test('キューの整理：保存中の連続編集は最後の確定改訂が必ず保存される', async () => {
  const { e, st, s } = setup();
  st.delayMs = 20;
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  for (let i = 0; i < 6; i++) { e.setPending(60 + i); e.place(240); }
  await s.idle();
  assert.equal(s.persisted, 7);
  assert.equal(st.rec?.revision, 7);
  assert.ok(st.calls.length < 7);         // 途中の改訂は省いてよい
  assert.equal(st.calls[st.calls.length - 1], 7);
});

test('A10：保存失敗中でも作業改訂から MIDI を書き出せる。警告に保存済み改訂と出力改訂を明示。失敗を成功と表示しない', async () => {
  const { e, st, s, log } = setup();
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  e.setPending(74); e.place(480);
  await s.idle();
  assert.equal(s.persisted, 2);
  st.fail = true;
  e.setPending(76); e.place(480);
  await s.idle();
  assert.equal(s.state, 'failed');
  assert.equal(s.persisted, 2);
  assert.match(s.lastError ?? '', /注入した失敗/);
  const plan = await planExport(() => e.project, s, log);
  assert.equal(plan.result.ok, true);
  assert.equal(plan.exportRevision, 3);
  assert.equal(plan.persistedRevision, 2);
  assert.match(plan.warning ?? '', /保存に失敗.*改訂 2 まで.*改訂 3 の内容を出力/);
  const r = readSmf(plan.result.bytes as Uint8Array);
  assert.equal(r.classification.inputClass, 'accept');
  assert.equal(r.tracks.length, 4);
  const ex = log.of('export').find((x) => x.ev === 'ok');
  assert.equal(ex?.exportRevision, 3); assert.equal(ex?.persistedRevision, 2); assert.equal(ex?.saveState, 'failed');
  // 再試行で回復
  st.fail = false; s.retry(e.project); await s.idle();
  assert.equal(s.state, 'saved'); assert.equal(s.persisted, 3);
  const plan2 = await planExport(() => e.project, s, log);
  assert.equal(plan2.warning, null);
});

test('保存中に書き出すと完了を待つ', async () => {
  const { e, st, s, log } = setup();
  st.delayMs = 50;
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  assert.equal(s.busy, true);
  const plan = await planExport(() => e.project, s, log);
  assert.equal(s.state, 'saved');
  assert.equal(plan.warning, null);
  assert.ok(log.of('export').some((x) => x.ev === 'wait-save'));
});

test('自己検証に不合格なら書き出しを遮断する（バイト列を渡さない）', async () => {
  const { e, s, log } = setup();
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  e.setPending(74); e.place(480);
  await s.idle();
  // 試験専用：核の ExportHooks で直列化後のバイト列を壊す（本番コードはこの hook を使わない）
  const broken = (p: Parameters<typeof exportSong>[0]) => exportSong(p, { mutateOutput: (b) => { b[b.length - 5] ^= 0x01; return b; } });
  const plan = await planExport(() => e.project, s, log, broken);
  assert.equal(plan.result.ok, false);
  assert.equal(plan.result.bytes, null);
  assert.ok(plan.result.issues.some((i) => i.code === 'E-SELF-CHECK-FAILED'));
  assert.ok(log.of('export').some((x) => x.ev === 'blocked'));
});

test('競合：保存領域の改訂が基準と違えば上書きせず競合', async () => {
  const { e, st, s, log } = setup();
  e.createTrack({ channel: 3, program: null, acceptChannelShare: false });
  await s.idle();
  // 別のタブが改訂 9 を書いた状態を模擬
  st.rec = { ...(st.rec as StoredProject), revision: 9 };
  e.setPending(74); e.place(480);
  await s.idle();
  assert.equal(s.state, 'conflict');
  assert.equal(st.rec?.revision, 9);
  assert.ok(log.of('save').some((x) => x.ev === 'conflict'));
  e.setPending(76); e.place(480);   // 競合中は保存しない
  await s.idle();
  assert.equal(st.rec?.revision, 9);
});
