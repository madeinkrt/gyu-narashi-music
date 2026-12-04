// 操作記録（設計 §9.1：コマンド数・取り消し数・所要時間、再生の予約ログ、保存・書出ログ）。
// 端末内のメモリにだけ持ち、利用者の操作で JSON として書き出す。外部へは送らない（楽曲の内容も送らない）。
export type LogKind = 'cmd' | 'sched' | 'save' | 'export' | 'life' | 'ui';

export interface LogEntry { readonly t: number; readonly kind: LogKind; readonly ev: string; readonly [k: string]: unknown }

const MAX_SCHED = 200000;   // 予約ログが際限なく増えないための上限（超えた分は数だけ数える）

export class OpLog {
  readonly startedAt: number;
  readonly entries: LogEntry[] = [];
  readonly counters = { commands: 0, applied: 0, rejected: 0, undo: 0, redo: 0, schedDropped: 0 };
  private schedCount = 0;
  private readonly clock: () => number;
  constructor(clock: () => number = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())) {
    this.clock = clock;
    this.startedAt = this.clock();
  }
  now(): number { return Math.round((this.clock() - this.startedAt) * 10) / 10; }
  add(kind: LogKind, ev: string, data: Record<string, unknown> = {}): void {
    if (kind === 'sched') {
      if (this.schedCount >= MAX_SCHED) { this.counters.schedDropped++; return; }
      this.schedCount++;
    }
    this.entries.push({ t: this.now(), kind, ev, ...data });
  }
  of(kind: LogKind): LogEntry[] { return this.entries.filter((e) => e.kind === kind); }
  toJSON(): unknown {
    return { kind: 'midi-tool-oplog', startedAtIso: new Date(Date.now() - this.now()).toISOString(), counters: this.counters, entries: this.entries };
  }
}
