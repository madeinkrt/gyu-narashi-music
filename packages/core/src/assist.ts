// 支援設定（スケール支援・グリッド・ステップ長）：project.json の assist 項目の型・検査（J-e、Q-1〜Q-3）。
// - グリッド：位置と長さのスナップに共通の1つの値（ticks。0 はオフ）と、修正の±の刻み（step：'grid'＝グリッド単位、'fine'＝1 tick）。Q-1・Q-3。
// - ステップ長：入力長（len＝基本の長さ tick、dotted＝付点、triplet＝3連）。刻みは含まない（Q-3）。
// - スケール支援：モード（off／highlight／snap）、主音（0〜11）、種類（major／minor）。
// 支援設定の変更は取り消し・やり直しの対象にしない（Q-2）。核で確定し、改訂・modifiedAt を進め、保存の対象にする。
import type { Issue } from './issues.ts';

export type ScaleModeSetting = 'off' | 'highlight' | 'snap';
export type ScaleKindSetting = 'major' | 'minor';
export interface AssistSettings {
  readonly scale: { readonly mode: ScaleModeSetting; readonly tonic: number; readonly kind: ScaleKindSetting };
  readonly grid: { readonly ticks: number; readonly step: 'grid' | 'fine' };
  readonly stepLength: { readonly len: number; readonly dotted: boolean; readonly triplet: boolean };
}

const MAX_TICKS = 0x0fffffff;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** 形・値域の検査。問題があれば issue（E-ASSIST）。未知の項目は受け付けない（核が書く形だけ）。 */
export function checkAssist(a: unknown): Issue[] {
  const out: Issue[] = [];
  const bad = (message: string, actual: unknown) => out.push({ code: 'E-ASSIST', class: 'validity', severity: 'error', target: { assist: true }, message, expected: null, actual });
  if (!isObj(a)) { bad('assist はオブジェクト', a); return out; }
  const keys = (o: Record<string, unknown>, want: string[], name: string) => {
    for (const k of Object.keys(o)) if (!want.includes(k)) bad(`${name} に未知の項目 ${k}`, k);
    for (const k of want) if (!(k in o)) bad(`${name}.${k} が無い`, Object.keys(o));
  };
  keys(a, ['scale', 'grid', 'stepLength'], 'assist');
  const { scale, grid, stepLength } = a as Record<string, unknown>;
  if (!isObj(scale)) bad('assist.scale はオブジェクト', scale);
  else {
    keys(scale, ['mode', 'tonic', 'kind'], 'assist.scale');
    if (!['off', 'highlight', 'snap'].includes(scale.mode as string)) bad('scale.mode は off|highlight|snap', scale.mode);
    if (!isInt(scale.tonic) || scale.tonic < 0 || scale.tonic > 11) bad('scale.tonic は 0〜11 の整数', scale.tonic);
    if (!['major', 'minor'].includes(scale.kind as string)) bad('scale.kind は major|minor', scale.kind);
  }
  if (!isObj(grid)) bad('assist.grid はオブジェクト', grid);
  else {
    keys(grid, ['ticks', 'step'], 'assist.grid');
    if (!isInt(grid.ticks) || grid.ticks < 0 || grid.ticks > MAX_TICKS) bad('grid.ticks は 0 以上の整数（0＝オフ）', grid.ticks);
    if (!['grid', 'fine'].includes(grid.step as string)) bad('grid.step は grid|fine', grid.step);
  }
  if (!isObj(stepLength)) bad('assist.stepLength はオブジェクト', stepLength);
  else {
    keys(stepLength, ['len', 'dotted', 'triplet'], 'assist.stepLength');
    if (!isInt(stepLength.len) || stepLength.len < 1 || stepLength.len > MAX_TICKS) bad('stepLength.len は 1 以上の整数', stepLength.len);
    if (typeof stepLength.dotted !== 'boolean') bad('stepLength.dotted は真偽値', stepLength.dotted);
    if (typeof stepLength.triplet !== 'boolean') bad('stepLength.triplet は真偽値', stepLength.triplet);
    if (stepLength.dotted === true && stepLength.triplet === true) bad('付点と3連は同時に指定できない', stepLength);
  }
  return out;
}

/** 正規の形の写し（キー順を固定）。 */
export function normalizeAssist(a: AssistSettings): AssistSettings {
  return {
    scale: { mode: a.scale.mode, tonic: a.scale.tonic, kind: a.scale.kind },
    grid: { ticks: a.grid.ticks, step: a.grid.step },
    stepLength: { len: a.stepLength.len, dotted: a.stepLength.dotted, triplet: a.stepLength.triplet },
  };
}

export function sameAssist(a: AssistSettings | null, b: AssistSettings | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(normalizeAssist(a)) === JSON.stringify(normalizeAssist(b));
}
