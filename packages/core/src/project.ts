// プロジェクトモデル・操作・書き出し（自己検証つき）。設計 §3.5・§3.6・§4。
// 核は時計・ファイル・DOM・音声 API を使わない。時刻は呼び出し側から文字列で受け取る。
import { readSmf } from './smf.ts';
import type { SmfRead, SmfEvent, Classification } from './smf.ts';
import { checkNoteValue, checkTrackSettings, overlaps, serializeManagedTrack, decodeManagedTrack } from './managed.ts';
import type { ManagedNote, ManagedTrack, NoteValue } from './managed.ts';
import type { CoreResult, Issue, OpResult } from './issues.ts';
import { sha256Hex } from './sha256.ts';
import {
  META_TEMPO, META_TIMESIG, META_KEYSIG, EDIT_LENGTH, STRUCTURAL, ADD_TRACK, editability, parseRef, parseAddRef, refOf, findEvent, patchSource,
  sortEdits, sameData, sameEdit, isStructural, tempoOf, timeSigOf, keySigOf, tempoProblem, timeSigProblem, keySigProblem, tempoData, timeSigData,
  keySigData, dataOffset, planTrack, timeSigAuxAt, MetaPatchError,
} from './meta.ts';
import type { SourceMetaEdit, TempoValue, TimeSigValue, KeySigValue } from './meta.ts';
import { checkAssist, sameAssist, normalizeAssist } from './assist.ts';
import type { AssistSettings } from './assist.ts';

export const CORE_VERSION = '0.2.0';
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
  /** 原本のテンポ・拍子・調号イベントの編集（原本と異なるものだけ。原本のイベント (track, order) 順 → 追加 a<k> 順）。 */
  readonly sourceMetaEdits: readonly SourceMetaEdit[];
  /** 追加したメタイベントの次の参照番号（a<k> の k。セッション内で再利用しない。保存しない：読み込み時に復元した追加の数＋1）。 */
  readonly metaSeq: number;
  /** 支援設定（スケール支援・グリッド・ステップ長）。project.json の assist。旧形式（項目なし）は null（J-e・Q-1〜Q-3）。 */
  readonly assist: AssistSettings | null;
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

export function importSource(bytes: Uint8Array, opts: { projectId: string; title: string; now: string; sourceName: string; assist?: AssistSettings }): ImportResult {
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
    ids: { nextNoteSeq: 1, nextTrackSeq: 1 }, sourceMetaEdits: [], metaSeq: 1,
    assist: opts.assist !== undefined && checkAssist(opts.assist).length === 0 ? normalizeAssist(opts.assist) : null,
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

/** 確定の日時（呼び出し側の時計の値。核は時計を読まない）。ISO 8601 の日時（タイムゾーン付き）。 */
const NOW_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
export function nowProblem(now: unknown): Issue | null {
  if (now === undefined) return null;
  return typeof now === 'string' && NOW_RE.test(now) ? null
    : { code: 'E-NOW', class: 'request', severity: 'error', target: null, message: '確定の日時（now）は ISO 8601 の日時（タイムゾーン付き）', expected: 'YYYY-MM-DDThh:mm:ss[.sss](Z|±hh:mm)', actual: now };
}
/** 確定時の modifiedAt：now を渡されたときだけ更新する（本番の編集経路＝編集セッションは必ず渡す。核は時計を読まない）。 */
const stamp = (p: Project, now: string | undefined): ProjectMeta => (now === undefined ? p.meta : { ...p.meta, modifiedAt: now });

export interface TrackOptions {
  readonly name: string;
  readonly channel?: number;           // 既定 3
  readonly program?: number | null;    // 既定 null（書かない）
  readonly acceptChannelShare?: boolean;
}

export interface ProjectResult extends CoreResult { readonly project: Project; readonly createdTrackId?: string }

/** 管理トラックを1本作る（メロディトラック追加）。§4.5、J6。now を渡せば modifiedAt を更新する。 */
export function createManagedTrack(p: Project, opts: TrackOptions, baseRevision: number, opId = 'track', now?: string): ProjectResult {
  const channel = opts.channel === undefined ? 3 : opts.channel;
  const program = opts.program === undefined ? null : opts.program;
  const issues: Issue[] = [];
  const done = (applied: boolean, np: Project, tid?: string): ProjectResult => ({
    ok: applied, baseRevision, resultRevision: np.revision, project: np, createdTrackId: tid,
    results: [{ opId, status: applied ? 'applied' : 'rejected', ...(issues.length ? { issues } : {}) }],
  });
  if (baseRevision !== p.revision) { issues.push(revIssue(baseRevision, p.revision)); return done(false, p); }
  const np0 = nowProblem(now);
  if (np0) { issues.push(np0); return done(false, p); }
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
  const np = derive(p, { revision: p.revision + 1, managed: [...p.managed, track], meta: stamp(p, now),
    ids: { ...p.ids, nextTrackSeq: p.ids.nextTrackSeq + 1 } });
  return done(true, np, trackId);
}

export type Operation =
  | { readonly opId: string; readonly op: 'add'; readonly trackId: string; readonly note: NoteValue }
  | { readonly opId: string; readonly op: 'modify'; readonly target: string; readonly set: Partial<Pick<NoteValue, 'tick' | 'dur' | 'pitch' | 'vel'>>;
      readonly trackId?: string; readonly expect?: Partial<NoteValue> }
  | { readonly opId: string; readonly op: 'delete'; readonly target: string; readonly trackId?: string; readonly expect?: Partial<NoteValue> }
  // 原本のテンポ・拍子・調号イベントの値の変更。target は原本イベントの参照 m<トラック>.<順序> か追加イベントの a<k>
  | { readonly opId: string; readonly op: 'setTempo'; readonly target: string; readonly usPerQuarter: number; readonly expect?: Partial<TempoValue> }
  | { readonly opId: string; readonly op: 'setTimeSig'; readonly target: string; readonly numerator: number; readonly denominator: number;
      readonly expect?: Partial<TimeSigValue> }
  | { readonly opId: string; readonly op: 'setKeySig'; readonly target: string; readonly sharpsFlats: number; readonly expect?: Partial<KeySigValue> }
  // テンポ・拍子イベントの追加・削除・移動
  | { readonly opId: string; readonly op: 'addTempo'; readonly tick: number; readonly usPerQuarter: number }
  | { readonly opId: string; readonly op: 'addTimeSig'; readonly tick: number; readonly numerator: number; readonly denominator: number }
  | { readonly opId: string; readonly op: 'deleteMeta'; readonly target: string; readonly expect?: { readonly tick?: number } }
  | { readonly opId: string; readonly op: 'moveMeta'; readonly target: string; readonly tick: number; readonly expect?: { readonly tick?: number } };

/**
 * 操作の束を適用する（§3.6・§5.3）。語彙は add・modify・delete と原本メタの setTempo・setTimeSig・setKeySig・addTempo・addTimeSig・deleteMeta・moveMeta。
 * 束は全か無か（U7、G1 で確定）：1件でも拒否があれば何も適用せず、他の操作は skipped、改訂は進まない。
 * 全件適用できたら改訂を1進める。新しいノート ID は add だけが ids.nextNoteSeq から発行する（U8、再利用しない）。
 * opts.now を渡せば成功時に modifiedAt を更新する（本番経路の編集セッションは必ず渡す）。
 */
export function applyOperations(p: Project, ops: readonly unknown[], baseRevision: number, opts: { now?: string } = {}): ProjectResult {
  const r = commitOperations(p, ops, baseRevision, 'public', opts.now);
  return { ok: r.ok, baseRevision: r.baseRevision, resultRevision: r.resultRevision, results: r.results, project: r.project };
}

/** 確定した変更の記録（編集セッションの履歴の材料）。ノートは ID・値・idBinding をそのまま持つ。 */
export type CommitEffect =
  | { readonly kind: 'add'; readonly trackId: string; readonly after: ManagedNote }
  | { readonly kind: 'delete'; readonly trackId: string; readonly before: ManagedNote }
  | { readonly kind: 'modify'; readonly trackId: string; readonly before: ManagedNote; readonly after: ManagedNote }
  | { readonly kind: 'meta'; readonly ref: string; readonly metaType: number; readonly before: readonly number[]; readonly after: readonly number[] }
  // 原本メタの構造の編集（追加・削除・移動）：その参照の編集の記録の前後（null＝記録なし＝原本のまま、追加なら存在しない）
  | { readonly kind: 'metaState'; readonly ref: string; readonly before: SourceMetaEdit | null; readonly after: SourceMetaEdit | null }
  // 管理トラックの作成（J-a・K-6）。index は managed の中の位置
  | { readonly kind: 'createTrack'; readonly index: number; readonly track: ManagedTrack }
  | { readonly kind: 'dropTrack'; readonly index: number; readonly track: ManagedTrack };

export interface CommitResult extends ProjectResult {
  readonly committed: boolean;              // 新しい確定状態を作ったか
  readonly effects: readonly CommitEffect[]; // committed のときだけ中身がある
}

/** 'public'：公開の語彙だけ。'history'：編集セッションの取り消し・やり直しに限り、記録済みノート・メタ・トラックの復元も受け付ける。 */
export type CommitMode = 'public' | 'history';

const NOTE_KEYS = ['tick', 'dur', 'pitch', 'vel'] as const;
const SET_KEYS = ['tick', 'dur', 'pitch', 'vel'];
const ID_RE = /^n([1-9][0-9]*)$/;
const TRACK_RE = /^t([1-9][0-9]*)$/;
const seqOf = (id: string): number | null => { const m = ID_RE.exec(id); return m ? Number(m[1]) : null; };
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const valueOf = (n: NoteValue): NoteValue => ({ tick: n.tick, dur: n.dur, pitch: n.pitch, vel: n.vel });

/**
 * 唯一の確定関数。applyOperations と編集セッション（取り消し・やり直し・トラック作成の取り消し）が共に通る。
 * 1 基準改訂 → 2 先頭から順に作業状態へ当てて検査（形 → 保護 → 対象 → 値域 → expect → 重なり。§5.4）
 * → 3 1件でも拒否なら何も変えない → 4 確定前の自己検証 → 5 改訂 +1 の新スナップショット（now があれば modifiedAt も）。
 */
export function commitOperations(p: Project, ops: readonly unknown[], baseRevision: number, mode: CommitMode, now?: string): CommitResult {
  const results: OpResult[] = [];
  const none = (ok: boolean): CommitResult => ({ ok, baseRevision, resultRevision: p.revision, results, project: p, committed: false, effects: [] });
  if (baseRevision !== p.revision) {
    for (const [i, o] of ops.entries()) results.push({ opId: opIdOf(o, i), status: 'rejected', issues: [revIssue(baseRevision, p.revision)] });
    return none(false);
  }
  const np0 = nowProblem(now);
  if (np0) {
    for (const [i, o] of ops.entries()) results.push({ opId: opIdOf(o, i), status: 'rejected', issues: [np0] });
    return none(false);
  }
  const work = new Map<string, ManagedNote[]>(p.managed.map((t) => [t.trackId, [...t.notes]]));
  const trackList: ManagedTrack[] = [...p.managed];   // トラックの並び（作成の取り消し・やり直しで変わる）
  const where = (id: string): { trackId: string; index: number } | null => {
    for (const [trackId, list] of work) { const index = list.findIndex((n) => n.id === id); if (index >= 0) return { trackId, index }; }
    return null;
  };
  let seq = p.ids.nextNoteSeq;
  const metaWork = new Map<string, SourceMetaEdit>(p.sourceMetaEdits.map((e) => [e.ref, e]));
  const metaCtx: MetaCtx = { p, work: metaWork, seq: p.metaSeq, structuralOps: [] };
  const effects: CommitEffect[] = [];
  const perOp: { opId: string; issues: Issue[] }[] = [];
  for (const [i, raw] of ops.entries()) {
    const opId = opIdOf(raw, i);
    const issues: Issue[] = [];
    perOp.push({ opId, issues });
    const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    if (typeof o.opId !== 'string' || o.opId === '') {
      issues.push({ code: 'E-OP-SHAPE', class: 'request', severity: 'error', target: null, message: 'opId が無い', expected: 'string', actual: o.opId });
    }
    if (o.op === 'add') {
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
          const note = valueOf(o.note as NoteValue);
          const clash = overlapWith(work.get(tid) as ManagedNote[], note, null);
          if (clash) issues.push(overlapIssue(tid, note, clash));
          else {
            // opId の形だけが不正な場合も、従来どおり後続の重なり検査の対象に含める（束は拒否されるので確定はしない）
            const added: ManagedNote = { id: `n${seq++}`, ...note };
            (work.get(tid) as ManagedNote[]).push(added);
            effects.push({ kind: 'add', trackId: tid, after: added });
          }
        }
      }
    } else if (o.op === 'modify' || o.op === 'delete') {
      const op = o.op;
      // 1 形
      const shape: Issue[] = [];
      const sh = (message: string, expected: unknown, actual: unknown) =>
        shape.push({ code: 'E-OP-SHAPE', class: 'request', severity: 'error', target: { op }, message, expected, actual });
      if (typeof o.target !== 'string' || o.target === '') sh('target（ノート ID）が無い', 'string', o.target);
      if (o.trackId !== undefined && typeof o.trackId !== 'string') sh('trackId は文字列', 'string', o.trackId);
      if (o.expect !== undefined) {
        if (!isPlainObject(o.expect)) sh('expect はオブジェクト', '{tick?,dur?,pitch?,vel?}', o.expect);
        else for (const k of Object.keys(o.expect)) if (!(NOTE_KEYS as readonly string[]).includes(k)) sh(`expect に未知の項目 ${k}`, NOTE_KEYS, k);
      }
      if (op === 'modify') {
        // ベロシティも変更できる。値域は核のノートの規則（1〜127 の整数）
        if (!isPlainObject(o.set) || Object.keys(o.set).length === 0) sh('set は1項目以上のオブジェクト', '{tick?,dur?,pitch?,vel?}', o.set);
        else for (const k of Object.keys(o.set)) if (!SET_KEYS.includes(k)) sh(`set に未知の項目 ${k}`, SET_KEYS, k);
      }
      if (shape.length) { issues.push(...shape); continue; }
      const target = o.target as string;
      const tid = o.trackId as string | undefined;
      // 2 保護
      if (target.startsWith('source:') || (tid !== undefined && tid.startsWith('source:'))) {
        issues.push({ code: 'E-PROTECTED', class: 'protection', severity: 'error', target: { trackId: tid ?? null, noteId: target },
          message: '原本トラック・原本のノートは操作できない', expected: 'managed note', actual: target });
        continue;
      }
      // 3 対象
      if (tid !== undefined && !work.has(tid)) {
        issues.push({ code: 'E-TARGET-NOT-FOUND', class: 'request', severity: 'error', target: { trackId: tid },
          message: '対象の管理トラックが無い', expected: [...work.keys()], actual: tid });
        continue;
      }
      const at = where(target);
      if (!at || (tid !== undefined && at.trackId !== tid)) {
        issues.push({ code: 'E-TARGET-NOT-FOUND', class: 'request', severity: 'error', target: { trackId: tid ?? null, noteId: target },
          message: at ? '指定の管理トラックにそのノートが無い' : '対象の管理ノートが無い', expected: at ? at.trackId : 'existing note id', actual: target });
        continue;
      }
      if (issues.length) continue;
      const list = work.get(at.trackId) as ManagedNote[];
      const cur = list[at.index];
      // 4 値域（変更後の値）
      let next: ManagedNote | null = null;
      if (op === 'modify') {
        const merged = { ...valueOf(cur), ...(o.set as Record<string, unknown>) };
        const v = checkNoteValue(merged, { trackId: at.trackId, noteId: target });
        if (v.length) { issues.push(...v); continue; }
        next = { ...cur, ...valueOf(merged as NoteValue) };
      }
      // 5 expect・重なり
      if (o.expect !== undefined) {
        const ex = o.expect as Record<string, unknown>;
        const diff = Object.keys(ex).filter((k) => ex[k] !== cur[k as keyof NoteValue]);
        if (diff.length) {
          issues.push({ code: 'E-EXPECT-MISMATCH', class: 'request', severity: 'error', target: { trackId: at.trackId, noteId: target },
            message: 'expect が現在の値と一致しない', expected: ex, actual: valueOf(cur) });
          continue;
        }
      }
      if (op === 'modify') {
        const nn = next as ManagedNote;
        const clash = overlapWith(list, nn, target);
        if (clash) { issues.push(overlapIssue(at.trackId, nn, clash)); continue; }
        list[at.index] = nn;
        effects.push({ kind: 'modify', trackId: at.trackId, before: cur, after: nn });
      } else {
        list.splice(at.index, 1);
        effects.push({ kind: 'delete', trackId: at.trackId, before: cur });
      }
    } else if (o.op === 'setTempo' || o.op === 'setTimeSig' || o.op === 'setKeySig') {
      issues.push(...applyMetaValueOp(metaCtx, o, effects, mode));
    } else if (o.op === 'addTempo' || o.op === 'addTimeSig' || o.op === 'deleteMeta' || o.op === 'moveMeta') {
      const iss = applyMetaStructOp(metaCtx, o, effects);
      issues.push(...iss);
      if (!iss.length) metaCtx.structuralOps.push(perOp[perOp.length - 1]);
    } else if (o.op === 'setMetaState' && mode === 'history') {
      // 記録済みのメタの編集状態をそのまま戻す（取り消し・やり直し専用）
      const iss = applyMetaStateOp(metaCtx, o, effects);
      issues.push(...iss);
      if (!iss.length) metaCtx.structuralOps.push(perOp[perOp.length - 1]);
    } else if (o.op === 'restore' && mode === 'history') {
      // 記録済みの同じ論理ノートを、記録した ID と値のまま戻す（取り消し・やり直し専用。新しい ID は発行しない）
      const tid = o.trackId;
      const n = o.note as ManagedNote | undefined;
      const k = n && typeof n.id === 'string' ? seqOf(n.id) : null;
      if (typeof tid !== 'string' || !work.has(tid)) {
        issues.push({ code: 'E-TARGET-NOT-FOUND', class: 'request', severity: 'error', target: { trackId: tid },
          message: '対象の管理トラックが無い', expected: [...work.keys()], actual: tid });
      } else if (!n || k === null || k >= p.ids.nextNoteSeq || where(n.id)) {
        issues.push({ code: 'E-COMMIT-CHECK', class: 'protection', severity: 'error', target: { trackId: tid, noteId: n?.id ?? null },
          message: '復元できない ID（未発行・形が違う・既に存在する）', expected: `既発行（< n${p.ids.nextNoteSeq}）で現在無い ID`, actual: n?.id ?? null });
      } else {
        const v = checkNoteValue(n, { trackId: tid, noteId: n.id });
        issues.push(...v);
        if (!v.length) {
          const restored: ManagedNote = { id: n.id, ...valueOf(n), ...(n.idBinding === 'inferred' ? { idBinding: 'inferred' as const } : {}) };
          const clash = overlapWith(work.get(tid) as ManagedNote[], restored, null);
          if (clash) issues.push(overlapIssue(tid, restored, clash));
          else {
            (work.get(tid) as ManagedNote[]).push(restored);
            effects.push({ kind: 'add', trackId: tid, after: restored });
          }
        }
      }
    } else if (o.op === 'dropTrack' && mode === 'history') {
      // トラック作成の取り消し：ノートの無い（作成直後の状態の）管理トラックを外す。トラック ID の採番位置は戻さない（再利用しない）
      const tid = o.trackId;
      const idx = trackList.findIndex((t) => t.trackId === tid);
      const notes = typeof tid === 'string' ? work.get(tid) : undefined;
      if (idx < 0 || !notes) {
        issues.push({ code: 'E-TARGET-NOT-FOUND', class: 'request', severity: 'error', target: { trackId: tid }, message: '対象の管理トラックが無い', expected: [...work.keys()], actual: tid });
      } else if (notes.length > 0) {
        issues.push({ code: 'E-COMMIT-CHECK', class: 'protection', severity: 'error', target: { trackId: tid },
          message: 'ノートが残っているトラックは作成の取り消しで外せない（後の編集が先に取り消されていない）', expected: 0, actual: notes.length });
      } else {
        const t = trackList[idx];
        const ex = o.expect as Record<string, unknown> | undefined;
        if (ex && (ex.name !== t.name || ex.channel !== t.channel || ex.program !== t.program)) {
          issues.push({ code: 'E-EXPECT-MISMATCH', class: 'request', severity: 'error', target: { trackId: tid }, message: 'トラックの設定が記録と一致しない', expected: ex, actual: { name: t.name, channel: t.channel, program: t.program } });
        } else {
          trackList.splice(idx, 1);
          work.delete(t.trackId);
          effects.push({ kind: 'dropTrack', index: idx, track: { ...t, notes: [] } });
        }
      }
    } else if (o.op === 'restoreTrack' && mode === 'history') {
      // トラック作成のやり直し：記録した同じトラック（同じ ID・設定・ノートなし）を同じ位置へ戻す。新しい ID は発行しない
      const t = o.track as ManagedTrack | undefined;
      const idx = o.index as number;
      const m = t && typeof t.trackId === 'string' ? TRACK_RE.exec(t.trackId) : null;
      if (!t || !m || Number(m[1]) >= p.ids.nextTrackSeq || work.has(t.trackId) || !Number.isInteger(idx) || idx < 0 || idx > trackList.length
        || !Array.isArray(t.notes) || t.notes.length !== 0) {
        issues.push({ code: 'E-COMMIT-CHECK', class: 'protection', severity: 'error', target: { trackId: t?.trackId ?? null },
          message: '復元できないトラック（未発行・既に存在する・位置・形）', expected: `既発行（< t${p.ids.nextTrackSeq}）で現在無いトラック`, actual: t?.trackId ?? null });
      } else {
        issues.push(...checkTrackSettings(t.name, t.channel, t.program));
        if (!issues.length) {
          const tr: ManagedTrack = { trackId: t.trackId, name: t.name, channel: t.channel, program: t.program, notes: [] };
          trackList.splice(idx, 0, tr);
          work.set(tr.trackId, []);
          effects.push({ kind: 'createTrack', index: idx, track: tr });
        }
      }
    } else {
      issues.push({ code: 'E-OP-UNKNOWN', class: 'request', severity: 'error', target: null, message: '未知の操作',
        expected: 'add|delete|modify|setTempo|setTimeSig|setKeySig|addTempo|addTimeSig|deleteMeta|moveMeta', actual: o.op });
    }
  }
  const skipAll = () => {
    for (const x of perOp) {
      results.push(x.issues.length ? { opId: x.opId, status: 'rejected', issues: x.issues }
        : { opId: x.opId, status: 'skipped', issues: [{ code: 'I-BATCH-NOT-APPLIED', class: 'request', severity: 'info', target: null,
            message: '同じ束に拒否された操作があるため適用していない', expected: null, actual: null }] });
    }
  };
  if (perOp.length === 0) return none(true);
  if (perOp.some((x) => x.issues.length > 0)) { skipAll(); return none(false); }
  const sourceMetaEdits = sortEdits([...metaWork.values()]);
  // 構造の編集の位置の検査（トラック終端より後ろ・ランニングステータスの直前・同 tick 同種の重複）：該当する操作を拒否する
  const pos = metaPositionIssues(p, sourceMetaEdits);
  if (pos.length) {
    for (const x of metaCtx.structuralOps.length ? metaCtx.structuralOps : perOp) x.issues.push(...pos);
    skipAll();
    return none(false);
  }
  const managed = trackList.map((t) => ({ ...t, notes: sortNotes(work.get(t.trackId) as ManagedNote[]) }));
  // 確定前の自己検証：ID の一意・新規 ID の範囲・復元 ID の既発行・重なり・値域・採番位置の単調・原本メタ編集の対象と値・トラック
  const problems = [...commitInvariantProblems(p, managed, seq, effects), ...metaInvariantProblems(p, sourceMetaEdits, metaCtx.seq)];
  if (problems.length) {
    for (const x of perOp) x.issues.push({ code: 'E-COMMIT-CHECK', class: 'protection', severity: 'error', target: null,
      message: '確定前の自己検証に失敗したため確定しない', expected: null, actual: problems });
    skipAll();
    return none(false);
  }
  for (const x of perOp) results.push({ opId: x.opId, status: 'applied' });
  const np = derive(p, { revision: p.revision + 1, managed, ids: { ...p.ids, nextNoteSeq: seq }, meta: stamp(p, now), metaSeq: metaCtx.seq,
    sourceMetaEdits: sameEdits(p.sourceMetaEdits, sourceMetaEdits) ? p.sourceMetaEdits : sourceMetaEdits });
  return { ok: true, baseRevision, resultRevision: np.revision, results, project: np, committed: true, effects };
}

/**
 * 支援設定の確定（J-e・Q-2）：取り消し・やり直しの対象にしない（呼び出し側＝編集セッションが履歴を変えない）。
 * 成功時は改訂 +1・modifiedAt 更新。現在と同じ値・不正な値・古い基準改訂は拒否し、何も変えない。
 */
export function commitAssist(p: Project, assist: unknown, baseRevision: number, opId = 'assist', now?: string): ProjectResult {
  const fail = (i: Issue): ProjectResult => ({ ok: false, baseRevision, resultRevision: p.revision, project: p, results: [{ opId, status: 'rejected', issues: [i] }] });
  if (baseRevision !== p.revision) return fail(revIssue(baseRevision, p.revision));
  const np0 = nowProblem(now);
  if (np0) return fail(np0);
  const bad = checkAssist(assist);
  if (bad.length) return { ok: false, baseRevision, resultRevision: p.revision, project: p, results: [{ opId, status: 'rejected', issues: bad }] };
  const a = normalizeAssist(assist as AssistSettings);
  if (sameAssist(p.assist, a)) {
    return fail({ code: 'E-ASSIST-NO-CHANGE', class: 'request', severity: 'error', target: { assist: true }, message: '支援設定が現在と同じ（変更なし）', expected: null, actual: a });
  }
  const np = derive(p, { revision: p.revision + 1, assist: a, meta: stamp(p, now) });
  return { ok: true, baseRevision, resultRevision: np.revision, project: np, results: [{ opId, status: 'applied' }] };
}

function overlapWith(list: readonly ManagedNote[], note: NoteValue, selfId: string | null): ManagedNote | undefined {
  return list.find((x) => x.id !== selfId && overlaps(x, note));
}

function overlapIssue(trackId: string, note: NoteValue, clash: ManagedNote): Issue {
  return { code: 'E-OVERLAP', class: 'validity', severity: 'error', target: { trackId, tick: note.tick },
    message: '同一音高のノートが重なる', expected: null, actual: { pitch: note.pitch, with: clash } };
}

function commitInvariantProblems(p: Project, managed: readonly ManagedTrack[], seq: number, effects: readonly CommitEffect[]): string[] {
  const out: string[] = [];
  if (seq < p.ids.nextNoteSeq) out.push('採番位置が戻る');
  const seen = new Set<string>();
  const tids = new Set<string>();
  for (const t of managed) {
    if (tids.has(t.trackId)) out.push(`トラック ID の重複 ${t.trackId}`);
    tids.add(t.trackId);
    const tm = TRACK_RE.exec(t.trackId);
    if (!tm || Number(tm[1]) >= p.ids.nextTrackSeq) out.push(`未発行のトラック ID ${t.trackId}`);
    const last = new Map<number, ManagedNote>();   // 音高ごとの直前のノート（notes は tick 昇順）
    for (const n of t.notes) {
      if (seen.has(n.id)) out.push(`ID の重複 ${n.id}`);
      seen.add(n.id);
      const prev = last.get(n.pitch);
      if (prev && overlaps(prev, n)) out.push(`重なり ${prev.id}/${n.id}`);
      if (!prev || n.tick + n.dur > prev.tick + prev.dur) last.set(n.pitch, n);
    }
  }
  const declared = (p.source.header as NonNullable<SmfRead['header']>).declaredTracks;
  if (declared + managed.length > MAX_TRACKS) out.push('トラック数の上限');
  for (const e of effects) {
    if (e.kind === 'meta' || e.kind === 'metaState' || e.kind === 'createTrack' || e.kind === 'dropTrack') continue;
    const n = e.kind === 'delete' ? e.before : e.after;
    if (e.kind !== 'delete' && checkNoteValue(n, null).length) out.push(`値域外 ${n.id}`);
    if (e.kind !== 'add') continue;
    const k = seqOf(n.id);
    if (k === null) out.push(`ID の形 ${n.id}`);
    else if (k >= seq) out.push(`未発行の ID ${n.id}`);      // 新規は [旧 nextNoteSeq, seq)、復元は旧 nextNoteSeq 未満
  }
  return out;
}

// ------------------------------------------------------------------ 原本メタイベント（テンポ・拍子・調号）の編集

interface MetaCtx {
  readonly p: Project;
  readonly work: Map<string, SourceMetaEdit>;
  seq: number;                                         // 追加の次の参照番号
  readonly structuralOps: { opId: string; issues: Issue[] }[];
}

const TEMPO_KEYS = ['usPerQuarter'];
const TIMESIG_KEYS = ['numerator', 'denominator'];
const KEYSIG_KEYS = ['sharpsFlats'];
const OP_TYPE: Readonly<Record<string, number>> = { setTempo: META_TEMPO, setTimeSig: META_TIMESIG, setKeySig: META_KEYSIG, addTempo: META_TEMPO, addTimeSig: META_TIMESIG };
const TYPE_NAME: Readonly<Record<number, string>> = { [META_TEMPO]: 'テンポ', [META_TIMESIG]: '拍子', [META_KEYSIG]: '調号' };

/** 参照の現在の状態：原本のイベント（m）か追加（a）。存在しない・削除済み・編集できないなら issue。 */
function metaTarget(ctx: MetaCtx, ref: string, target: Issue['target']):
  { ok: true; metaType: number; original: SmfEvent | null; cur: SourceMetaEdit | null; data: readonly number[]; tick: number; track: number; order: number }
  | { ok: false; issue: Issue } {
  const p = ctx.p;
  const at = parseRef(ref);
  if (at) {
    const ed = editability(p.source, at.track, at.order);
    if (!ed.ok) {
      return { ok: false, issue: { code: ed.code, class: ed.code === 'E-TARGET-NOT-FOUND' ? 'request' : 'protection', severity: 'error', target, message: ed.message,
        expected: 'FF 51 03 | FF 58 04 | FF 59 02', actual: ed.ev ? { metaType: ed.ev.metaType, length: ed.ev.data.length, tick: ed.ev.tick } : null } };
    }
    const cur = ctx.work.get(ref) ?? null;
    if (cur?.deleted) return { ok: false, issue: { code: 'E-TARGET-NOT-FOUND', class: 'request', severity: 'error', target, message: '対象のイベントは削除されている', expected: 'existing event', actual: ref } };
    return { ok: true, metaType: ed.ev.metaType as number, original: ed.ev, cur, data: cur?.data ?? ed.ev.data, tick: cur?.tick ?? ed.ev.tick, track: at.track, order: at.order };
  }
  const k = parseAddRef(ref);
  const cur = k !== null ? ctx.work.get(ref) ?? null : null;
  if (k === null || !cur) return { ok: false, issue: { code: 'E-TARGET-NOT-FOUND', class: 'request', severity: 'error', target, message: '対象のテンポ・拍子・調号イベントが無い', expected: 'm<track>.<order> | a<k>', actual: ref } };
  return { ok: true, metaType: cur.metaType, original: null, cur, data: cur.data, tick: cur.tick as number, track: cur.track, order: -1 };
}

/** 参照の状態を作業に書く（原本と同じになったら記録を消す）。 */
function putMeta(ctx: MetaCtx, ref: string, next: SourceMetaEdit | null): void {
  if (next === null) { ctx.work.delete(ref); return; }
  if (next.order >= 0) {
    const ev = findEvent(ctx.p.source, next.track, next.order) as SmfEvent;
    const tick = next.tick !== undefined && next.tick !== ev.tick ? next.tick : undefined;
    const plain = !next.deleted && tick === undefined && sameData(next.data, ev.data);
    if (plain) { ctx.work.delete(ref); return; }
    const e: SourceMetaEdit = next.deleted ? { ref, track: next.track, order: next.order, metaType: next.metaType, data: [...ev.data], deleted: true }
      : { ref, track: next.track, order: next.order, metaType: next.metaType, data: [...next.data], ...(tick !== undefined ? { tick } : {}) };
    ctx.work.set(ref, e);
  } else ctx.work.set(ref, { ref, track: next.track, order: -1, metaType: next.metaType, data: [...next.data], tick: next.tick as number });
}

/** setTempo・setTimeSig・setKeySig の検査と作業状態への適用（形 → 保護 → 対象 → 値域 → expect → 同値）。問題があれば何も変えない。 */
function applyMetaValueOp(ctx: MetaCtx, o: Record<string, unknown>, effects: CommitEffect[], mode: CommitMode): Issue[] {
  const op = o.op as 'setTempo' | 'setTimeSig' | 'setKeySig';
  const keys = op === 'setTempo' ? TEMPO_KEYS : op === 'setTimeSig' ? TIMESIG_KEYS : KEYSIG_KEYS;
  const issues: Issue[] = [];
  const sh = (message: string, expected: unknown, actual: unknown) =>
    issues.push({ code: 'E-OP-SHAPE', class: 'request', severity: 'error', target: { op }, message, expected, actual });
  // 1 形
  if (!parseRef(o.target) && parseAddRef(o.target) === null) sh('target は原本イベントの参照 m<トラック>.<順序> か追加イベントの a<k>', 'm<int>.<int> | a<int>', o.target);
  for (const k of keys) if (!(k in o)) sh(`${k} が無い`, keys, Object.keys(o));
  const allowed = new Set(['opId', 'op', 'target', 'expect', ...keys]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) sh(`未知の項目 ${k}`, [...allowed], k);
  if (o.expect !== undefined) {
    if (!isPlainObject(o.expect)) sh('expect はオブジェクト', `{${keys.join(',')}}`, o.expect);
    else for (const k of Object.keys(o.expect)) if (!keys.includes(k)) sh(`expect に未知の項目 ${k}`, keys, k);
  }
  if (issues.length) return issues;
  const ref = o.target as string;
  const target = { ref };
  // 2 保護・3 対象
  const t = metaTarget(ctx, ref, target);
  if (!t.ok) return [t.issue];
  const want = OP_TYPE[op];
  if (t.metaType !== want) {
    return [{ code: 'E-TARGET-NOT-FOUND', class: 'request', severity: 'error', target, message: `対象は${TYPE_NAME[want]}イベントでない`, expected: want, actual: t.metaType }];
  }
  const original = t.original?.data ?? null;
  const cur = t.data;
  // 4 値域（丸め・補正しない。原本と同じ値は受け付ける）
  let next: number[];
  if (op === 'setTempo') {
    const prob = tempoProblem(o.usPerQuarter, original ? tempoOf(original) : null);
    if (prob) return [{ code: 'E-TEMPO', class: 'validity', severity: 'error', target, message: prob, expected: `1..${0xffffff}`, actual: o.usPerQuarter }];
    next = tempoData(o.usPerQuarter as number);
  } else if (op === 'setTimeSig') {
    const prob = timeSigProblem(o.numerator, o.denominator, original ? timeSigOf(original) : null);
    if (prob) return [{ code: 'E-TIMESIG', class: 'validity', severity: 'error', target, message: prob, expected: '分子 1..255、分母 1|2|4|8|16|32|64', actual: { numerator: o.numerator, denominator: o.denominator } }];
    next = timeSigData(cur, o.numerator as number, o.denominator as number);
  } else {
    const prob = keySigProblem(o.sharpsFlats, keySigOf(original as readonly number[]));
    if (prob) return [{ code: 'E-KEYSIG', class: 'validity', severity: 'error', target, message: prob, expected: '-7..7', actual: o.sharpsFlats }];
    next = keySigData(cur, o.sharpsFlats as number);
  }
  // 5 expect（適用直前の値）
  if (o.expect !== undefined) {
    const now: Record<string, number> = op === 'setTempo' ? { ...tempoOf(cur) } : op === 'setTimeSig' ? { ...timeSigOf(cur) } : { ...keySigOf(cur) };
    const ex = o.expect as Record<string, unknown>;
    if (Object.keys(ex).some((k) => ex[k] !== now[k])) {
      return [{ code: 'E-EXPECT-MISMATCH', class: 'request', severity: 'error', target, message: 'expect が現在の値と一致しない', expected: ex, actual: now }];
    }
  }
  // 6 同じテンポ値への変更は拒否する（K-4。格納値＝µs で比べる。効果のない確定を履歴に残さない）。原本値への復帰（現在が異なる）は受け付ける
  if (op === 'setTempo' && sameData(next, cur) && mode === 'public') {
    return [{ code: 'E-META-NO-CHANGE', class: 'request', severity: 'error', target, message: 'テンポの値が現在の格納値と同じ（変更なし）', expected: 'different usPerQuarter', actual: tempoOf(cur).usPerQuarter }];
  }
  const before = ctx.work.get(ref) ?? null;
  putMeta(ctx, ref, { ref, track: t.track, order: t.order, metaType: want, data: next, tick: t.tick });
  effects.push({ kind: 'meta', ref, metaType: want, before: [...cur], after: next });
  void before;
  return issues;
}

/** addTempo・addTimeSig・deleteMeta・moveMeta（テンポ・拍子だけ。調号は対象外）。位置の最終検査は束の全件を当てた後（metaPositionIssues）。 */
function applyMetaStructOp(ctx: MetaCtx, o: Record<string, unknown>, effects: CommitEffect[]): Issue[] {
  const op = o.op as 'addTempo' | 'addTimeSig' | 'deleteMeta' | 'moveMeta';
  const issues: Issue[] = [];
  const p = ctx.p;
  const sh = (message: string, expected: unknown, actual: unknown) =>
    issues.push({ code: 'E-OP-SHAPE', class: 'request', severity: 'error', target: { op }, message, expected, actual });
  const keys = op === 'addTempo' ? ['tick', 'usPerQuarter'] : op === 'addTimeSig' ? ['tick', 'numerator', 'denominator'] : op === 'moveMeta' ? ['target', 'tick'] : ['target'];
  for (const k of keys) if (!(k in o)) sh(`${k} が無い`, keys, Object.keys(o));
  const allowed = new Set(['opId', 'op', ...keys, ...(op === 'deleteMeta' || op === 'moveMeta' ? ['expect'] : [])]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) sh(`未知の項目 ${k}`, [...allowed], k);
  if (o.expect !== undefined && (!isPlainObject(o.expect) || Object.keys(o.expect).some((k) => k !== 'tick'))) sh('expect は {tick?}', '{tick?}', o.expect);
  if ('tick' in o && (!Number.isSafeInteger(o.tick) || (o.tick as number) < 0)) {
    issues.push({ code: 'E-TICK', class: 'validity', severity: 'error', target: { op }, message: 'tick は 0 以上の整数', expected: '>=0 の整数', actual: o.tick });
  }
  if (issues.length) return issues;
  if (p.source.classification.inputClass !== 'accept') {
    return [{ code: 'E-INPUT-PRESERVE-ONLY', class: 'protection', severity: 'error', target: null, message: '保全のみ可能な入力の原本イベントは編集できない', expected: 'accept', actual: p.source.classification.inputClass }];
  }
  if (op === 'addTempo' || op === 'addTimeSig') {
    const tick = o.tick as number;
    let data: number[];
    if (op === 'addTempo') {
      const prob = tempoProblem(o.usPerQuarter, null);
      if (prob) return [{ code: 'E-TEMPO', class: 'validity', severity: 'error', target: { tick }, message: prob, expected: `1..${0xffffff}`, actual: o.usPerQuarter }];
      data = tempoData(o.usPerQuarter as number);
    } else {
      const prob = timeSigProblem(o.numerator, o.denominator, null);
      if (prob) return [{ code: 'E-TIMESIG', class: 'validity', severity: 'error', target: { tick }, message: prob, expected: '分子 1..255、分母 1|2|4|8|16|32|64', actual: { numerator: o.numerator, denominator: o.denominator } }];
      // 補助値 cc bb：追加する位置で有効な拍子（現在の編集を反映）の値を写す。無ければ 24・8（TIMESIG_AUX_DEFAULT）
      const cur = readSmf(patchSource(SOURCE.get(p) as Uint8Array, p.source, sortEdits([...ctx.work.values()])));
      const [cc, bb] = timeSigAuxAt(cur, tick);
      data = [o.numerator as number, Math.round(Math.log2(o.denominator as number)), cc, bb];
    }
    const ref = `a${ctx.seq++}`;
    const after: SourceMetaEdit = { ref, track: ADD_TRACK, order: -1, metaType: OP_TYPE[op], data, tick };
    ctx.work.set(ref, after);
    effects.push({ kind: 'metaState', ref, before: null, after });
    return [];
  }
  const ref = o.target as string;
  const target = { ref };
  const t = metaTarget(ctx, ref, target);
  if (!t.ok) return [t.issue];
  if (!STRUCTURAL.has(t.metaType)) {
    return [{ code: 'E-NOT-IMPLEMENTED', class: 'request', severity: 'error', target, message: '調号の削除・移動は対象外（値の変更だけ）', expected: 'テンポ・拍子', actual: t.metaType }];
  }
  const ex = o.expect as { tick?: unknown } | undefined;
  if (ex && ex.tick !== undefined && ex.tick !== t.tick) {
    return [{ code: 'E-EXPECT-MISMATCH', class: 'request', severity: 'error', target, message: 'expect が現在の位置と一致しない', expected: ex, actual: { tick: t.tick } }];
  }
  const before = ctx.work.get(ref) ?? null;
  if (op === 'deleteMeta') {
    if (t.order < 0) ctx.work.delete(ref);
    else putMeta(ctx, ref, { ref, track: t.track, order: t.order, metaType: t.metaType, data: t.data, deleted: true });
  } else {
    const tick = o.tick as number;
    if (tick === t.tick) {
      return [{ code: 'E-META-NO-CHANGE', class: 'request', severity: 'error', target, message: '移動先が現在の位置と同じ（変更なし）', expected: 'different tick', actual: tick }];
    }
    putMeta(ctx, ref, { ref, track: t.track, order: t.order, metaType: t.metaType, data: t.data, tick });
  }
  effects.push({ kind: 'metaState', ref, before, after: ctx.work.get(ref) ?? null });
  return [];
}

/** setMetaState（履歴専用）：参照の記録を expect（現在）から state へ戻す。追加の参照は既発行（< metaSeq）に限る。 */
function applyMetaStateOp(ctx: MetaCtx, o: Record<string, unknown>, effects: CommitEffect[]): Issue[] {
  const ref = o.target as string;
  const state = (o.state ?? null) as SourceMetaEdit | null;
  const expect = (o.expect ?? null) as SourceMetaEdit | null;
  const cur = ctx.work.get(ref) ?? null;
  const target = { ref };
  if (!sameEdit(cur ?? undefined, expect ?? undefined)) {
    return [{ code: 'E-EXPECT-MISMATCH', class: 'request', severity: 'error', target, message: 'メタの編集状態が記録と一致しない', expected: expect, actual: cur }];
  }
  const k = parseAddRef(ref);
  const at = parseRef(ref);
  if (state && state.ref !== ref) return [{ code: 'E-COMMIT-CHECK', class: 'protection', severity: 'error', target, message: '参照が記録と一致しない', expected: ref, actual: state.ref }];
  if (k !== null) {
    if (k >= ctx.p.metaSeq) return [{ code: 'E-COMMIT-CHECK', class: 'protection', severity: 'error', target, message: '未発行の追加参照', expected: `< a${ctx.p.metaSeq}`, actual: ref }];
  } else if (!at || !editability(ctx.p.source, at.track, at.order).ok) {
    return [{ code: 'E-COMMIT-CHECK', class: 'protection', severity: 'error', target, message: '復元できない参照', expected: 'm<track>.<order> | a<k>', actual: ref }];
  }
  putMeta(ctx, ref, state);
  effects.push({ kind: 'metaState', ref, before: cur, after: ctx.work.get(ref) ?? null });
  return [];
}

/** 束の全件を当てた後の位置の検査：作り直しの可否（終端より後ろ・ランニングステータスの直前）と、同 tick 同種の重複を新たに作らないこと。 */
function metaPositionIssues(p: Project, edits: readonly SourceMetaEdit[]): Issue[] {
  if (!edits.some(isStructural)) return [];
  let bytes: Uint8Array;
  try { bytes = patchSource(SOURCE.get(p) as Uint8Array, p.source, edits); }
  catch (e) {
    if (e instanceof MetaPatchError && e.code === 'E-META-POSITION') return [{ code: 'E-META-POSITION', class: 'validity', severity: 'error', target: null, message: e.message, expected: null, actual: null }];
    throw e;
  }
  const after = readSmf(bytes);
  const count = (r: SmfRead) => {
    const m = new Map<string, number>();
    for (const t of r.tracks) for (const e of t.events) if (e.kind === 'meta' && e.metaType !== null && e.metaType in EDIT_LENGTH) { const k = `${e.metaType}@${e.tick}`; m.set(k, (m.get(k) ?? 0) + 1); }
    return m;
  };
  const a = count(p.source), b = count(after);
  const dup = [...b].filter(([k, n]) => n > 1 && n > (a.get(k) ?? 0)).map(([k]) => k);
  if (dup.length) {
    return [{ code: 'E-META-DUPLICATE', class: 'validity', severity: 'error', target: null, message: '同じ位置に同じ種類のイベントが2つ以上になる（同 tick 同種の重複は作らない）', expected: null,
      actual: dup.map((k) => { const [t, tick] = k.split('@'); return { metaType: Number(t), tick: Number(tick) }; }) }];
  }
  return [];
}

/** 確定前の自己検証（原本メタ編集）：参照が原本の編集可能なイベントか発行済みの追加を指し、長さ・値域・位置が正しく、原本と異なるものだけを持つ。 */
export function metaInvariantProblems(p: Project, edits: readonly SourceMetaEdit[], metaSeq: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const e of edits) {
    if (seen.has(e.ref)) out.push(`メタ編集の重複 ${e.ref}`);
    seen.add(e.ref);
    if (e.data.length !== EDIT_LENGTH[e.metaType] || e.data.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) { out.push(`メタ編集のデータ ${e.ref}`); continue; }
    if (e.order < 0) {
      const k = parseAddRef(e.ref);
      if (k === null || k >= metaSeq || e.track !== ADD_TRACK || !STRUCTURAL.has(e.metaType) || e.deleted || e.tick === undefined || !Number.isSafeInteger(e.tick) || e.tick < 0) {
        out.push(`追加メタの記録 ${e.ref}`); continue;
      }
      const bad = e.metaType === META_TEMPO ? tempoProblem(tempoOf(e.data).usPerQuarter, null) : timeSigProblem(timeSigOf(e.data).numerator, timeSigOf(e.data).denominator, null);
      if (bad) out.push(`追加メタの値域 ${e.ref}：${bad}`);
      continue;
    }
    if (e.ref !== refOf(e.track, e.order)) { out.push(`メタ編集の参照 ${e.ref}`); continue; }
    const ed = editability(p.source, e.track, e.order);
    if (!ed.ok || ed.ev.metaType !== e.metaType) { out.push(`メタ編集の対象 ${e.ref}`); continue; }
    if (e.deleted) {
      if (!STRUCTURAL.has(e.metaType) || e.tick !== undefined || !sameData(e.data, ed.ev.data)) out.push(`削除の記録 ${e.ref}`);
      continue;
    }
    if (e.tick !== undefined && (!STRUCTURAL.has(e.metaType) || !Number.isSafeInteger(e.tick) || e.tick < 0 || e.tick === ed.ev.tick)) { out.push(`移動の記録 ${e.ref}`); continue; }
    if (e.tick === undefined && sameData(e.data, ed.ev.data)) out.push(`原本と同じ値の記録 ${e.ref}`);
    const bad = e.metaType === META_TEMPO ? tempoProblem(tempoOf(e.data).usPerQuarter, tempoOf(ed.ev.data))
      : e.metaType === META_TIMESIG ? timeSigProblem(timeSigOf(e.data).numerator, timeSigOf(e.data).denominator, timeSigOf(ed.ev.data))
        ?? (e.data[2] !== ed.ev.data[2] || e.data[3] !== ed.ev.data[3] ? '補助値が変わった' : null)
        : keySigProblem(keySigOf(e.data).sharpsFlats, keySigOf(ed.ev.data)) ?? (e.data[1] !== ed.ev.data[1] ? '長調／短調の値が変わった' : null);
    if (bad) out.push(`メタ編集の値域 ${e.ref}：${bad}`);
  }
  if (!out.length && edits.some(isStructural)) {
    try { patchSource(SOURCE.get(p) as Uint8Array, p.source, edits); } catch (e) { out.push(`メタ編集の作り直し：${e instanceof Error ? e.message : String(e)}`); }
  }
  return out;
}

function sameEdits(a: readonly SourceMetaEdit[], b: readonly SourceMetaEdit[]): boolean {
  return a.length === b.length && a.every((x, i) => sameEdit(x, b[i]));
}

const editedCache = new WeakMap<readonly SourceMetaEdit[], { bytes: Uint8Array; read: SmfRead }>();

function edited(p: Project): { bytes: Uint8Array; read: SmfRead } | null {
  if (p.sourceMetaEdits.length === 0) return null;
  let c = editedCache.get(p.sourceMetaEdits);
  if (!c) {
    const bytes = patchSource(SOURCE.get(p) as Uint8Array, p.source, p.sourceMetaEdits);
    c = { bytes, read: readSmf(bytes) };
    editedCache.set(p.sourceMetaEdits, c);
  }
  return c;
}

/** 原本にテンポ・拍子・調号の編集を反映したバイト列の写し（編集なしなら原本の写し）。 */
export function editedSourceBytes(p: Project): Uint8Array {
  return (edited(p)?.bytes ?? (SOURCE.get(p) as Uint8Array)).slice();
}

/**
 * 表示・時間軸・再生のための読み取り結果。編集なしなら p.source そのもの、編集ありなら編集を反映したバイト列を核の読み手で読んだ結果。
 * p.source（原本の読み取り）は常に原本のまま。
 */
export function editedSource(p: Project): SmfRead {
  return edited(p)?.read ?? p.source;
}

export interface SourceMetaEvent {
  readonly ref: string;
  readonly track: number;
  readonly order: number;                  // 原本の順序（追加は -1）
  readonly tick: number;                   // 現在の tick（移動を反映）
  readonly originalTick: number | null;    // 原本の tick（追加は null）
  readonly metaType: number;               // 0x51・0x58・0x59
  readonly data: readonly number[];        // 現在の値（編集を反映）
  readonly originalData: readonly number[];// 原本の値（追加は現在の値）
  readonly edited: boolean;                // 値・位置が原本と違う、または追加
  readonly added: boolean;
  readonly editable: boolean;              // 値を変えられる（テンポ・拍子・調号）
  readonly structural: boolean;            // 削除・移動できる（テンポ・拍子）
  readonly reason: string | null;          // 編集できない理由
}

/** 原本のテンポ・拍子・調号イベント（削除したものを除く）と追加したイベントの一覧（現在の tick 順、同 tick は種別・トラック・順序順）。 */
export function sourceMetaEvents(p: Project): SourceMetaEvent[] {
  const out: SourceMetaEvent[] = [];
  const map = new Map(p.sourceMetaEdits.map((e) => [e.ref, e]));
  for (const t of p.source.tracks) for (const e of t.events) {
    if (e.kind !== 'meta' || (e.metaType !== META_TEMPO && e.metaType !== META_TIMESIG && e.metaType !== META_KEYSIG)) continue;
    const ref = refOf(t.trackIndex, e.order);
    const ed = map.get(ref);
    if (ed?.deleted) continue;
    const able = editability(p.source, t.trackIndex, e.order);
    const reason = able.ok ? null : able.message;
    out.push({ ref, track: t.trackIndex, order: e.order, tick: ed?.tick ?? e.tick, originalTick: e.tick, metaType: e.metaType, data: [...(ed?.data ?? e.data)],
      originalData: [...e.data], edited: !!ed, added: false, editable: reason === null, structural: reason === null && STRUCTURAL.has(e.metaType), reason });
  }
  for (const e of p.sourceMetaEdits) {
    if (e.order >= 0) continue;
    out.push({ ref: e.ref, track: e.track, order: -1, tick: e.tick as number, originalTick: null, metaType: e.metaType, data: [...e.data], originalData: [...e.data],
      edited: true, added: true, editable: true, structural: true, reason: null });
  }
  return out.sort((a, b) => a.tick - b.tick || (a.order < 0 ? 1 : 0) - (b.order < 0 ? 1 : 0) || a.track - b.track || a.order - b.order || a.metaType - b.metaType);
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
  // 原本（テンポ・拍子の編集はそのデータバイトだけを置き換えた写し。編集なしなら原本の写しそのもの）
  const src = edited(p)?.bytes ?? (SOURCE.get(p) as Uint8Array);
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
  const orig = SOURCE.get(p) as Uint8Array;
  const ed = edited(p);
  const src = ed?.bytes ?? orig;      // 期待する原本部分（編集なしなら原本そのもの）
  const k = p.managed.length;
  const r = readSmf(out);
  const srcHeader = p.source.header as NonNullable<SmfRead['header']>;
  if (ed) for (const it of sourceEditChecks(p, orig, out, r)) items.push(it);
  if (k === 0) {
    let same = out.length === src.length;
    for (let i = 0; same && i < src.length; i++) if (out[i] !== src[i]) same = false;
    if (ed) add('SC-L1-EDITED', same, same ? '全体バイト一致（原本にテンポ・拍子・調号の編集だけを反映した列）' : '期待する列と一致しない');
    else add('SC-L1', same, same ? '全体バイト一致' : '原本と一致しない');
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
    add('SC-PREFIX', prefix, prefix ? `原本の全バイト（トラック数欄${ed ? '・編集したテンポ・拍子のデータ' : ''}を除く）が先頭に同一` : `不一致（位置 ${firstDiff}）`);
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

/**
 * 原本チャンク方式の許容差分の検査（テンポ・拍子・調号の編集があるときだけ）：
 * SC-SOURCE-CHUNKS 編集対象でない原本チャンクはバイト同一（チャンクの順番で対応づける。前のチャンクの長さが変わっても位置ではなく順で比べる）。
 * SC-META-SCOPE ヘッダ（トラック数欄を除く）・チャンクの数と ID が原本と同じ。値の変更だけのチャンクは長さが同じで、差は編集したデータバイトの内側だけ。
 * SC-META-EVENTS 編集対象チャンクのイベントを読み直し、対象外のイベントは tick・相対順序・本体の生バイトが原本と同一、値の変更は編集値、
 *   削除は無い、移動・追加は指定の tick・本体で1回だけある、トラック終端は最後で tick が原本と同じ。値の変更だけのチャンクは位置・デルタも原本と同一。
 * 期待値は原本（p.source）と編集の記録から直接作る（作り直しの関数 planTrack・patchSource の結果を期待値に使わない）。
 */
function sourceEditChecks(p: Project, orig: Uint8Array, out: Uint8Array, r: SmfRead): SelfCheckItem[] {
  const items: SelfCheckItem[] = [];
  const add = (id: string, ok: boolean, detail: string) => items.push({ id, ok, detail });
  const edits = p.sourceMetaEdits;
  const structTracks = new Set(edits.filter(isStructural).map((e) => e.track));
  const editedChunks = new Map<number, number>();   // chunkIndex → trackIndex
  for (const e of edits) { const t = p.source.tracks.find((x) => x.trackIndex === e.track); if (t) editedChunks.set(t.chunkIndex, e.track); }
  const srcChunks = p.source.chunks;
  const outChunk = (i: number) => r.chunks[i];
  const bytesEq = (a0: number, b0: number, n: number) => { if (a0 + n > orig.length || b0 + n > out.length) return false; for (let i = 0; i < n; i++) if (orig[a0 + i] !== out[b0 + i]) return false; return true; };
  // SC-SOURCE-CHUNKS
  const bad: number[] = [];
  for (const c of srcChunks) {
    if (editedChunks.has(c.index)) continue;
    const oc = outChunk(c.index);
    if (!oc || oc.id !== c.id || oc.dataLength !== c.dataLength || !bytesEq(c.offset, oc.offset, 8 + c.dataLength)) bad.push(c.index);
  }
  add('SC-SOURCE-CHUNKS', bad.length === 0, bad.length === 0 ? `編集対象でない原本チャンク ${srcChunks.length - editedChunks.size} 個がバイト同一（編集対象 ${[...editedChunks.keys()].join(',') || 'なし'}）` : `不一致のチャンク ${bad.join(',')}`);
  // SC-META-SCOPE
  const h = p.source.header as NonNullable<SmfRead['header']>;
  let scopeOk = out.length >= 8 + h.headerLength;
  let why = '';
  for (let i = 0; scopeOk && i < 8 + h.headerLength; i++) if (out[i] !== orig[i] && !(p.managed.length && (i === 10 || i === 11))) { scopeOk = false; why = `ヘッダの位置 ${i}`; }
  if (scopeOk && r.chunks.length < srcChunks.length) { scopeOk = false; why = 'チャンク数'; }
  let allowedBytes = 0;
  for (const c of srcChunks) {
    if (!scopeOk) break;
    const oc = outChunk(c.index);
    if (!oc || oc.id !== c.id) { scopeOk = false; why = `チャンク ${c.index} の ID`; break; }
    const track = editedChunks.get(c.index);
    if (track === undefined || structTracks.has(track)) continue;
    if (oc.dataLength !== c.dataLength) { scopeOk = false; why = `チャンク ${c.index} の長さ`; break; }
    const allowed = new Set<number>();
    for (const e of edits) {
      if (e.track !== track) continue;
      const ev = findEvent(p.source, e.track, e.order);
      if (!ev) { scopeOk = false; why = `${e.ref} が無い`; break; }
      const at = dataOffset(p.source, e.track, ev) - c.offset;
      for (let i = 0; i < e.data.length; i++) allowed.add(at + i);
    }
    allowedBytes += allowed.size;
    for (let i = 0; scopeOk && i < 8 + c.dataLength; i++) if (orig[c.offset + i] !== out[oc.offset + i] && !allowed.has(i)) { scopeOk = false; why = `チャンク ${c.index} の許容外の差（チャンク内位置 ${i}）`; }
  }
  add('SC-META-SCOPE', scopeOk, scopeOk ? `ヘッダ・チャンクの数と ID が原本どおり。値の変更だけのチャンクの差は許容位置 ${allowedBytes} バイトの内側だけ${structTracks.size ? `、構造の編集はトラック ${[...structTracks].join(',')}` : ''}` : `許容外の差（${why}）`);
  // SC-META-EVENTS
  const map = new Map(edits.map((e) => [e.ref, e]));
  const hex = (d: readonly number[]) => d.map((x) => x.toString(16).padStart(2, '0')).join('');
  const prefix = (ev: SmfEvent) => ev.bodyHex.slice(0, ev.bodyHex.length - ev.data.length * 2);
  const CANON: Record<number, string> = { [META_TEMPO]: 'ff5103', [META_TIMESIG]: 'ff5804', [META_KEYSIG]: 'ff5902' };
  let evOk = true;
  const whyEv: string[] = [];
  for (const [ci, track] of editedChunks) {
    const st = p.source.tracks.find((x) => x.chunkIndex === ci);
    const ot = r.tracks.find((x) => x.chunkIndex === ci);
    if (!st || !ot || !ot.ok) { evOk = false; whyEv.push(`チャンク ${ci} を読めない`); continue; }
    const fixed: { tick: number; body: string; se: SmfEvent }[] = [];
    const floating: { tick: number; body: string; ref: string; used: boolean }[] = [];
    for (const se of st.events) {
      const ed = map.get(refOf(track, se.order));
      if (ed?.deleted) continue;
      const body = ed ? prefix(se) + hex(ed.data) : se.bodyHex;
      if (ed && ed.tick !== undefined) floating.push({ tick: ed.tick, body, ref: ed.ref, used: false });
      else fixed.push({ tick: se.tick, body, se });
    }
    for (const e of edits) if (e.order < 0 && e.track === track) floating.push({ tick: e.tick as number, body: CANON[e.metaType] + hex(e.data), ref: e.ref, used: false });
    let fi = 0;
    for (const oe of ot.events) {
      const f = fixed[fi];
      if (f && f.tick === oe.tick && f.body === oe.bodyHex) {
        if (!structTracks.has(track) && (oe.offset !== f.se.offset || oe.deltaHex !== f.se.deltaHex || oe.order !== f.se.order)) { evOk = false; whyEv.push(`${refOf(track, f.se.order)} の位置・デルタ`); }
        fi++; continue;
      }
      const fl = floating.find((x) => !x.used && x.tick === oe.tick && x.body === oe.bodyHex);
      if (fl) { fl.used = true; continue; }
      evOk = false; whyEv.push(`トラック ${track} の想定外のイベント（tick ${oe.tick}、${oe.bodyHex.slice(0, 16)}）`);
      break;
    }
    if (fi !== fixed.length) { evOk = false; whyEv.push(`トラック ${track} の対象外イベントの欠落・順序（${fi}/${fixed.length}）`); }
    const lost = floating.filter((x) => !x.used).map((x) => x.ref);
    if (lost.length) { evOk = false; whyEv.push(`移動・追加したイベントが無い ${lost.join(',')}`); }
    const last = ot.events[ot.events.length - 1];
    const sLast = st.events[st.events.length - 1];
    if (!last || last.bodyHex !== 'ff2f00' || last.tick !== sLast.tick) { evOk = false; whyEv.push(`トラック ${track} の終端`); }
  }
  const nStruct = edits.filter(isStructural).length;
  add('SC-META-EVENTS', evOk, evOk ? `編集 ${edits.length} 件（うち追加・削除・移動 ${nStruct}）が期待どおり、編集対象チャンクの他のイベントは tick・相対順序・生バイトが原本と同一` : whyEv.join('／'));
  return items;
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
