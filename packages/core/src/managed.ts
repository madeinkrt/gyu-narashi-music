// 管理トラック：値の検査、正規形の直列化、読み戻し。spec/managed-track.md に従う。
import type { SmfEvent, TrackParse } from './smf.ts';
import type { Issue } from './issues.ts';

export const MAX_END_TICK = 0x0fffffff;

export interface NoteValue { readonly tick: number; readonly dur: number; readonly pitch: number; readonly vel: number }
export interface ManagedNote extends NoteValue {
  readonly id: string;
  readonly idBinding?: 'inferred';
}
export interface ManagedTrack {
  readonly trackId: string;
  readonly name: string;
  readonly channel: number;            // 1〜16
  readonly program: number | null;
  readonly notes: readonly ManagedNote[];
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/** ノート値の検査（重なりを除く）。§5.4 ①。 */
export function checkNoteValue(n: unknown, target: Issue['target']): Issue[] {
  const issues: Issue[] = [];
  const bad = (code: string, message: string, actual: unknown, expected: unknown) =>
    issues.push({ code, class: 'validity', severity: 'error', target, message, expected, actual });
  if (typeof n !== 'object' || n === null) { bad('E-NOTE-SHAPE', 'ノートがオブジェクトでない', n, '{tick,dur,pitch,vel}'); return issues; }
  const o = n as Record<string, unknown>;
  if (!isInt(o.tick) || o.tick < 0) bad('E-TICK', 'tick は 0 以上の整数', o.tick, '>=0 の整数');
  if (!isInt(o.dur) || o.dur < 1) bad('E-DUR', 'dur は 1 以上の整数', o.dur, '>=1 の整数');
  if (!isInt(o.pitch) || o.pitch < 0 || o.pitch > 127) bad('E-PITCH', 'pitch は 0〜127 の整数', o.pitch, '0..127');
  if (!isInt(o.vel) || o.vel < 1 || o.vel > 127) bad('E-VEL', 'vel は 1〜127 の整数', o.vel, '1..127');
  if (issues.length === 0 && (o.tick as number) + (o.dur as number) > MAX_END_TICK) {
    bad('E-TICK-RANGE', 'tick+dur が SMF に符号化できる範囲（0x0FFFFFFF）を超える', (o.tick as number) + (o.dur as number), `<=${MAX_END_TICK}`);
  }
  return issues;
}

export function overlaps(a: NoteValue, b: NoteValue): boolean {
  return a.pitch === b.pitch && a.tick < b.tick + b.dur && b.tick < a.tick + a.dur;
}

export function checkTrackSettings(name: unknown, channel: unknown, program: unknown): Issue[] {
  const issues: Issue[] = [];
  const t = { trackId: null };
  if (typeof name !== 'string' || name.length < 1 || name.length > 127 || !/^[\x20-\x7e]+$/.test(name)) {
    issues.push({ code: 'E-NAME', class: 'request', severity: 'error', target: t,
      message: 'S0-1 のトラック名は印字可能 ASCII 1〜127 文字に限る（非 ASCII の文字コードは未決）', expected: 'ASCII 1..127', actual: name });
  }
  if (!isInt(channel) || channel < 1 || channel > 16) {
    issues.push({ code: 'E-CHANNEL', class: 'validity', severity: 'error', target: t, message: 'channel は 1〜16 の整数', expected: '1..16', actual: channel });
  }
  if (program !== null && (!isInt(program) || program < 0 || program > 127)) {
    issues.push({ code: 'E-PROGRAM', class: 'validity', severity: 'error', target: t, message: 'program は null または 0〜127 の整数', expected: 'null|0..127', actual: program });
  }
  return issues;
}

function vlq(n: number): number[] {
  const out = [n & 0x7f];
  n = Math.floor(n / 128);
  while (n > 0) { out.unshift(0x80 | (n & 0x7f)); n = Math.floor(n / 128); }
  return out;
}

interface Ev { tick: number; kind: number; pitch: number; bytes: number[] }  // kind: 0=off 1=on

/** 正規形の MTrk チャンク（ID・長さを含む）を作る。同じ入力から常に同じバイト列。 */
export function serializeManagedTrack(t: ManagedTrack): Uint8Array {
  const ch = t.channel - 1;
  const evs: Ev[] = [];
  for (const n of t.notes) {
    evs.push({ tick: n.tick, kind: 1, pitch: n.pitch, bytes: [0x90 | ch, n.pitch, n.vel] });
    evs.push({ tick: n.tick + n.dur, kind: 0, pitch: n.pitch, bytes: [0x80 | ch, n.pitch, 0x40] });
  }
  evs.sort((a, b) => a.tick - b.tick || a.kind - b.kind || a.pitch - b.pitch);
  const data: number[] = [];
  const nameBytes = Array.from(t.name, (c) => c.charCodeAt(0));
  data.push(0x00, 0xff, 0x03, ...vlq(nameBytes.length), ...nameBytes);
  if (t.program !== null) data.push(0x00, 0xc0 | ch, t.program);
  let last = 0;
  for (const e of evs) {
    data.push(...vlq(e.tick - last), ...e.bytes);
    last = e.tick;
  }
  data.push(0x00, 0xff, 0x2f, 0x00);
  const out = new Uint8Array(8 + data.length);
  out.set([0x4d, 0x54, 0x72, 0x6b, (data.length >>> 24) & 0xff, (data.length >>> 16) & 0xff, (data.length >>> 8) & 0xff, data.length & 0xff]);
  out.set(data, 8);
  return out;
}

export interface DecodedManaged {
  readonly ok: boolean;
  readonly problems: readonly string[];
  readonly name: string | null;
  readonly nameHex: string | null;
  readonly channel: number | null;
  readonly program: number | null;
  readonly notes: readonly NoteValue[];   // tick, pitch の順
}

/** 読み取ったトラックを管理トラックとして読み戻す。正規形からの逸脱は problems に挙げる。 */
export function decodeManagedTrack(tp: TrackParse): DecodedManaged {
  const problems: string[] = [];
  if (!tp.ok) return { ok: false, problems: [`読み切れない: ${tp.error?.code}`], name: null, nameHex: null, channel: null, program: null, notes: [] };
  const ev: readonly SmfEvent[] = tp.events;
  let name: string | null = null;
  let nameHex: string | null = null;
  let program: number | null = null;
  let channel: number | null = null;
  const open = new Map<number, { tick: number; vel: number }>();
  const notes: NoteValue[] = [];
  let i = 0;
  if (ev[0]?.kind === 'meta' && ev[0].metaType === 0x03 && ev[0].tick === 0) {
    nameHex = ev[0].data.map((x) => x.toString(16).padStart(2, '0')).join('');
    name = String.fromCharCode(...ev[0].data);
    i = 1;
  } else problems.push('先頭がトラック名（tick 0）でない');
  if (ev[i]?.kind === 'channel' && (ev[i].status & 0xf0) === 0xc0 && ev[i].tick === 0) {
    program = ev[i].data[0];
    channel = ev[i].channel;
    i++;
  }
  let prev: { tick: number; kind: number; pitch: number } | null = null;
  for (; i < ev.length; i++) {
    const e = ev[i];
    const isLast = i === ev.length - 1;
    if (e.kind === 'meta' && e.metaType === 0x2f) {
      if (!isLast) problems.push('終端が最後でない');
      continue;
    }
    if (e.kind !== 'channel') { problems.push(`想定外のイベント（${e.kind} ${e.metaType ?? ''}）`); continue; }
    if (e.runningStatus) problems.push('ランニングステータスを使っている');
    if (channel === null) channel = e.channel;
    else if (channel !== e.channel) problems.push(`チャンネルが混在（${channel} と ${e.channel}）`);
    const hi = e.status & 0xf0;
    if (e.deltaHex.length > 2 && e.deltaHex.startsWith('80')) problems.push('デルタが最小表現でない');
    let kind: number;
    if (hi === 0x90 && e.data[1] > 0) {
      kind = 1;
      if (open.has(e.data[0])) problems.push(`同音高の重なり（${e.data[0]} @${e.tick}）`);
      open.set(e.data[0], { tick: e.tick, vel: e.data[1] });
    } else if (hi === 0x80) {
      kind = 0;
      if (e.data[1] !== 0x40) problems.push('ノートオフのリリースベロシティが 0x40 でない');
      const o = open.get(e.data[0]);
      if (!o) { problems.push(`対応するオンが無いオフ（${e.data[0]} @${e.tick}）`); continue; }
      open.delete(e.data[0]);
      if (e.tick - o.tick < 1) problems.push('長さ 0 のノート');
      notes.push({ tick: o.tick, dur: e.tick - o.tick, pitch: e.data[0], vel: o.vel });
    } else {
      problems.push(`想定外のチャネルイベント（0x${e.status.toString(16)}）`);
      continue;
    }
    if (prev && (e.tick < prev.tick || (e.tick === prev.tick && (kind < prev.kind || (kind === prev.kind && e.data[0] <= prev.pitch))))) {
      problems.push(`正規の順序でない（@${e.tick}）`);
    }
    prev = { tick: e.tick, kind, pitch: e.data[0] };
  }
  const lastEv = ev[ev.length - 1];
  const beforeLast = ev[ev.length - 2];
  if (lastEv && beforeLast && lastEv.tick !== beforeLast.tick) problems.push('終端が最後のイベントと同じ tick でない');
  if (open.size) problems.push(`オフの無いオン ${open.size} 件`);
  notes.sort((a, b) => a.tick - b.tick || a.pitch - b.pitch);
  return { ok: problems.length === 0, problems, name, nameHex, channel, program, notes };
}
