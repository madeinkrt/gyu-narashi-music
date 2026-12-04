// 支援設定（スケール支援・グリッド・ステップ長）の画面側の補助（J-e・Q-1〜Q-3）。DOM を使わない。
// 正本は核の project.assist。ここは既定値と旧版の画面設定からの移行値（表示用。核に書くのは利用者が設定を変えたとき）、入力長の計算だけ。
import type { AssistSettings } from '../../core/src/index.ts';
import { suggestFromKeySig } from './scale.ts';
import type { ScaleSetting } from './scale.ts';
import type { Timeline } from './timeline.ts';

/** 既定の支援設定（従来の画面の既定値：長さ 8分、スナップ 16分＝ppq/4、刻みグリッド、スケール支援なし・主音は調号からの提案）。 */
export function defaultAssist(ppq: number, keySig: ReturnType<Timeline['keySigAt']>): AssistSettings {
  const sug = suggestFromKeySig(keySig) ?? { tonic: 0, kind: 'major' as const };
  const grid = Number.isInteger(ppq / 4) ? ppq / 4 : 0;
  return { scale: { mode: 'off', tonic: sug.tonic, kind: sug.kind }, grid: { ticks: grid, step: 'grid' },
    stepLength: { len: Number.isInteger(ppq / 2) ? ppq / 2 : ppq, dotted: false, triplet: false } };
}

/**
 * 旧版（0.1.0 の頃）の画面設定 ui:<id> からの移行値（Q-1）：位置と長さのスナップが別々だった snapPos・snapLen は、共通グリッドに snapPos（位置の値）を採る。
 * 旧値の無い項目・不正な値は既定値。別のプロジェクトの値は使わない（キーはプロジェクト ID ごと）。
 */
export function migrateLegacyAssist(saved: Record<string, unknown>, def: AssistSettings): AssistSettings {
  const int = (v: unknown, min: number) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= min ? v : null);
  const scale = (saved.scale ?? {}) as Record<string, unknown>;
  const mode = ['off', 'highlight', 'snap'].includes(saved.scaleMode as string) ? saved.scaleMode as AssistSettings['scale']['mode'] : def.scale.mode;
  const tonic = int(scale.tonic, 0) !== null && (scale.tonic as number) <= 11 ? scale.tonic as number : def.scale.tonic;
  const kind = scale.kind === 'major' || scale.kind === 'minor' ? scale.kind : def.scale.kind;
  let dotted = saved.dotted === true, triplet = saved.triplet === true;
  if (dotted && triplet) { dotted = def.stepLength.dotted; triplet = def.stepLength.triplet; }
  return {
    scale: { mode, tonic, kind },
    grid: { ticks: int(saved.snapPos, 0) ?? def.grid.ticks, step: saved.step === 'fine' || saved.step === 'grid' ? saved.step : def.grid.step },
    stepLength: { len: int(saved.len, 1) ?? def.stepLength.len, dotted, triplet },
  };
}


/** 入力長（ステップ長：長さ・付点・3連。Q-3）。 */
export function lenTicks(a: AssistSettings): number {
  const s = a.stepLength;
  let l = s.len;
  if (s.dotted) l = l * 1.5;
  if (s.triplet) l = (l * 2) / 3;
  return Number.isInteger(l) && l >= 1 ? l : s.len;
}
export const scaleOf = (a: AssistSettings): ScaleSetting => ({ tonic: a.scale.tonic, kind: a.scale.kind });

