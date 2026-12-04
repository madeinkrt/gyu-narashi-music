// 試験の共通部品。合成コーパス（testdata/synthetic、変更禁止）を読み取り専用で使う。
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importSource } from '../../core/src/index.ts';
import type { Project } from '../../core/src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const CASES = join(here, '..', '..', '..', 'testdata', 'synthetic', 'cases');

export function corpus(name: string): Uint8Array { return new Uint8Array(readFileSync(join(CASES, name))); }

export function load(name: string): Project {
  const r = importSource(corpus(name), { projectId: 'p-test', title: name, now: '2026-12-04T00:00:00.000Z', sourceName: name });
  if (!r.ok || !r.project) throw new Error(`import failed: ${name}`);
  return r.project;
}

/** 最小の Type 1 SMF：テンポ・拍子・調号（D メジャー）のトラックと、ch1 プログラム0 のノート2つ、ch2 プログラム33 のノート1つ。 */
export function tinySmf(): Uint8Array {
  const vlq = (n: number) => { const o = [n & 0x7f]; n >>= 7; while (n) { o.unshift(0x80 | (n & 0x7f)); n >>= 7; } return o; };
  const trk = (ev: number[]) => [0x4d, 0x54, 0x72, 0x6b, (ev.length >>> 24) & 255, (ev.length >>> 16) & 255, (ev.length >>> 8) & 255, ev.length & 255, ...ev];
  const t0 = [0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, 0, 0xff, 0x58, 4, 4, 2, 24, 8, 0, 0xff, 0x59, 2, 2, 0, ...vlq(1920 * 2), 0xff, 0x2f, 0];
  const t1 = [0, 0xc0, 0, 0, 0x90, 62, 100, ...vlq(480), 0x80, 62, 64, 0, 0x90, 66, 50, ...vlq(480), 0x80, 66, 64, ...vlq(1920 * 2 - 960), 0xff, 0x2f, 0];
  const t2 = [0, 0xc1, 33, 0, 0x91, 38, 90, ...vlq(1920), 0x81, 38, 64, ...vlq(1920), 0xff, 0x2f, 0];
  const head = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 3, 0x01, 0xe0];
  return new Uint8Array([...head, ...trk(t0), ...trk(t1), ...trk(t2)]);
}

export function tinyProject(): Project {
  const r = importSource(tinySmf(), { projectId: 'p-tiny', title: 'tiny', now: '2026-12-04T00:00:00.000Z', sourceName: 'tiny.mid' });
  if (!r.ok || !r.project) throw new Error('tiny import failed');
  return r.project;
}
