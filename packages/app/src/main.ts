// 本番アプリの起動と画面の配線。UI はモデルを直接変えず、Editor（編集セッションの公開 API）を通す。
import { importSource, loadBundle, serializeBundle, sha256Hex, CORE_VERSION, readSmf, FORMAT_VERSION } from '../../core/src/index.ts';
import type { Project, AssistSettings } from '../../core/src/index.ts';
import { Editor, issueText, snapTick, VEL_MIN, VEL_MAX } from './editor.ts';
import { pitchTap, rollEmptyTap, snapFloor, cursorStep, editStep, resizeDur, MODE_NAME, INPUT_MODES } from './input.ts';
import type { InputMode, TapResult } from './input.ts';
import type { CommitInfo } from './editor.ts';
import { OpLog } from './oplog.ts';
import { sourceNotes, managedNotes, channelPrograms, eventInventory, managedEnd } from './model.ts';
import type { PlayNote } from './model.ts';
import { PlaybackEngine, timbreFor } from './playback.ts';
import type { Snapshot, Timbre } from './playback.ts';
import { WebAudioPort } from './webaudio.ts';
import { ProjectStore } from './storage.ts';
import { Saver, planExport } from './saver.ts';
import { zipStore, unzipStore } from './zip.ts';
import { Roll } from './roll.ts';
import { pitchLabel, durLabel, pitchClassName } from './timeline.ts';
import { suggestFromKeySig, snapRowPitch, inScale, MODE_TEXT, KIND_TEXT } from './scale.ts';
import { metaRows, planMeta, initialInputs, keyOptionText, KEYSIG_VALUES, BPM_MIN, BPM_MAX } from './tempo.ts';
import type { MetaInput, MetaAdd } from './tempo.ts';
import { Timeline } from './timeline.ts';
import { defaultAssist, migrateLegacyAssist, lenTicks, scaleOf } from './assistui.ts';
import { TIMESIG_DENOMINATORS } from '../../core/src/index.ts';
import type { ScaleMode, ScaleSetting } from './scale.ts';

export const APP_VERSION = '0.2.0-s0-2';
declare const __BUILD_ID__: string;
const BUILD_ID = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
/** 保存領域の名前。試験は ?db=… の専用領域で行い、本番の領域に触れない。 */
const DB_NAME = params.get('db') ?? 'midi-tool-s0';
const randomTab = () => { const a = new Uint32Array(2); crypto.getRandomValues(a); return `tab-${a[0].toString(36)}${a[1].toString(36)}`; };
/** タブの識別子。同じタブの再読込では同じ値（sessionStorage）にして、自分の書き込み権を取り戻せるようにする。
 *  タブの複製で同じ値が写った場合は、起動時に BroadcastChannel で重複を見つけて作り直す。 */
let TAB_ID = sessionStorage.getItem('midiTool.tab') ?? randomTab();
sessionStorage.setItem('midiTool.tab', TAB_ID);
const tabChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('midi-tool-tabs') : null;
tabChannel?.addEventListener('message', (ev) => {
  const m = ev.data as { type: string; tab: string };
  if (m.type === 'hello' && m.tab === TAB_ID) tabChannel.postMessage({ type: 'dup', tab: TAB_ID });
});
async function ensureUniqueTab(): Promise<void> {
  if (!tabChannel) return;
  let dup = false;
  const h = (ev: MessageEvent) => { const m = ev.data as { type: string; tab: string }; if (m.type === 'dup' && m.tab === TAB_ID) dup = true; };
  tabChannel.addEventListener('message', h);
  tabChannel.postMessage({ type: 'hello', tab: TAB_ID });
  await new Promise((r) => setTimeout(r, 150));
  tabChannel.removeEventListener('message', h);
  if (dup) { TAB_ID = randomTab(); sessionStorage.setItem('midiTool.tab', TAB_ID); log.add('life', 'tab-id-regenerated', { tab: TAB_ID }); }
}
const LEASE_STALE_MS = 8000;

const log = new OpLog();
let store: ProjectStore;

/**
 * 画面だけの状態。支援設定（スケール支援・グリッド・ステップ長）はプロジェクトの核の値（project.json の assist）が正本で、
 * ここには持たない（eff(o) で読む。変更は changeAssist → Editor.setAssist → 核）。入力方式・オクターブ・［半音］は従来どおり端末の画面設定。
 */
interface Ui {
  tab: 'input' | 'fix';
  /** 入力方式（S0-P の3方式）。既定はロール直接タップ。旧版の保存設定 continuous:true は即置きとして読み替える。 */
  mode: InputMode;
  chromatic: boolean;
  octave: number;
}

interface Open {
  id: string;
  editor: Editor;
  saver: Saver;
  engine: PlaybackEngine;
  roll: Roll;
  ui: Ui;
  srcNotes: PlayNote[];
  readOnly: boolean;
  leaseTimer: ReturnType<typeof setInterval> | null;
  drag: { id: string; tick: number; pitch: number; dur: number } | null;
  /** assist が無い旧データの表示用の値（旧 UI 設定 ui:<id> からの移行値、無ければ既定値）。核に書くのは利用者が設定を変えたときだけ。 */
  legacyAssist: AssistSettings;
  /** 端末の画面設定 ui:<id> の読み込み値（旧版の項目を保ったまま入力方式等だけを書き戻す） */
  savedUi: Record<string, unknown>;
}

/** 実効の支援設定：核の値（project.json の assist）。旧データ（null）なら移行値。 */
function eff(o: Open): AssistSettings { return o.editor.assist ?? o.legacyAssist; }

let cur: Open | null = null;
let audio: WebAudioPort | null = null;
const getAudio = (): WebAudioPort => { if (!audio) audio = new WebAudioPort(); return audio; };

// --------------------------------------------------------------------------------------------- ホーム

async function boot(): Promise<void> {
  await ensureUniqueTab();
  log.add('life', 'boot', { version: APP_VERSION, build: BUILD_ID, core: CORE_VERSION, db: DB_NAME, tab: TAB_ID,
    secureContext: window.isSecureContext, serviceWorker: 'serviceWorker' in navigator, storageManager: 'storage' in navigator });
  $('envNote').textContent = `版 ${APP_VERSION}（ビルド ${BUILD_ID}、核 ${CORE_VERSION}、形式 ${FORMAT_VERSION}）。保存領域：${DB_NAME}。`
    + (window.isSecureContext ? ' オフライン起動（サービスワーカー）に対応しています。' : ' この配信（HTTP）では安全なコンテキストではないため、オフライン起動（サービスワーカー）と保存領域の永続化要求は使えません。')
    + ' 端末内の保存は消えることがあります（保存データは配信元の URL（オリジン）ごとに別です）。';
  registerServiceWorker();
  try { store = await ProjectStore.open(DB_NAME); }
  catch (e) { msg('homeMsg', `保存領域を開けません：${String(e)}`, 'err'); return; }
  // 永続化要求：使える場合だけ要求する（保証されたとは表示しない）
  const sm = (navigator as Navigator & { storage?: StorageManager }).storage;
  if (sm && typeof sm.persist === 'function') {
    sm.persist().then((r) => log.add('life', 'persist-request', { granted: r })).catch(() => log.add('life', 'persist-request', { error: true }));
  } else log.add('life', 'persist-request', { available: false });
  $('fileMidi').addEventListener('change', onPickMidi);
  $('fileBundle').addEventListener('change', onPickBundle);
  bindEditor();
  const last = await store.getKv<string>('lastOpen');
  await renderHome();
  if (last && !params.has('home')) {
    const rec = await store.get(last);
    if (rec) await openStored(last);
  }
}

// --------------------------------------------------------------------------------------------- オフライン（サービスワーカー、F03）

/** 利用者が［更新］を押したときだけ、新しい版の有効化の後に読み直す（旧版の画面に新版の資産を混ぜない）。 */
let swUpdateRequested = false;
function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || !window.isSecureContext || params.has('nosw')) {
    log.add('life', 'sw', { available: false, secureContext: window.isSecureContext });
    return;
  }
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    log.add('life', 'sw-controllerchange', { requested: swUpdateRequested });
    if (swUpdateRequested) location.reload();
  });
  navigator.serviceWorker.register('sw.js', { scope: './' }).then((reg) => {
    log.add('life', 'sw-registered', { scope: reg.scope, controlled: !!navigator.serviceWorker.controller });
    const check = () => { if (reg.waiting && navigator.serviceWorker.controller) showSwUpdate(reg.waiting); };
    check();
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => { log.add('life', 'sw-state', { state: w.state }); if (w.state === 'installed') check(); });
    });
  }).catch((e) => {
    log.add('life', 'sw-error', { message: String(e) });
    const n = document.getElementById('swUpdate');
    if (n) { n.hidden = false; n.textContent = `オフライン起動の準備に失敗しました（${String(e)}）。オンラインでは通常どおり使えます。`; }
  });
}

/** 新しい版の待機：保存が終わっていれば［更新］で有効化して読み直す。 */
function showSwUpdate(w: ServiceWorker): void {
  const n = $('swUpdate');
  n.hidden = false;
  n.textContent = '新しい版があります。';
  const b = document.createElement('button');
  b.className = 'btn small primary'; b.textContent = '更新'; b.id = 'btnSwUpdate';
  b.onclick = () => {
    if (cur && cur.saver.state !== 'saved' && !cur.readOnly) { n.firstChild && (n.firstChild.textContent = '保存が終わってから更新してください（保存中・未保存があります）。'); return; }
    swUpdateRequested = true;
    w.postMessage({ type: 'skip-waiting' });
    log.add('life', 'sw-update', {});
  };
  n.append(b);
}

async function renderHome(): Promise<void> {
  const ul = $('projList');
  ul.textContent = '';
  const list = await store.list();
  if (!list.length) { const li = document.createElement('li'); li.textContent = '（まだありません）'; ul.append(li); }
  for (const p of list) {
    const li = document.createElement('li');
    const t = document.createElement('span'); t.className = 't'; t.textContent = `${p.title}（改訂 ${p.revision}、${p.savedAt.replace('T', ' ').slice(0, 19)}）`;
    const b = document.createElement('button'); b.textContent = '開く'; b.className = 'btn small'; b.onclick = () => openStored(p.id);
    li.append(t, b); ul.append(li);
  }
}

function msg(id: string, text: string, cls: 'ok' | 'err' | '' = ''): void { const m = $(id); m.textContent = text; m.className = `msg ${cls}`; }

function newProjectId(): string {
  const a = new Uint32Array(2); crypto.getRandomValues(a);
  return `p-${Date.now().toString(36)}-${a[0].toString(36)}`;
}

async function readFile(f: File): Promise<Uint8Array> { return new Uint8Array(await f.arrayBuffer()); }

async function onPickMidi(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (!f) return;
  const bytes = await readFile(f);
  const sha = sha256Hex(bytes);
  const title = f.name.replace(/\.(mid|midi)$/i, '').slice(0, 80) || 'untitled';
  // 新規読込：支援設定の既定値を project.json に持たせる（分解能・調号から。読めない入力は既定値なし）
  const rd = readSmf(bytes);
  const assist = rd.header && rd.classification.inputClass !== 'reject' ? defaultAssist(rd.header.division, new Timeline(rd).keySigAt(0)) : undefined;
  const r = importSource(bytes, { projectId: newProjectId(), title, now: new Date().toISOString(), sourceName: f.name, ...(assist ? { assist } : {}) });
  const cls = r.classification;
  log.add('life', 'import-midi', { name: f.name, size: bytes.length, sha256: sha, inputClass: cls.inputClass, reasons: cls.reasons });
  const head = `${f.name}（${bytes.length} B、SHA-256 ${sha.slice(0, 16)}…）：`;
  if (!r.ok || !r.project) { msg('homeMsg', `${head}読み込みません（拒否）。理由：${cls.detail.join('、')}［${cls.reasons.join(',')}］`, 'err'); return; }
  msg('homeMsg', `${head}${cls.inputClass === 'accept' ? '受理可能' : `保全のみ可能（${cls.detail.join('、')}）`}`, 'ok');
  await openProject(r.project, null);
}

async function onPickBundle(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const f = input.files?.[0];
  input.value = '';
  if (!f) return;
  const z = unzipStore(await readFile(f));
  if (!z.ok) { msg('homeMsg', `束を読めません：${z.error}`, 'err'); return; }
  const r = loadBundle(z.files);
  log.add('life', 'import-bundle', { name: f.name, status: r.status, codes: r.issues.map((i) => i.code) });
  if (!r.ok || !r.project) { msg('homeMsg', `取り込みません（${r.status}）：${r.issues.map((i) => `${i.message}［${i.code}］`).join('／')}`, 'err'); return; }
  const p = r.project;
  const existing = await store.get(p.meta.id);
  const note = r.status === 'midi-wins' ? `注意：${r.issues.map((i) => i.message).join('／')}` : 'ハッシュ一致（ID を復元）';
  if (existing) {
    const ok = await confirmSheet(`端末内に同じプロジェクト「${existing.title}」（改訂 ${existing.revision}）があります。取り込んだ束（改訂 ${p.revision}）で置き換えますか。${note}`, '置き換える');
    if (!ok) return;
  }
  msg('homeMsg', `束を取り込みました（${r.status}、改訂 ${p.revision}）。${note}`, 'ok');
  // 置き換えのときは、保存領域上の改訂を基準として上書きする（競合の判定はこの基準で行う）
  await openProject(p, existing ? existing.revision : null);
}

async function openStored(id: string): Promise<void> {
  const rec = await store.get(id);
  if (!rec) return;
  const r = loadBundle(rec.files);
  log.add('life', 'restore', { id, revision: rec.revision, status: r.status, codes: r.issues.map((i) => i.code) });
  if (!r.ok || !r.project) { msg('homeMsg', `復元できません（${r.status}）：${r.issues.map((i) => i.code).join(',')}`, 'err'); return; }
  await openProject(r.project, rec.revision);
}

// --------------------------------------------------------------------------------------------- エディタを開く

/** stored：保存領域上の改訂（無ければ null）。保存はこの改訂を基準に競合を判定する（違えば上書きしない）。 */
async function openProject(p: Project, stored: number | null): Promise<void> {
  closeProject();
  const id = p.meta.id;
  const lease = await store.acquire(id, TAB_ID, LEASE_STALE_MS);
  const readOnly = !lease.ok;
  log.add('life', 'open', { id, revision: p.revision, stored, readOnly, holder: lease.holder });
  const editor = new Editor(p, log);
  editor.readOnly = readOnly;
  const saver = new Saver(store, log, stored, readOnly);
  const settings = { muteSource: false, muteManaged: false, loop: true };
  const engine = new PlaybackEngine(() => getAudio(), log, settings);
  const savedUi = (await store.getKv<Record<string, unknown>>(`ui:${id}`)) ?? {};
  // 支援設定：核の値（assist）が正本。旧データ（assist なし）は旧 UI 設定からの移行値（Q-1）を表示に使い、利用者が設定を変えたときに核へ書く
  const legacyAssist = migrateLegacyAssist(savedUi, defaultAssist(editor.ppq, editor.timeline.keySigAt(0)));
  // 入力方式：既定はロール直接タップ。このプロジェクトで選んだ方式が保存されていればそれを使う
  const ui: Ui = { tab: 'input', mode: 'direct', chromatic: false, octave: 5 };
  if (INPUT_MODES.includes(savedUi.mode as InputMode)) ui.mode = savedUi.mode as InputMode;
  else if (savedUi.continuous === true) ui.mode = 'immediate';
  if (typeof savedUi.chromatic === 'boolean') ui.chromatic = savedUi.chromatic;
  if (typeof savedUi.octave === 'number' && Number.isInteger(savedUi.octave) && savedUi.octave >= 0 && savedUi.octave <= 9) ui.octave = savedUi.octave;
  const srcNotes = sourceNotes(p);
  const roll = new Roll($<HTMLCanvasElement>('roll'), $<HTMLCanvasElement>('ruler'), rollModel(editor, editor.assist ?? legacyAssist, srcNotes, null), rollActions());
  cur = { id, editor, saver, engine, roll, ui, srcNotes, readOnly, leaseTimer: null, drag: null, legacyAssist, savedUi };
  log.add('life', 'assist', { source: editor.assist ? 'project' : Object.keys(savedUi).length ? 'legacy-ui' : 'default', assist: eff(cur) });
  saver.onChange = () => render();
  saver.onPersisted = (rev) => { editor.markPersisted(rev); render(); };
  saver.lastExportAt = (await store.getKv<number>(`lastExport:${id}`)) ?? null;
  editor.onCommit(onCommit);
  engine.setSnapshot(snapshot());
  engine.onEnded = () => render();
  await store.setKv('lastOpen', id);
  if (!readOnly) cur.leaseTimer = setInterval(() => void heartbeat(), 3000);
  $('home').hidden = true; $('editor').hidden = false;
  $('projTitle').textContent = p.meta.title;
  $('firstGuide').hidden = localStorage.getItem('midiTool.guideClosed') === '1';
  buildStaticControls();
  render();
  requestAnimationFrame(() => { roll.resize(); roll.fit(); render(); });
  // 保存領域に無い（新規読込）・MIDI が勝った束は、ここで最初の保存をする
  if (!readOnly && (stored === null || saver.persisted === null || saver.persisted !== p.revision)) saver.request(p);
  if (readOnly) banner(`別のタブでこのプロジェクトを編集中のため、読み取り専用で開いています（書き込みは1タブだけ）。`, 'warn', '書き込み権を確認', () => void retakeLease());
}

function closeProject(): void {
  if (!cur) return;
  cur.engine.stop('close');
  if (cur.leaseTimer) clearInterval(cur.leaseTimer);
  if (!cur.readOnly) void store.release(cur.id, TAB_ID);
  cur = null;
}

async function heartbeat(): Promise<void> {
  if (!cur || cur.readOnly) return;
  const mine = await store.heartbeat(cur.id, TAB_ID);
  if (!mine) {
    log.add('life', 'lease-lost', { id: cur.id });
    cur.readOnly = true; cur.editor.readOnly = true;
    banner('書き込み権が別のタブに移ったため、読み取り専用に切り替えました。', 'warn');
    render();
  }
}

async function retakeLease(): Promise<void> {
  if (!cur) return;
  const r = await store.acquire(cur.id, TAB_ID, LEASE_STALE_MS);
  log.add('life', 'lease-retry', { ok: r.ok });
  if (r.ok) {
    // 保存領域の最新から開き直す（読み取り専用の間に他のタブが進めた改訂を上書きしない）
    await openStored(cur.id);
  } else banner('まだ別のタブが編集中です。', 'warn', '書き込み権を確認', () => void retakeLease());
}

// --------------------------------------------------------------------------------------------- 状態

function snapshot(): Snapshot {
  const o = cur as Open;
  const p = o.editor.project;
  const progs = channelPrograms(p);
  const timbres = new Map<number, Timbre>();
  const managedCh = new Set(p.managed.map((t) => t.channel));
  for (const [ch, prog] of progs) timbres.set(ch, timbreFor(prog, managedCh.has(ch) && !o.srcNotes.some((n) => n.channel === ch)));
  for (const t of p.managed) if (!timbres.has(t.channel)) timbres.set(t.channel, timbreFor(t.program, true));
  return { revision: p.revision, notes: [...o.srcNotes, ...managedNotes(p)], timbres, timeline: o.editor.timeline,
    loop: o.editor.timeline.loopRange(managedEnd(p)) };
}

function rollModel(editor: Editor, a: AssistSettings, srcNotes: PlayNote[], playTick: number | null) {
  const p = editor.project;
  return {
    timeline: editor.timeline, source: srcNotes, managed: editor.notes, managedChannel: editor.track?.channel ?? null,
    selected: editor.selected, cursor: editor.cursor, pending: editor.pending, pendingLen: lenTicks(a),
    scaleMode: a.scale.mode as ScaleMode, scale: scaleOf(a), playTick, loopEnd: editor.timeline.loopRange(managedEnd(p)).end, preview: cur?.drag ?? null,
  };
}

/**
 * 支援設定の変更：今の実効値から新しい値を作り、核で確定する（取り消し・やり直しの対象外、保存・modifiedAt は核の確定に従う）。
 * 旧データ（assist なし）では、最初の変更で移行値を含む全項目を書く。拒否されたら理由を出し、画面の値は核の値のまま。
 */
function changeAssist(what: string, f: (a: AssistSettings) => AssistSettings): void {
  const o = cur as Open;
  const before = eff(o);
  const next = f(before);
  if (JSON.stringify(next) === JSON.stringify(before) && o.editor.assist) { render(); return; }
  const c = o.editor.setAssist(next, what);
  if (!c.ok) log.add('ui', 'assist-rejected', { what });
  render();
}

function onCommit(c: CommitInfo): void {
  const o = cur as Open;
  if (c.ok) {
    const prevLoop = o.engine.current;
    const snap = snapshot();
    if (c.timelineChanged) {
      // テンポ・拍子の変更（取り消し・やり直しを含む）：時間軸が変わるので、再生中なら現在の tick から予約し直す（二重・残留なし）
      o.engine.onTimeline(snap);
    } else {
      o.engine.onEdit(snap, c.changes);
      if (prevLoop && prevLoop.loop.end !== snap.loop.end) o.engine.settingsChanged('loop-range');
    }
    o.saver.request(c.after);
    // 試聴は操作ごとに呼ぶ（S0-P の preview の呼び方：音高タップ・即置き・直接タップの確定・▲▼・ドラッグ確定の音高変更）。確定一般では鳴らさない
  }
  render();
}

function preview(pitch: number): void {
  if (!cur) return;
  const a = getAudio();
  if (a.ctx.state !== 'running') void a.ctx.resume();
  const ch = cur.editor.track?.channel ?? 3;
  a.preview(pitch, snapshot().timbres.get(ch) ?? 'lead');
  log.add('ui', 'preview', { pitch });
}

// --------------------------------------------------------------------------------------------- 描画

// 画面の文字・ボタンの状態は即時に更新し（直後の押下が古い状態で無視されないように）、Canvas の描画だけを次のフレームにまとめる。
let rafPending = false;
function render(): void {
  renderNow();
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => { rafPending = false; drawRoll(); });
}
function drawRoll(): void {
  const o = cur;
  if (!o) return;
  o.roll.model = rollModel(o.editor, eff(o), o.srcNotes, o.engine.positionTick());
  o.roll.draw();
}

function renderNow(): void {
  const o = cur;
  if (!o) return;
  const e = o.editor, p = e.project, ui = o.ui, tl = e.timeline, A = eff(o);
  // 保存状態（常時表示）：保存済み／保存中／保存失敗、未保存の改訂数、最後の持ち出しからの経過
  const s = o.saver;
  const pend = s.pending(p.revision);
  const label = { saved: '保存済', saving: '保存中…', failed: '保存失敗', conflict: '競合', readonly: '読み取り専用', unsaved: '未保存' }[s.state];
  const ago = s.lastExportAt ? fmtAgo(Date.now() - s.lastExportAt) : '未';
  const badge = $('saveBadge');
  badge.className = `badge ${s.state}`;
  badge.textContent = `●${label} r${s.persisted ?? '-'}${pend > 0 ? ` 未保存${pend}` : ''}｜持出:${ago}`;
  badge.title = `作業改訂 ${p.revision}／永続化済み改訂 ${s.persisted ?? 'なし'}`;
  // A10：保存失敗の警告
  if (s.state === 'failed') banner(`端末内の保存に失敗しました（${s.lastError}）。端末内の保存は改訂 ${s.persisted ?? 'なし'} まで。書き出しは作業改訂 ${p.revision} から行えます。`, 'err', '保存を再試行', () => { o.saver.retry(o.editor.project); }, 'save');
  else if (s.state === 'conflict') banner(`保存の競合：${s.lastError}。上書きしていません。プロジェクト一覧から開き直してください（書き出しは改訂 ${p.revision} から行えます）。`, 'err', undefined, undefined, 'save');
  else if ($('banner').dataset.tag === 'save' || (!o.readOnly && !$('banner').classList.contains('sticky'))) { $('banner').hidden = true; $('banner').dataset.tag = ''; }
  const h = e.history;
  ($('btnUndo') as HTMLButtonElement).disabled = !h.canUndo || o.readOnly;
  ($('btnRedo') as HTMLButtonElement).disabled = !h.canRedo || o.readOnly;
  // 情報行：テンポ・拍子・調号（編集を反映した値）。テンポ・拍子は［テンポ・拍子］から編集できる（調号は表示のみ）
  const ts = tl.timeSigAt(e.cursor), ks = tl.keySigAt(0);
  const tempos = tl.tempos.length;
  const cls = p.source.classification;
  const nEdit = p.sourceMetaEdits.length;
  $('infoRow').textContent = `♩=${round2(tl.bpmAt(e.cursor))}${tempos > 1 ? `（テンポ変化 ${tempos}）` : ''}　${ts.num}/${ts.den}${tl.timeSigs.length > 1 ? `（拍子変化 ${tl.timeSigs.length}）` : ''}`
    + `　調号 ${ks ? keyName(ks.sf, ks.minor) : 'なし'}${nEdit ? `　［テンポ・拍子・調号を編集済み ${nEdit}件］` : ''}　入力：${cls.inputClass === 'accept' ? '受理可能' : '保全のみ可能'}`
    + `　分解能 ${tl.ppq}　原本 ${p.source.sha256.slice(0, 12)}…`;
  // トラック作成／編集パネル
  const track = e.track;
  const canAdd = cls.inputClass === 'accept';
  $('trackSetup').hidden = !!track;
  $('editPanels').hidden = !track;
  if (!track) renderTrackSetup(canAdd);
  // 状態行（常時）：入力方式・タブ・編集対象（S0-P #status L1632-1633）
  $('statusLine').textContent = `方式：${MODE_NAME[ui.mode]}｜タブ：${ui.tab === 'input' ? '入力' : '修正'}｜編集対象：${track ? `${track.name}（ch${track.channel}）` : 'なし（トラック未作成）'}`;
  // 読み出し（S0-P renderReadout L1637-1646）：1行目 選択／未確定、2行目 カーソル等、3行目 再生位置
  const sel = e.note(e.selected);
  const len = lenTicks(A);
  let l1: string;
  if (o.drag) l1 = `移動中 ${pitchLabel(o.drag.pitch)}　${tl.formatPos(o.drag.tick)}　長さ ${durLabel(o.drag.dur, e.ppq)}`;
  else if (sel) l1 = `選択 ${pitchLabel(sel.pitch)}　${tl.formatPos(sel.tick)}　長さ ${durLabel(sel.dur, e.ppq)}　強さ ${sel.vel}`;
  else if (e.pending) l1 = `未確定 ${pitchLabel(e.pending.pitch)}　${tl.formatPos(e.cursor)}　長さ ${durLabel(len, e.ppq)}`;
  else l1 = '選択：なし';
  const l2 = `カーソル ${tl.formatPos(e.cursor)}｜入力長 ${durLabel(len, e.ppq)}｜グリッド ${A.grid.ticks > 0 ? durLabel(A.grid.ticks, e.ppq) : 'オフ'}｜刻み ${A.grid.step === 'fine' ? '1tick' : 'グリッド'}｜ノート数 ${e.notes.length}｜改訂 ${p.revision}`;
  const pt = o.engine.playing ? o.engine.positionTick() : null;
  const l3 = o.engine.playing ? (pt !== null ? `再生位置 ${tl.formatPos(Math.max(0, Math.floor(pt)))}` : '再生開始待ち') : '';
  $('readout').textContent = l1 + '\n' + l2 + (l3 ? '\n' + l3 : '');
  $('rejectMsg').textContent = e.lastReject ?? '';
  // 入力方式（3択、常時表示）
  for (const b of $('modeSeg').querySelectorAll<HTMLButtonElement>('button')) {
    const on = b.dataset.mode === ui.mode;
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on));
  }
  // 再生・ミュート
  $('btnPlay').classList.toggle('on', o.engine.playing);
  setTog('btnLoop', o.engine.settings.loop);
  setTog('btnMuteSrc', !o.engine.settings.muteSource);
  setTog('btnMuteMel', !o.engine.settings.muteManaged);
  for (const b of $('scaleSeg').querySelectorAll('button')) b.classList.toggle('on', b.dataset.mode === A.scale.mode);
  // タブ
  $('tabInput').setAttribute('aria-selected', String(ui.tab === 'input'));
  $('tabFix').setAttribute('aria-selected', String(ui.tab === 'fix'));
  $('panelInput').hidden = ui.tab !== 'input';
  $('panelFix').hidden = ui.tab !== 'fix';
  for (const b of $('lenRow').querySelectorAll<HTMLButtonElement>('button')) {
    const k = b.dataset.len;
    b.classList.toggle('on', k === 'dot' ? A.stepLength.dotted : k === 'tri' ? A.stepLength.triplet : Number(k) === A.stepLength.len);
  }
  $('kbdNote').textContent = ui.mode === 'direct' ? '（ロール直接タップ中：キーは試聴のみ）' : ui.mode === 'immediate' ? '（即置き：キーでカーソル位置に確定）' : '（確定方式：音を選んで［置く］）';
  $('octLbl').textContent = `${pitchLabel(ui.octave * 12)}〜`;
  for (const b of $('stepSeg').querySelectorAll('button')) b.classList.toggle('on', b.dataset.step === A.grid.step);
  setTog('btnChrom', ui.chromatic);
  ($('btnChrom') as HTMLButtonElement).hidden = A.scale.mode !== 'snap';
  const gsel = $<HTMLSelectElement>('snapGrid');
  if (gsel.value !== String(A.grid.ticks)) gsel.value = String(A.grid.ticks);
  gsel.disabled = o.readOnly;
  // ベロシティ（選択ノートの強さ）：選択に追従して読み出す。未選択・読み取り専用では押せない
  const vin = $<HTMLInputElement>('velIn');
  if (document.activeElement !== vin) vin.value = sel ? String(sel.vel) : '';
  for (const id of ['velIn', 'btnVM', 'btnVP']) ($(id) as HTMLInputElement).disabled = o.readOnly || !sel;
  renderKeys();
  for (const id of ['btnPlace', 'btnRest', 'btnBack', 'btnExtend', 'btnDelete', 'btnDeleteAll', 'btnPDn', 'btnPUp', 'btnTL', 'btnTR', 'btnDM', 'btnDP']) {
    ($(id) as HTMLButtonElement).disabled = o.readOnly;
  }
  // ［置く］は確定方式で使う（S0-P L1631：未確定が無くても押せ、押すと案内を出す）
  ($('btnPlace') as HTMLButtonElement).disabled = o.readOnly || ui.mode !== 'confirm';
  o.roll.model = rollModel(e, A, o.srcNotes, o.engine.positionTick());   // 当たり判定は常に最新のモデルで（描画は次のフレーム）
}

function setTog(id: string, on: boolean): void { const b = $(id); b.setAttribute('aria-pressed', String(on)); b.classList.toggle('on', on); }
const round2 = (x: number) => Math.round(x * 100) / 100;
function fmtAgo(ms: number): string { const m = Math.floor(ms / 60000); return m < 1 ? '1分以内' : m < 60 ? `${m}分前` : `${Math.floor(m / 60)}時間前`; }
function keyName(sf: number, minor: boolean): string {
  const s = suggestFromKeySig({ tick: 0, sf, minor, track: 0 }) as ScaleSetting;
  return `${pitchClassName(s.tonic)} ${minor ? 'minor' : 'major'}（sf=${sf}）`;
}

function renderTrackSetup(canAdd: boolean): void {
  const o = cur as Open;
  const el = $('trackSetup');
  if (el.dataset.built === o.id) { updateTrackWarn(); return; }
  el.dataset.built = o.id;
  el.innerHTML = '';
  if (!canAdd) {
    el.innerHTML = '<p class="msg err">この MIDI は「保全のみ可能」な入力です。トラックを追加できません。無編集の書き出し（原本と同一）だけができます。</p>';
    return;
  }
  el.innerHTML = `<h3>メロディトラックを追加</h3>
    <div class="row"><span class="lbl">名前</span><b>Melody</b><span class="lbl">チャンネル</span><select id="tsCh"></select></div>
    <div class="row"><label><input type="checkbox" id="tsProgOn"> プログラム番号を書く</label><input id="tsProg" type="number" min="0" max="127" value="0" disabled style="width:5em"></div>
    <div id="tsWarn" class="note"></div>
    <div class="row"><label id="tsShareL" hidden><input type="checkbox" id="tsShare"> 伴奏と同じチャンネルを共用する</label></div>
    <p class="note small">トラックの追加も ↶ で取り消せます（追加の前の操作の履歴も残ります）。</p>
    <div class="row"><button id="tsAdd" class="btn primary">Melody トラックを追加</button></div>`;
  const sel = $<HTMLSelectElement>('tsCh');
  for (let c = 1; c <= 16; c++) { const op = document.createElement('option'); op.value = String(c); op.textContent = `ch${c}`; sel.append(op); }
  sel.value = '3';
  sel.onchange = updateTrackWarn;
  $<HTMLInputElement>('tsProgOn').onchange = () => { $<HTMLInputElement>('tsProg').disabled = !$<HTMLInputElement>('tsProgOn').checked; };
  $('tsAdd').onclick = () => {
    const ch = Number(sel.value);
    const prog = $<HTMLInputElement>('tsProgOn').checked ? Number($<HTMLInputElement>('tsProg').value) : null;
    const c = o.editor.createTrack({ channel: ch, program: prog, acceptChannelShare: $<HTMLInputElement>('tsShare').checked });
    if (c.ok) { el.dataset.built = ''; const w = c.issues.filter((i) => i.severity === 'warning'); if (w.length) banner(w.map((i) => i.message).join('／'), 'warn'); }
  };
  updateTrackWarn();
}

function updateTrackWarn(): void {
  const o = cur as Open;
  const sel = document.getElementById('tsCh') as HTMLSelectElement | null;
  if (!sel) return;
  const ch = Number(sel.value);
  const u = o.editor.channelUsers(ch);
  const w: string[] = [];
  if (u.source.length || u.managed.length) w.push(`⚠ ch${ch} は伴奏のトラック ${u.source.join(',')} が使用中です。既存部分のイベントは同一のままですが、再生結果は追加トラックの影響を受け得ます（L5）。共用する場合はチェックを入れてください。`);
  if (ch === 10) w.push('⚠ ch10 は打楽器に使われる慣例があります。');
  $('tsWarn').textContent = w.join(' ');
  $('tsShareL').hidden = !(u.source.length || u.managed.length);
}

function renderKeys(): void {
  const o = cur as Open;
  const ui = o.ui;
  const box = $('keys');
  if (box.childElementCount !== 12) {
    // 1オクターブのピアノ配列（白7・黒5）。S0-P buildKbd L1601-1612。ボタンの並び（DOM 順）は音名順 C〜B
    box.textContent = '';
    const whites = [0, 2, 4, 5, 7, 9, 11], blacks: Record<number, number> = { 1: 0.5, 3: 1.5, 6: 3.5, 8: 4.5, 10: 5.5 };
    const ww = 100 / 7;
    for (let i = 0; i < 12; i++) {
      const b = document.createElement('button');
      b.dataset.pc = String(i);
      const wi = whites.indexOf(i);
      if (wi >= 0) { b.className = 'w'; b.style.left = `${wi * ww}%`; b.style.width = `${ww - 0.6}%`; }
      else { b.className = 'b black'; b.style.left = `${(blacks[i] + 0.5) * ww - ww * 0.36}%`; b.style.width = `${ww * 0.72}%`; }
      // 指が触れた時点で反応する（S0-P L1608）。キーボード操作・プログラムからの click（detail=0）も受ける
      b.addEventListener('pointerdown', (ev) => { ev.preventDefault(); keyTap(i); });
      b.addEventListener('click', (ev) => { if (ev.detail === 0) keyTap(i); });
      b.addEventListener('contextmenu', (ev) => ev.preventDefault());
      box.append(b);
    }
  }
  for (const b of box.querySelectorAll<HTMLButtonElement>('button')) {
    const pc = Number(b.dataset.pc);
    const p = ui.octave * 12 + pc;
    b.textContent = `${pitchClassName(pc)}${pc === 0 ? ui.octave - 1 : ''}`;
    b.classList.toggle('inscale', eff(o).scale.mode !== 'off' && inScale(p, scaleOf(eff(o))));
    b.classList.toggle('pend', o.editor.pending?.pitch === p);
    b.disabled = o.readOnly;
  }
}

// --------------------------------------------------------------------------------------------- 操作

/** 音高キー（12音常時。スケール外も入力できる）。 */
function keyTap(pc: number): void {
  const o = cur as Open;
  const p = o.ui.octave * 12 + pc;
  pitchInput(p);
}

/** 鍵盤・（確定方式・即置きの）ロール行タップからの音高入力。方式ごとの解釈は input.ts。 */
function pitchInput(p: number): void {
  const o = cur as Open;
  if (o.readOnly && o.ui.mode !== 'direct') { o.editor.lastReject = '読み取り専用で開いているため編集できません'; render(); return; }
  afterTap(pitchTap(o.editor, o.ui.mode, p, lenTicks(eff(o))), 'key');
}

function afterTap(r: TapResult, src: string): void {
  const o = cur as Open;
  if (r.sound) preview(r.pitch);
  if (r.kind !== 'rejected' && r.kind !== 'audition') o.editor.lastReject = null;
  o.roll.revealPitch(r.pitch);
  if (r.kind === 'placed') o.roll.reveal(o.editor.cursor);
  log.add('ui', 'input', { mode: o.ui.mode, src, kind: r.kind, pitch: r.pitch, cursor: o.editor.cursor });
  render();
}

function setMode(m: InputMode): void {
  const o = cur as Open;
  o.ui.mode = m;
  o.editor.setPending(null);   // 方式を変えると未確定ノートを捨てる（S0-P setMode L1618）。ノート・保存データは変えない
  saveUi();
  log.add('ui', 'mode', { mode: m });
  render();
}

/** 修正タブ ±の刻み（細かく＝1 tick、グリッド＝共通グリッド、オフなら 1 tick）。位置・長さとも同じ1つのグリッド（Q-1）。 */
function gridStep(): number {
  const a = eff(cur as Open);
  return editStep(a.grid.step, a.grid.ticks);
}

function rollActions() {
  return {
    // ルーラー：タップ位置をスナップで切り捨ててカーソルへ（S0-P L1527）
    tapRuler: (tick: number) => { const o = cur as Open; o.editor.setCursor(snapFloor(tick, eff(o).grid.ticks)); log.add('ui', 'cursor', { tick: o.editor.cursor }); render(); },
    // ノートのタップ：入力・修正どちらのタブでも選択し、選んだノートの音高で試聴する（前の本実装どおり）
    tapNote: (id: string) => { const o = cur as Open; o.editor.select(id); o.editor.lastReject = null; log.add('ui', 'select', { id, tab: o.ui.tab }); const n = o.editor.note(id); if (n) preview(n.pitch); render(); },
    tapKeys: (pitch: number) => { preview(pitch); log.add('ui', 'audition-keys', { pitch }); },
    // 空白のタップ：入力タブは方式に応じた入力、修正タブは選択解除（S0-P L1531-1544）
    tapEmpty: (pitch: number, tick: number) => {
      const o = cur as Open;
      if (o.ui.tab === 'input' && o.editor.track && !o.readOnly) {
        const a = eff(o);
        const ps = snapRowPitch(pitch, a.scale.mode as ScaleMode, scaleOf(a));
        afterTap(rollEmptyTap(o.editor, o.ui.mode, ps, tick, lenTicks(a), a.grid.ticks), 'roll');
      } else { if (o.editor.selected) log.add('ui', 'deselect', {}); o.editor.select(null); render(); }
    },
    dragMove: (id: string, dTick: number, dPitch: number, final: boolean, cx: number, cy: number) => {
      const o = cur as Open; const n = o.editor.note(id); if (!n || o.readOnly) return;
      const a = eff(o);
      const tick = Math.max(0, snapTick(n.tick + dTick, a.grid.ticks));
      let pitch = Math.max(0, Math.min(127, n.pitch + dPitch));
      if (a.scale.mode === 'snap' && !o.ui.chromatic) pitch = snapRowPitch(pitch, 'snap', scaleOf(a));
      // 離したとき1回だけ確定。音高が変わって確定できたら試聴（S0-P L1516。ドラッグ中は鳴らさない）
      if (final) { o.drag = null; hideBubble(); const c = o.editor.dragTo(id, tick, pitch); if (c?.ok && pitch !== n.pitch) preview(pitch); if (!c) render(); }
      else { o.drag = { id, tick, pitch, dur: n.dur }; showBubble(cx, cy); render(); }
    },
    dragResize: (id: string, dTick: number, final: boolean, cx: number, cy: number) => {
      const o = cur as Open; const n = o.editor.note(id); if (!n || o.readOnly) return;
      const dur = resizeDur(n.tick, n.dur, dTick, eff(o).grid.ticks);   // 終わりの位置を共通グリッドでスナップ（S0-P ghostOf L1452）
      if (final) { o.drag = null; hideBubble(); const c = o.editor.resizeTo(id, dur); if (!c) render(); }
      else { o.drag = { id, tick: n.tick, pitch: n.pitch, dur }; showBubble(cx, cy); render(); }
    },
    dragCancel: (reason: string) => { const o = cur as Open; o.drag = null; hideBubble(); log.add('ui', 'drag-cancel', { reason }); render(); },
    log: (ev: string, data: Record<string, unknown>) => log.add('ui', ev, data),
  };
}

/** ドラッグ中の読み出し：指に隠れないよう、指の位置より上に出す。 */
function showBubble(cx: number, cy: number): void {
  const o = cur as Open; const d = o.drag; if (!d) return;
  const b = $('bubble');
  const area = $('rollArea').getBoundingClientRect();
  b.hidden = false;
  b.textContent = `${pitchLabel(d.pitch)}　${o.editor.timeline.formatPos(d.tick)}　${durLabel(d.dur, o.editor.ppq)}`;
  const fx = cx - area.left, fy = cy - area.top;
  const above = fy - 90;
  if (above >= 2) { b.style.top = `${above}px`; b.style.left = `${Math.max(80, Math.min(area.width - 80, fx))}px`; }
  else {
    // 上に余地が無い（指がロールの上端近く）：上端に出し、指と重ならないよう横へずらす
    b.style.top = '2px';
    const w = b.getBoundingClientRect().width || 160;
    const side = fx > area.width / 2 ? fx - w / 2 - 40 : fx + w / 2 + 40;
    b.style.left = `${Math.max(w / 2 + 2, Math.min(area.width - w / 2 - 2, side))}px`;
  }
}
function hideBubble(): void { $('bubble').hidden = true; }

/** 長押しで連続（400ms 後から 80ms ごと。S0-P の仮値）。 */
function repeatButton(id: string, fn: () => void): void {
  const b = $(id);
  let t1: ReturnType<typeof setTimeout> | null = null, t2: ReturnType<typeof setInterval> | null = null;
  const stop = () => { if (t1) clearTimeout(t1); if (t2) clearInterval(t2); t1 = t2 = null; };
  b.addEventListener('pointerdown', (e) => { e.preventDefault(); if ((b as HTMLButtonElement).disabled) return; fn(); stop(); t1 = setTimeout(() => { t2 = setInterval(fn, 80); }, 400); });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, stop);
  b.addEventListener('click', (e) => { if (e.detail === 0 && !(b as HTMLButtonElement).disabled) fn(); });   // キーボード操作・プログラムからの click
  b.addEventListener('contextmenu', (e) => e.preventDefault());
}

function buildStaticControls(): void {
  const o = cur as Open;
  const ppq = o.editor.ppq;
  const lr = $('lenRow');
  lr.textContent = '';
  const lens: [string, number][] = [['全', ppq * 4], ['2分', ppq * 2], ['4分', ppq], ['8分', ppq / 2], ['16分', ppq / 4]];
  for (const [name, v] of lens) {
    if (!Number.isInteger(v)) continue;
    const b = document.createElement('button'); b.textContent = name; b.dataset.len = String(v);
    b.onclick = () => changeAssist('len', (a) => ({ ...a, stepLength: { ...a.stepLength, len: v } })); lr.append(b);
  }
  const dot = document.createElement('button'); dot.textContent = '付点'; dot.dataset.len = 'dot';
  dot.onclick = () => changeAssist('dotted', (a) => ({ ...a, stepLength: { ...a.stepLength, dotted: !a.stepLength.dotted, triplet: a.stepLength.dotted ? a.stepLength.triplet : false } }));
  const tri = document.createElement('button'); tri.textContent = '3連'; tri.dataset.len = 'tri';
  tri.onclick = () => changeAssist('triplet', (a) => ({ ...a, stepLength: { ...a.stepLength, triplet: !a.stepLength.triplet, dotted: a.stepLength.triplet ? a.stepLength.dotted : false } }));
  lr.append(dot, tri);
  // グリッド（位置と長さに共通の1つ。4分〜16分・付点。3連グリッドは S1）。旧データの値が一覧に無ければその値も出す
  const snaps: [string, number][] = [['オフ', 0], ['4分', ppq], ['8分', ppq / 2], ['16分', ppq / 4], ['付点4分', ppq * 1.5], ['付点8分', ppq * 0.75]];
  const s = $<HTMLSelectElement>('snapGrid');
  s.textContent = '';
  const g = eff(o).grid.ticks;
  if (!snaps.some(([, v]) => v === g)) snaps.push([`${g} tick`, g]);
  for (const [name, v] of snaps) { if (!Number.isInteger(v)) continue; const op = document.createElement('option'); op.value = String(v); op.textContent = name; s.append(op); }
  s.value = String(g);
  s.onchange = () => changeAssist('grid', (a) => ({ ...a, grid: { ...a.grid, ticks: Number(s.value) } }));
}

/** 端末の画面設定（入力方式・オクターブ・［半音］）を保存する。旧版の項目（移行元の snapPos 等）は消さずに残す（旧データを無断で書き換えない）。 */
function saveUi(): void {
  const o = cur; if (!o) return;
  o.savedUi = { ...o.savedUi, mode: o.ui.mode, octave: o.ui.octave, chromatic: o.ui.chromatic };
  void store.setKv(`ui:${o.id}`, o.savedUi);
}

let bound = false;
function bindEditor(): void {
  if (bound) return;
  bound = true;
  const E = () => (cur as Open).editor;
  const U = () => (cur as Open).ui;
  $('btnUndo').onclick = () => { E().undo(); };
  $('btnRedo').onclick = () => { E().redo(); };
  $('btnExport').onclick = () => void exportMidi();
  $('btnTempo').onclick = () => showTempoSheet();
  $('btnMenu').onclick = () => { $('menu').hidden = false; };
  $('saveBadge').onclick = () => void exportBundle();
  $('tabInput').onclick = () => { U().tab = 'input'; render(); };
  $('tabFix').onclick = () => { U().tab = 'fix'; render(); };
  $('btnGuideClose').onclick = () => { localStorage.setItem('midiTool.guideClosed', '1'); $('firstGuide').hidden = true; };
  for (const b of $('modeSeg').querySelectorAll<HTMLButtonElement>('button')) b.onclick = () => setMode(b.dataset.mode as InputMode);
  $('btnPlace').onclick = () => {
    if (U().mode !== 'confirm') { E().lastReject = '［置く］は確定方式で使います'; render(); return; }
    E().place(lenTicks(eff(cur as Open))); render();
  };
  $('btnRest').onclick = () => { E().rest(lenTicks(eff(cur as Open))); E().lastReject = null; (cur as Open).roll.reveal(E().cursor); render(); };
  $('btnBack').onclick = () => { E().back(); (cur as Open).roll.reveal(E().cursor); render(); };
  $('btnExtend').onclick = () => { E().extend(lenTicks(eff(cur as Open))); (cur as Open).roll.reveal(E().cursor); render(); };
  // カーソル◀▶：スナップ単位、長押しで連続（S0-P L1723-1724）
  repeatButton('btnCurL', () => { E().moveCursor(-cursorStep(eff(cur as Open).grid.ticks)); (cur as Open).roll.reveal(E().cursor); render(); });
  repeatButton('btnCurR', () => { E().moveCursor(cursorStep(eff(cur as Open).grid.ticks)); (cur as Open).roll.reveal(E().cursor); render(); });
  $('btnOctD').onclick = () => { U().octave = Math.max(0, U().octave - 1); render(); };
  $('btnOctU').onclick = () => { U().octave = Math.min(9, U().octave + 1); render(); };
  // 前の音／次の音：選択し、別のノートへ移ったらその音高で試聴する。移る先が無い（端・ノートなし）なら鳴らさない。表示は選んだ音へ追従
  const step = (d: 1 | -1) => {
    const prev = E().selected;
    E().selectAdjacent(d);
    const n = E().note(E().selected);
    if (n) { (cur as Open).roll.reveal(n.tick); (cur as Open).roll.revealPitch(n.pitch); if (n.id !== prev) preview(n.pitch); }
    render();
  };
  $('btnPrevN').onclick = () => step(-1);
  $('btnNextN').onclick = () => step(1);
  $('btnDelete').onclick = () => { E().deleteSelected(); render(); };
  $('btnDeleteAll').onclick = () => void deleteAllNotes();
  const nudgeP = (d: 1 | -1) => { const a = eff(cur as Open); const c = E().nudgePitch(d, a.scale.mode as ScaleMode, scaleOf(a), U().chromatic); if (!E().note(E().selected)) E().lastReject = 'ノートが選択されていません'; else if (c?.ok) { const n = E().note(E().selected); if (n) preview(n.pitch); } render(); };
  repeatButton('btnPUp', () => nudgeP(1));
  repeatButton('btnPDn', () => nudgeP(-1));
  const needSel = () => { if (!E().note(E().selected)) E().lastReject = 'ノートが選択されていません'; };
  repeatButton('btnTL', () => { E().nudgeTick(-gridStep()); needSel(); render(); });
  repeatButton('btnTR', () => { E().nudgeTick(gridStep()); needSel(); render(); });
  repeatButton('btnDM', () => { E().nudgeDur(-gridStep()); needSel(); render(); });
  repeatButton('btnDP', () => { E().nudgeDur(gridStep()); needSel(); render(); });
  // ベロシティ（強さ）：−・＋は 8 刻み（1〜127 で止める）、欄に数値を入れて確定（change）でも設定。1回の操作＝1回の確定＝1つの取り消し単位
  const setVel = (v: number) => {
    if (!E().note(E().selected)) { E().lastReject = 'ノートが選択されていません'; render(); return; }
    if (!Number.isInteger(v) || v < VEL_MIN || v > VEL_MAX) { E().lastReject = `強さ（ベロシティ）は ${VEL_MIN}〜${VEL_MAX} の整数です`; render(); return; }
    E().setVelocity(v); render();
  };
  const velStep = (d: number) => { const n = E().note(E().selected); if (!n) { setVel(NaN); return; } setVel(Math.max(VEL_MIN, Math.min(VEL_MAX, n.vel + d))); };
  $('btnVM').onclick = () => velStep(-8);
  $('btnVP').onclick = () => velStep(8);
  $<HTMLInputElement>('velIn').onchange = () => { const t = $<HTMLInputElement>('velIn').value.trim(); setVel(/^\d{1,3}$/.test(t) ? Number(t) : NaN); };
  $('btnChrom').onclick = () => { U().chromatic = !U().chromatic; saveUi(); render(); };
  for (const b of $('stepSeg').querySelectorAll<HTMLButtonElement>('button')) b.onclick = () => changeAssist('step', (a) => ({ ...a, grid: { ...a.grid, step: b.dataset.step as 'grid' | 'fine' } }));
  for (const b of $('scaleSeg').querySelectorAll<HTMLButtonElement>('button')) b.onclick = () => {
    changeAssist('scale-mode', (a) => ({ ...a, scale: { ...a.scale, mode: b.dataset.mode as AssistSettings['scale']['mode'] } })); log.add('ui', 'scale-mode', { mode: b.dataset.mode });
  };
  $('btnGuide').onclick = () => showScaleGuide();
  $('btnPlay').onclick = () => { if (!(cur as Open).engine.playing) togglePlay(); };   // ▶は再生だけ（再生中は何もしない。S0-P L1222）
  $('btnStop').onclick = () => { const o = cur as Open; if (o.engine.playing) { o.engine.stop('user'); render(); } };
  $('btnPanic').onclick = () => void menuAct('panic');
  $('btnFit').onclick = () => { const o = cur as Open; o.roll.fitTicks(o.editor.timeline.loopRange(managedEnd(o.editor.project)).end); render(); };
  $('btnZoom1').onclick = () => { const o = cur as Open; const tl = o.editor.timeline; const bars = tl.barStarts(tl.ppq * 8); o.roll.fitTicks((bars[1] ?? tl.ppq * 4) - (bars[0] ?? 0)); render(); };
  $('btnLoop').onclick = () => { const o = cur as Open; o.engine.settings.loop = !o.engine.settings.loop; o.engine.settingsChanged('loop'); render(); };
  $('btnMuteSrc').onclick = () => { const o = cur as Open; o.engine.settings.muteSource = !o.engine.settings.muteSource; o.engine.settingsChanged('mute-source'); render(); };
  $('btnMuteMel').onclick = () => { const o = cur as Open; o.engine.settings.muteManaged = !o.engine.settings.muteManaged; o.engine.settingsChanged('mute-melody'); render(); };
  for (const b of $('menu').querySelectorAll<HTMLButtonElement>('button')) b.onclick = () => { $('menu').hidden = true; void menuAct(b.dataset.act as string); };
  window.addEventListener('resize', () => { if (cur) { cur.roll.resize(); render(); } });
  // ロールの大きさは操作列（タブの中身）の高さでも変わるので、窓の大きさの変化に加えてロール自体の大きさを見張る（S0-P L1754）
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { if (cur) { cur.roll.resize(); render(); } }).observe($('roll'));
  // ページの寿命：画面が隠れたら再生を止めて予約を解放し、保存を補助的に促す。確定編集ごとの自動保存の代わりではない。
  document.addEventListener('visibilitychange', () => {
    log.add('life', 'visibilitychange', { state: document.visibilityState });
    if (!cur) return;
    if (document.visibilityState === 'hidden') {
      if (cur.engine.playing) { cur.engine.stop('hidden'); notice('画面が隠れたため再生を止めました。▶で再開できます。', false); }
      cur.saver.request(cur.editor.project);
    }
    render();
  });
  window.addEventListener('pagehide', (ev) => {
    log.add('life', 'pagehide', { persisted: ev.persisted });
    if (!cur) return;
    cur.engine.stop('pagehide');
    cur.saver.request(cur.editor.project);
    if (!cur.readOnly) void store.release(cur.id, TAB_ID);
  });
  window.addEventListener('pageshow', (ev) => {
    log.add('life', 'pageshow', { persisted: ev.persisted });
    if (cur && ev.persisted && !cur.readOnly) void store.acquire(cur.id, TAB_ID, LEASE_STALE_MS).then((r) => { if (!r.ok) void heartbeat(); });
  });
  document.addEventListener('pointercancel', (e) => log.add('ui', 'pointercancel-doc', { x: Math.round(e.clientX), y: Math.round(e.clientY), type: e.pointerType }), true);
}

/**
 * 全削除（D-1a〜D-1f）：編集対象トラックの確定済みノート全件を、確認のあと1つの確定で削除する。
 * 0件は案内だけ（確認・確定・保存・停止・カーソル移動なし）。確認をやめた・閉じた場合は何もしない。
 * 確定は Editor.deleteAll（確認時の内容と照合→delete の1束を sessionApply）。成功したときだけ、再生中なら既存の停止経路で止める。
 * 保存は他の確定と同じ onCommit → saver.request。
 */
let deleteAllBusy = false;
async function deleteAllNotes(): Promise<void> {
  const o = cur as Open;
  if (deleteAllBusy || o.readOnly) return;
  const plan = o.editor.deleteAllPlan();
  if (!plan) return;
  if (!plan.ids.length) { o.editor.deleteAll(plan, 0); render(); return; }   // 0件：案内だけ（Editor 側で何も変えずに返る）
  deleteAllBusy = true;
  try {
    const ok = await confirmSheet(`トラック「${plan.trackName}」の全ノート（${plan.ids.length}件）を削除しますか？　取り消し（↶）で元に戻せます。`, `${plan.ids.length}件を削除する`);
    if (!ok || cur !== o) { log.add('ui', 'deleteAll-cancel', { trackId: plan.trackId, count: plan.ids.length }); return; }
    const c = o.editor.deleteAll(plan, o.editor.timeline.loopRange(managedEnd(o.editor.project)).start);
    if (c?.ok) {
      if (o.engine.playing) o.engine.stop('delete-all');
      o.roll.reveal(o.editor.cursor);
    }
  } finally {
    deleteAllBusy = false;
    if (cur === o) render();
  }
}

function togglePlay(): void {
  const o = cur as Open;
  if (o.engine.playing) { o.engine.stop('user'); render(); return; }
  const a = getAudio();
  const start = () => {
    o.engine.setSnapshot(snapshot());
    o.engine.play(o.editor.cursor >= o.editor.timeline.loopRange(managedEnd(o.editor.project)).end ? 0 : o.editor.cursor);
    const loop = () => { if (cur === o && o.engine.playing) { const t = o.engine.positionTick(); if (t !== null) o.roll.reveal(t); render(); requestAnimationFrame(loop); } };
    requestAnimationFrame(loop);
    render();
  };
  if (a.ctx.state !== 'running') a.ctx.resume().then(start, start); else start();
}

// --------------------------------------------------------------------------------------------- 書き出し・持ち出し

function download(bytes: Uint8Array, name: string, type: string): void {
  const blob = new Blob([bytes.slice().buffer], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function exportMidi(): Promise<void> {
  const o = cur as Open;
  const plan = await planExport(() => o.editor.project, o.saver, log);
  const r = plan.result;
  if (!r.ok || !r.bytes) {
    await confirmSheet(`自己検証に合格しなかったため、書き出しを止めました（改訂 ${plan.exportRevision}）。不合格：${r.selfCheck.items.filter((x) => !x.ok).map((x) => `${x.id} ${x.detail}`).join('／')}`, null);
    return;
  }
  if (plan.warning) {
    const go = await confirmSheet(`${plan.warning}（保存済み改訂 ${plan.persistedRevision ?? 'なし'} と書き出し対象の改訂 ${plan.exportRevision} の差：${plan.exportRevision - (plan.persistedRevision ?? -1)}）`, `改訂 ${plan.exportRevision} を書き出す`);
    if (!go) { log.add('export', 'cancelled', { exportRevision: plan.exportRevision }); return; }
  }
  const name = `${o.editor.project.meta.title}-r${plan.exportRevision}.mid`;
  download(r.bytes, name, 'audio/midi');
  (window as unknown as { __lastExport?: unknown }).__lastExport = { name, sha256: r.sha256, size: r.bytes.length, exportRevision: plan.exportRevision, persistedRevision: plan.persistedRevision, warning: plan.warning };
  notice(`書き出しました：${name}（改訂 ${plan.exportRevision}、SHA-256 ${(r.sha256 as string).slice(0, 16)}…、自己検証 合格）${plan.warning ? '　※保存済みは改訂 ' + (plan.persistedRevision ?? 'なし') + ' まで' : ''}`, !!plan.warning);
}

async function exportBundle(): Promise<void> {
  const o = cur as Open;
  const p = o.editor.project;
  const b = serializeBundle(p);
  if (!b.ok || !b.files) { banner(`束を作れません：${b.issues.map((i) => i.code).join(',')}`, 'err'); return; }
  const z = zipStore(b.files);
  const name = `${p.meta.title}-r${p.revision}.zip`;
  download(z, name, 'application/zip');
  o.saver.lastExportAt = Date.now();
  void store.setKv(`lastExport:${o.id}`, o.saver.lastExportAt);
  log.add('export', 'bundle', { revision: p.revision, persistedRevision: o.saver.persisted, songSha256: b.songSha256, zipSha256: sha256Hex(z), size: z.length });
  (window as unknown as { __lastBundle?: unknown }).__lastBundle = { name, sha256: sha256Hex(z), size: z.length, revision: p.revision };
  notice(`束を持ち出しました：${name}（project.json・song.mid・source/acc.mid）`, false);
  render();
}

async function menuAct(a: string): Promise<void> {
  const o = cur;
  if (a === 'home') { closeProject(); $('editor').hidden = true; $('home').hidden = false; await store.setKv('lastOpen', null); await renderHome(); return; }
  if (!o) return;
  if (a === 'bundle') await exportBundle();
  else if (a === 'events') {
    const inv = eventInventory(o.editor.project);
    const rows = inv.map((x) => `<tr><td>${esc(x.label)}</td><td>${x.count}</td><td>${x.tracks.join(',')}</td><td>${esc(x.use)}</td></tr>`).join('');
    const bad = o.editor.project.source.tracks.filter((t) => !t.ok);
    await confirmSheet(`<h3>原本のイベントと再生での扱い</h3><p class="note small">聞こえている音は元の伴奏の全部ではありません。H27 (B)：ノートオン・オフ（ベロシティを音量に反映）、テンポ、チャンネルの最初のプログラム（音色の系統）だけを解釈します。全イベントはバイト列のまま保全されます。</p>`
      + `<table><tr><th>種別</th><th>件数</th><th>トラック</th><th>再生での扱い</th></tr>${rows}</table>`
      + (bad.length ? `<p class="msg err">解析不能なトラック：${bad.map((t) => `${t.trackIndex}（${t.error?.code}）`).join('、')}。表示・再生できない部分があります。</p>` : ''), null, true);
  } else if (a === 'guide') showScaleGuide();
  else if (a === 'tracks') {
    const p = o.editor.project;
    const progs = channelPrograms(p);
    const snap = snapshot();
    const rows = [...progs].sort((x, y) => x[0] - y[0]).map(([ch, prog]) => `<tr><td>ch${ch}</td><td>${prog ?? '指定なし'}</td><td>${snap.timbres.get(ch) ?? '-'}</td></tr>`).join('');
    const mt = p.managed.map((t) => `${t.trackId}「${esc(t.name)}」ch${t.channel} プログラム ${t.program ?? '書かない'}、ノート ${t.notes.length}`).join('<br>') || 'なし';
    await confirmSheet(`<h3>トラックとチャンネル</h3><p>原本トラック：${p.source.tracks.length}（編集できません）<br>管理トラック：${mt}</p><table><tr><th>チャンネル</th><th>プログラム</th><th>合成音色</th></tr>${rows}</table>`, null, true);
  } else if (a === 'log') {
    const j = JSON.stringify({ ...(log.toJSON() as object), app: APP_VERSION, build: BUILD_ID, project: o.id, revision: o.editor.project.revision, persisted: o.saver.persisted, engine: o.engine.stats }, null, 1);
    download(new TextEncoder().encode(j), `oplog-${o.editor.project.meta.title}-${Date.now()}.json`, 'application/json');
  } else if (a === 'panic') { o.engine.stop('panic'); if (audio) { const g = audio.ctx; void g.suspend().then(() => g.resume()); } render(); }
}

// --------------------------------------------------------------------------------------------- テンポ・拍子の編集

/**
 * テンポ・拍子・調号の編集シート：イベントごとに現在値と入力欄を並べる。テンポ・拍子は位置（tick）の変更＝移動と削除、
 * ［＋テンポ］［＋拍子］で追加の行を足せる。調号はシャープ・フラットの数を選べる（長調／短調は元のまま。追加・削除・移動はしない）。
 * 入力中は画面の中だけ（編集セッションへは反映しない）。［確定］で変わった行・追加・削除・移動をまとめて1つの編集として適用する（1回の取り消し単位）。
 * 入力が不正なら理由を出し、確定できない。核が拒否したら理由を出し、シートを閉じない（状態は変わっていない）。
 */
function showTempoSheet(): void {
  const o = cur as Open;
  const e = o.editor;
  const p = e.project;
  const rows = metaRows(p);
  const init = initialInputs(rows);
  const tl = e.timeline;
  const m = $('modal'), body = $('modalBody'), btns = $('modalBtns');
  const dens = (TIMESIG_DENOMINATORS as readonly number[]);
  const kindName = { tempo: 'テンポ', timesig: '拍子', keysig: '調号' } as const;
  const adds: { key: string; kind: 'tempo' | 'timesig' }[] = [];
  let addSeq = 0;
  const denSel = (cls: string, key: string, val: string) => `<select class="${cls}" data-ref="${key}" aria-label="${key} の分母">${dens.map((d) => `<option value="${d}" ${String(d) === val ? 'selected' : ''}>${d}</option>`).join('')}</select>`;
  const cells = rows.map((r) => {
    let input = '';
    const ini = init[r.ref] ?? {};
    if (r.editable && r.kind === 'tempo') {
      input = `♩= <input class="mt-bpm" data-ref="${r.ref}" inputmode="decimal" size="7" value="${esc(ini.bpm ?? '')}" aria-label="${r.ref} の BPM"> BPM`;
    } else if (r.editable && r.kind === 'timesig') {
      input = `<input class="mt-num" data-ref="${r.ref}" inputmode="numeric" size="3" value="${esc(ini.num ?? '')}" aria-label="${r.ref} の分子"> / ${denSel('mt-den', r.ref, ini.den ?? '')}`;
    } else if (r.editable && r.kind === 'keysig') {
      const minor = r.ev.data[1] === 1;
      input = `<select class="mt-sf" data-ref="${r.ref}" aria-label="${r.ref} の調号">${KEYSIG_VALUES.map((v) => `<option value="${v}" ${String(v) === ini.sf ? 'selected' : ''}>${esc(keyOptionText(v, minor))}</option>`).join('')}</select>`;
    } else input = `<span class="note small">${esc(r.reason ?? '')}</span>`;
    if (r.editable && r.structural) {
      input += `<div class="row small">位置 tick <input class="mt-tick" data-ref="${r.ref}" inputmode="numeric" size="7" value="${esc(ini.tick ?? '')}" aria-label="${r.ref} の位置（tick）">`
        + ` <label><input type="checkbox" class="mt-del" data-ref="${r.ref}" aria-label="${r.ref} を削除"> 削除</label></div>`;
    }
    return `<tr data-row="${r.ref}"><td>${tl.formatPos(r.tick)}<br><span class="note small">tick ${r.tick}・${r.added ? '追加' : r.ref}</span></td><td>${kindName[r.kind]}</td>`
      + `<td>${esc(r.current)}${r.edited ? `<br><span class="note small">原本：${esc(r.original)}</span>` : ''}</td>`
      + `<td>${input}<div class="mt-out small" data-out="${r.ref}"></div></td></tr>`;
  }).join('');
  const hasTempo = rows.some((r) => r.kind === 'tempo'), hasSig = rows.some((r) => r.kind === 'timesig');
  const missing = [hasTempo ? '' : 'テンポイベントが無い（SMF の既定 ♩=120 で扱っています）', hasSig ? '' : '拍子イベントが無い（SMF の既定 4/4 で扱っています）'].filter(Boolean);
  body.innerHTML = `<h3>テンポ・拍子・調号の編集</h3>
    <p class="note small">伴奏 MIDI のテンポ・拍子・調号イベントを編集します。テンポ・拍子は値の変更に加えて、位置（tick）の変更＝移動・削除・追加ができます（追加は最初のトラックに入ります。トラックの終端より後ろには置けません）。
    調号はシャープ・フラットの数を変えられます（長調／短調は元のまま、追加・削除・移動はできません）。
    ［確定］で変えた行をまとめて1回の編集として適用し、↶ で取り消せます。BPM は ${BPM_MIN}〜${BPM_MAX}、格納値は四分音符あたりの整数 µs（round(60,000,000÷BPM)）です。
    拍子の分母は 1・2・4・8・16・32・64、分子は 1〜255。メトロノームの補助値は元のまま（追加はその位置で有効な拍子の値）です。位置は tick（分解能 ${tl.ppq}）で、表示は 小節.拍.tick です。</p>
    ${missing.length ? `<p class="note small">${missing.join('。')}。［＋テンポ］［＋拍子］で追加できます。</p>` : ''}
    <table><tr><th>位置</th><th>種別</th><th>現在の値</th><th>新しい値</th></tr>${cells || '<tr><td colspan="4">テンポ・拍子・調号のイベントがありません</td></tr>'}</table>
    <div class="mt-add"><div class="row"><button class="btn small" id="mtAddTempo">＋テンポ</button><button class="btn small" id="mtAddSig">＋拍子</button></div><div id="mtAdds"></div></div>
    <p id="mtMsg" class="msg err" role="alert"></p>`;
  btns.textContent = '';
  const ok = document.createElement('button'); ok.className = 'btn primary'; ok.textContent = '確定'; ok.dataset.role = 'ok';
  const cancel = document.createElement('button'); cancel.className = 'btn'; cancel.textContent = 'やめる'; cancel.dataset.role = 'cancel';
  btns.append(ok, cancel);
  const q = <T extends HTMLElement>(sel: string) => body.querySelector<T>(sel);
  const read = (): Record<string, MetaInput> => {
    const x: Record<string, MetaInput> = {};
    for (const r of rows) {
      if (!r.editable) continue;
      const tick = r.structural ? { tick: q<HTMLInputElement>(`.mt-tick[data-ref="${r.ref}"]`)?.value ?? '', del: q<HTMLInputElement>(`.mt-del[data-ref="${r.ref}"]`)?.checked ?? false } : {};
      if (r.kind === 'tempo') x[r.ref] = { bpm: q<HTMLInputElement>(`.mt-bpm[data-ref="${r.ref}"]`)?.value ?? '', ...tick };
      else if (r.kind === 'timesig') x[r.ref] = { num: q<HTMLInputElement>(`.mt-num[data-ref="${r.ref}"]`)?.value ?? '', den: q<HTMLSelectElement>(`.mt-den[data-ref="${r.ref}"]`)?.value ?? '', ...tick };
      else x[r.ref] = { sf: q<HTMLSelectElement>(`.mt-sf[data-ref="${r.ref}"]`)?.value ?? '' };
    }
    return x;
  };
  const readAdds = (): MetaAdd[] => adds.map((a) => ({ key: a.key, kind: a.kind, tick: q<HTMLInputElement>(`.ma-tick[data-ref="${a.key}"]`)?.value ?? '',
    bpm: q<HTMLInputElement>(`.ma-bpm[data-ref="${a.key}"]`)?.value, num: q<HTMLInputElement>(`.ma-num[data-ref="${a.key}"]`)?.value, den: q<HTMLSelectElement>(`.ma-den[data-ref="${a.key}"]`)?.value }));
  const addRow = (kind: 'tempo' | 'timesig') => {
    const key = `add${++addSeq}`;
    adds.push({ key, kind });
    const div = document.createElement('div');
    div.className = 'row small'; div.dataset.add = key;
    const at = String(e.cursor);
    div.innerHTML = `<b>${kind === 'tempo' ? '＋テンポ' : '＋拍子'}</b> 位置 tick <input class="ma-tick" data-ref="${key}" inputmode="numeric" size="7" value="${at}" aria-label="追加の位置（tick）"> `
      + (kind === 'tempo' ? `♩= <input class="ma-bpm" data-ref="${key}" inputmode="decimal" size="7" value="${round2(tl.bpmAt(e.cursor))}" aria-label="追加のテンポ BPM"> BPM`
        : `<input class="ma-num" data-ref="${key}" inputmode="numeric" size="3" value="${tl.timeSigAt(e.cursor).num}" aria-label="追加の拍子の分子"> / ${denSel('ma-den', key, String(tl.timeSigAt(e.cursor).den))}`)
      + ` <button class="btn small" data-rm="${key}">取り消す</button><div class="mt-out small" data-out="${key}"></div>`;
    $('mtAdds').append(div);
    (div.querySelector(`[data-rm="${key}"]`) as HTMLButtonElement).onclick = () => { adds.splice(adds.findIndex((x) => x.key === key), 1); div.remove(); refresh(); };
    refresh();
  };
  const refresh = () => {
    const plan = planMeta(rows, read(), init, readAdds());
    for (const k of [...rows.map((r) => r.ref), ...adds.map((a) => a.key)]) {
      const out = q<HTMLElement>(`[data-out="${k}"]`);
      if (!out) continue;
      const err = plan.errors[k];
      out.className = `mt-out small ${err ? 'err' : ''}`;
      out.textContent = err ?? (plan.preview[k] && (plan.changes.some((c) => c.ref === k) || k.startsWith('add')) ? `→ ${plan.preview[k]}` : '');
    }
    for (const r of rows) {
      const tin = q<HTMLInputElement>(`.mt-tick[data-ref="${r.ref}"]`);
      const t = tin ? Number(tin.value) : NaN;
      const pos = q<HTMLElement>(`[data-row="${r.ref}"] td`);
      if (pos && tin && Number.isInteger(t) && t >= 0 && String(t) !== String(r.tick)) pos.title = `移動先 ${tl.formatPos(t)}`;
    }
    const msgEl = $('mtMsg');
    msgEl.textContent = o.readOnly ? '読み取り専用で開いているため編集できません' : !plan.valid ? '入力に誤りがあります（各行の理由を確認してください）' : '';
    ok.disabled = o.readOnly || !plan.valid || plan.changes.length === 0;
    return plan;
  };
  $('mtAddTempo').onclick = () => addRow('tempo');
  $('mtAddSig').onclick = () => addRow('timesig');
  body.oninput = () => { refresh(); };
  body.onchange = () => { refresh(); };
  ok.onclick = () => {
    const plan = refresh();
    if (ok.disabled) return;
    const c = e.setMeta(plan.changes);
    if (!c.ok) { $('mtMsg').textContent = `適用しませんでした：${e.lastReject ?? ''}`; render(); return; }
    m.hidden = true; body.oninput = null; body.onchange = null;
    notice(`テンポ・拍子・調号を変更しました（${plan.changes.length}件、改訂 ${c.after.revision}）。↶ で取り消せます。`, false);
    render();
  };
  cancel.onclick = () => { m.hidden = true; body.oninput = null; body.onchange = null; };
  m.hidden = false;
  refresh();
  log.add('ui', 'tempo-sheet', { rows: rows.length, editable: rows.filter((r) => r.editable).length });
}

function showScaleGuide(): void {
  const o = cur as Open;
  const a = eff(o);
  const ui = { scale: scaleOf(a), scaleMode: a.scale.mode };
  const ks = o.editor.timeline.keySigAt(0);
  const opts = Array.from({ length: 12 }, (_, i) => `<option value="${i}" ${i === ui.scale.tonic ? 'selected' : ''}>${pitchClassName(i)}</option>`).join('');
  void confirmSheet(`<h3>スケールガイド</h3>
    <p>現在：主音 <select id="sgTonic">${opts}</select> 種類 <select id="sgKind"><option value="major" ${ui.scale.kind === 'major' ? 'selected' : ''}>${KIND_TEXT.major}</option><option value="minor" ${ui.scale.kind === 'minor' ? 'selected' : ''}>${KIND_TEXT.minor}</option></select>
    モード：<b>${{ off: 'なし', highlight: '光らせる', snap: '吸着' }[ui.scaleMode]}</b></p>
    <ul><li>${MODE_TEXT.off}</li><li>${MODE_TEXT.highlight}</li><li>${MODE_TEXT.snap}</li></ul>
    <p class="note">吸着が効くのは「これから行う入力・音高移動」（ロールの行タップ、修正の▲▼、ドラッグの音高）だけです。切り替えても既存のノートは変わりません。時間方向の移動で音高は変わりません。</p>
    <p class="note">スケール外の音は、キーボードの12音からいつでも入力できます。吸着中に▲▼を半音で動かすときは［半音］を押してください。既存のスケール外音はそのまま表示・編集・保持します。</p>
    <p class="note small">初期値は伴奏の調号（${ks ? keyName(ks.sf, ks.minor) : 'なし'}）からの提案です。調号自体は書き換えません。曲中の調の変化には対応しません（S1）。</p>`, null, true).then(() => {
    const t = document.getElementById('sgTonic') as HTMLSelectElement | null;
    const k = document.getElementById('sgKind') as HTMLSelectElement | null;
    if (t && k) changeAssist('scale', (x) => ({ ...x, scale: { ...x.scale, tonic: Number(t.value), kind: k.value as 'major' | 'minor' } }));
  });
}

function notice(text: string, warn: boolean): void { const n = $('notice'); n.textContent = text; n.className = `notice${warn ? ' warn' : ''}`; }

function esc(s: string): string { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string)); }

function banner(text: string, kind: 'err' | 'warn' | 'info', btn?: string, act?: () => void, tag = ''): void {
  const b = $('banner');
  b.dataset.tag = tag;
  b.hidden = false;
  b.className = `banner ${kind === 'err' ? '' : kind}${kind === 'err' || btn ? ' sticky' : ''}`;
  b.textContent = text;
  if (btn && act) { const x = document.createElement('button'); x.textContent = btn; x.onclick = act; b.append(x); }
  const close = document.createElement('button'); close.textContent = '✕'; close.className = 'icon small';
  close.onclick = () => { b.hidden = true; b.classList.remove('sticky'); };
  b.append(close);
}

/** アプリ内の確認シート（ブラウザの confirm は使わない）。okLabel=null なら閉じるだけ。 */
function confirmSheet(html: string, okLabel: string | null, isHtml = false): Promise<boolean> {
  return new Promise((res) => {
    const m = $('modal');
    const body = $('modalBody');
    if (isHtml || html.startsWith('<')) body.innerHTML = html; else body.textContent = html;
    const btns = $('modalBtns');
    btns.textContent = '';
    const done = (v: boolean) => { m.hidden = true; res(v); };
    if (okLabel) { const ok = document.createElement('button'); ok.className = 'btn primary'; ok.textContent = okLabel; ok.dataset.role = 'ok'; ok.onclick = () => done(true); btns.append(ok); }
    const c = document.createElement('button'); c.className = 'btn'; c.textContent = okLabel ? 'やめる' : '閉じる'; c.dataset.role = 'cancel'; c.onclick = () => done(false); btns.append(c);
    m.hidden = false;
  });
}

// 試験・診断用の読み取り口（PC の開発確認で状態と記録を読む。外部へは送らない）
(window as unknown as { __midiApp: unknown }).__midiApp = {
  get open() { return cur; }, log, get audio() { return audio; }, version: APP_VERSION, build: BUILD_ID, db: DB_NAME, get tab() { return TAB_ID; },
  get store() { return store; },
};

void boot();
