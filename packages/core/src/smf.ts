// SMF の読み取り（無損失）と入力の3分類。spec/input-classification.md に従う。
// 解析結果は表示・再生用の「写し」。書き戻しには使わない（原本のバイト列が正）。
import { sha256Hex } from './sha256.ts';

export type InputClass = 'accept' | 'preserve-only' | 'reject';
export type ReasonCode =
  | 'no-header' | 'header-too-short' | 'chunk-overflow' | 'format-0' | 'format-2' | 'format-unknown'
  | 'smpte-division' | 'zero-division' | 'trailing-bytes' | 'track-count-mismatch' | 'mtrk-unparsable';

export interface Classification {
  readonly inputClass: InputClass;
  readonly reasons: readonly ReasonCode[];
  readonly detail: readonly string[];
}

export interface HeaderInfo {
  readonly headerLength: number;      // MThd のデータ長（標準は6）
  readonly format: number;
  readonly declaredTracks: number;
  readonly division: number;          // 4分音符あたりの tick（拍基準のときだけ受理）
  readonly extensionHex: string;      // 拡張部（逐語保持。解釈しない）
}

export interface ChunkInfo {
  readonly index: number;             // ファイル内のチャンク順（MThd を除く）
  readonly id: string;                // 4文字（latin1）
  readonly offset: number;            // チャンク先頭（ID の位置）
  readonly dataLength: number;
  readonly sha256: string;            // チャンク全体（ID＋長さ＋データ）の SHA-256
  readonly isTrack: boolean;
  readonly trackIndex: number | null; // MTrk の通し番号
}

export type EventKind = 'channel' | 'meta' | 'sysex';

export interface SmfEvent {
  readonly tick: number;              // 絶対 tick（原分解能の整数）
  readonly order: number;             // トラック内の順序
  readonly offset: number;            // チャンクデータ内のイベント先頭（デルタの位置）
  readonly deltaHex: string;          // デルタの生バイト（非最小表現も保持）
  readonly bodyHex: string;           // イベント本体の生バイト（ランニングステータスなら省略された形のまま）
  readonly kind: EventKind;
  readonly status: number;            // 実効ステータス（チャネル: 0x80〜0xEF、メタ: 0xFF、SysEx: 0xF0/0xF7）
  readonly runningStatus: boolean;
  readonly channel: number | null;    // 1〜16
  readonly data: readonly number[];   // チャネル: データバイト、メタ・SysEx: データ部
  readonly metaType: number | null;
}

export interface TrackParse {
  readonly trackIndex: number;
  readonly chunkIndex: number;
  readonly ok: boolean;
  readonly error: { readonly code: string; readonly offset: number } | null;
  readonly events: readonly SmfEvent[];  // 読めた所まで
  readonly endTick: number | null;
}

export interface TempoPoint { readonly tick: number; readonly usPerQuarter: number; readonly track: number }

export interface SmfRead {
  readonly classification: Classification;
  readonly sha256: string;
  readonly size: number;
  readonly header: HeaderInfo | null;
  readonly chunks: readonly ChunkInfo[];
  readonly trailing: { readonly offset: number; readonly length: number; readonly hex: string } | null;
  readonly tracks: readonly TrackParse[];        // reject のときは空
  readonly tempoMap: readonly TempoPoint[];
}

const hex = (b: Uint8Array, s: number, e: number): string => {
  let o = '';
  for (let i = s; i < e; i++) o += b[i].toString(16).padStart(2, '0');
  return o;
};

const be32 = (b: Uint8Array, p: number): number => ((b[p] << 24) >>> 0) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3];
const be16 = (b: Uint8Array, p: number): number => (b[p] << 8) | b[p + 1];

/** 可変長数値（1〜4バイト）。読めなければ null。非最小表現は値として受け入れる。 */
export function readVlq(b: Uint8Array, p: number, end: number): { value: number; next: number } | null {
  let v = 0;
  for (let i = 0; i < 4; i++) {
    if (p + i >= end) return null;
    const c = b[p + i];
    v = v * 128 + (c & 0x7f);
    if ((c & 0x80) === 0) return { value: v, next: p + i + 1 };
  }
  return null;
}

/** MTrk のデータ部を読む。spec §3。 */
export function parseTrackData(b: Uint8Array, start: number, end: number, trackIndex: number, chunkIndex: number): TrackParse {
  const events: SmfEvent[] = [];
  let p = start;
  let tick = 0;
  let running: number | null = null;
  let sawEot = false;
  const fail = (code: string, at: number): TrackParse =>
    ({ trackIndex, chunkIndex, ok: false, error: { code, offset: at - start }, events, endTick: null });
  while (p < end) {
    if (sawEot) return fail('bytes-after-eot', p);
    const evStart = p;
    const d = readVlq(b, p, end);
    if (!d) return fail('bad-delta', p);
    tick += d.value;
    p = d.next;
    const bodyStart = p;
    if (p >= end) return fail('missing-event', p);
    const s = b[p];
    if (s === 0xff) {
      if (p + 1 >= end) return fail('truncated-meta', p);
      const type = b[p + 1];
      const l = readVlq(b, p + 2, end);
      if (!l) return fail('bad-meta-length', p);
      if (l.next + l.value > end) return fail('meta-overflow', p);
      const data = Array.from(b.subarray(l.next, l.next + l.value));
      p = l.next + l.value;
      running = null;
      if (type === 0x2f) {
        if (l.value !== 0) return fail('bad-eot', bodyStart);
        sawEot = true;
      }
      events.push({ tick, order: events.length, offset: evStart - start, deltaHex: hex(b, evStart, bodyStart),
        bodyHex: hex(b, bodyStart, p), kind: 'meta', status: 0xff, runningStatus: false, channel: null, data, metaType: type });
    } else if (s === 0xf0 || s === 0xf7) {
      const l = readVlq(b, p + 1, end);
      if (!l) return fail('bad-sysex-length', p);
      if (l.next + l.value > end) return fail('sysex-overflow', p);
      const data = Array.from(b.subarray(l.next, l.next + l.value));
      p = l.next + l.value;
      running = null;
      events.push({ tick, order: events.length, offset: evStart - start, deltaHex: hex(b, evStart, bodyStart),
        bodyHex: hex(b, bodyStart, p), kind: 'sysex', status: s, runningStatus: false, channel: null, data, metaType: null });
    } else if (s >= 0xf1) {
      return fail('system-message-in-track', p);
    } else {
      let status: number;
      let rs = false;
      if (s & 0x80) {
        status = s;
        p += 1;
      } else {
        if (running === null) return fail('no-running-status', p);
        status = running;
        rs = true;
      }
      const n = (status & 0xf0) === 0xc0 || (status & 0xf0) === 0xd0 ? 1 : 2;
      if (p + n > end) return fail('truncated-channel-event', p);
      const data: number[] = [];
      for (let i = 0; i < n; i++) {
        if (b[p + i] & 0x80) return fail('bad-data-byte', p + i);
        data.push(b[p + i]);
      }
      p += n;
      running = status;
      events.push({ tick, order: events.length, offset: evStart - start, deltaHex: hex(b, evStart, bodyStart),
        bodyHex: hex(b, bodyStart, p), kind: 'channel', status, runningStatus: rs, channel: (status & 0x0f) + 1, data, metaType: null });
    }
  }
  if (!sawEot) return fail('missing-eot', p);
  return { trackIndex, chunkIndex, ok: true, error: null, events, endTick: tick };
}

/** 原本のバイト列を読み、分類する。例外を投げない。入力配列は書き換えない。 */
export function readSmf(input: Uint8Array): SmfRead {
  const b = input;
  const L = b.length;
  const sha = sha256Hex(b);
  const reject = (r: ReasonCode, detail: string, header: HeaderInfo | null = null, chunks: ChunkInfo[] = []): SmfRead => ({
    classification: { inputClass: 'reject', reasons: [r], detail: [detail] },
    sha256: sha, size: L, header, chunks, trailing: null, tracks: [], tempoMap: [],
  });
  if (L < 8 || b[0] !== 0x4d || b[1] !== 0x54 || b[2] !== 0x68 || b[3] !== 0x64) return reject('no-header', 'MThd が無い');
  const hlen = be32(b, 4);
  if (hlen < 6) return reject('header-too-short', `ヘッダ長 ${hlen} < 6`);
  if (8 + hlen > L) return reject('chunk-overflow', `ヘッダ長 ${hlen} がファイル長を超える`);
  const header: HeaderInfo = {
    headerLength: hlen, format: be16(b, 8), declaredTracks: be16(b, 10), division: be16(b, 12),
    extensionHex: hex(b, 14, 8 + hlen),
  };
  if (header.format === 0) return reject('format-0', 'Type 0', header);
  if (header.format === 2) return reject('format-2', 'Type 2', header);
  if (header.format > 2) return reject('format-unknown', `形式 ${header.format}`, header);
  if (header.division & 0x8000) return reject('smpte-division', 'SMPTE 基準の分解能', header);
  if (header.division === 0) return reject('zero-division', '分解能 0', header);

  const chunks: ChunkInfo[] = [];
  let p = 8 + hlen;
  let trailing: SmfRead['trailing'] = null;
  let trackCount = 0;
  while (p < L) {
    if (L - p < 8) { trailing = { offset: p, length: L - p, hex: hex(b, p, L) }; break; }
    let printable = true;
    for (let i = 0; i < 4; i++) if (b[p + i] < 0x20 || b[p + i] > 0x7e) printable = false;
    if (!printable) { trailing = { offset: p, length: L - p, hex: hex(b, p, L) }; break; }
    const clen = be32(b, p + 4);
    if (p + 8 + clen > L) return reject('chunk-overflow', `位置 ${p} のチャンク長 ${clen} がファイル長を超える`, header, chunks);
    const id = String.fromCharCode(b[p], b[p + 1], b[p + 2], b[p + 3]);
    const isTrack = id === 'MTrk';
    chunks.push({ index: chunks.length, id, offset: p, dataLength: clen, sha256: sha256Hex(b.subarray(p, p + 8 + clen)),
      isTrack, trackIndex: isTrack ? trackCount : null });
    if (isTrack) trackCount++;
    p += 8 + clen;
  }

  const tracks: TrackParse[] = [];
  for (const c of chunks) {
    if (!c.isTrack) continue;
    tracks.push(parseTrackData(b, c.offset + 8, c.offset + 8 + c.dataLength, c.trackIndex as number, c.index));
  }
  const reasons: ReasonCode[] = [];
  const detail: string[] = [];
  if (trailing) { reasons.push('trailing-bytes'); detail.push(`余り ${trailing.length} バイト（位置 ${trailing.offset}）`); }
  if (header.declaredTracks !== trackCount) {
    reasons.push('track-count-mismatch'); detail.push(`宣言 ${header.declaredTracks}、MTrk ${trackCount}`);
  }
  const bad = tracks.filter((t) => !t.ok);
  if (bad.length) {
    reasons.push('mtrk-unparsable');
    for (const t of bad) detail.push(`トラック ${t.trackIndex}: ${t.error?.code}（データ内位置 ${t.error?.offset}）`);
  }
  const tempoMap: TempoPoint[] = [];
  for (const t of tracks) {
    for (const e of t.events) {
      if (e.kind === 'meta' && e.metaType === 0x51 && e.data.length === 3) {
        tempoMap.push({ tick: e.tick, usPerQuarter: (e.data[0] << 16) | (e.data[1] << 8) | e.data[2], track: t.trackIndex });
      }
    }
  }
  tempoMap.sort((x, y) => x.tick - y.tick || x.track - y.track);
  return {
    classification: { inputClass: reasons.length ? 'preserve-only' : 'accept', reasons, detail },
    sha256: sha, size: L, header, chunks, trailing, tracks, tempoMap,
  };
}
