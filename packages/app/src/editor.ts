// アプリ層のコマンド：指操作・ボタンを核の操作の束に変換し、編集セッションの公開 API だけに渡す（設計 §3.2、指示書 §4.2）。
// 編集状態の正本は核の EditSession だけ。アプリはそれを差し替えて持つだけで、別のノート一覧を正本として持たない。
// applyOperations を直接呼ばない（履歴に残らない）。試験専用の hook（HistoryHooks・ExportHooks）を使わない。
import {
  createEditSession, sessionApply, sessionUndo, sessionRedo, sessionCreateTrack, sessionSetAssist, sessionProject, sessionHistory, sessionMarkPersisted,
  sourceChannels, editedSource,
} from '../../core/src/index.ts';
import type { EditSession, Project, Issue, OpResult, ManagedNote, ManagedTrack, HistoryInfo, SmfRead, AssistSettings, Clock } from '../../core/src/index.ts';
import { diffManaged } from './model.ts';
import type { ChangeKind } from './model.ts';
import type { OpLog } from './oplog.ts';
import { Timeline } from './timeline.ts';
import { stepPitch, clampPitch } from './scale.ts';
import type { ScaleMode, ScaleSetting } from './scale.ts';

/** 新しく置くノートのベロシティ（既定値）。選択ノートのベロシティは setVelocity で変えられる。 */
export const NEW_NOTE_VEL = 100;
/** ベロシティの値域（核のノートの規則と同じ 1〜127 の整数。画面で独自の値域・丸めを設けない）。 */
export const VEL_MIN = 1;
export const VEL_MAX = 127;

export interface CommitInfo {
  readonly ok: boolean;
  readonly cmd: string;
  readonly before: Project;
  readonly after: Project;
  readonly changes: Map<string, Set<ChangeKind>>;
  readonly issues: readonly Issue[];
  readonly results: readonly OpResult[];
  /** テンポ・拍子の値が変わった（時間軸を作り直した）。再生は現在位置から予約し直す。 */
  readonly timelineChanged: boolean;
}

/**
 * テンポ・拍子・調号の変更1件。ref は原本イベントの参照 m<トラック>.<順序> か追加イベントの a<k>。expect は画面が表示していた値。
 * 調号の値、テンポ・拍子の追加・削除・移動を加えた。
 */
export type MetaChange =
  | { readonly ref: string; readonly kind: 'tempo'; readonly usPerQuarter: number; readonly expect: number }
  | { readonly ref: string; readonly kind: 'timesig'; readonly numerator: number; readonly denominator: number;
      readonly expect: { readonly numerator: number; readonly denominator: number } }
  | { readonly ref: string; readonly kind: 'keysig'; readonly sharpsFlats: number; readonly expect: number }
  | { readonly ref: string; readonly kind: 'move'; readonly tick: number; readonly expect: number }
  | { readonly ref: string; readonly kind: 'delete'; readonly expect: number }
  | { readonly ref: null; readonly kind: 'addTempo'; readonly tick: number; readonly usPerQuarter: number }
  | { readonly ref: null; readonly kind: 'addTimeSig'; readonly tick: number; readonly numerator: number; readonly denominator: number };

export type Listener = (c: CommitInfo) => void;

export interface Pending { readonly pitch: number }

/** 拒否理由の表示文（code → 利用者向けの文）。code 自体も併記する。 */
export const ISSUE_TEXT: Record<string, string> = {
  'E-OVERLAP': '同じ音高のノートと重なるため置けません',
  'E-BASE-REVISION': '画面の状態が古いため適用しませんでした（再表示してください）',
  'E-HISTORY-EMPTY': 'これ以上取り消し／やり直しできる操作がありません',
  'E-EXPECT-MISMATCH': '対象のノートが想定と違う値になっているため適用しませんでした',
  'E-COMMIT-CHECK': '確定前の自己検証に失敗したため確定しませんでした',
  'E-TARGET-NOT-FOUND': '対象のノートまたはトラックがありません',
  'E-PROTECTED': '伴奏（原本トラック）は編集できません',
  'E-TICK': '位置が範囲外です（0 より前には置けません）',
  'E-DUR': '長さは 1 tick 以上です',
  'E-PITCH': '音高が範囲外です（0〜127）',
  'E-VEL': 'ベロシティが範囲外です',
  'E-TICK-RANGE': 'MIDI で表せる長さを超えます',
  'E-NOT-IMPLEMENTED': 'この操作は未実装です',
  'E-CHANNEL-CONFIRM': '伴奏と同じチャンネルを使うには、共用の確認が必要です',
  'E-INPUT-PRESERVE-ONLY': 'この MIDI は保全のみ可能な入力なので、トラックを追加できません',
  'E-NAME': 'トラック名に使えない文字があります',
  'E-CHANNEL': 'チャンネルは 1〜16 です',
  'E-PROGRAM': 'プログラム番号は 0〜127 です',
  'E-TEMPO': 'テンポの値が範囲外です（四分音符あたり 1〜16,777,215 µs の整数）',
  'E-TIMESIG': '拍子の値が範囲外です（分子 1〜255、分母 1・2・4・8・16・32・64）',
  'E-META-AMBIGUOUS': '同じ位置に同じ種類のイベントが複数あるため、このイベントは編集できません',
  'E-KEYSIG': '調号の値が範囲外です（♭7〜♯7）',
  'E-META-NO-CHANGE': '値・位置が現在と同じです（変更がありません）',
  'E-META-POSITION': 'その位置には置けません（トラックの終端より後ろ、または原本の符号化を保てない位置です）',
  'E-META-DUPLICATE': '同じ位置に同じ種類のイベントがあるため置けません',
  'E-ASSIST': '支援設定の値が不正です',
  'E-ASSIST-NO-CHANGE': '支援設定が現在と同じです',
  'E-NOW': '時刻を取得できないため確定しませんでした',
};

export function issueText(i: Issue): string {
  return `${ISSUE_TEXT[i.code] ?? i.message}［${i.code}］`;
}

export class Editor {
  private session: EditSession;
  private listeners: Listener[] = [];
  trackId: string | null;
  cursor = 0;
  pending: Pending | null = null;
  selected: string | null = null;
  readOnly = false;
  lastReject: string | null = null;
  /** 時間軸は「テンポ・拍子の編集を反映した読み取り結果」から作る。結果が同じ（編集が変わらない）間は作り直さない。 */
  private tlFor: SmfRead | null = null;
  private tl: Timeline | null = null;
  get timeline(): Timeline {
    const read = editedSource(this.project);
    if (read !== this.tlFor || !this.tl) { this.tlFor = read; this.tl = new Timeline(read); }
    return this.tl;
  }

  private readonly log: OpLog;
  /**
   * clock：確定の日時（modifiedAt）の時計。核は時計を読まないので、本番は端末の時刻（ISO 8601）を渡す。試験は制御できる時計を渡せる。
   * modifiedAt の正本は核（セッションの確定）。アプリ・保存層では書き換えない（J-d）。
   */
  constructor(project: Project, log: OpLog, clock: Clock = () => new Date().toISOString()) {
    this.log = log;
    this.session = createEditSession(project, { clock });
    this.trackId = project.managed[0]?.trackId ?? null;
  }

  get project(): Project { return sessionProject(this.session); }
  get history(): HistoryInfo { return sessionHistory(this.session); }
  get track(): ManagedTrack | null { return this.project.managed.find((t) => t.trackId === this.trackId) ?? null; }
  get notes(): readonly ManagedNote[] { return this.track?.notes ?? []; }
  get ppq(): number { return this.timeline.ppq; }
  note(id: string | null): ManagedNote | null { return id ? this.notes.find((n) => n.id === id) ?? null : null; }

  onCommit(l: Listener): void { this.listeners.push(l); }

  /** 保存の完了（両ファイルの書き込みと読み戻し）を確認した改訂を記録する。作業改訂が先に進んでいれば記録しない（アプリ側で別途保持）。 */
  markPersisted(revision: number): boolean {
    if (this.project.revision !== revision) return false;
    this.session = sessionMarkPersisted(this.session, revision);
    return true;
  }

  // ------------------------------------------------------------ トラック

  /** チャンネルの共用相手（原本トラック・既存の管理トラック）。 */
  channelUsers(channel: number): { source: number[]; managed: string[] } {
    const src = sourceChannels(this.project).get(channel) ?? [];
    return { source: src, managed: this.project.managed.filter((t) => t.channel === channel).map((t) => t.trackId) };
  }

  /**
   * 管理トラックの作成（J-a・K-6）：作成も1つの取り消し単位（核の編集セッションの履歴に積む。作成前の履歴は消えない）。
   * 取り消しでトラックが無くなったら編集対象・選択・未確定・置いた音の記録を外し、やり直しで戻ったら編集対象にする（syncTrack）。
   */
  createTrack(opts: { channel: number; program: number | null; acceptChannelShare: boolean }): CommitInfo {
    const t0 = performance.now();
    const before = this.project;
    if (this.readOnly) return this.refuse('createTrack', before, '読み取り専用で開いているため編集できません');
    const r = sessionCreateTrack(this.session, { name: 'Melody', channel: opts.channel, program: opts.program, acceptChannelShare: opts.acceptChannelShare },
      before.revision, 'track');
    if (r.ok) { this.session = r.session; this.trackId = r.createdTrackId ?? this.trackId; }
    return this.finish('createTrack', before, r.ok, r.results, t0, { channel: opts.channel, program: opts.program });
  }

  /** 編集対象を核の現在の状態に合わせる（取り消しでトラックが無くなった・やり直しで戻った）。無効な参照を持たない。 */
  private syncTrack(): void {
    const ids = this.project.managed.map((t) => t.trackId);
    if (this.trackId !== null && !ids.includes(this.trackId)) {
      this.trackId = ids[0] ?? null;
      this.selected = null; this.pending = null; this.placed = [];
    } else if (this.trackId === null && ids.length) this.trackId = ids[0];
    if (this.selected && !this.note(this.selected)) this.selected = null;
  }

  // ------------------------------------------------------------ 支援設定（J-e・Q-1〜Q-3）

  /** プロジェクトの支援設定（project.json の assist）。旧データは null（画面が既定値・旧 UI 設定からの移行値を使う）。 */
  get assist(): AssistSettings | null { return this.project.assist; }

  /** 支援設定の変更を核で確定する（取り消し・やり直しの対象外＝履歴は変わらない。改訂・modifiedAt は進み、保存される）。 */
  setAssist(a: AssistSettings, what: string): CommitInfo {
    const t0 = performance.now();
    const before = this.project;
    if (this.readOnly) return this.refuse('assist', before, '読み取り専用で開いているため設定を保存できません');
    const r = sessionSetAssist(this.session, a, before.revision, `assist:${what}`);
    if (r.ok) this.session = r.session;
    return this.finish('assist', before, r.ok, r.results, t0, { what, assist: a });
  }

  // ------------------------------------------------------------ 共通の確定

  private apply(cmd: string, ops: Record<string, unknown>[], extra: Record<string, unknown> = {}): CommitInfo {
    const t0 = performance.now();
    const before = this.project;
    if (this.readOnly) return this.refuse(cmd, before, '読み取り専用で開いているため編集できません');
    const r = sessionApply(this.session, ops, before.revision);
    if (r.ok) this.session = r.session;
    return this.finish(cmd, before, r.ok, r.results, t0, extra);
  }

  undo(): CommitInfo {
    const t0 = performance.now();
    const before = this.project;
    if (this.readOnly) return this.refuse('undo', before, '読み取り専用で開いているため編集できません');
    const r = sessionUndo(this.session, before.revision);
    if (r.ok) { this.session = r.session; this.log.counters.undo++; this.syncTrack(); }
    const c = this.finish('undo', before, r.ok, r.results, t0);
    if (c.ok && this.selected && !this.note(this.selected)) this.selected = null;
    return c;
  }

  redo(): CommitInfo {
    const t0 = performance.now();
    const before = this.project;
    if (this.readOnly) return this.refuse('redo', before, '読み取り専用で開いているため編集できません');
    const r = sessionRedo(this.session, before.revision);
    if (r.ok) { this.session = r.session; this.log.counters.redo++; this.syncTrack(); }
    const c = this.finish('redo', before, r.ok, r.results, t0);
    if (c.ok && this.selected && !this.note(this.selected)) this.selected = null;
    return c;
  }

  private refuse(cmd: string, before: Project, msg: string): CommitInfo {
    this.lastReject = msg;
    this.log.counters.commands++; this.log.counters.rejected++;
    this.log.add('cmd', cmd, { ok: false, reason: 'read-only', rev: before.revision });
    return { ok: false, cmd, before, after: before, changes: new Map(), issues: [], results: [], timelineChanged: false };
  }

  private finish(cmd: string, before: Project, ok: boolean, results: readonly OpResult[], t0: number, extra: Record<string, unknown> = {}): CommitInfo {
    const after = this.project;
    const issues = results.flatMap((x) => x.issues ?? []).filter((i) => i.severity !== 'info');
    const changes = ok ? diffManaged(before, after) : new Map<string, Set<ChangeKind>>();
    const timelineChanged = ok && before.sourceMetaEdits !== after.sourceMetaEdits;
    this.log.counters.commands++;
    if (ok) this.log.counters.applied++; else this.log.counters.rejected++;
    const errors = issues.filter((i) => i.severity === 'error');
    this.lastReject = ok ? null : (errors.length ? errors.map(issueText).join('／') : '適用されませんでした');
    this.log.add('cmd', cmd, {
      ok, baseRev: before.revision, resultRev: after.revision,
      ids: [...changes.keys()], kinds: Object.fromEntries([...changes].map(([k, v]) => [k, [...v]])),
      codes: issues.map((i) => i.code), ms: Math.round((performance.now() - t0) * 100) / 100, ...extra,
    });
    const info: CommitInfo = { ok, cmd, before, after, changes, issues, results, timelineChanged };
    for (const l of this.listeners) l(info);
    return info;
  }

  // ------------------------------------------------------------ テンポ・拍子（原本チャンク方式）

  /**
   * テンポ・拍子・調号の変更（値・追加・削除・移動）：画面で確定した変更（1件以上）を1つの束として1回だけ適用する＝1つの取り消し単位。
   * 束は全か無か（1件でも拒否なら何も変えない）。確定前の入力はここに来ない（画面の中だけにある）。
   */
  setMeta(changes: readonly MetaChange[]): CommitInfo {
    const ops = changes.map((c, i): Record<string, unknown> => {
      const id = (k: string) => `${k}:${c.ref ?? 'new'}${changes.length > 1 ? `#${i}` : ''}`;
      switch (c.kind) {
        case 'tempo': return { opId: id('tempo'), op: 'setTempo', target: c.ref, usPerQuarter: c.usPerQuarter, expect: { usPerQuarter: c.expect } };
        case 'timesig': return { opId: id('timesig'), op: 'setTimeSig', target: c.ref, numerator: c.numerator, denominator: c.denominator,
          expect: { numerator: c.expect.numerator, denominator: c.expect.denominator } };
        case 'keysig': return { opId: id('keysig'), op: 'setKeySig', target: c.ref, sharpsFlats: c.sharpsFlats, expect: { sharpsFlats: c.expect } };
        case 'move': return { opId: id('move'), op: 'moveMeta', target: c.ref, tick: c.tick, expect: { tick: c.expect } };
        case 'delete': return { opId: id('delete'), op: 'deleteMeta', target: c.ref, expect: { tick: c.expect } };
        case 'addTempo': return { opId: id('addTempo'), op: 'addTempo', tick: c.tick, usPerQuarter: c.usPerQuarter };
        case 'addTimeSig': return { opId: id('addTimeSig'), op: 'addTimeSig', tick: c.tick, numerator: c.numerator, denominator: c.denominator };
      }
    });
    if (!ops.length) { this.lastReject = '変更がありません'; return { ok: false, cmd: 'meta', before: this.project, after: this.project, changes: new Map(), issues: [], results: [], timelineChanged: false }; }
    return this.apply('meta', ops, { meta: changes.map((c) => ({ ...c })) });
  }

  // ------------------------------------------------------------ ステップ入力（設計 §6.3、S0-P の操作：work/S0-P/prototype/index.html L1547-1580）

  setPending(pitch: number | null): void { this.pending = pitch === null ? null : { pitch: clampPitch(pitch) }; }

  /** 入力で置いた音の記録（置いた順）。⌫・＋伸ばすの対象（S0-P の placed）。プロジェクトを開いている間のメモリだけ。 */
  placed: string[] = [];

  /** 確定方式の［置く］：未確定ノートを押した時点のカーソル位置・長さで確定し、カーソルを長さ分進める。置いた音は選択しない（S0-P L1561-1567）。 */
  place(len: number): CommitInfo | null {
    if (!this.trackId) return null;
    if (!this.pending) { this.lastReject = '未確定の音がありません（音高を選んでください）'; return null; }
    const pitch = this.pending.pitch;
    const c = this.addAt('place', this.cursor, pitch, len);
    if (c.ok) this.pending = null;
    return c;
  }

  /** 1音をその場で確定する（即置き＝カーソル位置、ロール直接タップ＝タップ位置、確定方式の［置く］）。成功したらカーソル＝その音の終わり、置いた音の記録に積む。 */
  addAt(cmd: string, tick: number, pitch: number, len: number): CommitInfo {
    const c = this.apply(cmd, [{ opId: cmd, op: 'add', trackId: this.trackId,
      note: { tick, dur: len, pitch: clampPitch(pitch), vel: NEW_NOTE_VEL } }], { tick, dur: len, pitch });
    if (c.ok) {
      const added = [...c.changes.keys()][0];
      if (added) this.placed.push(added);
      this.cursor = tick + len;
    }
    return c;
  }

  /** 休符：カーソルだけ進める（モデルは変えない）。 */
  rest(len: number): void { this.cursor += len; this.log.add('cmd', 'rest', { ok: true, cursor: this.cursor }); }

  /** 置いた音の記録の最後で、今も存在する音（取り消し等で消えた音は記録から外す）。S0-P L1571・L1576。 */
  private lastPlaced(): ManagedNote | null {
    while (this.placed.length && !this.note(this.placed[this.placed.length - 1])) this.placed.pop();
    return this.note(this.placed[this.placed.length - 1] ?? null);
  }

  /** ⌫：置いた音の記録の最後を消し、カーソルをその音の始まりへ戻し、未確定を捨てる。記録が尽きたら何もしない（S0-P L1570-1574）。 */
  back(): CommitInfo | null {
    const n = this.lastPlaced();
    if (!n) { this.lastReject = '戻せる音がありません'; this.log.add('cmd', 'back', { ok: false, reason: 'no-placed' }); return null; }
    const c = this.apply('back', [{ opId: 'back', op: 'delete', trackId: this.trackId, target: n.id, expect: { tick: n.tick, dur: n.dur, pitch: n.pitch } }]);
    if (c.ok) {
      this.placed.pop();
      this.cursor = n.tick;
      this.pending = null;
      if (this.selected === n.id) this.selected = null;
    }
    return c;
  }

  /** ＋伸ばす：置いた音の記録の最後を選択中の長さだけ延長し、カーソル＝新しい終わり（S0-P L1575-1580）。 */
  extend(len: number): CommitInfo | null {
    const n = this.lastPlaced();
    if (!n) { this.lastReject = '伸ばせる音がありません'; this.log.add('cmd', 'extend', { ok: false, reason: 'no-placed' }); return null; }
    const c = this.modify('extend', n, { dur: n.dur + len });
    if (c.ok) this.cursor = n.tick + n.dur + len;
    return c;
  }

  moveCursor(delta: number): void { this.cursor = Math.max(0, this.cursor + delta); }
  setCursor(tick: number): void { this.cursor = Math.max(0, Math.round(tick)); }

  // ------------------------------------------------------------ 修正（設計 §6.3・§6.4）

  private modify(cmd: string, n: ManagedNote, set: { tick?: number; dur?: number; pitch?: number }): CommitInfo {
    return this.apply(cmd, [{ opId: cmd, op: 'modify', trackId: this.trackId, target: n.id, set,
      expect: { tick: n.tick, dur: n.dur, pitch: n.pitch } }], { target: n.id, set });
  }

  select(id: string | null): void { this.selected = id; }

  /** 選択ノートのベロシティを変える。音高・位置・長さ・ID は変えない。1回の確定＝1つの取り消し単位。 */
  setVelocity(vel: number): CommitInfo | null {
    const n = this.note(this.selected);
    if (!n) { this.lastReject = 'ノートが選択されていません'; return null; }
    if (n.vel === vel) return null;
    return this.apply('velocity', [{ opId: 'velocity', op: 'modify', trackId: this.trackId, target: n.id, set: { vel },
      expect: { tick: n.tick, dur: n.dur, pitch: n.pitch, vel: n.vel } }], { target: n.id, vel });
  }

  selectAdjacent(dir: 1 | -1): void {
    const list = this.notes;
    if (!list.length) return;
    const cur = this.note(this.selected);
    if (!cur) { this.selected = (dir > 0 ? list[0] : list[list.length - 1]).id; return; }
    const i = list.findIndex((n) => n.id === cur.id);
    const j = Math.max(0, Math.min(list.length - 1, i + dir));
    this.selected = list[j].id;
  }

  deleteSelected(): CommitInfo | null {
    const n = this.note(this.selected);
    if (!n) { this.lastReject = 'ノートが選択されていません'; return null; }
    const c = this.apply('delete', [{ opId: 'delete', op: 'delete', trackId: this.trackId, target: n.id, expect: { tick: n.tick, dur: n.dur, pitch: n.pitch } }]);
    if (c.ok) this.selected = null;
    return c;
  }

  nudgePitch(dir: 1 | -1, mode: ScaleMode, scale: ScaleSetting, chromatic: boolean): CommitInfo | null {
    const n = this.note(this.selected);
    if (!n) return null;
    const p = stepPitch(n.pitch, dir, mode, scale, chromatic);
    if (p === n.pitch) return null;
    return this.modify('pitch', n, { pitch: p });
  }

  nudgeTick(delta: number): CommitInfo | null {
    const n = this.note(this.selected);
    if (!n) return null;
    return this.modify('tick', n, { tick: n.tick + delta });
  }

  nudgeDur(delta: number): CommitInfo | null {
    const n = this.note(this.selected);
    if (!n) return null;
    return this.modify('dur', n, { dur: n.dur + delta });
  }

  /** ドラッグの確定（指を離したときに1回だけ）。 */
  dragTo(id: string, tick: number, pitch: number): CommitInfo | null {
    const n = this.note(id);
    if (!n || (n.tick === tick && n.pitch === pitch)) return null;
    const set: { tick?: number; pitch?: number } = {};
    if (n.tick !== tick) set.tick = tick;
    if (n.pitch !== pitch) set.pitch = pitch;
    return this.modify('drag-move', n, set);
  }

  resizeTo(id: string, dur: number): CommitInfo | null {
    const n = this.note(id);
    if (!n || n.dur === dur) return null;
    return this.modify('drag-resize', n, { dur });
  }

  // ------------------------------------------------------------ 全削除（制作者決定 2026-12-04 D-1a〜D-1f）

  /** 全削除の対象：編集対象トラック（this.trackId）の確定済みノート全件。表示範囲・選択・入力方式で絞らない。未確定（pending）はモデル外なので含まない。 */
  deleteAllPlan(): DeleteAllPlan | null {
    const t = this.track;
    if (!t) return null;
    return { trackId: t.trackId, trackName: t.name, ids: t.notes.map((n) => n.id), revision: this.project.revision };
  }

  /**
   * 全削除の確定：確認した計画（deleteAllPlan）と現状（トラック・改訂・ノート ID の全件）が一致するときだけ、
   * 全ノートの delete を1束として sessionApply に渡す＝1つの確定・1つの取り消し単位（束は全か無か）。
   * 0件・不一致・拒否では何も変えない（null または ok=false）。成功したら選択を解除し、カーソルを編集範囲の先頭へ、
   * 置いた音の記録（全件が消えたノートへの参照）を空にする。再生の停止は呼び出し側（画面）が既存の停止経路で行う。
   */
  deleteAll(plan: DeleteAllPlan, rangeStart: number): CommitInfo | null {
    if (!plan.ids.length) {
      this.lastReject = `トラック「${plan.trackName}」にノートがないため、削除するものはありません`;
      this.log.add('cmd', 'deleteAll', { ok: false, reason: 'empty', trackId: plan.trackId });
      return null;
    }
    const now = this.deleteAllPlan();
    const same = !!now && now.trackId === plan.trackId && now.revision === plan.revision
      && now.ids.length === plan.ids.length && now.ids.every((id, i) => id === plan.ids[i]);
    if (!same) {
      this.lastReject = '確認した後に内容が変わったため、削除しませんでした（もう一度操作してください）';
      this.log.add('cmd', 'deleteAll', { ok: false, reason: 'plan-mismatch', trackId: plan.trackId, rev: plan.revision, nowRev: now?.revision ?? null });
      return null;
    }
    const ops = this.notes.map((n, i) => ({ opId: `deleteAll#${i}`, op: 'delete', trackId: plan.trackId, target: n.id,
      expect: { tick: n.tick, dur: n.dur, pitch: n.pitch, vel: n.vel } }));
    const c = this.apply('deleteAll', ops, { trackId: plan.trackId, count: ops.length });
    if (c.ok) {
      this.selected = null;
      this.placed = [];
      this.setCursor(rangeStart);
    }
    return c;
  }
}

/** 全削除の確認に出す内容（確認の時点の値）。確定時に現状と照合する。 */
export interface DeleteAllPlan {
  readonly trackId: string;
  readonly trackName: string;
  readonly ids: readonly string[];
  readonly revision: number;
}

/** スナップ：値 0 はオフ。 */
export function snapTick(tick: number, grid: number): number {
  return grid > 0 ? Math.round(tick / grid) * grid : Math.round(tick);
}
export function snapDur(dur: number, grid: number): number {
  return Math.max(grid > 0 ? grid : 1, grid > 0 ? Math.round(dur / grid) * grid : Math.round(dur));
}
