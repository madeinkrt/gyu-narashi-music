// プロジェクトモデル・操作・書き出し（自己検証つき）。設計 §3.5・§3.6・§4。
// 核は時計・ファイル・DOM・音声 API を使わない。時刻は呼び出し側から文字列で受け取る。
import { readSmf } from './smf.ts';
import type { SmfRead, Classification } from './smf.ts';
import { checkNoteValue, checkTrackSettings, overlaps, serializeManagedTrack, decodeManagedTrack } from './managed.ts';
import type { ManagedNote, ManagedTrack, NoteValue } from './managed.ts';
import type { CoreResult, Issue, OpResult } from './issues.ts';
import { sha256Hex } from './sha256.ts';

export const CORE_VERSION = '0.1.0';
export const MAX_TRACKS = 0xffff;

export interface ProjectMeta {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly modifiedAt: string;
}

/** 不変スナップショット。原本のバイト列は外から触れない（sourceBytes() は写しを返す）。 */
export interface Project {
  readonly meta: ProjectMeta;
  readonly revision: number;                // 作業改訂（この状態の番号）
  readonly persistedRevision: number | null; // 呼び出し側が保存を確認した改訂
  readonly sourceName: string;
  readonly source: SmfRead;
  readonly managed: readonly ManagedTrack[];
  readonly ids: { readonly nextNoteSeq: number; readonly nextTrackSeq: number };
}

const SOURCE = new WeakMap<Project, Uint8Array>();
const EXTRA = new WeakMap<Project, unknown>();   // 読み込んだ project.json（未知項目の保持用）

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o) && !ArrayBuffer.isView(o)) {
    Object.freeze(o);
    for (const v of Object.values(o as object)) deepFreeze(v);
  }
  return o;
}

function make(fields: Project, src: Uint8Array, extra: unknown): Project {
  const p = deepFreeze({ ...fields });
  SOURCE.set(p, src);
  if (extra !== undefined) EXTRA.set(p, extra);
  return p;
}

function derive(p: Project, changes: Partial<Project>): Project {
  return make({ ...p, ...changes } as Project, SOURCE.get(p) as Uint8Array, EXTRA.get(p));
}

/** 原本のバイト列の写し。 */
export function sourceBytes(p: Project): Uint8Array {
  return (SOURCE.get(p) as Uint8Array).slice();
}

export interface ImportResult {
  readonly ok: boolean;
  readonly classification: Classification;
  readonly project: Project | null;
  readonly issues: readonly Issue[];
}

export function importSource(bytes: Uint8Array, opts: { projectId: string; title: string; now: string; sourceName: string }): ImportResult {
  const src = bytes.slice();
  const read = readSmf(src);
  if (read.classification.inputClass === 'reject') {
    return { ok: false, classification: read.classification, project: null,
      issues: [{ code: 'E-INPUT-REJECTED', class: 'protection', severity: 'error', target: null,
        message: '読み込まない入力（' + read.classification.detail.join('、') + '）', expected: 'accept|preserve-only', actual: read.classification.reasons }] };
  }
  const project = make({
    meta: { id: opts.projectId, title: opts.title, createdAt: opts.now, modifiedAt: opts.now },
    revision: 0, persistedRevision: null, sourceName: opts.sourceName, source: read, managed: [],
    ids: { nextNoteSeq: 1, nextTrackSeq: 1 },
  }, src, undefined);
  const issues: Issue[] = read.classification.inputClass === 'preserve-only'
    ? [{ code: 'W-PRESERVE-ONLY', class: 'protection', severity: 'warning', target: null,
        message: '保全のみ可能：無編集の書き出しだけができる。トラック追加はできない'
          + (read.classification.reasons.includes('mtrk-unparsable') ? '。表示・再生用の解析情報は一部利用できない' : ''),
        expected: null, actual: read.classification.reasons }]
    : [];
  return { ok: true, classification: read.classification, project, issues };
}

/** 原本の各 MTrk で使われているチャンネル（1〜16）。 */
export function sourceChannels(p: Project): Map<number, number[]> {
  const m = new Map<number, number[]>();
  for (const t of p.source.tracks) for (const e of t.events) {
    if (e.channel !== null) {
      const list = m.get(e.channel) ?? [];
      if (!list.includes(t.trackIndex)) list.push(t.trackIndex);
      m.set(e.channel, list);
    }
  }
  return m;
}

const revIssue = (base: number, cur: number): Issue => ({ code: 'E-BASE-REVISION', class: 'request', severity: 'error', target: null,
  message: '基準の改訂番号が現在の作業改訂と一致しない', expected: cur, actual: base });

export interface TrackOptions {
  readonly name: string;
  readonly channel?: number;           // 既定 3
  readonly program?: number | null;    // 既定 null（書かない）
  readonly acceptChannelShare?: boolean;
}

export interface ProjectResult extends CoreResult { readonly project: Project; readonly createdTrackId?: string }

/** 管理トラックを1本作る（メロディトラック追加）。§4.5、J6。 */
export function createManagedTrack(p: Project, opts: TrackOptions, baseRevision: number, opId = 'track'): ProjectResult {
  const channel = opts.channel === undefined ? 3 : opts.channel;
  const program = opts.program === undefined ? null : opts.program;
  const issues: Issue[] = [];
  const done = (applied: boolean, np: Project, tid?: string): ProjectResult => ({
    ok: applied, baseRevision, resultRevision: np.revision, project: np, createdTrackId: tid,
    results: [{ opId, status: applied ? 'applied' : 'rejected', ...(issues.length ? { issues } : {}) }],
  });
  if (baseRevision !== p.revision) { issues.push(revIssue(baseRevision, p.revision)); return done(false, p); }
  if (p.source.classification.inputClass !== 'accept') {
    issues.push({ code: 'E-INPUT-PRESERVE-ONLY', class: 'protection', severity: 'error', target: null,
      message: '保全のみ可能な入力にはトラックを追加できない', expected: 'accept', actual: p.source.classification.inputClass });
    return done(false, p);
  }
  issues.push(...checkTrackSettings(opts.name, channel, program));
  const declared = (p.source.header as NonNullable<SmfRead['header']>).declaredTracks;
  if (declared + p.managed.length + 1 > MAX_TRACKS) {
    issues.push({ code: 'E-TRACK-COUNT-LIMIT', class: 'validity', severity: 'error', target: null,
      message: 'ヘッダのトラック数（16ビット）で表せない', expected: `<=${MAX_TRACKS}`, actual: declared + p.managed.length + 1 });
  }
  if (issues.some((i) => i.severity === 'error')) return done(false, p);
  const used = sourceChannels(p);
  const managedUsers = p.managed.filter((t) => t.channel === channel).map((t) => t.trackId);
  const shared = used.get(channel) ?? [];
  if (shared.length || managedUsers.length) {
    issues.push({ code: 'W-CHANNEL-SHARED', class: 'advice', severity: 'warning', target: { channel },
      message: '既存トラックと同じチャンネル。既存部分のイベントは同一だが、再生結果は追加トラックの影響を受け得る（§4.4 L5）',
      expected: null, actual: { sourceTracks: shared, managedTracks: managedUsers } });
    if (!opts.acceptChannelShare) {
      issues.push({ code: 'E-CHANNEL-CONFIRM', class: 'request', severity: 'error', target: { channel },
        message: 'チャンネルの共用には明示的な選択（acceptChannelShare）が要る', expected: true, actual: opts.acceptChannelShare ?? false });
      return done(false, p);
    }
  }
  if (channel === 10) {
    issues.push({ code: 'W-CHANNEL-10', class: 'advice', severity: 'warning', target: { channel },
      message: 'チャンネル10は打楽器に使われる慣例がある', expected: null, actual: 10 });
  }
  const trackId = `t${p.ids.nextTrackSeq}`;
  const track: ManagedTrack = { trackId, name: opts.name, channel, program, notes: [] };
  const np = derive(p, { revision: p.revision + 1, managed: [...p.managed, track],
    ids: { ...p.ids, nextTrackSeq: p.ids.nextTrackSeq + 1 } });
  return done(true, np, trackId);
}

export type Operation =
  | { readonly opId: string; readonly op: 'add'; readonly trackId: string; readonly note: NoteValue }
  | { readonly opId: string; readonly op: 'delete' | 'modify'; readonly [k: string]: unknown };

/**
 * 操作の束を適用する（§3.6）。本便で実装するのは add だけ。delete・modify は E-NOT-IMPLEMENTED で拒否する。
 * 束は全か無か：1件でも拒否があれば何も適用せず、他の操作は skipped、改訂は進まない（本便の暫定の扱い。spec/core-io-contract.md）。
 */
export function applyOperations(p: Project, ops: readonly unknown[], baseRevision: number): ProjectResult {
  const results: OpResult[] = [];
  if (baseRevision !== p.revision) {
    for (const [i, o] of ops.entries()) results.push({ opId: opIdOf(o, i), status: 'rejected', issues: [revIssue(baseRevision, p.revision)] });
    return { ok: false, baseRevision, resultRevision: p.revision, results, project: p };
  }
  const work = new Map<string, ManagedNote[]>(p.managed.map((t) => [t.trackId, [...t.notes]]));
  const pending: { trackId: string; note: NoteValue }[] = [];
  const perOp: { opId: string; issues: Issue[]; add?: { trackId: string; note: NoteValue } }[] = [];
  for (const [i, raw] of ops.entries()) {
    const opId = opIdOf(raw, i);
    const issues: Issue[] = [];
    const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    if (typeof o.opId !== 'string' || o.opId === '') {
      issues.push({ code: 'E-OP-SHAPE', class: 'request', severity: 'error', target: null, message: 'opId が無い', expected: 'string', actual: o.opId });
    }
    if (o.op === 'delete' || o.op === 'modify') {
      issues.push({ code: 'E-NOT-IMPLEMENTED', class: 'request', severity: 'error', target: { op: o.op },
        message: `S0-1 の核は ${o.op} を実装していない（対応は add のみ）`, expected: 'add', actual: o.op });
    } else if (o.op !== 'add') {
      issues.push({ code: 'E-OP-UNKNOWN', class: 'request', severity: 'error', target: null, message: '未知の操作', expected: 'add|delete|modify', actual: o.op });
    } else {
      const tid = o.trackId;
      if (typeof tid === 'string' && tid.startsWith('source:')) {
        issues.push({ code: 'E-PROTECTED', class: 'protection', severity: 'error', target: { trackId: tid },
          message: '原本トラックは操作できない', expected: 'managed track', actual: tid });
      } else if (typeof tid !== 'string' || !work.has(tid)) {
        issues.push({ code: 'E-TARGET-NOT-FOUND', class: 'request', severity: 'error', target: { trackId: tid },
          message: '対象の管理トラックが無い', expected: [...work.keys()], actual: tid });
      } else {
        const v = checkNoteValue(o.note, { trackId: tid });
        issues.push(...v);
        if (!v.length) {
          const n = o.note as NoteValue;
          const note: NoteValue = { tick: n.tick, dur: n.dur, pitch: n.pitch, vel: n.vel };
          const clash = (work.get(tid) as ManagedNote[]).find((x) => overlaps(x, note))
            ?? pending.find((x) => x.trackId === tid && overlaps(x.note, note))?.note;
          if (clash) {
            issues.push({ code: 'E-OVERLAP', class: 'validity', severity: 'error', target: { trackId: tid, tick: note.tick },
              message: '同一音高のノートが重なる', expected: null, actual: { pitch: note.pitch, with: clash } });
          } else {
            pending.push({ trackId: tid, note });
            perOp.push({ opId, issues, add: { trackId: tid, note } });
            continue;
          }
        }
      }
    }
    perOp.push({ opId, issues });
  }
  const anyRejected = perOp.some((x) => x.issues.length > 0);
  if (anyRejected || perOp.length === 0) {
    for (const x of perOp) {
      results.push(x.issues.length ? { opId: x.opId, status: 'rejected', issues: x.issues }
        : { opId: x.opId, status: 'skipped', issues: [{ code: 'I-BATCH-NOT-APPLIED', class: 'request', severity: 'info', target: null,
            message: '同じ束に拒否された操作があるため適用していない', expected: null, actual: null }] });
    }
    return { ok: perOp.length === 0, baseRevision, resultRevision: p.revision, results, project: p };
  }
  let seq = p.ids.nextNoteSeq;
  for (const x of perOp) {
    const a = x.add as { trackId: string; note: NoteValue };
    (work.get(a.trackId) as ManagedNote[]).push({ id: `n${seq++}`, ...a.note });
    results.push({ opId: x.opId, status: 'applied' });
  }
  const managed = p.managed.map((t) => ({ ...t, notes: sortNotes(work.get(t.trackId) as ManagedNote[]) }));
  const np = derive(p, { revision: p.revision + 1, managed, ids: { ...p.ids, nextNoteSeq: seq } });
  return { ok: true, baseRevision, resultRevision: np.revision, results, project: np };
}

function opIdOf(o: unknown, i: number): string {
  return typeof o === 'object' && o !== null && typeof (o as { opId?: unknown }).opId === 'string' ? (o as { opId: string }).opId : `#${i}`;
}

export function sortNotes<T extends NoteValue>(n: readonly T[]): T[] {
  return [...n].sort((a, b) => a.tick - b.tick || a.pitch - b.pitch);
}

// ------------------------------------------------------------------ 書き出し

export interface SelfCheckItem { readonly id: string; readonly ok: boolean; readonly detail: string }
export interface SelfCheck { readonly ok: boolean; readonly items: readonly SelfCheckItem[] }

export interface ExportResult {
  readonly ok: boolean;
  readonly bytes: Uint8Array | null;        // 自己検証に合格したときだけ渡す
  readonly sha256: string | null;
  readonly exportRevision: number;
  readonly persistedRevision: number | null;
  readonly selfCheck: SelfCheck;
  readonly issues: readonly Issue[];
}

export interface ExportHooks {
  /** 試験専用：直列化の後・自己検証の前にバイト列を差し替える（故意の破損の注入）。 */
  readonly mutateOutput?: (b: Uint8Array) => Uint8Array;
}

/** 決定的な直列化（保存と書き出しで共通）。自己検証はしない。 */
export function serializeSong(p: Project): Uint8Array {
  const src = SOURCE.get(p) as Uint8Array;
  if (p.managed.length === 0) return src.slice();
  const chunks = p.managed.map(serializeManagedTrack);
  const total = src.length + chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  out.set(src, 0);
  const n = (p.source.header as NonNullable<SmfRead['header']>).declaredTracks + p.managed.length;
  out[10] = (n >> 8) & 0xff;
  out[11] = n & 0xff;
  let o = src.length;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/** 実際に渡すバイト列を読み直し、原本・許容差分・ノートの期待値と照合する（D03）。 */
export function selfCheck(p: Project, out: Uint8Array): SelfCheck {
  const items: SelfCheckItem[] = [];
  const add = (id: string, ok: boolean, detail: string) => items.push({ id, ok, detail });
  const src = SOURCE.get(p) as Uint8Array;
  const k = p.managed.length;
  const r = readSmf(out);
  const srcHeader = p.source.header as NonNullable<SmfRead['header']>;
  if (k === 0) {
    let same = out.length === src.length;
    for (let i = 0; same && i < src.length; i++) if (out[i] !== src[i]) same = false;
    add('SC-L1', same, same ? '全体バイト一致' : '原本と一致しない');
    const cls = r.classification;
    const sameClass = cls.inputClass === p.source.classification.inputClass
      && cls.reasons.join(',') === p.source.classification.reasons.join(',');
    add('SC-CLASS', sameClass, `出力の分類 ${cls.inputClass} [${cls.reasons.join(',')}]`);
  } else {
    add('SC-CLASS', r.classification.inputClass === 'accept', `出力の分類 ${r.classification.inputClass} [${r.classification.reasons.join(',')}]`);
    const h = r.header;
    const hok = !!h && h.format === srcHeader.format && h.division === srcHeader.division && h.headerLength === srcHeader.headerLength
      && h.extensionHex === srcHeader.extensionHex && h.declaredTracks === srcHeader.declaredTracks + k;
    add('SC-HEADER', hok, h ? `形式 ${h.format} 分解能 ${h.division} 宣言 ${h.declaredTracks}（期待 ${srcHeader.declaredTracks + k}）` : 'ヘッダなし');
    let prefix = out.length >= src.length;
    let firstDiff = -1;
    for (let i = 0; prefix && i < src.length; i++) {
      if (i === 10 || i === 11) continue;
      if (out[i] !== src[i]) { prefix = false; firstDiff = i; }
    }
    add('SC-PREFIX', prefix, prefix ? '原本の全バイト（トラック数欄を除く）が先頭に同一' : `不一致（位置 ${firstDiff}）`);
    const appended = r.chunks.filter((c) => c.offset >= src.length);
    const beforeOk = r.chunks.filter((c) => c.offset < src.length).length === p.source.chunks.length;
    const appOk = beforeOk && appended.length === k && appended.every((c) => c.isTrack) && !r.trailing;
    add('SC-APPENDED', appOk, `末尾の追加チャンク ${appended.length}（期待 ${k}）`);
    for (const [i, t] of p.managed.entries()) {
      const c = appended[i];
      const tp = c ? r.tracks.find((x) => x.chunkIndex === c.index) : undefined;
      if (!tp) { add(`SC-MANAGED-${t.trackId}`, false, '追加トラックが見つからない'); continue; }
      const d = decodeManagedTrack(tp);
      const want = sortNotes(t.notes).map((n) => `${n.tick}:${n.dur}:${n.pitch}:${n.vel}`).join(' ');
      const got = d.notes.map((n) => `${n.tick}:${n.dur}:${n.pitch}:${n.vel}`).join(' ');
      const chOk = d.channel === null ? (t.notes.length === 0 && t.program === null) : d.channel === t.channel;
      const ok = d.ok && d.name === t.name && d.program === t.program && chOk && want === got;
      add(`SC-MANAGED-${t.trackId}`, ok, ok ? `ノート ${t.notes.length} 件一致` : `不一致: ${d.problems.join('／')} 名前=${d.name} ch=${d.channel} prog=${d.program} ノート一致=${want === got}`);
    }
  }
  return { ok: items.every((x) => x.ok), items };
}

/** 出力対象スナップショット p を書き出す。自己検証に失敗したらバイト列を渡さない。 */
export function exportSong(p: Project, hooks: ExportHooks = {}): ExportResult {
  let out = serializeSong(p);
  if (hooks.mutateOutput) out = hooks.mutateOutput(out.slice());
  const sc = selfCheck(p, out);
  if (!sc.ok) {
    return { ok: false, bytes: null, sha256: null, exportRevision: p.revision, persistedRevision: p.persistedRevision, selfCheck: sc,
      issues: [{ code: 'E-SELF-CHECK-FAILED', class: 'protection', severity: 'error', target: null,
        message: '書き出しの自己検証に失敗したため出力を渡さない', expected: null, actual: sc.items.filter((x) => !x.ok).map((x) => x.id) }] };
  }
  return { ok: true, bytes: out, sha256: sha256Hex(out), exportRevision: p.revision, persistedRevision: p.persistedRevision, selfCheck: sc, issues: [] };
}

/** 呼び出し側が束の保存（両ファイルの書き込みと読み戻し）を確認した後に呼ぶ。 */
export function markPersisted(p: Project, revision: number): Project {
  if (revision !== p.revision) throw new Error(`markPersisted: revision ${revision} != ${p.revision}`);
  return derive(p, { persistedRevision: revision });
}

export { EXTRA as _extraStore, SOURCE as _sourceStore, make as _make, derive as _derive };
