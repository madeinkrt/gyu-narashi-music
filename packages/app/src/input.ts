// 入力方式3種（S0-P の操作仕様：work/S0-P/prototype/index.html L1526-1560）。
// 入力イベントの解釈だけをここで切り替え、確定は Editor（核の編集セッションの公開 API）の同じ経路に渡す。
import type { Editor, CommitInfo } from './editor.ts';

export type InputMode = 'confirm' | 'immediate' | 'direct';
export const MODE_NAME: Record<InputMode, string> = { confirm: '確定方式', immediate: '即置き', direct: 'ロール直接タップ' };
export const INPUT_MODES: readonly InputMode[] = ['confirm', 'immediate', 'direct'];

/** タップの結果。sound：その場で試聴するか（S0-P の preview の呼び方に合わせる）。 */
export interface TapResult {
  readonly kind: 'pending' | 'placed' | 'rejected' | 'audition';
  readonly pitch: number;
  readonly sound: boolean;
  readonly commit: CommitInfo | null;
}

/** 音高の入力（鍵盤、または確定方式・即置きでのロールの行タップ）。S0-P stepPitch L1548-1560。
 *  確定方式：カーソル位置に未確定ノート（差し替え可）。即置き：カーソル位置へその場で確定。ロール直接タップ：試聴だけ。 */
export function pitchTap(e: Editor, mode: InputMode, pitch: number, len: number): TapResult {
  if (mode === 'direct') return { kind: 'audition', pitch, sound: true, commit: null };
  if (mode === 'confirm') { e.setPending(pitch); return { kind: 'pending', pitch, sound: true, commit: null }; }
  // 即置き：試作は確定の成否にかかわらず先に試聴する（L1555）
  const c = e.addAt('immediate', e.cursor, pitch, len);
  return { kind: c.ok ? 'placed' : 'rejected', pitch, sound: true, commit: c };
}

/** 入力タブでロールの空白をタップした。ロール直接タップ：タップ位置（スナップで切り捨て）へ行の音高・選択中の長さで確定（S0-P L1533-1537）。
 *  他の方式：行の音高で pitchTap（置く時刻はカーソル。タップの横位置は使わない。L1539-1540）。 */
export function rollEmptyTap(e: Editor, mode: InputMode, pitch: number, tick: number, len: number, snapPos: number): TapResult {
  if (mode !== 'direct') return pitchTap(e, mode, pitch, len);
  const st = snapFloor(tick, snapPos);
  const c = e.addAt('direct', st, pitch, len);
  // 試作は確定に成功したときだけ試聴する（L1536）
  return { kind: c.ok ? 'placed' : 'rejected', pitch, sound: c.ok, commit: c };
}

/** スナップで切り捨て（0 ＝オフは 1 tick）。ルーラーのタップ・ロール直接タップの時刻（S0-P snapFloor L1442）。 */
export function snapFloor(tick: number, grid: number): number {
  const g = grid > 0 ? grid : 1;
  return Math.max(0, Math.floor(tick / g) * g);
}

/** カーソル◀▶の刻み：スナップ位置（オフなら 1 tick）。修正タブの［刻み］には影響されない（S0-P L1723-1724）。 */
export function cursorStep(snapPos: number): number { return snapPos > 0 ? snapPos : 1; }

/** 修正タブ ±の刻み：細かく＝1 tick、グリッド＝スナップ（オフなら 1 tick）（S0-P editStep L1589）。 */
export function editStep(step: 'grid' | 'fine', grid: number): number { return step === 'fine' ? 1 : grid > 0 ? grid : 1; }

/** つまみのドラッグ：終わりの位置をスナップで四捨五入し、始まり＋max(1, スナップ) 以上にした長さ（S0-P ghostOf L1452）。 */
export function resizeDur(tick: number, dur: number, dTick: number, grid: number): number {
  const g = grid > 0 ? grid : 1;
  const end = Math.max(tick + g, Math.round((tick + dur + dTick) / g) * g);
  return end - tick;
}
