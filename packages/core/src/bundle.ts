// プロジェクトの束：project.json ＋ song.mid ＋ source/acc.mid（設計 §4.1〜§4.3、§4.7）。
// PC の試験ではファイル名→バイト列の対応として扱う。保存領域・zip・排他・救出は実装しない（S0-2 以降）。
import { readSmf } from './smf.ts';
import type { SmfRead } from './smf.ts';
import { decodeManagedTrack } from './managed.ts';
import type { ManagedNote, ManagedTrack } from './managed.ts';
import type { Issue } from './issues.ts';
import { sha256Hex } from './sha256.ts';
import { utf8Decode, utf8Encode } from './utf8.ts';
import { _extraStore, _make, exportSong, selfCheck, sortNotes, sourceBytes, editedSourceBytes, metaInvariantProblems } from './project.ts';
import { decodeEdits, parseAddRef } from './meta.ts';
import type { SourceMetaEdit } from './meta.ts';
import { checkAssist, normalizeAssist } from './assist.ts';
import type { AssistSettings } from './assist.ts';
import type { Project, SelfCheck } from './project.ts';

export const FORMAT_NAME = 'midi-design-project';   // 設計 §4.8 の仮称（試験上の使用。正式名ではない）
/** 形式番号「大.小.修」（J15・設計 §4.8）。形式 0.2.0 で小番号を上げた（K-1・B-1。テンポ・拍子・調号の編集の構造化と assist 項目の追加）。 */
export const FORMAT_VERSION = '0.2.0';
export const SUPPORTED_MAJOR = 0;
export const FILE_JSON = 'project.json';
export const FILE_SONG = 'song.mid';
export const FILE_SOURCE = 'source/acc.mid';

export type BundleFiles = Readonly<Record<string, Uint8Array>>;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

export function parseVersion(v: unknown): [number, number, number] | null {
  if (typeof v !== 'string') return null;
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * 移行の境界。読み込んだ JSON を本版の構造へ移す。0.1.0 → 0.2.0 は項目の追加（assist）だけなので恒等変換（assist が無ければ null＝旧データ）。
 * 新しい小番号・修番号の未知項目は捨てずに残す。未知の大番号は呼び出し前に拒否する。
 */
export function migrateProjectJson(doc: Obj): Obj {
  return doc;
}

/** 既存のオブジェクトの既知の項目だけを上書きする（未知の項目と順序を保つ）。 */
function assign(base: Json | undefined, known: Obj): Obj {
  const o: Obj = isObj(base) ? base : {};
  for (const [k, v] of Object.entries(known)) o[k] = v;
  return o;
}

function maxVersion(a: string, b: unknown): string {
  const x = parseVersion(a) as [number, number, number];
  const y = parseVersion(b);
  if (!y || y[0] !== x[0]) return a;
  return (y[1] > x[1] || (y[1] === x[1] && y[2] > x[2])) ? (b as string) : a;
}

/** project.json の内容を作る（決定的。キー順は既存の順、新規は定義順）。 */
export function buildProjectJson(p: Project, songSha: string): Obj {
  const doc: Obj = clone((_extraStore.get(p) as Obj | undefined) ?? {});
  const h = p.source.header as NonNullable<SmfRead['header']>;
  const src = p.source;
  doc.format = FORMAT_NAME;
  doc.formatVersion = maxVersion(FORMAT_VERSION, doc.formatVersion);
  doc.project = assign(doc.project, { id: p.meta.id, title: p.meta.title, createdAt: p.meta.createdAt, modifiedAt: p.meta.modifiedAt, revision: p.revision });
  doc.midi = assign(doc.midi, { file: FILE_SONG, sha256: songSha, smfFormat: h.format, division: h.division });
  doc.source = assign(doc.source, { file: FILE_SOURCE, sha256: src.sha256, originalName: p.sourceName,
    trackCount: src.tracks.length, chunkCount: src.chunks.length, inputClass: src.classification.inputClass,
    reasons: [...src.classification.reasons] });
  doc.ids = assign(doc.ids, { nextNoteSeq: p.ids.nextNoteSeq, nextTrackSeq: p.ids.nextTrackSeq });
  // 支援設定（0.2.0）。旧データ（null）は書かない（読み込んだ JSON に無い項目を勝手に作らない。最初の設定変更で核が書く）
  if (p.assist) doc.assist = normalizeAssist(p.assist) as unknown as Json;
  const oldTracks = Array.isArray(doc.tracks) ? doc.tracks : [];
  const tracks: Json[] = [];
  for (const t of src.tracks) {
    const old = oldTracks.find((x) => isObj(x) && x.role === 'source' && x.index === t.trackIndex);
    const chunk = src.chunks[t.chunkIndex];
    tracks.push(assign(clone(old), { index: t.trackIndex, role: 'source', chunkSha256: chunk.sha256 }));
  }
  for (const [i, t] of p.managed.entries()) {
    const old = oldTracks.find((x) => isObj(x) && x.role === 'managed' && x.trackId === t.trackId) as Obj | undefined;
    const oldIdx = old && Array.isArray(old.noteIndex) ? old.noteIndex : [];
    const noteIndex: Json[] = sortNotes(t.notes).map((n) => {
      const o = clone(oldIdx.find((x) => isObj(x) && x.id === n.id)) as Obj | undefined;
      const e = assign(o, { id: n.id, tick: n.tick, dur: n.dur, pitch: n.pitch, vel: n.vel });
      if (n.idBinding) e.idBinding = n.idBinding; else delete e.idBinding;
      return e;
    });
    tracks.push(assign(clone(old), { index: src.tracks.length + i, role: 'managed', trackId: t.trackId, name: t.name,
      channel: t.channel, program: t.program, noteIndex }));
  }
  doc.tracks = tracks;
  if (!('proposals' in doc)) doc.proposals = [];   // S2 の予約枠（S0 は空）
  if (!('decisions' in doc)) doc.decisions = [];
  return doc;
}

export interface BundleResult {
  readonly ok: boolean;
  readonly files: BundleFiles | null;
  readonly revision: number;
  readonly songSha256: string | null;
  readonly selfCheck: SelfCheck;
  readonly issues: readonly Issue[];
}

/** 束を作る。song.mid は書き出しと同じ直列化・自己検証を通す。作った束を読み戻して照合する。 */
export function serializeBundle(p: Project): BundleResult {
  const ex = exportSong(p);
  if (!ex.ok || !ex.bytes) return { ok: false, files: null, revision: p.revision, songSha256: null, selfCheck: ex.selfCheck, issues: ex.issues };
  const doc = buildProjectJson(p, ex.sha256 as string);
  const json = utf8Encode(JSON.stringify(doc, null, 2) + '\n');
  const files: BundleFiles = { [FILE_JSON]: json, [FILE_SONG]: ex.bytes, [FILE_SOURCE]: sourceBytes(p) };
  const back = loadBundle(files);
  const same = back.ok && back.status === 'restored' && !!back.project && sameState(p, back.project);
  if (!same) {
    return { ok: false, files: null, revision: p.revision, songSha256: null, selfCheck: ex.selfCheck,
      issues: [{ code: 'E-BUNDLE-ROUNDTRIP', class: 'protection', severity: 'error', target: null,
        message: '作った束を読み戻すと同じ状態にならない', expected: 'restored', actual: back.status }] };
  }
  return { ok: true, files, revision: p.revision, songSha256: ex.sha256, selfCheck: ex.selfCheck, issues: [] };
}


/**
 * 束の読み戻しの照合。原本メタの編集は MIDI が正本なので、編集の記録の形（追加の参照 a<k> の番号・移動と削除＋追加の区別）ではなく、
 * 編集を反映した原本のバイト列で比べる。
 */
function sameState(a: Project, b: Project): boolean {
  const key = (p: Project) => JSON.stringify({ rev: p.revision, ids: p.ids, meta: p.meta,
    m: p.managed.map((t) => ({ ...t, notes: sortNotes(t.notes) })), assist: p.assist ? normalizeAssist(p.assist) : null });
  const ea = editedSourceBytes(a), eb = editedSourceBytes(b);
  return key(a) === key(b) && a.source.sha256 === b.source.sha256 && ea.length === eb.length && ea.every((x, i) => x === eb[i]);
}

export type LoadStatus = 'restored' | 'midi-wins' | 'needs-decision' | 'rejected';

export interface IdBindingReport {
  readonly trackId: string;
  readonly exact: readonly string[];        // 値の完全一致で引き継いだ（推定対応）
  readonly tickPitch: readonly string[];    // tick・音高の一致で引き継いだ（推定対応）
  readonly newIds: readonly string[];
  readonly retired: readonly string[];      // 消えた ID（欠番）
}

export interface LoadResult {
  readonly ok: boolean;
  readonly status: LoadStatus;
  readonly project: Project | null;
  readonly issues: readonly Issue[];
  readonly bindings: readonly IdBindingReport[];
}

const issue = (code: string, cls: Issue['class'], message: string, expected: unknown = null, actual: unknown = null): Issue =>
  ({ code, class: cls, severity: 'error', target: null, message, expected, actual });

/** 束を読み込む。§4.3 の同期の規則。曖昧な対応は確定対応にしない。 */
export function loadBundle(files: BundleFiles): LoadResult {
  const fail = (status: LoadStatus, ...issues: Issue[]): LoadResult => ({ ok: false, status, project: null, issues, bindings: [] });
  const jb = files[FILE_JSON], song = files[FILE_SONG], srcB = files[FILE_SOURCE];
  if (!jb || !song || !srcB) return fail('rejected', issue('E-BUNDLE-MISSING', 'request', '束のファイルが足りない', [FILE_JSON, FILE_SONG, FILE_SOURCE], Object.keys(files)));
  const text = utf8Decode(jb);
  let parsed: unknown;
  try { parsed = text === null ? undefined : JSON.parse(text); } catch { parsed = undefined; }
  if (!isObj(parsed)) return fail('rejected', issue('E-JSON', 'validity', 'project.json が JSON オブジェクトとして読めない'));
  if (parsed.format !== FORMAT_NAME) return fail('rejected', issue('E-FORMAT-NAME', 'validity', '形式名が違う', FORMAT_NAME, parsed.format));
  const ver = parseVersion(parsed.formatVersion);
  if (!ver) return fail('rejected', issue('E-FORMAT-VERSION', 'validity', 'formatVersion が「大.小.修」でない', 'N.N.N', parsed.formatVersion));
  if (ver[0] !== SUPPORTED_MAJOR) return fail('rejected', issue('E-FORMAT-MAJOR', 'validity', '未知の大番号', SUPPORTED_MAJOR, ver[0]));
  const doc = migrateProjectJson(parsed);
  const pj = doc.project, mj = doc.midi, sj = doc.source, ij = doc.ids;
  if (!isObj(pj) || !isObj(mj) || !isObj(sj) || !isObj(ij) || !Array.isArray(doc.tracks)
    || typeof pj.revision !== 'number' || typeof ij.nextNoteSeq !== 'number' || typeof ij.nextTrackSeq !== 'number') {
    return fail('rejected', issue('E-JSON-SHAPE', 'validity', 'project.json の必須項目が足りない'));
  }
  const srcRead = readSmf(srcB);
  if (srcRead.sha256 !== sj.sha256) {
    return fail('needs-decision', issue('E-SOURCE-CHANGED', 'request', '原本（source/acc.mid）が記録と違う。自動では採用しない', sj.sha256, srcRead.sha256));
  }
  if (srcRead.classification.inputClass === 'reject') return fail('rejected', issue('E-INPUT-REJECTED', 'protection', '原本が拒否される入力'));
  const managedJson = (doc.tracks as Json[]).filter((t): t is Obj => isObj(t) && t.role === 'managed');
  const meta = { id: String(pj.id), title: String(pj.title), createdAt: String(pj.createdAt), modifiedAt: String(pj.modifiedAt) };
  const songSha = sha256Hex(song);
  const songRead = readSmf(song);
  // 支援設定（0.2.0 の assist）。無ければ旧データ（null）。あれば形・値域を検査し、不正なら取り込まない
  let assist: AssistSettings | null = null;
  if ('assist' in doc) {
    const bad = checkAssist(doc.assist);
    if (bad.length) return fail('rejected', issue('E-ASSIST', 'validity', `project.json の assist が不正（${bad.map((x) => x.message).join('／')}）`, null, doc.assist));
    assist = normalizeAssist(doc.assist as unknown as AssistSettings);
  }
  // 原本部分の照合（MIDI の中の既存チャンク）。原本と同じ数・順のチャンクで、差は「トラック数欄」と「編集可能なテンポ・拍子・調号イベント」だけを許す
  // （原本チャンク方式）。差から原本メタ編集の記録を復元し（decodeEdits：復元した記録で作り直してバイト一致を確かめる）、値域・位置を確かめる。
  const nSrc = srcRead.chunks.length;
  const k = songRead.chunks.length - nSrc;
  let srcPartOk = k >= 0 && !!songRead.header;
  let metaEdits: SourceMetaEdit[] = [];
  let srcEnd = srcB.length;
  if (srcPartOk) {
    const lastSrc = songRead.chunks[nSrc - 1];
    srcEnd = nSrc === 0 ? 8 + (songRead.header as NonNullable<SmfRead['header']>).headerLength : lastSrc.offset + 8 + lastSrc.dataLength;
    if (srcRead.trailing) srcEnd = srcB.length;   // 余りのある原本（保全のみ）は位置で比べる
    const part = song.subarray(0, srcEnd);
    let same = part.length === srcB.length;
    for (let i = 0; same && i < srcB.length; i++) if (i !== 10 && i !== 11 && part[i] !== srcB[i]) same = false;
    if (!same) {
      const d = decodeEdits(srcB, srcRead, part);
      if ('error' in d) srcPartOk = false;
      else {
        metaEdits = d.edits;
        const seqMax = metaEdits.reduce((m, e) => Math.max(m, parseAddRef(e.ref) ?? 0), 0);
        const probe = _make({ meta: { id: '', title: '', createdAt: '', modifiedAt: '' }, revision: 0, persistedRevision: null, sourceName: '', source: srcRead,
          managed: [], ids: { nextNoteSeq: 1, nextTrackSeq: 1 }, sourceMetaEdits: metaEdits, metaSeq: seqMax + 1, assist: null }, srcB.slice(), undefined);
        if (metaInvariantProblems(probe, metaEdits, seqMax + 1).length) srcPartOk = false;
      }
    }
  }
  if (!srcPartOk) return fail('needs-decision', issue('E-SOURCE-TRACKS-CHANGED', 'request', 'song.mid の伴奏部分が原本と違う（伴奏が変わった）。自動では採用しない'));
  const appended = songRead.chunks.slice(nSrc);
  if (songRead.classification.inputClass === 'reject' || appended.some((c) => !c.isTrack) || songRead.trailing && srcRead.classification.inputClass === 'accept') {
    return fail('needs-decision', issue('E-SONG-STRUCTURE', 'request', 'song.mid の追加部分が管理トラックの形でない'));
  }
  if (appended.length !== managedJson.length) {
    return fail('needs-decision', issue('E-MANAGED-COUNT', 'request', '管理トラックの本数が記録と違う', managedJson.length, appended.length));
  }
  const decoded = appended.map((c) => decodeManagedTrack(songRead.tracks.find((t) => t.chunkIndex === c.index) as SmfRead['tracks'][number]));
  const badDec = decoded.findIndex((d) => !d.ok || d.name === null || !/^[\x20-\x7e]+$/.test(d.name));
  if (badDec >= 0) return fail('needs-decision', issue('E-MANAGED-UNREADABLE', 'request', '管理トラックを読み戻せない', null, decoded[badDec].problems));
  const hashMatch = songSha === mj.sha256;
  let seq = ij.nextNoteSeq as number;
  const managed: ManagedTrack[] = [];
  const bindings: IdBindingReport[] = [];
  for (const [i, tj] of managedJson.entries()) {
    const d = decoded[i];
    const idx = (Array.isArray(tj.noteIndex) ? tj.noteIndex : []).filter(isObj);
    const trackId = String(tj.trackId);
    const channel = d.channel ?? (typeof tj.channel === 'number' ? tj.channel : 3);
    if (hashMatch) {
      // 確定対応：noteIndex から ID を復元。値は MIDI と一致することを確かめる。
      const want = d.notes.map((n) => `${n.tick}:${n.dur}:${n.pitch}:${n.vel}`).join(' ');
      const notes: ManagedNote[] = sortNotes(idx.map((x) => ({ id: String(x.id), tick: Number(x.tick), dur: Number(x.dur), pitch: Number(x.pitch), vel: Number(x.vel),
        ...(x.idBinding === 'inferred' ? { idBinding: 'inferred' as const } : {}) })));
      const got = notes.map((n) => `${n.tick}:${n.dur}:${n.pitch}:${n.vel}`).join(' ');
      if (want !== got || d.name !== tj.name || d.program !== (tj.program ?? null)) {
        return fail('needs-decision', issue('E-NOTEINDEX-MISMATCH', 'validity', 'song.mid のハッシュは一致するが noteIndex が MIDI と合わない'));
      }
      managed.push({ trackId, name: d.name as string, channel, program: d.program, notes });
      continue;
    }
    // MIDI が勝つ：値の一致で ID を引き継ぐ（推定対応）。
    const remainOld = idx.map((x) => ({ id: String(x.id), tick: Number(x.tick), dur: Number(x.dur), pitch: Number(x.pitch), vel: Number(x.vel) }));
    const assigned: (string | null)[] = d.notes.map(() => null);
    const exact: string[] = [], tp: string[] = [], newIds: string[] = [];
    for (const [j, n] of d.notes.entries()) {
      const m = remainOld.findIndex((o) => o.tick === n.tick && o.dur === n.dur && o.pitch === n.pitch && o.vel === n.vel);
      if (m >= 0) { assigned[j] = remainOld[m].id; exact.push(remainOld[m].id); remainOld.splice(m, 1); }
    }
    for (const [j, n] of d.notes.entries()) {
      if (assigned[j]) continue;
      const m = remainOld.findIndex((o) => o.tick === n.tick && o.pitch === n.pitch);
      if (m >= 0) { assigned[j] = remainOld[m].id; tp.push(remainOld[m].id); remainOld.splice(m, 1); }
    }
    const notes: ManagedNote[] = d.notes.map((n, j) => {
      if (assigned[j]) return { id: assigned[j] as string, ...n, idBinding: 'inferred' as const };
      const id = `n${seq++}`;
      newIds.push(id);
      return { id, ...n };
    });
    managed.push({ trackId, name: d.name as string, channel, program: d.program, notes: sortNotes(notes) });
    bindings.push({ trackId, exact, tickPitch: tp, newIds, retired: remainOld.map((o) => o.id) });
  }
  const project = _make({
    meta, revision: hashMatch ? pj.revision as number : (pj.revision as number) + 1,
    persistedRevision: hashMatch ? pj.revision as number : null,
    sourceName: String(sj.originalName ?? 'acc.mid'), source: srcRead, managed,
    ids: { nextNoteSeq: seq, nextTrackSeq: ij.nextTrackSeq as number }, sourceMetaEdits: metaEdits,
    metaSeq: metaEdits.reduce((m, e) => Math.max(m, parseAddRef(e.ref) ?? 0), 0) + 1, assist,
  }, srcB.slice(), clone(doc));
  if (!hashMatch) {
    const sc = selfCheck(project, song);
    if (!sc.ok) return fail('needs-decision', issue('E-SONG-RECONCILE', 'validity', 'MIDI から作り直した状態が song.mid と一致しない', null, sc.items.filter((x) => !x.ok)));
  }
  const issues: Issue[] = hashMatch ? [] : [{ code: 'W-MIDI-WINS', class: 'advice', severity: 'warning', target: null,
    message: 'song.mid が記録と違うため MIDI を正とした。値の一致で引き継いだ ID は推定対応（要再確認）', expected: mj.sha256, actual: songSha }];
  return { ok: true, status: hashMatch ? 'restored' : 'midi-wins', project, issues, bindings };
}
