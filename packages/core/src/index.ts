// 核の公開入口（S0-1。その後の拡張で modify・delete・編集セッション、テンポ・拍子の値の編集、
// テンポ・拍子の追加・削除・移動、調号の値、ベロシティ、トラック作成の履歴、modifiedAt、支援設定を追加。外部公開 API の安定化は S3）。
export { sha256Hex } from './sha256.ts';
export { readSmf, readVlq, parseTrackData } from './smf.ts';
export type { SmfRead, Classification, InputClass, ReasonCode, ChunkInfo, SmfEvent, TrackParse, TempoPoint, HeaderInfo } from './smf.ts';
export { serializeManagedTrack, decodeManagedTrack, checkNoteValue, MAX_END_TICK } from './managed.ts';
export type { ManagedTrack, ManagedNote, NoteValue, DecodedManaged } from './managed.ts';
export type { Issue, IssueClass, Severity, OpResult, OpStatus, CoreResult } from './issues.ts';
export {
  CORE_VERSION, importSource, createManagedTrack, applyOperations, exportSong, serializeSong, selfCheck,
  markPersisted, sourceBytes, sourceChannels, sortNotes, editedSource, editedSourceBytes, sourceMetaEvents, commitAssist, nowProblem,
} from './project.ts';
export type { Project, ProjectMeta, ImportResult, TrackOptions, ProjectResult, Operation, ExportResult, ExportHooks, SelfCheck, SourceMetaEvent } from './project.ts';
// 原本のテンポ・拍子イベントの値の編集（原本チャンク方式）
export { META_TEMPO, META_TIMESIG, META_KEYSIG, MAX_US_PER_QUARTER, TIMESIG_DENOMINATORS, KEYSIG_MIN, KEYSIG_MAX, TIMESIG_AUX_DEFAULT, ADD_TRACK, tempoOf, timeSigOf, keySigOf, parseRef, parseAddRef } from './meta.ts';
export type { SourceMetaEdit, TempoValue, TimeSigValue, KeySigValue } from './meta.ts';
export { checkAssist, normalizeAssist, sameAssist } from './assist.ts';
export type { AssistSettings, ScaleModeSetting, ScaleKindSetting } from './assist.ts';
export {
  createEditSession, sessionApply, sessionUndo, sessionRedo, sessionCreateTrack, sessionSetAssist, sessionMarkPersisted, sessionProject, sessionHistory,
} from './session.ts';
export type { EditSession, SessionResult, HistoryInfo, HistoryHooks, Clock } from './session.ts';
export {
  FORMAT_NAME, FORMAT_VERSION, FILE_JSON, FILE_SONG, FILE_SOURCE, serializeBundle, loadBundle, buildProjectJson,
  migrateProjectJson, parseVersion,
} from './bundle.ts';
export type { BundleFiles, BundleResult, LoadResult, LoadStatus, IdBindingReport } from './bundle.ts';
