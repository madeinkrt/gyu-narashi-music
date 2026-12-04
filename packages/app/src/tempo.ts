// テンポ・拍子・調号の編集シートの中身：表示行の作成、入力の検査、格納値への決定的な変換。DOM を使わない。
// 正本は核の値（テンポ＝四分音符あたりの整数 µs、拍子＝分子と 2 のべき乗の分母、調号＝シャープ・フラットの数）。BPM は入力と表示のためだけの換算。
// 調号の値、テンポ・拍子の追加・削除・移動（位置は核と同じ整数 tick）を加えた。
import { sourceMetaEvents, tempoOf, timeSigOf, keySigOf, META_TEMPO, META_TIMESIG, MAX_US_PER_QUARTER, TIMESIG_DENOMINATORS, KEYSIG_MIN, KEYSIG_MAX } from '../../core/src/index.ts';
import type { Project, SourceMetaEvent } from '../../core/src/index.ts';
import type { MetaChange } from './editor.ts';

/** 画面で受け付ける BPM の範囲（可逆な試作条件。核の値域 1〜16,777,215 µs より狭い）。 */
export const BPM_MIN = 4;
export const BPM_MAX = 999.999;
const BPM_RE = /^\d{1,3}(\.\d{1,3})?$/;
const INT_RE = /^\d{1,3}$/;

/** µs → BPM の表示（小数3桁、決定的）。 */
export const bpmText = (us: number): string => (60e6 / us).toFixed(3);

/** BPM の入力 → 格納する µs。丸め規則：µs = round(60,000,000 ÷ BPM)（四捨五入、正の数なので .5 は切り上げ）。 */
export function parseBpm(text: string): { ok: true; us: number; stored: string; differs: boolean } | { ok: false; error: string } {
  const t = text.trim();
  if (!BPM_RE.test(t)) return { ok: false, error: `BPM は数字で入力してください（例 120 や 96.5、小数は3桁まで）` };
  const bpm = Number(t);
  if (!(bpm >= BPM_MIN && bpm <= BPM_MAX)) return { ok: false, error: `BPM は ${BPM_MIN}〜${BPM_MAX} の範囲です` };
  const us = Math.round(60e6 / bpm);
  if (!Number.isSafeInteger(us) || us < 1 || us > MAX_US_PER_QUARTER) return { ok: false, error: 'MIDI に格納できない値です' };
  const stored = bpmText(us);
  return { ok: true, us, stored, differs: Math.abs(60e6 / us - bpm) > 1e-9 };
}

export function parseTimeSig(numText: string, denText: string): { ok: true; numerator: number; denominator: number } | { ok: false; error: string } {
  const n = numText.trim(), d = denText.trim();
  if (!INT_RE.test(n) || Number(n) < 1 || Number(n) > 255) return { ok: false, error: '分子は 1〜255 の整数です' };
  if (!INT_RE.test(d) || !(TIMESIG_DENOMINATORS as readonly number[]).includes(Number(d))) return { ok: false, error: `分母は ${TIMESIG_DENOMINATORS.join('・')} のいずれかです` };
  return { ok: true, numerator: Number(n), denominator: Number(d) };
}

export interface MetaRow {
  readonly ref: string;
  readonly tick: number;
  readonly kind: 'tempo' | 'timesig' | 'keysig';
  readonly editable: boolean;
  /** 削除・移動できる（テンポ・拍子。調号は値の変更だけ） */
  readonly structural: boolean;
  readonly added: boolean;
  readonly reason: string | null;
  readonly edited: boolean;
  readonly ev: SourceMetaEvent;
  /** 現在の値の表示 */
  readonly current: string;
  /** 原本の値の表示（編集済みのときだけ使う） */
  readonly original: string;
}

const KEYS = ['C♭', 'G♭', 'D♭', 'A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#'];
const MINOR = ['A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#'];
function keyText(d: readonly number[]): string {
  const sf = (d[0] << 24) >> 24;
  if (sf < -7 || sf > 7) return `sf=${sf}`;
  return d[1] === 1 ? `${MINOR[sf + 7]} minor` : `${KEYS[sf + 7]} major`;
}
/** 調号の選択肢の表示（シャープ・フラットの数と、長調／短調の値 mi に応じた調名）。 */
export function keyOptionText(sf: number, minor: boolean): string {
  const acc = sf === 0 ? '♮0' : sf > 0 ? `♯${sf}` : `♭${-sf}`;
  return `${acc}（${minor ? `${MINOR[sf + 7]} minor` : `${KEYS[sf + 7]} major`}）`;
}
export const KEYSIG_VALUES: readonly number[] = Array.from({ length: KEYSIG_MAX - KEYSIG_MIN + 1 }, (_, i) => KEYSIG_MIN + i);
const TICK_RE = /^\d{1,9}$/;
/** 位置（tick）の入力：0 以上の整数（核と同じ単位。表示は小節.拍.tick を併記する）。 */
export function parseTick(text: string): { ok: true; tick: number } | { ok: false; error: string } {
  const t = text.trim();
  if (!TICK_RE.test(t)) return { ok: false, error: '位置は 0 以上の整数の tick で入力してください' };
  return { ok: true, tick: Number(t) };
}

function valueText(metaType: number, d: readonly number[]): string {
  if (metaType === META_TEMPO) { const us = tempoOf(d).usPerQuarter; return us > 0 ? `♩=${bpmText(us)}（${us} µs）` : `${us} µs`; }
  if (metaType === META_TIMESIG) { const t = timeSigOf(d); return `${t.numerator}/${t.denominator}`; }
  return keyText(d);
}

/** シートの行（tick 順）。テンポ・拍子・調号の値、テンポ・拍子の位置・削除を編集できる（同 tick 同種の重複など編集できない行は理由を出す）。 */
export function metaRows(p: Project): MetaRow[] {
  return sourceMetaEvents(p).map((ev) => ({
    ref: ev.ref, tick: ev.tick, kind: ev.metaType === META_TEMPO ? 'tempo' : ev.metaType === META_TIMESIG ? 'timesig' : 'keysig',
    editable: ev.editable, structural: ev.structural, added: ev.added, reason: ev.reason, edited: ev.edited, ev,
    current: valueText(ev.metaType, ev.data) + (ev.originalTick !== null && ev.originalTick !== ev.tick ? `（原本の位置 tick ${ev.originalTick}）` : ''),
    original: ev.added ? '（追加）' : valueText(ev.metaType, ev.originalData),
  }));
}

export interface MetaInput { readonly bpm?: string; readonly num?: string; readonly den?: string; readonly sf?: string; readonly tick?: string; readonly del?: boolean }
/** シートで追加する行（確定前は画面の中だけ）。 */
export interface MetaAdd { readonly key: string; readonly kind: 'tempo' | 'timesig'; readonly tick: string; readonly bpm?: string; readonly num?: string; readonly den?: string }

/**
 * 入力の検査と変更の一覧。値・位置が変わらない行は変更に含めない（同じテンポ値への変更を束に入れない：K-4 は核でも拒否）。1行でも不正なら changes は空（確定させない）。
 * 入力欄の文字が初期値（initial）のままの項目は触っていないものとして扱う（BPM の小数3桁表示で往復しない µs を勝手に変えないため）。
 * 削除の印を付けた行は削除だけ（値・位置の入力は使わない）。追加の行（adds）は位置と値を検査して追加にする。
 * preview は「格納される値」の表示（再読込後に表示される値と同じ）。
 */
export function planMeta(rows: readonly MetaRow[], inputs: Readonly<Record<string, MetaInput>>, initial: Readonly<Record<string, MetaInput>> = {}, adds: readonly MetaAdd[] = []):
  { changes: MetaChange[]; errors: Record<string, string>; preview: Record<string, string>; valid: boolean } {
  const changes: MetaChange[] = [];
  const errors: Record<string, string> = {};
  const preview: Record<string, string> = {};
  // 入力欄の値が与えられ、かつ初期値と違う項目だけを「触った」とみなす（与えられない項目は変えない）
  const touched = (a: string | undefined, b: string | undefined) => a !== undefined && a.trim() !== (b ?? '');
  for (const r of rows) {
    const inp = inputs[r.ref];
    if (!inp || !r.editable) continue;
    const ini = initial[r.ref] ?? {};
    if (inp.del && r.structural) { changes.push({ ref: r.ref, kind: 'delete', expect: r.tick }); preview[r.ref] = '削除'; continue; }
    if (r.kind === 'tempo' && touched(inp.bpm, ini.bpm)) {
      const cur = tempoOf(r.ev.data).usPerQuarter;
      const x = parseBpm(inp.bpm ?? '');
      if (!x.ok) { errors[r.ref] = x.error; continue; }
      preview[r.ref] = `${x.us} µs → ♩=${x.stored}${x.differs ? `（入力 ${(inp.bpm ?? '').trim()} は格納値 ${x.stored} になります）` : ''}`;
      if (x.us !== cur) changes.push({ ref: r.ref, kind: 'tempo', usPerQuarter: x.us, expect: cur });
    } else if (r.kind === 'timesig' && (touched(inp.num, ini.num) || touched(inp.den, ini.den))) {
      const cur = timeSigOf(r.ev.data);
      const x = parseTimeSig(inp.num ?? '', inp.den ?? '');
      if (!x.ok) { errors[r.ref] = x.error; continue; }
      preview[r.ref] = `${x.numerator}/${x.denominator}（補助値は元のまま）`;
      if (x.numerator !== cur.numerator || x.denominator !== cur.denominator) {
        changes.push({ ref: r.ref, kind: 'timesig', numerator: x.numerator, denominator: x.denominator, expect: cur });
      }
    } else if (r.kind === 'keysig' && touched(inp.sf, ini.sf)) {
      const cur = keySigOf(r.ev.data).sharpsFlats;
      const v = Number((inp.sf ?? '').trim());
      if (!Number.isInteger(v) || v < KEYSIG_MIN || v > KEYSIG_MAX) { errors[r.ref] = `調号は ♭${-KEYSIG_MIN}〜♯${KEYSIG_MAX} です`; continue; }
      preview[r.ref] = `${keyOptionText(v, r.ev.data[1] === 1)}（長調／短調は元のまま）`;
      if (v !== cur) changes.push({ ref: r.ref, kind: 'keysig', sharpsFlats: v, expect: cur });
    }
    if (r.structural && touched(inp.tick, ini.tick)) {
      const x = parseTick(inp.tick ?? '');
      if (!x.ok) { errors[r.ref] = x.error; continue; }
      if (x.tick !== r.tick) { changes.push({ ref: r.ref, kind: 'move', tick: x.tick, expect: r.tick }); preview[r.ref] = `${preview[r.ref] ? preview[r.ref] + '、' : ''}tick ${r.tick} → ${x.tick} へ移動`; }
    }
  }
  for (const a of adds) {
    const t = parseTick(a.tick);
    if (!t.ok) { errors[a.key] = t.error; continue; }
    if (a.kind === 'tempo') {
      const x = parseBpm(a.bpm ?? '');
      if (!x.ok) { errors[a.key] = x.error; continue; }
      preview[a.key] = `tick ${t.tick} に ♩=${x.stored}（${x.us} µs）を追加`;
      changes.push({ ref: null, kind: 'addTempo', tick: t.tick, usPerQuarter: x.us });
    } else {
      const x = parseTimeSig(a.num ?? '', a.den ?? '');
      if (!x.ok) { errors[a.key] = x.error; continue; }
      preview[a.key] = `tick ${t.tick} に ${x.numerator}/${x.denominator} を追加（補助値はその位置で有効な拍子から）`;
      changes.push({ ref: null, kind: 'addTimeSig', tick: t.tick, numerator: x.numerator, denominator: x.denominator });
    }
  }
  const valid = Object.keys(errors).length === 0;
  return { changes: valid ? changes : [], errors, preview, valid };
}

/** 入力欄の初期値（現在の値）。 */
export function initialInputs(rows: readonly MetaRow[]): Record<string, MetaInput> {
  const o: Record<string, MetaInput> = {};
  for (const r of rows) {
    const tick = r.structural ? { tick: String(r.tick) } : {};
    if (r.kind === 'tempo') { const us = tempoOf(r.ev.data).usPerQuarter; o[r.ref] = { bpm: us > 0 ? String(Number(bpmText(us))) : '', ...tick }; }
    else if (r.kind === 'timesig') { const t = timeSigOf(r.ev.data); o[r.ref] = { num: String(t.numerator), den: String(t.denominator), ...tick }; }
    else o[r.ref] = { sf: String(keySigOf(r.ev.data).sharpsFlats) };
  }
  return o;
}
