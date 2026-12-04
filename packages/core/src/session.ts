// 編集セッション：取り消し・やり直しの履歴（設計 §3.2・§5.5-6/7、D05）。
// 履歴はセッション内に限り、保存しない（project.json・song.mid の形式は変えない）。
// 取り消し・やり直しは、記録した変更から作った逆操作・再操作を、通常の束と同じ確定関数（commitOperations）に通す。
// したがって改訂は毎回 +1 進み（巻き戻さない）、ID の採番位置（ids.nextNoteSeq・nextTrackSeq）は動かない（U8）。
// S0 仕上げでの追加：
//  - トラック作成も1つの履歴単位にする（J-a・K-6）。作成で履歴を空にしない。取り消しはノートの無い作成直後のトラックを外し、やり直しは同じ ID で戻す。
//  - 確定の日時：セッションに呼び出し側の時計（clock）を渡すと、成功した確定（編集・取り消し・やり直し・トラック作成・支援設定）ごとに
//    その値で modifiedAt を更新する（J-d。核は時計を読まない）。取り消しで旧日時へ戻さない。
//  - 支援設定の変更（sessionSetAssist）は履歴の対象外（Q-2）：履歴（取り消し・やり直しとも）を変えずに確定する。
import { commitOperations, createManagedTrack, commitAssist, markPersisted, _sourceStore } from './project.ts';
import type { CommitEffect, Project, ProjectResult, TrackOptions } from './project.ts';
import type { Issue } from './issues.ts';
import { META_TEMPO, META_TIMESIG, tempoOf, timeSigOf, keySigOf } from './meta.ts';

/** 不透明なセッション。中身は核の内部にあり、外から履歴を作ったり書き換えたりできない。 */
export interface EditSession { readonly kind: 'edit-session' }

/** 確定の日時を返す時計（ISO 8601、タイムゾーン付き）。 */
export type Clock = () => string;

interface HistoryEntry {
  readonly label: readonly string[];          // 元の束の opId
  readonly effects: readonly CommitEffect[];   // 確定した順
}
interface SessionState {
  readonly project: Project;
  readonly undo: readonly HistoryEntry[];
  readonly redo: readonly HistoryEntry[];
  readonly clock: Clock | null;
}

const STATE = new WeakMap<EditSession, SessionState>();

function newSession(st: SessionState): EditSession {
  const s: EditSession = Object.freeze({ kind: 'edit-session' as const });
  STATE.set(s, Object.freeze({ project: st.project, undo: Object.freeze([...st.undo]), redo: Object.freeze([...st.redo]), clock: st.clock }));
  return s;
}

function stateOf(s: EditSession): SessionState {
  const st = STATE.get(s);
  if (!st) throw new Error('editSession: 核が作ったセッションではない');
  return st;
}

export interface SessionResult extends ProjectResult {
  readonly session: EditSession;     // 失敗したときは渡したセッションそのもの（何も変わらない）
}

export interface HistoryInfo {
  readonly revision: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly undoDepth: number;
  readonly redoDepth: number;
}

export interface HistoryHooks {
  /** 試験専用：取り消し・やり直しで確定関数へ渡す操作列を差し替える（途中の不正の注入）。 */
  readonly mutateHistoryOps?: (ops: Record<string, unknown>[]) => unknown[];
}

/**
 * 核が作ったスナップショットから、履歴が空のセッションを作る。
 * opts.clock：確定の日時の時計（本番の編集経路は必ず渡す）。渡さなければ modifiedAt は更新しない（試験・移行用）。
 */
export function createEditSession(p: Project, opts: { clock?: Clock } = {}): EditSession {
  if (!_sourceStore.has(p)) throw new Error('createEditSession: 核が作ったスナップショットではない');
  return newSession({ project: p, undo: [], redo: [], clock: opts.clock ?? null });
}

export function sessionProject(s: EditSession): Project {
  return stateOf(s).project;
}

export function sessionHistory(s: EditSession): HistoryInfo {
  const st = stateOf(s);
  return { revision: st.project.revision, canUndo: st.undo.length > 0, canRedo: st.redo.length > 0, undoDepth: st.undo.length, redoDepth: st.redo.length };
}

const nowOf = (st: SessionState): string | undefined => (st.clock ? st.clock() : undefined);

/** 操作の束を適用する（applyOperations と同じ確定関数）。成功したときだけ1単位を履歴に積み、やり直しの分岐を破棄する。 */
export function sessionApply(s: EditSession, ops: readonly unknown[], baseRevision: number): SessionResult {
  const st = stateOf(s);
  const r = commitOperations(st.project, ops, baseRevision, 'public', nowOf(st));
  const base = { ok: r.ok, baseRevision: r.baseRevision, resultRevision: r.resultRevision, results: r.results, project: r.project };
  if (!r.committed) return { ...base, session: s };
  const label = r.results.map((x) => x.opId);
  return { ...base, session: newSession({ project: r.project, undo: [...st.undo, { label, effects: r.effects }], redo: [], clock: st.clock }) };
}

/** 直前の1単位を取り消す：記録した変更を逆順に、逆操作として1回の確定で適用する。 */
export function sessionUndo(s: EditSession, baseRevision: number, hooks: HistoryHooks = {}): SessionResult {
  const st = stateOf(s);
  const entry = st.undo[st.undo.length - 1];
  if (!entry) return emptyHistory(s, st, baseRevision, 'undo');
  const n = entry.effects.length;
  const ops = [...entry.effects].reverse().map((e, i) => inverseOp(e, `undo:${entry.label[n - 1 - i] ?? n - 1 - i}`));
  const r = commitOperations(st.project, hooks.mutateHistoryOps ? hooks.mutateHistoryOps(ops) : ops, baseRevision, 'history', nowOf(st));
  const base = { ok: r.ok, baseRevision: r.baseRevision, resultRevision: r.resultRevision, results: r.results, project: r.project };
  if (!r.committed) return { ...base, ok: false, session: s };
  return { ...base, session: newSession({ project: r.project, undo: st.undo.slice(0, -1), redo: [...st.redo, entry], clock: st.clock }) };
}

/** 直前に取り消した1単位をやり直す：記録した変更を元の順に、同じ論理ノート（同じ ID）のまま1回の確定で適用する。 */
export function sessionRedo(s: EditSession, baseRevision: number, hooks: HistoryHooks = {}): SessionResult {
  const st = stateOf(s);
  const entry = st.redo[st.redo.length - 1];
  if (!entry) return emptyHistory(s, st, baseRevision, 'redo');
  const ops = entry.effects.map((e, i) => forwardOp(e, `redo:${entry.label[i] ?? i}`));
  const r = commitOperations(st.project, hooks.mutateHistoryOps ? hooks.mutateHistoryOps(ops) : ops, baseRevision, 'history', nowOf(st));
  const base = { ok: r.ok, baseRevision: r.baseRevision, resultRevision: r.resultRevision, results: r.results, project: r.project };
  if (!r.committed) return { ...base, ok: false, session: s };
  return { ...base, session: newSession({ project: r.project, undo: [...st.undo, entry], redo: st.redo.slice(0, -1), clock: st.clock }) };
}

/**
 * 管理トラックを作る（createManagedTrack と同じ検査・採番）（J-a・K-6）：作成を1つの履歴単位として積む
 * （作成前の履歴を消さない。やり直しの分岐は他の確定と同じく破棄する）。取り消しはノートの無いそのトラックを外し、やり直しは同じ ID で戻す。
 */
export function sessionCreateTrack(s: EditSession, opts: TrackOptions, baseRevision: number, opId = 'track'): SessionResult & { readonly createdTrackId?: string } {
  const st = stateOf(s);
  const r = createManagedTrack(st.project, opts, baseRevision, opId, nowOf(st));
  if (!r.ok) return { ...r, session: s };
  const index = r.project.managed.findIndex((t) => t.trackId === r.createdTrackId);
  const track = r.project.managed[index];
  const entry: HistoryEntry = { label: [opId], effects: [{ kind: 'createTrack', index, track }] };
  return { ...r, session: newSession({ project: r.project, undo: [...st.undo, entry], redo: [], clock: st.clock }) };
}

/** 支援設定の変更（Q-2：取り消し・やり直しの対象外）。成功しても履歴（取り消し・やり直しとも）は変えない。改訂・modifiedAt は進む。 */
export function sessionSetAssist(s: EditSession, assist: unknown, baseRevision: number, opId = 'assist'): SessionResult {
  const st = stateOf(s);
  const r = commitAssist(st.project, assist, baseRevision, opId, nowOf(st));
  if (!r.ok) return { ...r, session: s };
  return { ...r, session: newSession({ project: r.project, undo: st.undo, redo: st.redo, clock: st.clock }) };
}

/** 保存の確認後に永続化済み改訂を記録する（markPersisted と同じ）。履歴は保つ。 */
export function sessionMarkPersisted(s: EditSession, revision: number): EditSession {
  const st = stateOf(s);
  return newSession({ project: markPersisted(st.project, revision), undo: st.undo, redo: st.redo, clock: st.clock });
}

function emptyHistory(s: EditSession, st: SessionState, baseRevision: number, which: 'undo' | 'redo'): SessionResult {
  const p = st.project;
  const issue: Issue = baseRevision !== p.revision
    ? { code: 'E-BASE-REVISION', class: 'request', severity: 'error', target: null, message: '基準の改訂番号が現在の作業改訂と一致しない', expected: p.revision, actual: baseRevision }
    : { code: 'E-HISTORY-EMPTY', class: 'request', severity: 'error', target: { history: which },
        message: which === 'undo' ? '取り消せる操作が無い' : 'やり直せる操作が無い', expected: null, actual: 0 };
  return { ok: false, baseRevision, resultRevision: p.revision, results: [{ opId: which, status: 'rejected', issues: [issue] }], project: p, session: s };
}

const vals = (n: { tick: number; dur: number; pitch: number; vel: number }) => ({ tick: n.tick, dur: n.dur, pitch: n.pitch, vel: n.vel });

/** 原本メタの値の効果を、公開語彙の setTempo・setTimeSig・setKeySig に戻す（参照は同じ。expect で直前の値を確かめる）。 */
function metaOp(e: Extract<CommitEffect, { kind: 'meta' }>, to: readonly number[], from: readonly number[], opId: string): Record<string, unknown> {
  return e.metaType === META_TEMPO
    ? { opId, op: 'setTempo', target: e.ref, ...tempoOf(to), expect: tempoOf(from) }
    : e.metaType === META_TIMESIG ? { opId, op: 'setTimeSig', target: e.ref, ...timeSigOf(to), expect: timeSigOf(from) }
      : { opId, op: 'setKeySig', target: e.ref, ...keySigOf(to), expect: keySigOf(from) };
}

const trackVals = (t: { name: string; channel: number; program: number | null }) => ({ name: t.name, channel: t.channel, program: t.program });

function inverseOp(e: CommitEffect, opId: string): Record<string, unknown> {
  switch (e.kind) {
    case 'meta': return metaOp(e, e.before, e.after, opId);
    case 'metaState': return { opId, op: 'setMetaState', target: e.ref, state: e.before, expect: e.after };
    case 'createTrack': return { opId, op: 'dropTrack', trackId: e.track.trackId, expect: trackVals(e.track) };
    case 'dropTrack': return { opId, op: 'restoreTrack', index: e.index, track: e.track };
    case 'add': return { opId, op: 'delete', trackId: e.trackId, target: e.after.id, expect: vals(e.after) };
    case 'delete': return { opId, op: 'restore', trackId: e.trackId, note: e.before };
    case 'modify': return { opId, op: 'modify', trackId: e.trackId, target: e.before.id,
      set: { tick: e.before.tick, dur: e.before.dur, pitch: e.before.pitch, vel: e.before.vel }, expect: vals(e.after) };
  }
}

function forwardOp(e: CommitEffect, opId: string): Record<string, unknown> {
  switch (e.kind) {
    case 'meta': return metaOp(e, e.after, e.before, opId);
    case 'metaState': return { opId, op: 'setMetaState', target: e.ref, state: e.after, expect: e.before };
    case 'createTrack': return { opId, op: 'restoreTrack', index: e.index, track: e.track };
    case 'dropTrack': return { opId, op: 'dropTrack', trackId: e.track.trackId, expect: trackVals(e.track) };
    case 'add': return { opId, op: 'restore', trackId: e.trackId, note: e.after };
    case 'delete': return { opId, op: 'delete', trackId: e.trackId, target: e.before.id, expect: vals(e.before) };
    case 'modify': return { opId, op: 'modify', trackId: e.trackId, target: e.after.id,
      set: { tick: e.after.tick, dur: e.after.dur, pitch: e.after.pitch, vel: e.after.vel }, expect: vals(e.before) };
  }
}
