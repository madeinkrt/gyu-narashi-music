// 端末内の保存領域（IndexedDB）。束（project.json・song.mid・source/acc.mid）を改訂単位で1つの記録として書く。
// 1回のトランザクションで3ファイルと改訂番号をまとめて書くので、片方だけ新しい状態は残らない（設計 §3.5-1）。
// 同じプロジェクトの書き込みは1タブだけ（借用の記録＝lease で排他。Web Locks は安全なコンテキストでしか使えないため使わない）。
import { FILE_JSON, FILE_SONG, FILE_SOURCE, sha256Hex } from '../../core/src/index.ts';

export interface StoredProject {
  readonly id: string;
  readonly title: string;
  readonly revision: number;
  readonly savedAt: string;
  readonly songSha256: string;
  readonly sourceSha256: string;
  readonly files: Record<string, Uint8Array>;
}

export interface ProjectSummary { readonly id: string; readonly title: string; readonly revision: number; readonly savedAt: string }

export type SaveOutcome = { kind: 'ok' } | { kind: 'conflict'; stored: number | null; expected: number | null } | { kind: 'error'; message: string };

const DB_VERSION = 1;

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
function done(tx: IDBTransaction): Promise<void> {
  return new Promise((res, rej) => {
    tx.oncomplete = () => res();
    tx.onerror = () => rej(tx.error ?? new Error('transaction error'));
    tx.onabort = () => rej(tx.error ?? new Error('transaction aborted'));
  });
}

export class ProjectStore {
  readonly db: IDBDatabase;
  readonly name: string;
  private constructor(db: IDBDatabase, name: string) { this.db = db; this.name = name; }

  static open(name: string): Promise<ProjectStore> {
    return new Promise((res, rej) => {
      const r = indexedDB.open(name, DB_VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('leases')) db.createObjectStore('leases', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
      };
      r.onsuccess = () => res(new ProjectStore(r.result, name));
      r.onerror = () => rej(r.error);
      r.onblocked = () => rej(new Error('IndexedDB を開けない（他のタブが古い版で開いている）'));
    });
  }

  async list(): Promise<ProjectSummary[]> {
    const tx = this.db.transaction('projects', 'readonly');
    const all = await req(tx.objectStore('projects').getAll()) as StoredProject[];
    return all.map((p) => ({ id: p.id, title: p.title, revision: p.revision, savedAt: p.savedAt })).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  async get(id: string): Promise<StoredProject | undefined> {
    const tx = this.db.transaction('projects', 'readonly');
    return await req(tx.objectStore('projects').get(id)) as StoredProject | undefined;
  }

  /**
   * 改訂 rec.revision を書く。保存領域上の改訂が expected（自分が最後に確認した永続化済み改訂。新規なら null）と違えば上書きせず競合。
   * 書き込み完了後に読み戻し、改訂と3ファイルのハッシュが一致したときだけ ok。
   */
  async save(rec: StoredProject, expected: number | null): Promise<SaveOutcome> {
    let conflict: SaveOutcome | null = null;
    try {
      const tx = this.db.transaction('projects', 'readwrite');
      const st = tx.objectStore('projects');
      const cur = await req(st.get(rec.id)) as StoredProject | undefined;
      const stored = cur ? cur.revision : null;
      if (stored !== expected) { conflict = { kind: 'conflict', stored, expected }; tx.abort(); }
      else st.put(rec);
      await done(tx).catch((e) => { if (!conflict) throw e; });
    } catch (e) {
      return { kind: 'error', message: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
    }
    if (conflict) return conflict;
    // 読み戻し
    try {
      const back = await this.get(rec.id);
      if (!back || back.revision !== rec.revision) return { kind: 'error', message: '読み戻した改訂が一致しない' };
      for (const f of [FILE_JSON, FILE_SONG, FILE_SOURCE]) {
        if (!back.files[f] || sha256Hex(back.files[f]) !== sha256Hex(rec.files[f])) return { kind: 'error', message: `読み戻した ${f} が一致しない` };
      }
      return { kind: 'ok' };
    } catch (e) {
      return { kind: 'error', message: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
    }
  }

  async remove(id: string): Promise<void> {
    const tx = this.db.transaction(['projects', 'leases'], 'readwrite');
    tx.objectStore('projects').delete(id);
    tx.objectStore('leases').delete(id);
    await done(tx);
  }

  // ------------------------------------------------------------------ 書き込み権（1タブ）

  /** 借用を取る。他のタブの借用が新しければ取れない（読み取り専用で開く）。 */
  async acquire(id: string, tab: string, staleMs: number): Promise<{ ok: boolean; holder: string | null }> {
    const tx = this.db.transaction('leases', 'readwrite');
    const st = tx.objectStore('leases');
    const cur = await req(st.get(id)) as { id: string; tab: string; beat: number } | undefined;
    const now = Date.now();
    let ok = false;
    if (!cur || cur.tab === tab || now - cur.beat > staleMs) { st.put({ id, tab, beat: now }); ok = true; }
    await done(tx);
    return { ok, holder: ok ? tab : cur?.tab ?? null };
  }

  /** 借用の更新。別のタブに取られていたら false。 */
  async heartbeat(id: string, tab: string): Promise<boolean> {
    const tx = this.db.transaction('leases', 'readwrite');
    const st = tx.objectStore('leases');
    const cur = await req(st.get(id)) as { id: string; tab: string; beat: number } | undefined;
    const mine = !cur || cur.tab === tab;
    if (mine) st.put({ id, tab, beat: Date.now() });
    await done(tx);
    return mine;
  }

  async release(id: string, tab: string): Promise<void> {
    const tx = this.db.transaction('leases', 'readwrite');
    const st = tx.objectStore('leases');
    const cur = await req(st.get(id)) as { id: string; tab: string } | undefined;
    if (cur && cur.tab === tab) st.delete(id);
    await done(tx);
  }

  // ------------------------------------------------------------------ 小さな設定値

  async getKv<T>(k: string): Promise<T | undefined> {
    const tx = this.db.transaction('kv', 'readonly');
    const r = await req(tx.objectStore('kv').get(k)) as { k: string; v: T } | undefined;
    return r?.v;
  }
  async setKv(k: string, v: unknown): Promise<void> {
    const tx = this.db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put({ k, v });
    await done(tx);
  }
}
