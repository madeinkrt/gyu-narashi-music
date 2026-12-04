// 時間軸：核のテンポマップと原本の拍子・調号イベントから、tick⇔秒、小節.拍.tick を計算する。
// 保存の正本は常に整数 tick。秒・拍への変換は表示と再生の出口だけで使う（設計 §4.2、D01）。
import type { SmfRead, TempoPoint } from '../../core/src/index.ts';

export interface TimeSig { readonly tick: number; readonly num: number; readonly den: number; readonly track: number }
export interface KeySig { readonly tick: number; readonly sf: number; readonly minor: boolean; readonly track: number }

const DEFAULT_US = 500000; // SMF の既定（テンポ指定なし＝120 BPM）

export class Timeline {
  readonly ppq: number;
  readonly tempos: readonly TempoPoint[];
  readonly timeSigs: readonly TimeSig[];
  readonly keySigs: readonly KeySig[];
  readonly sourceEndTick: number;
  /** テンポ区間ごとの開始秒（tempos と同じ添字。先頭に暗黙の既定区間がありうる） */
  private readonly segs: { tick: number; sec: number; us: number }[];

  constructor(read: SmfRead) {
    this.ppq = read.header?.division ?? 480;
    // 核のテンポマップをそのまま使う（集約・破棄しない）。同じ tick に複数ある場合は後のもの（トラック順）が効く。
    this.tempos = read.tempoMap;
    const ts: TimeSig[] = [];
    const ks: KeySig[] = [];
    let end = 0;
    for (const t of read.tracks) {
      if (t.endTick !== null) end = Math.max(end, t.endTick);
      for (const e of t.events) {
        if (e.kind !== 'meta') continue;
        if (e.metaType === 0x58 && e.data.length >= 2) ts.push({ tick: e.tick, num: e.data[0], den: 2 ** e.data[1], track: t.trackIndex });
        if (e.metaType === 0x59 && e.data.length >= 2) ks.push({ tick: e.tick, sf: (e.data[0] << 24) >> 24, minor: e.data[1] === 1, track: t.trackIndex });
      }
    }
    ts.sort((a, b) => a.tick - b.tick || a.track - b.track);
    ks.sort((a, b) => a.tick - b.tick || a.track - b.track);
    this.timeSigs = ts;
    this.keySigs = ks;
    this.sourceEndTick = end;
    const segs: { tick: number; sec: number; us: number }[] = [];
    let curTick = 0, curSec = 0, curUs = DEFAULT_US;
    segs.push({ tick: 0, sec: 0, us: curUs });
    for (const p of this.tempos) {
      curSec += ((p.tick - curTick) * curUs) / 1e6 / this.ppq;
      curTick = p.tick;
      curUs = p.usPerQuarter;
      if (segs[segs.length - 1].tick === p.tick) segs[segs.length - 1] = { tick: p.tick, sec: curSec, us: curUs };
      else segs.push({ tick: p.tick, sec: curSec, us: curUs });
    }
    this.segs = segs;
  }

  tempoAt(tick: number): number {
    let us = this.segs[0].us;
    for (const s of this.segs) { if (s.tick <= tick) us = s.us; else break; }
    return us;
  }

  bpmAt(tick: number): number { return 60e6 / this.tempoAt(tick); }

  tickToSec(tick: number): number {
    let s = this.segs[0];
    for (const x of this.segs) { if (x.tick <= tick) s = x; else break; }
    return s.sec + ((tick - s.tick) * s.us) / 1e6 / this.ppq;
  }

  secToTick(sec: number): number {
    let s = this.segs[0];
    for (const x of this.segs) { if (x.sec <= sec) s = x; else break; }
    return s.tick + ((sec - s.sec) * 1e6 * this.ppq) / s.us;
  }

  timeSigAt(tick: number): { num: number; den: number } {
    let r = { num: 4, den: 4 };   // 拍子イベントが無いときの SMF の既定
    for (const t of this.timeSigs) { if (t.tick <= tick) r = { num: t.num, den: t.den }; else break; }
    return r;
  }

  keySigAt(tick: number): KeySig | null {
    let r: KeySig | null = null;
    for (const k of this.keySigs) { if (k.tick <= tick) r = k; else break; }
    return r;
  }

  /** 拍子変化を反映した小節の開始 tick の列（limitTick を含む小節まで）。 */
  barStarts(limitTick: number): number[] {
    const out: number[] = [];
    let tick = 0;
    let guard = 0;
    while (tick <= limitTick && guard++ < 100000) {
      out.push(tick);
      const { num, den } = this.timeSigAt(tick);
      const barLen = Math.round((num * this.ppq * 4) / den);
      let next = tick + Math.max(1, barLen);
      // 小節の途中に拍子イベントがある場合はそこで小節を切る（データを固定 4/4 として扱わない）
      const mid = this.timeSigs.find((t) => t.tick > tick && t.tick < next);
      if (mid) next = mid.tick;
      tick = next;
    }
    return out;
  }

  beatLen(tick: number): number {
    const { den } = this.timeSigAt(tick);
    return Math.round((this.ppq * 4) / den);
  }

  /** 1 始まりの 小節.拍 と拍内 tick。 */
  position(tick: number): { bar: number; beat: number; tick: number } {
    const starts = this.barStarts(tick);
    const bi = starts.length - 1;
    const bs = starts[bi];
    const bl = this.beatLen(bs);
    const off = tick - bs;
    return { bar: bi + 1, beat: Math.floor(off / bl) + 1, tick: off % bl };
  }

  formatPos(tick: number): string {
    const p = this.position(tick);
    return `${p.bar}.${p.beat}.${String(p.tick).padStart(3, '0')}`;
  }

  /** ループ範囲：原本の終端と管理ノートの終わりを含む、小節単位の全体。 */
  loopRange(managedEnd: number): { start: number; end: number } {
    const last = Math.max(this.sourceEndTick, managedEnd, 1);
    const starts = this.barStarts(last);
    let end = starts[starts.length - 1];
    if (end < last) {
      const { num, den } = this.timeSigAt(end);
      end += Math.round((num * this.ppq * 4) / den);
    }
    return { start: 0, end };
  }
}

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** 音名の表記は J11（C3/C4 の流儀）が未決。データ上の MIDI 番号を正本として併記する。 */
export function pitchLabel(p: number): string {
  return `${p}（${NAMES[p % 12]}${Math.floor(p / 12) - 1}）`;
}
export function pitchClassName(pc: number): string { return NAMES[((pc % 12) + 12) % 12]; }

export function durLabel(dur: number, ppq: number): string {
  const table: [number, string][] = [
    [ppq * 4, '全'], [ppq * 3, '付点2分'], [ppq * 2, '2分'], [ppq * 1.5, '付点4分'], [ppq, '4分'], [(ppq * 2) / 3, '4分3連'],
    [ppq * 0.75, '付点8分'], [ppq / 2, '8分'], [ppq / 3, '8分3連'], [ppq * 0.375, '付点16分'], [ppq / 4, '16分'], [ppq / 6, '16分3連'],
  ];
  const hit = table.find(([t]) => Number.isInteger(t) && t === dur);
  return hit ? `${hit[1]}（${dur}）` : `${dur} tick`;
}
