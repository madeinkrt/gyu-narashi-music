// 再生エンジン（設計 §7.3）。スナップショットの読み手で、モデルを書き換えない。
// 先読みスケジューリング：短い周期で「今＋先読み窓」までの発音を音声時計に予約する。
// 予約表は（ノート ID・周回番号・改訂番号・音声ノードの参照）を持ち、予約済み・未発音／発音中／次周期を区別する。
import type { PlayNote, ChangeKind } from './model.ts';
import type { Timeline } from './timeline.ts';
import type { OpLog } from './oplog.ts';

export type Timbre = 'piano' | 'bass' | 'lead' | 'organ' | 'pluck' | 'pad';

/** 音声の出口。実装は Web Audio（webaudio.ts）。試験では偽の時計で置き換える。 */
export interface AudioPort {
  now(): number;
  /** 1音を予約する。start・end は音声時計の秒、gain は 0〜1。 */
  voice(p: { pitch: number; start: number; end: number; gain: number; timbre: Timbre }): Voice;
}
export interface Voice {
  /** 終了時刻の付け替え（長さ変更）。新しい終了が過去なら即リリース。 */
  retime(end: number): void;
  /** 短いリリースで止める（発音中の削除・音高・位置の変更、停止）。 */
  release(at: number): void;
  /** まだ鳴っていない予約を取り消す。 */
  cancel(): void;
  readonly done: boolean;
}

export type ResState = 'scheduled' | 'sounding' | 'done' | 'cancelled' | 'released';

export interface Reservation {
  readonly key: string;        // `${noteId}#${cycle}`
  readonly noteId: string;
  readonly cycle: number;
  revision: number;
  start: number;
  end: number;
  pitch: number;
  voice: Voice;
  state: ResState;
}

/** H27 (B)：チャンネルごとに、そのチャンネルのプログラムの系統から合成音色を選ぶ。 */
export function timbreFor(program: number | null | undefined, managed: boolean): Timbre {
  if (program === null || program === undefined) return managed ? 'lead' : 'piano';
  if (program <= 7) return 'piano';
  if (program >= 32 && program <= 39) return 'bass';
  if (program >= 16 && program <= 23) return 'organ';
  if ((program >= 24 && program <= 31) || (program >= 8 && program <= 15) || (program >= 104 && program <= 111)) return 'pluck';
  if ((program >= 40 && program <= 55) || (program >= 88 && program <= 103)) return 'pad';
  return 'lead';
}

/** ベロシティ→音量：振幅 = (vel/127)^2（= 40·log10(vel/127) dB）。vel 1〜127 で単調増加。vel 0 のノートオンはオフとして対にしているので来ない。 */
export function velGain(vel: number): number {
  const v = Math.max(0, Math.min(127, vel));
  return (v / 127) ** 2;
}

export interface PlaySettings {
  muteSource: boolean;
  muteManaged: boolean;
  loop: boolean;
}

export interface Snapshot {
  readonly revision: number;
  readonly notes: readonly PlayNote[];
  readonly timbres: ReadonlyMap<number, Timbre>;   // チャンネル → 音色
  readonly timeline: Timeline;
  readonly loop: { start: number; end: number };
}

export interface EngineStats { scheduled: number; duplicates: number; late: number; cancels: number; releases: number; retimes: number; cycles: number }

export class PlaybackEngine {
  lookahead = 0.1;            // 先読み窓（秒）。S0-P の仮値 100ms を候補として採用（可逆な試作条件）
  interval = 25;              // スケジューラ周期（ms）
  readonly table = new Map<string, Reservation>();
  stats: EngineStats = { scheduled: 0, duplicates: 0, late: 0, cancels: 0, releases: 0, retimes: 0, cycles: 0 };
  playing = false;
  private snap: Snapshot | null = null;
  private origin = 0;         // 周回 0 のループ先頭に当たる音声時刻
  private t0 = 0;             // 再生を始めた音声時刻
  private startTick = 0;
  private scheduledUntil = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private keySeen = new Set<string>();   // 二重予約の検出用（同じ（ノート, 周回）を二度予約しない）
  onEnded: (() => void) | null = null;

  private readonly audio: () => AudioPort;
  private readonly log: OpLog;
  readonly settings: PlaySettings;
  constructor(audio: () => AudioPort, log: OpLog, settings: PlaySettings) { this.audio = audio; this.log = log; this.settings = settings; }

  setSnapshot(s: Snapshot): void { this.snap = s; }
  get current(): Snapshot | null { return this.snap; }

  private loopSec(): number {
    const s = this.snap as Snapshot;
    return s.timeline.tickToSec(s.loop.end) - s.timeline.tickToSec(s.loop.start);
  }

  /** 再生位置（tick）。停止中は null。 */
  positionTick(): number | null {
    if (!this.playing || !this.snap) return null;
    const a = this.audio();
    const tl = this.snap.timeline;
    const L = this.loopSec();
    let rel = a.now() - this.origin;
    if (rel < 0) rel = 0;
    if (this.settings.loop && L > 0) rel = rel % L;
    return tl.secToTick(tl.tickToSec(this.snap.loop.start) + rel);
  }

  play(fromTick: number): void {
    if (!this.snap) return;
    this.stop('restart');
    const a = this.audio();
    const tl = this.snap.timeline;
    const lp = this.snap.loop;
    this.startTick = Math.max(lp.start, Math.min(fromTick, lp.end - 1));
    this.t0 = a.now() + 0.05;
    this.origin = this.t0 - (tl.tickToSec(this.startTick) - tl.tickToSec(lp.start));
    this.scheduledUntil = this.t0;
    this.keySeen.clear();
    this.playing = true;
    this.log.add('sched', 'play', { fromTick: this.startTick, t0: r3(this.t0), rev: this.snap.revision, loop: this.settings.loop, loopEnd: lp.end });
    this.pump();
    if (this.interval > 0) this.timer = setInterval(() => this.pump(), this.interval);   // 0 は試験用（外から pump を回す）
  }

  /** 停止・中断：全予約を取り消し、発音中の音をリリースする。 */
  stop(reason = 'stop'): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const had = this.playing;
    this.playing = false;
    this.flushAll(reason);
    if (had) this.log.add('sched', 'stop', { reason });
  }

  /** ミュート・ループ設定の変更：全予約を解放し、現在位置から続ける（設計 §7.3）。 */
  settingsChanged(reason: string): void {
    if (!this.playing || !this.snap) return;
    const pos = this.positionTick() ?? 0;
    this.flushAll(reason);
    const a = this.audio();
    const tl = this.snap.timeline;
    // 現在位置を保ったまま予約し直す：周回の原点は変えず、予約済みの範囲だけを今から作り直す。
    this.scheduledUntil = a.now();
    this.keySeen.clear();
    // 周回番号を進めずに使うため、既に過ぎた周回の鍵は不要。現在の周回以降で今より後の音だけを予約する。
    this.log.add('sched', 'resync', { reason, posTick: Math.round(pos), rev: this.snap.revision, tlSec: r3(tl.tickToSec(pos)) });
    this.pump();
  }

  private flushAll(reason: string): void {
    const a = this.snap ? this.audioSafe() : null;
    const now = a ? a.now() : 0;
    for (const r of this.table.values()) {
      // 予約済み・未発音は取り消し、発音中（状態の更新前のものを含む）はリリースする
      if (r.state === 'scheduled' || r.state === 'sounding') {
        if (r.start > now) { r.voice.cancel(); r.state = 'cancelled'; this.stats.cancels++; this.log.add('sched', 'cancel', { key: r.key, rev: r.revision, reason }); }
        else { r.voice.release(now); r.state = 'released'; this.stats.releases++; this.log.add('sched', 'release', { key: r.key, rev: r.revision, reason }); }
      }
    }
    this.table.clear();
  }

  private audioSafe(): AudioPort | null { try { return this.audio(); } catch { return null; } }

  /** スケジューラの1周期：「今＋先読み窓」までの発音を予約する。 */
  pump(): void {
    if (!this.playing || !this.snap) return;
    const a = this.audio();
    const now = a.now();
    const to = now + this.lookahead;
    // 状態の更新（発音中・終了）
    for (const [k, r] of this.table) {
      if (r.state === 'scheduled' && r.start <= now) r.state = 'sounding';
      if ((r.state === 'sounding') && r.end + 0.5 < now) { r.state = 'done'; this.table.delete(k); }
      if (r.state === 'cancelled' || r.state === 'released') this.table.delete(k);
    }
    if (to <= this.scheduledUntil) return;
    this.scheduleRange(this.scheduledUntil, to, null);
    this.scheduledUntil = to;
    // 非ループ再生の終わり
    if (!this.settings.loop) {
      const endAt = this.origin + this.loopSec();
      if (now > endAt + 0.3) { this.stop('end'); this.onEnded?.(); }
    }
  }

  /** [from, to) に始まる音を予約する。only を渡すとその ID だけ（編集時の再予約）。 */
  private scheduleRange(from: number, to: number, only: Set<string> | null): void {
    const s = this.snap as Snapshot;
    const tl = s.timeline;
    const L = this.loopSec();
    if (L <= 0) return;
    const loopStartSec = tl.tickToSec(s.loop.start);
    const firstCycle = Math.max(0, Math.floor((from - this.origin) / L));
    const lastCycle = this.settings.loop ? Math.floor((to - this.origin) / L) : 0;
    for (let c = firstCycle; c <= lastCycle; c++) {
      const base = this.origin + c * L;
      for (const n of s.notes) {
        if (only && !only.has(n.id)) continue;
        if (n.tick < s.loop.start || n.tick >= s.loop.end) continue;
        if (n.source ? this.settings.muteSource : this.settings.muteManaged) continue;
        const start = base + (tl.tickToSec(n.tick) - loopStartSec);
        if (start < from || start >= to) continue;
        if (start < this.t0 - 1e-9) continue;   // 再生開始より前（途中から再生したときの周回0の前半）
        const endTick = Math.min(n.tick + n.dur, s.loop.end);
        const end = base + (tl.tickToSec(endTick) - loopStartSec);
        this.reserve(n, c, start, end);
      }
      if (c > this.stats.cycles) this.stats.cycles = c;
    }
  }

  private reserve(n: PlayNote, cycle: number, start: number, end: number): void {
    const s = this.snap as Snapshot;
    const key = `${n.id}#${cycle}`;
    const existing = this.table.get(key);
    if (existing && existing.state !== 'cancelled') {
      // 同じ（ノート, 周回）の有効な予約がすでにある＝二重予約になる。予約しない（数えて記録する）。
      this.stats.duplicates++; this.log.add('sched', 'duplicate-blocked', { key }); return;
    }
    if (!existing && this.keySeen.has(key)) {
      // この周回ですでに鳴らした／リリースした音：同じ周回では鳴らし直さない（方針。二重発音ではない）
      this.log.add('sched', 'skip-same-cycle', { key }); return;
    }
    const a = this.audio();
    const now = a.now();
    if (start < now) { this.stats.late++; this.log.add('sched', 'late', { key, by: r3(now - start) }); }
    const timbre = s.timbres.get(n.channel) ?? (n.source ? 'piano' : 'lead');
    const voice = a.voice({ pitch: n.pitch, start, end, gain: velGain(n.vel), timbre });
    this.table.set(key, { key, noteId: n.id, cycle, revision: s.revision, start, end, pitch: n.pitch, voice, state: 'scheduled' });
    this.keySeen.add(key);
    this.stats.scheduled++;
    this.log.add('sched', 'reserve', { key, rev: s.revision, start: r3(start), end: r3(end), pitch: n.pitch, vel: n.vel, timbre });
  }

  /**
   * 編集の確定：影響する予約を取り消し、最新のスナップショットから作り直す（設計 §7.3 の表）。
   * - 予約済み・未発音／次周期：取り消して作り直す。
   * - 発音中：削除・音高変更・位置変更は短いリリースで止める（鳴らし直さない）。長さ変更は終了時刻だけ付け替える。
   */
  onEdit(next: Snapshot, changes: Map<string, Set<ChangeKind>>): void {
    const prev = this.snap;
    this.snap = next;
    if (!this.playing || !prev || changes.size === 0) return;
    const a = this.audio();
    const now = a.now();
    const tl = next.timeline;
    const L = this.loopSec();
    const loopStartSec = tl.tickToSec(next.loop.start);
    const byId = new Map(next.notes.map((n) => [n.id, n]));
    const resched = new Set<string>();
    for (const r of [...this.table.values()]) {
      const k = changes.get(r.noteId);
      if (!k) continue;
      if (r.state === 'scheduled' && r.start > now) {
        r.voice.cancel(); r.state = 'cancelled'; this.table.delete(r.key); this.keySeen.delete(r.key);
        this.stats.cancels++;
        this.log.add('sched', 'cancel', { key: r.key, rev: r.revision, newRev: next.revision, why: [...k] });
        resched.add(r.noteId);
      } else if (r.state === 'scheduled' || r.state === 'sounding') {
        const n = byId.get(r.noteId);
        if (k.has('delete') || k.has('pitch') || k.has('tick') || !n) {
          r.voice.release(now); r.state = 'released'; this.stats.releases++;
          this.log.add('sched', 'release', { key: r.key, rev: r.revision, newRev: next.revision, why: [...k] });
          // 鍵は keySeen に残す：同じ周回では鳴らし直さない
          this.table.delete(r.key);
        } else if (k.has('dur')) {
          const base = this.origin + r.cycle * L;
          const endTick = Math.min(n.tick + n.dur, next.loop.end);
          const end = base + (tl.tickToSec(endTick) - loopStartSec);
          r.voice.retime(end); r.end = end; r.revision = next.revision; this.stats.retimes++;
          this.log.add('sched', 'retime', { key: r.key, newRev: next.revision, end: r3(end), past: end <= now });
        }
      }
    }
    // 追加・変更されたノートで、予約済みの範囲（今〜scheduledUntil）に入るものを作り直す
    for (const [id, k] of changes) if (!k.has('delete')) resched.add(id);
    if (resched.size) this.scheduleRange(now, this.scheduledUntil, resched);
  }

  /**
   * テンポ・拍子の変更（取り消し・やり直しを含む）：時間軸が変わるので、予約済みの時刻はすべて無効になる。
   * 再生中なら変更前の時間軸での現在位置（tick）を求め、全予約を解放してから（停止と同じ処理で二重・残留を作らない）、
   * 新しい時間軸でその tick から予約し直す。停止中はスナップショットを差し替えるだけ。
   */
  onTimeline(next: Snapshot): void {
    const pos = this.positionTick();
    const wasPlaying = this.playing && pos !== null;
    const prevRev = this.snap?.revision ?? null;
    this.snap = next;
    if (!wasPlaying) return;
    this.log.add('sched', 'timeline', { posTick: Math.round(pos as number), rev: prevRev, newRev: next.revision });
    this.play(pos as number);
  }

  /** 予約表の区分（予約済み・未発音／発音中／次周期）の集計。次周期は現在の周回より後の予約。 */
  classify(): { scheduled: number; sounding: number; nextCycle: number } {
    if (!this.snap || !this.playing) return { scheduled: 0, sounding: 0, nextCycle: 0 };
    const now = this.audio().now();
    const L = this.loopSec();
    const curCycle = L > 0 ? Math.floor((now - this.origin) / L) : 0;
    let scheduled = 0, sounding = 0, nextCycle = 0;
    for (const r of this.table.values()) {
      if (r.state === 'cancelled' || r.state === 'released') continue;
      if (r.start > now) { if (r.cycle > curCycle) nextCycle++; else scheduled++; }
      else if (r.end > now) sounding++;
    }
    return { scheduled, sounding, nextCycle };
  }
}

function r3(x: number): number { return Math.round(x * 1000) / 1000; }
