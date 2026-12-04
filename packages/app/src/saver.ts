// 自動保存と書き出し（設計 §3.5、A10、指示書 §3.4・§4.10）。
// 作業改訂（核のスナップショットの revision）と永続化済み改訂（両ファイルの書き込みと読み戻しを確認した改訂）を別に持つ。
import { serializeBundle, exportSong, sha256Hex, FILE_JSON, FILE_SONG, FILE_SOURCE } from '../../core/src/index.ts';
import type { Project, ExportResult } from '../../core/src/index.ts';
import type { StoredProject, SaveOutcome } from './storage.ts';
import type { OpLog } from './oplog.ts';

export type SaveState = 'saved' | 'saving' | 'failed' | 'conflict' | 'readonly' | 'unsaved';

export interface Persister { save(rec: StoredProject, expected: number | null): Promise<SaveOutcome> }

export class Saver {
  state: SaveState = 'unsaved';
  persisted: number | null;          // 永続化済み改訂（この端末の保存領域で確認済み）
  lastError: string | null = null;
  lastExportAt: number | null = null;
  private latest: Project | null = null;
  private running: Promise<void> | null = null;
  private waiters: (() => void)[] = [];
  onChange: (() => void) | null = null;
  onPersisted: ((revision: number) => void) | null = null;

  private readonly store: Persister;
  private readonly log: OpLog;
  readonly readOnly: boolean;
  constructor(store: Persister, log: OpLog, persisted: number | null, readOnly: boolean) {
    this.store = store; this.log = log; this.readOnly = readOnly;
    this.persisted = persisted;
    if (readOnly) this.state = 'readonly';
    else if (persisted !== null) this.state = 'saved';
  }

  /** 未保存の改訂数（作業改訂 − 永続化済み改訂）。 */
  pending(working: number): number { return working - (this.persisted ?? -1); }

  /** 確定編集の後に呼ぶ。保存中なら最新の改訂だけを次に保存する（キューの整理。最後の確定改訂は必ず保存対象）。 */
  request(p: Project): void {
    if (this.readOnly || this.state === 'conflict') return;
    this.latest = p;
    // loop() は保存すべき改訂が無いと await せずに終わる。代入より先に終わって running が残らないよう、必ず次のマイクロタスクで始める。
    if (!this.running) this.running = Promise.resolve().then(() => this.loop());
  }

  /** 保存の実行中、または保存待ちの改訂がある。 */
  get busy(): boolean { return this.running !== null || this.latest !== null; }

  /** 保存中なら完了まで待つ。 */
  idle(): Promise<void> {
    if (!this.running) return Promise.resolve();
    return new Promise((r) => this.waiters.push(r));
  }

  private async loop(): Promise<void> {
    while (this.latest) {
      const p = this.latest;
      this.latest = null;
      if (this.persisted !== null && p.revision <= this.persisted) continue;
      await this.saveOne(p);
      if (this.state === 'conflict') { this.latest = null; break; }
    }
    this.running = null;
    const w = this.waiters; this.waiters = [];
    for (const f of w) f();
  }

  private async saveOne(p: Project): Promise<void> {
    this.state = 'saving'; this.onChange?.();
    const t0 = performance.now();
    this.log.add('save', 'start', { rev: p.revision, persisted: this.persisted });
    const b = serializeBundle(p);
    if (!b.ok || !b.files) {
      this.state = 'failed'; this.lastError = `束を作れない（${b.issues.map((i) => i.code).join(',')}）`;
      this.log.add('save', 'fail', { rev: p.revision, persisted: this.persisted, error: this.lastError });
      this.onChange?.(); return;
    }
    // 原本はバイト列のまま保存し、ハッシュを照合する（再エンコードしない）
    const srcSha = sha256Hex(b.files[FILE_SOURCE]);
    if (srcSha !== p.source.sha256) {
      this.state = 'failed'; this.lastError = '原本のハッシュが一致しない';
      this.log.add('save', 'fail', { rev: p.revision, error: this.lastError }); this.onChange?.(); return;
    }
    const rec: StoredProject = {
      id: p.meta.id, title: p.meta.title, revision: p.revision, savedAt: new Date().toISOString(),
      songSha256: b.songSha256 as string, sourceSha256: srcSha,
      files: { [FILE_JSON]: b.files[FILE_JSON], [FILE_SONG]: b.files[FILE_SONG], [FILE_SOURCE]: b.files[FILE_SOURCE] },
    };
    let out: SaveOutcome;
    try { out = await this.store.save(rec, this.persisted); }
    catch (e) { out = { kind: 'error', message: e instanceof Error ? `${e.name}: ${e.message}` : String(e) }; }
    const ms = Math.round(performance.now() - t0);
    if (out.kind === 'ok') {
      this.persisted = p.revision; this.state = 'saved'; this.lastError = null;
      this.log.add('save', 'ok', { rev: p.revision, songSha256: rec.songSha256, ms });
      this.onPersisted?.(p.revision);
    } else if (out.kind === 'conflict') {
      this.state = 'conflict'; this.lastError = `保存領域の改訂（${out.stored}）が基準（${out.expected}）と違うため上書きしない`;
      this.log.add('save', 'conflict', { rev: p.revision, stored: out.stored, expected: out.expected, ms });
    } else {
      this.state = 'failed'; this.lastError = out.message;
      this.log.add('save', 'fail', { rev: p.revision, persisted: this.persisted, error: out.message, ms });
    }
    this.onChange?.();
  }

  /** 保存失敗の後の再試行（利用者の操作）。 */
  retry(p: Project): void {
    if (this.state === 'failed') { this.state = 'unsaved'; this.request(p); }
  }
}

export interface ExportPlan {
  readonly result: ExportResult;
  readonly warning: string | null;     // A10：保存失敗中・未保存のときの明示
  readonly exportRevision: number;
  readonly persistedRevision: number | null;
}

/**
 * 書き出し（設計 §3.5-4、A10）：
 * - 保存中なら完了を待つ。
 * - 作業改訂＝永続化済み改訂ならそのまま出力。
 * - 保存失敗中（または競合・読み取り専用で未保存の改訂がある）でも、作業改訂から生成・自己検証して出力できる。差を明示する。
 * 自己検証に合格しなければバイト列を渡さない（exportSong が bytes:null を返す）。
 */
export async function planExport(getProject: () => Project, saver: Saver, log: OpLog,
  exporter: (p: Project) => ExportResult = exportSong): Promise<ExportPlan> {
  if (saver.busy || saver.state === 'saving') { log.add('export', 'wait-save', {}); await saver.idle(); }
  const p = getProject();                       // 出力対象スナップショットを固定
  const persisted = saver.persisted;
  const result = exporter(p);
  let warning: string | null = null;
  if (persisted !== p.revision) {
    const why = saver.state === 'failed' ? '端末内の保存に失敗しています。' : saver.state === 'conflict' ? '保存が競合しています。'
      : saver.state === 'readonly' ? '読み取り専用で開いています。' : '未保存の改訂があります。';
    warning = `${why}端末内の保存は改訂 ${persisted ?? 'なし'} まで。改訂 ${p.revision} の内容を出力します。`;
  }
  log.add('export', result.ok ? 'ok' : 'blocked', {
    exportRevision: p.revision, persistedRevision: persisted, saveState: saver.state, sha256: result.sha256,
    selfCheck: result.selfCheck.items.map((x) => `${x.id}:${x.ok ? 'ok' : 'NG'}`), warning,
  });
  return { result, warning, exportRevision: p.revision, persistedRevision: persisted };
}
