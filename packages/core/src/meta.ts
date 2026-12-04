// 原本メタイベント（テンポ FF 51 03・拍子 FF 58 04・調号 FF 59 02）の編集：参照・検査・バイト列への反映。
// テンポ・拍子の値の変更（データバイトの置き換えだけ）。
// テンポ・拍子の追加・削除・移動、調号の値（シャープ・フラットの数）の変更を加えた（原本チャンク方式の狭い拡張）。
//   - 値の変更だけなら従来どおりデータバイトの置き換えだけ（チャンク長・ファイル長・デルタ・tick・順序は変わらない）。
//   - 追加・削除・移動があるチャンクだけ、そのチャンクを作り直す。対象外のイベントは絶対 tick・相対順序・本体の生バイト
//     （ランニングステータスの省略形を含む）を保ち、デルタは値が変わらない限り原本の生バイト（非最小表現を含む）を使う。
//     値が変わったデルタだけを最小の VLQ で符号化し、チャンク長を書き直す。ヘッダ・他のチャンクには触れない。
//   - 調号は値の変更だけ（追加・削除・移動・長短の切替は対象外）。
import type { SmfEvent, SmfRead } from './smf.ts';
import { readSmf } from './smf.ts';

export const META_TEMPO = 0x51;
export const META_TIMESIG = 0x58;
export const META_KEYSIG = 0x59;
export const MAX_US_PER_QUARTER = 0xffffff;        // FF 51 03 の3バイト
export const TIMESIG_DENOMINATORS = [1, 2, 4, 8, 16, 32, 64] as const;   // 2 のべき乗（dd＝0〜6）
export const KEYSIG_MIN = -7;
export const KEYSIG_MAX = 7;
/** 追加する拍子の補助値（cc＝メトロノームのクロック数、bb＝四分音符あたりの32分音符数）の既定。直前に有効な拍子イベントがあればその値を写す。 */
export const TIMESIG_AUX_DEFAULT: readonly [number, number] = [24, 8];
/** 追加したイベントを置く原本トラック（Type 1 のテンポマップの慣例：最初の MTrk）。 */
export const ADD_TRACK = 0;

/**
 * 編集の記録（原本と異なるものだけを持つ）。
 * - 原本のイベント（ref＝m<track>.<order>）：data は現在のデータ。tick は移動したときだけ（現在の tick）。deleted は削除したときだけ（data は原本のまま）。
 * - 追加したイベント（ref＝a<k>、order＝-1、track＝ADD_TRACK）：data・tick は常にある。
 */
export interface SourceMetaEdit {
  readonly ref: string;
  readonly track: number;
  readonly order: number;
  readonly metaType: number;           // 0x51・0x58・0x59
  readonly data: readonly number[];    // 0x51 は3バイト、0x58 は4バイト、0x59 は2バイト
  readonly tick?: number;
  readonly deleted?: true;
}

export interface TempoValue { readonly usPerQuarter: number }
export interface TimeSigValue { readonly numerator: number; readonly denominator: number }
export interface KeySigValue { readonly sharpsFlats: number }

const REF_RE = /^m(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const ADD_RE = /^a([1-9][0-9]*)$/;
export const refOf = (track: number, order: number): string => `m${track}.${order}`;
export function parseRef(ref: unknown): { track: number; order: number } | null {
  if (typeof ref !== 'string') return null;
  const m = REF_RE.exec(ref);
  return m ? { track: Number(m[1]), order: Number(m[2]) } : null;
}
export function parseAddRef(ref: unknown): number | null {
  if (typeof ref !== 'string') return null;
  const m = ADD_RE.exec(ref);
  return m ? Number(m[1]) : null;
}

/** 編集できる種別とデータ長（核の tempoMap もデータ長 3 のテンポだけを採る）。 */
export const EDIT_LENGTH: Readonly<Record<number, number>> = { [META_TEMPO]: 3, [META_TIMESIG]: 4, [META_KEYSIG]: 2 };
/** 追加・削除・移動ができる種別（調号は値の変更だけ）。 */
export const STRUCTURAL = new Set<number>([META_TEMPO, META_TIMESIG]);

export function findEvent(read: SmfRead, track: number, order: number): SmfEvent | null {
  const t = read.tracks.find((x) => x.trackIndex === track);
  return t?.events[order] ?? null;
}

/** 同じ tick に同じ種別のメタイベントが別にあるか（同一トラック・別トラックとも）。 */
export function hasSameTickTwin(read: SmfRead, track: number, ev: SmfEvent): boolean {
  for (const t of read.tracks) for (const e of t.events) {
    if (e.kind === 'meta' && e.metaType === ev.metaType && e.tick === ev.tick && !(t.trackIndex === track && e.order === ev.order)) return true;
  }
  return false;
}

/** 編集の可否（不可なら理由の code と文）。 */
export function editability(read: SmfRead, track: number, order: number):
  { ok: true; ev: SmfEvent } | { ok: false; code: string; message: string; ev: SmfEvent | null } {
  if (read.classification.inputClass !== 'accept') return { ok: false, code: 'E-INPUT-PRESERVE-ONLY', message: '保全のみ可能な入力の原本イベントは編集できない', ev: null };
  const ev = findEvent(read, track, order);
  if (!ev || ev.kind !== 'meta' || ev.metaType === null || !(ev.metaType in EDIT_LENGTH)) {
    return { ok: false, code: 'E-TARGET-NOT-FOUND', message: '対象のテンポ・拍子・調号イベントが無い', ev };
  }
  if (ev.data.length !== EDIT_LENGTH[ev.metaType]) {
    return { ok: false, code: 'E-TARGET-NOT-FOUND', message: `データ長が標準でない（${ev.data.length}）イベントは編集できない`, ev };
  }
  if (hasSameTickTwin(read, track, ev)) {
    return { ok: false, code: 'E-META-AMBIGUOUS', message: '同じ tick に同じ種別のイベントが複数あり、編集対象を安全に特定できない', ev };
  }
  return { ok: true, ev };
}

export const tempoOf = (d: readonly number[]): TempoValue => ({ usPerQuarter: (d[0] << 16) | (d[1] << 8) | d[2] });
export const timeSigOf = (d: readonly number[]): TimeSigValue => ({ numerator: d[0], denominator: 2 ** d[1] });
export const keySigOf = (d: readonly number[]): KeySigValue => ({ sharpsFlats: (d[0] << 24) >> 24 });

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** テンポの値の検査。原本と同じ値（編集なしへ戻す）は値域外でも受け付ける。丸め・補正はしない。original=null は追加（原本なし）。 */
export function tempoProblem(us: unknown, original: TempoValue | null): string | null {
  if (original && isInt(us) && us === original.usPerQuarter) return null;
  if (!isInt(us) || us < 1 || us > MAX_US_PER_QUARTER) return `usPerQuarter は 1〜${MAX_US_PER_QUARTER} の整数`;
  return null;
}

/** 拍子の値の検査。分子 1〜255、分母は 1・2・4・8・16・32・64。原本と同じ値は値域外でも受け付ける。 */
export function timeSigProblem(num: unknown, den: unknown, original: TimeSigValue | null): string | null {
  if (original && isInt(num) && isInt(den) && num === original.numerator && den === original.denominator) return null;
  if (!isInt(num) || num < 1 || num > 255) return '分子は 1〜255 の整数';
  if (!isInt(den) || !(TIMESIG_DENOMINATORS as readonly number[]).includes(den)) return `分母は ${TIMESIG_DENOMINATORS.join('・')} のいずれか`;
  return null;
}

/** 調号の値の検査（シャープ正・フラット負の数、−7〜7）。原本と同じ値は値域外でも受け付ける。 */
export function keySigProblem(sf: unknown, original: KeySigValue): string | null {
  if (isInt(sf) && sf === original.sharpsFlats) return null;
  if (!isInt(sf) || sf < KEYSIG_MIN || sf > KEYSIG_MAX) return `sharpsFlats は ${KEYSIG_MIN}〜${KEYSIG_MAX} の整数`;
  return null;
}

export function tempoData(us: number): number[] { return [(us >> 16) & 0xff, (us >> 8) & 0xff, us & 0xff]; }
/** 拍子のデータ：分子・分母だけを置き換え、補助値（cc：メトロノーム、bb：32分音符）は既存の値を保つ。 */
export function timeSigData(cur: readonly number[], num: number, den: number): number[] {
  return [num, Math.round(Math.log2(den)), cur[2], cur[3]];
}
/** 調号のデータ：シャープ・フラットの数だけを置き換え、長調／短調の値（mi）は既存の値を保つ。 */
export function keySigData(cur: readonly number[], sf: number): number[] {
  return [sf & 0xff, cur[1]];
}

/** 本体の前置き（FF type 長さ）。原本のイベントは原本の生バイトのまま（非最小の長さ表現も保つ）。 */
function prefixHex(ev: SmfEvent): string {
  return ev.bodyHex.slice(0, ev.bodyHex.length - ev.data.length * 2);
}
const CANON_PREFIX: Readonly<Record<number, string>> = { [META_TEMPO]: 'ff5103', [META_TIMESIG]: 'ff5804', [META_KEYSIG]: 'ff5902' };
const toHex = (d: readonly number[]): string => d.map((x) => x.toString(16).padStart(2, '0')).join('');
function fromHex(h: string): number[] { const o: number[] = []; for (let i = 0; i < h.length; i += 2) o.push(parseInt(h.slice(i, i + 2), 16)); return o; }
export function vlq(n: number): number[] {
  const out = [n & 0x7f];
  for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) out.unshift((v & 0x7f) | 0x80);
  return out;
}
function readVlqHex(h: string): number { let v = 0; for (let i = 0; i < h.length; i += 2) v = v * 128 + (parseInt(h.slice(i, i + 2), 16) & 0x7f); return v; }

/** イベントのデータ部のファイル内位置（チャンク先頭＋8＋イベント位置＋デルタ長＋本体長−データ長）。 */
export function dataOffset(read: SmfRead, track: number, ev: SmfEvent): number {
  const t = read.tracks.find((x) => x.trackIndex === track);
  const c = t ? read.chunks[t.chunkIndex] : undefined;
  if (!c) throw new Error('dataOffset: トラックのチャンクが無い');
  return c.offset + 8 + ev.offset + ev.deltaHex.length / 2 + ev.bodyHex.length / 2 - ev.data.length;
}

/** 編集が構造（追加・削除・移動）を含むか。 */
export const isStructural = (e: SourceMetaEdit): boolean => e.order < 0 || e.deleted === true || e.tick !== undefined;

export interface PlannedEvent {
  readonly tick: number;
  readonly bodyHex: string;
  readonly deltaHex: string;           // 書き出すデルタ
  readonly origin: { readonly order: number } | null;   // 原本のイベント（順序）。追加なら null
  readonly ref: string | null;         // 編集の対象（値・位置・追加）なら参照
}

export class MetaPatchError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

/**
 * 1つの原本 MTrk の編集後のイベント列を作る（構造の編集があるトラック用）。
 * 並び：移動・追加していない原本イベントは原本の順。移動・追加したイベントは「tick がそれより大きい最初のイベント、またはトラック終端」の直前へ、
 * 同じ位置に複数あれば (tick, 種別) の順に置く。トラック終端より後ろへは置けない（終端の tick を変えないため）。
 * 置いた直後のイベントがランニングステータス（ステータス省略）なら、メタイベントがランニングステータスを打ち切るため原本の生バイトを保てない → 拒否。
 */
export function planTrack(read: SmfRead, track: number, edits: readonly SourceMetaEdit[]): PlannedEvent[] {
  const t = read.tracks.find((x) => x.trackIndex === track);
  if (!t || !t.ok) throw new MetaPatchError('E-TARGET-NOT-FOUND', `トラック ${track} が無いか読めない`);
  const byRef = new Map(edits.map((e) => [e.ref, e]));
  const fixed: { tick: number; bodyHex: string; ev: SmfEvent; ref: string | null }[] = [];
  const floating: { tick: number; bodyHex: string; ev: SmfEvent | null; ref: string; metaType: number }[] = [];
  for (const ev of t.events) {
    const ref = refOf(track, ev.order);
    const ed = byRef.get(ref);
    if (ed?.deleted) continue;
    const body = ed ? prefixHex(ev) + toHex(ed.data) : ev.bodyHex;
    if (ed && ed.tick !== undefined && ed.tick !== ev.tick) floating.push({ tick: ed.tick, bodyHex: body, ev, ref, metaType: ev.metaType as number });
    else fixed.push({ tick: ev.tick, bodyHex: body, ev, ref: ed ? ref : null });
  }
  for (const e of edits) {
    if (e.order >= 0 || e.track !== track) continue;
    if (e.tick === undefined) throw new MetaPatchError('E-COMMIT-CHECK', `追加イベント ${e.ref} に tick が無い`);
    floating.push({ tick: e.tick, bodyHex: CANON_PREFIX[e.metaType] + toHex(e.data), ev: null, ref: e.ref, metaType: e.metaType });
  }
  floating.sort((a, b) => a.tick - b.tick || a.metaType - b.metaType || (a.bodyHex < b.bodyHex ? -1 : a.bodyHex > b.bodyHex ? 1 : 0));
  const eot = fixed[fixed.length - 1];
  if (!eot || eot.ev.kind !== 'meta' || eot.ev.metaType !== 0x2f) throw new MetaPatchError('E-COMMIT-CHECK', `トラック ${track} の終端が無い`);
  const seq: { tick: number; bodyHex: string; ev: SmfEvent | null; ref: string | null }[] = [];
  let fi = 0;
  for (const f of fixed) {
    while (fi < floating.length && (floating[fi].tick < f.tick || f === eot)) {
      if (floating[fi].tick > eot.tick) throw new MetaPatchError('E-META-POSITION', `トラック ${track} の終端（tick ${eot.tick}）より後ろには置けない`);
      seq.push(floating[fi++]);
    }
    seq.push(f);
  }
  const out: PlannedEvent[] = [];
  let prev = 0;
  for (const [i, x] of seq.entries()) {
    const delta = x.tick - prev;
    if (delta < 0) throw new MetaPatchError('E-COMMIT-CHECK', 'デルタが負になる');
    const keepRaw = x.ev !== null && !floating.includes(x as typeof floating[number]) && readVlqHex(x.ev.deltaHex) === delta;
    const deltaHex = keepRaw ? (x.ev as SmfEvent).deltaHex : toHex(vlq(delta));
    // 置いたメタイベント（移動・追加）の直後がランニングステータスのチャネルイベントなら、その省略形を保てない
    const isFloating = floating.includes(x as typeof floating[number]);
    const next = seq[i + 1];
    if (isFloating && next && next.ev && next.ev.runningStatus) {
      throw new MetaPatchError('E-META-POSITION', `その位置の直後のイベントがランニングステータス（ステータス省略）のため、メタイベントを置くと原本の符号化を保てない`);
    }
    out.push({ tick: x.tick, bodyHex: x.bodyHex, deltaHex, origin: x.ev ? { order: x.ev.order } : null, ref: x.ref });
    prev = x.tick;
  }
  return out;
}

/** 原本の写しに編集を反映したバイト列（編集なしなら原本の写しそのもの）。構造の編集があるチャンクだけを作り直す。 */
export function patchSource(src: Uint8Array, read: SmfRead, edits: readonly SourceMetaEdit[]): Uint8Array {
  if (edits.length === 0) return src.slice();
  const structTracks = new Set(edits.filter(isStructural).map((e) => e.track));
  // 値の変更だけのトラック：データバイトの置き換え（位置は変わらない）
  const out0 = src.slice();
  for (const e of edits) {
    if (structTracks.has(e.track)) continue;
    const ev = findEvent(read, e.track, e.order);
    if (!ev || ev.data.length !== e.data.length) throw new MetaPatchError('E-COMMIT-CHECK', `patchSource: 対象 ${e.ref} が原本と合わない`);
    out0.set(e.data, dataOffset(read, e.track, ev));
  }
  if (structTracks.size === 0) return out0;
  const h = read.header;
  if (!h) throw new MetaPatchError('E-COMMIT-CHECK', 'ヘッダが無い');
  const parts: Uint8Array[] = [out0.subarray(0, 8 + h.headerLength)];
  for (const c of read.chunks) {
    const raw = out0.subarray(c.offset, c.offset + 8 + c.dataLength);
    if (!c.isTrack || !structTracks.has(c.trackIndex as number)) { parts.push(raw); continue; }
    const plan = planTrack(read, c.trackIndex as number, edits.filter((e) => e.track === c.trackIndex));
    const body = fromHex(plan.map((x) => x.deltaHex + x.bodyHex).join(''));
    const head = new Uint8Array(8);
    head.set(raw.subarray(0, 4), 0);
    const L = body.length;
    head[4] = (L >>> 24) & 0xff; head[5] = (L >>> 16) & 0xff; head[6] = (L >>> 8) & 0xff; head[7] = L & 0xff;
    parts.push(head, Uint8Array.from(body));
  }
  if (read.trailing) parts.push(out0.subarray(read.trailing.offset));
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** 原本のバイト位置のうち、編集してよいデータバイトの範囲（accept の入力、標準長、同 tick 同種の重複なし）。 */
export function editableRanges(read: SmfRead): { track: number; order: number; ev: SmfEvent; start: number; end: number }[] {
  const out: { track: number; order: number; ev: SmfEvent; start: number; end: number }[] = [];
  if (read.classification.inputClass !== 'accept') return out;
  for (const t of read.tracks) for (const ev of t.events) {
    if (ev.kind !== 'meta' || ev.metaType === null || !(ev.metaType in EDIT_LENGTH)) continue;
    if (!editability(read, t.trackIndex, ev.order).ok) continue;
    const start = dataOffset(read, t.trackIndex, ev);
    out.push({ track: t.trackIndex, order: ev.order, ev, start, end: start + ev.data.length });
  }
  return out;
}

/** 補助値（cc bb）：tick の時点で有効な拍子（編集後の読み取り結果、tick 以前で最後のもの）の値。無ければ既定。 */
export function timeSigAuxAt(read: SmfRead, tick: number): [number, number] {
  let best: { tick: number; track: number; order: number; d: readonly number[] } | null = null;
  for (const t of read.tracks) for (const e of t.events) {
    if (e.kind !== 'meta' || e.metaType !== META_TIMESIG || e.data.length !== 4 || e.tick > tick) continue;
    if (!best || e.tick > best.tick || (e.tick === best.tick && (t.trackIndex > best.track || (t.trackIndex === best.track && e.order > best.order)))) {
      best = { tick: e.tick, track: t.trackIndex, order: e.order, d: e.data };
    }
  }
  return best ? [best.d[2], best.d[3]] : [TIMESIG_AUX_DEFAULT[0], TIMESIG_AUX_DEFAULT[1]];
}

export function sortEdits(list: readonly SourceMetaEdit[]): SourceMetaEdit[] {
  const key = (e: SourceMetaEdit) => (e.order >= 0 ? [0, e.track, e.order] : [1, e.track, parseAddRef(e.ref) ?? 0]);
  return [...list].sort((a, b) => { const x = key(a), y = key(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; });
}

export const sameData = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);
export const sameEdit = (a: SourceMetaEdit | undefined, b: SourceMetaEdit | undefined): boolean =>
  a === b || (!!a && !!b && a.ref === b.ref && a.track === b.track && a.order === b.order && a.metaType === b.metaType
    && sameData(a.data, b.data) && a.tick === b.tick && a.deleted === b.deleted);

/**
 * song.mid の原本部分（原本と同じ数・順のチャンク）から編集の記録を復元する（束の読み込み）。MIDI がメタイベントの正本。
 * 対象外のチャンクはバイト同一、編集対象の MTrk は「固定イベント（編集可能なテンポ・拍子・調号以外の全部）が同じ tick・同じ本体で同じ順」で、
 * 差は編集可能な種別のイベントだけ。復元した記録で原本を作り直し、元の song の原本部分とバイト一致しなければ曖昧・不正として null。
 * 追加の参照 a<k> は (tick, 種別) の順に 1 から振り直す（履歴は保存しないので、読み込み後の参照の安定だけを保つ）。
 */
export function decodeEdits(src: Uint8Array, read: SmfRead, songPart: Uint8Array): { edits: SourceMetaEdit[] } | { error: string } {
  if (read.classification.inputClass !== 'accept') {
    // 保全のみ可能な入力は編集できない：原本部分はバイト同一（トラック数欄を除く）でなければならない
    return { error: 'preserve-only' };
  }
  const sr = readSmf(songPart);
  if (!sr.header || sr.chunks.length !== read.chunks.length) return { error: 'チャンク数' };
  const h = read.header as NonNullable<SmfRead['header']>;
  for (let i = 0; i < 8 + h.headerLength; i++) if (i !== 10 && i !== 11 && songPart[i] !== src[i]) return { error: 'ヘッダ' };
  const edits: SourceMetaEdit[] = [];
  const added: { track: number; tick: number; metaType: number; data: number[] }[] = [];
  for (const c of read.chunks) {
    const sc = sr.chunks[c.index];
    const a = src.subarray(c.offset, c.offset + 8 + c.dataLength);
    const b = songPart.subarray(sc.offset, sc.offset + 8 + sc.dataLength);
    if (a.length === b.length && a.every((x, i) => x === b[i])) continue;
    if (!c.isTrack || sc.id !== c.id) return { error: `チャンク ${c.index}` };
    const track = c.trackIndex as number;
    const ot = read.tracks.find((t) => t.trackIndex === track);
    const nt = sr.tracks.find((t) => t.chunkIndex === c.index);
    if (!ot || !nt || !ot.ok || !nt.ok) return { error: `トラック ${track} を読めない` };
    const cand = (ev: SmfEvent) => ev.kind === 'meta' && ev.metaType !== null && ev.metaType in EDIT_LENGTH && ev.data.length === EDIT_LENGTH[ev.metaType];
    const editableO = new Set(ot.events.filter((ev) => cand(ev) && editability(read, track, ev.order).ok).map((ev) => ev.order));
    // 固定イベントの並びの照合
    const fixedO = ot.events.filter((ev) => !editableO.has(ev.order));
    let fi = 0;
    const freeN: SmfEvent[] = [];
    for (const ev of nt.events) {
      const f = fixedO[fi];
      if (f && f.tick === ev.tick && f.bodyHex === ev.bodyHex) { fi++; continue; }
      if (!cand(ev)) return { error: `トラック ${track} の固定イベント` };
      freeN.push(ev);
    }
    if (fi !== fixedO.length) return { error: `トラック ${track} の固定イベントの欠落` };
    // 編集可能なイベントの対応：同 tick・同種を同じイベントとみなす → 残りは同種・同じ前置きの順で移動 → 残りは削除・追加
    const restO = ot.events.filter((ev) => editableO.has(ev.order));
    const usedN = new Set<SmfEvent>();
    const pending: SmfEvent[] = [];
    for (const o of restO) {
      const n = freeN.find((x) => !usedN.has(x) && x.metaType === o.metaType && x.tick === o.tick);
      if (n) {
        usedN.add(n);
        if (n.bodyHex.slice(0, n.bodyHex.length - n.data.length * 2) !== prefixHex(o)) return { error: `${refOf(track, o.order)} の前置き` };
        if (!sameData(n.data, o.data)) edits.push({ ref: refOf(track, o.order), track, order: o.order, metaType: o.metaType as number, data: [...n.data] });
      } else pending.push(o);
    }
    for (const o of pending) {
      if (o.metaType === META_KEYSIG) return { error: '調号の削除・移動' };
      const n = freeN.find((x) => !usedN.has(x) && x.metaType === o.metaType && x.bodyHex.slice(0, x.bodyHex.length - x.data.length * 2) === prefixHex(o));
      if (n) { usedN.add(n); edits.push({ ref: refOf(track, o.order), track, order: o.order, metaType: o.metaType as number, data: [...n.data], tick: n.tick }); }
      else edits.push({ ref: refOf(track, o.order), track, order: o.order, metaType: o.metaType as number, data: [...o.data], deleted: true });
    }
    for (const n of freeN) {
      if (usedN.has(n)) continue;
      if (track !== ADD_TRACK || !STRUCTURAL.has(n.metaType as number) || n.bodyHex.slice(0, 6) !== CANON_PREFIX[n.metaType as number]) return { error: `トラック ${track} の追加イベント` };
      added.push({ track, tick: n.tick, metaType: n.metaType as number, data: [...n.data] });
    }
  }
  added.sort((x, y) => x.tick - y.tick || x.metaType - y.metaType);
  for (const [i, a] of added.entries()) edits.push({ ref: `a${i + 1}`, track: a.track, order: -1, metaType: a.metaType, data: a.data, tick: a.tick });
  let rebuilt: Uint8Array;
  try { rebuilt = patchSource(src, read, sortEdits(edits)); } catch (e) { return { error: e instanceof Error ? e.message : String(e) }; }
  if (rebuilt.length !== songPart.length) return { error: '作り直した長さ' };
  for (let i = 0; i < rebuilt.length; i++) if (i !== 10 && i !== 11 && rebuilt[i] !== songPart[i]) return { error: `作り直した列の位置 ${i}` };
  return { edits: sortEdits(edits) };
}
