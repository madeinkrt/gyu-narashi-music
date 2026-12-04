// 時間軸（テンポマップ・拍子）・スケール・zip・未解釈イベント一覧。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serializeBundle, loadBundle } from '../../core/src/index.ts';
import { Timeline, durLabel } from '../src/timeline.ts';
import { inScale, suggestFromKeySig, stepPitch, snapRowPitch } from '../src/scale.ts';
import { zipStore, unzipStore, crc32 } from '../src/zip.ts';
import { eventInventory, sourceNotes } from '../src/model.ts';
import { load, tinyProject } from './helpers.ts';

test('テンポマップ：核の tempoMap をそのまま使い、テンポ変化をまたいで tick→秒が正しい（合成コーパス str-tempo-changes）', () => {
  const p = load('str-tempo-changes.mid');
  const tl = new Timeline(p.source);
  assert.ok(tl.tempos.length >= 2, 'テンポ変化がある');
  assert.equal(tl.tempos, p.source.tempoMap);            // 集約・破棄しない
  let sec = 0, prevTick = 0, us = 500000;
  for (const t of tl.tempos) { sec += ((t.tick - prevTick) * us) / 1e6 / tl.ppq; prevTick = t.tick; us = t.usPerQuarter; assert.ok(Math.abs(tl.tickToSec(t.tick) - sec) < 1e-9); }
  for (const t of [0, 100, 1000, 5000]) assert.ok(Math.abs(tl.secToTick(tl.tickToSec(t)) - t) < 1e-6);
});

test('拍子：拍子イベントを反映した小節・拍（固定 4/4 にしない。合成コーパス str-timesig-changes）', () => {
  const p = load('str-timesig-changes.mid');
  const tl = new Timeline(p.source);
  assert.ok(tl.timeSigs.length >= 2);
  const bars = tl.barStarts(tl.sourceEndTick);
  for (let i = 0; i + 1 < bars.length; i++) {
    const ts = tl.timeSigAt(bars[i]);
    const expect = Math.round(ts.num * tl.ppq * 4 / ts.den);
    const nextTs = tl.timeSigs.find((x) => x.tick > bars[i] && x.tick < bars[i] + expect);
    assert.equal(bars[i + 1] - bars[i], nextTs ? nextTs.tick - bars[i] : expect);
  }
  const tiny = new Timeline(tinyProject().source);
  assert.equal(tiny.formatPos(0), '1.1.000');
  assert.equal(tiny.formatPos(480 * 5 + 7), '2.2.007');
  assert.equal(durLabel(360, 480), '付点8分（360）');
  assert.equal(durLabel(361, 480), '361 tick');
});

test('スケール：調号 sf=2 → D メジャーを提案（調号は書き換えない）。吸着は入力にだけ作用し、12音の入力経路は残る', () => {
  const k = suggestFromKeySig({ tick: 0, sf: 2, minor: false, track: 0 });
  assert.deepEqual(k, { tonic: 2, kind: 'major' });
  assert.deepEqual(suggestFromKeySig({ tick: 0, sf: -3, minor: true, track: 0 }), { tonic: 0, kind: 'minor' });
  const s = { tonic: 2, kind: 'major' as const };
  assert.equal(inScale(66, s), true); assert.equal(inScale(65, s), false);
  assert.equal(stepPitch(64, 1, 'snap', s, false), 66);
  assert.equal(stepPitch(64, 1, 'snap', s, true), 65);
  assert.equal(stepPitch(64, 1, 'highlight', s, false), 65);
  assert.equal(snapRowPitch(65, 'snap', s), 64);
  assert.equal(snapRowPitch(65, 'off', s), 65);
});

test('zip（STORE）：束を持ち出して取り込むと restored。圧縮された項目は理由を示して断る', () => {
  const p = tinyProject();
  const b = serializeBundle(p);
  assert.ok(b.ok && b.files);
  const z = zipStore(b.files as Record<string, Uint8Array>);
  assert.deepEqual(zipStore(b.files as Record<string, Uint8Array>), z);   // 決定的
  const u = unzipStore(z);
  assert.equal(u.ok, true);
  assert.deepEqual(Object.keys(u.files).sort(), ['project.json', 'song.mid', 'source/acc.mid']);
  assert.equal(loadBundle(u.files).status, 'restored');
  const bad = z.slice(); bad[8] = 8;   // ローカルヘッダの方式（中央ディレクトリは STORE のまま）
  const bad2 = z.slice();
  const cd = bad2.length - 22; const off = new DataView(bad2.buffer).getUint32(cd + 16, true);
  bad2[off + 10] = 8;                   // 中央ディレクトリの方式を deflate に
  assert.match(unzipStore(bad2).error ?? '', /圧縮された項目/);
  const crcBad = z.slice(); crcBad[30 + 12 + 5] ^= 1;   // project.json のデータ部
  assert.equal(unzipStore(crcBad).ok, false);
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  void bad;
});

test('未解釈イベント一覧と原本ノートの対（9n vel0 はオフ扱い）', () => {
  const p = tinyProject();
  const inv = eventInventory(p);
  const get = (l: string) => inv.find((x) => x.label === l);
  assert.equal(get('ノートオン')?.count, 3);
  assert.match(get('拍子')?.use ?? '', /再生では解釈しない/);
  assert.match(get('テンポ')?.use ?? '', /解釈する/);
  assert.equal(get('プログラムチェンジ（チャンネルの最初）')?.count, 2);
  const ns = sourceNotes(p);
  assert.deepEqual(ns.map((n) => [n.channel, n.tick, n.dur, n.pitch, n.vel]), [[2, 0, 1920, 38, 90], [1, 0, 480, 62, 100], [1, 480, 480, 66, 50]]);
  const ev = load('ev-channel-messages.mid');
  const inv2 = eventInventory(ev);
  assert.ok(inv2.some((x) => x.use === '解釈しない'));
});
