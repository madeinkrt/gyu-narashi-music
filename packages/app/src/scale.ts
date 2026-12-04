// スケール支援（設計 §6.5）。支援は「これから行う入力・音高移動」にだけ作用し、既存ノートと調号は変えない。
import type { KeySig } from './timeline.ts';

export type ScaleMode = 'off' | 'highlight' | 'snap';
export type ScaleKind = 'major' | 'minor';
export interface ScaleSetting { readonly tonic: number; readonly kind: ScaleKind }

const STEPS: Record<ScaleKind, readonly number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],   // 自然的短音階
};

export const MODE_TEXT: Record<ScaleMode, string> = {
  off: 'なし：白鍵・黒鍵の区別だけ。入力への作用なし',
  highlight: '光らせる：スケール内の行とキーを強調。入力への作用なし',
  snap: '吸着：ロールの行タップと音高▲▼がスケール音単位。キーボードは常に12音のまま',
};

export const KIND_TEXT: Record<ScaleKind, string> = { major: '長音階（メジャー）', minor: '自然的短音階（マイナー）' };

export function inScale(pitch: number, s: ScaleSetting): boolean {
  const pc = (((pitch - s.tonic) % 12) + 12) % 12;
  return STEPS[s.kind].includes(pc);
}

/** 調号（sf: シャープ正・フラット負、minor）から主音を提案する。調号自体は書き換えない。 */
export function suggestFromKeySig(k: KeySig | null): ScaleSetting | null {
  if (!k) return null;
  const majorTonic = (((k.sf * 7) % 12) + 12) % 12;   // C から5度圏を sf 回
  return k.minor ? { tonic: (majorTonic + 9) % 12, kind: 'minor' } : { tonic: majorTonic, kind: 'major' };
}

/** 吸着時の音高移動：dir の向きで次のスケール音へ。chromatic=true（半音切替）なら1半音。 */
export function stepPitch(pitch: number, dir: 1 | -1, mode: ScaleMode, s: ScaleSetting, chromatic: boolean): number {
  if (mode !== 'snap' || chromatic) return clampPitch(pitch + dir);
  let p = pitch + dir;
  while (p >= 0 && p <= 127 && !inScale(p, s)) p += dir;
  return p < 0 || p > 127 ? pitch : p;
}

/** 吸着時の行タップ：その行がスケール外なら最も近いスケール音（同距離なら下）。 */
export function snapRowPitch(pitch: number, mode: ScaleMode, s: ScaleSetting): number {
  if (mode !== 'snap' || inScale(pitch, s)) return pitch;
  for (let d = 1; d < 12; d++) {
    if (pitch - d >= 0 && inScale(pitch - d, s)) return pitch - d;
    if (pitch + d <= 127 && inScale(pitch + d, s)) return pitch + d;
  }
  return pitch;
}

export function clampPitch(p: number): number { return Math.max(0, Math.min(127, p)); }
