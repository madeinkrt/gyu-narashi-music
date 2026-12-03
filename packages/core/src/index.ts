// 核の公開入口（S0-1。外部公開 API の安定化は S3）。
export { sha256Hex } from './sha256.ts';
export { readSmf, readVlq, parseTrackData } from './smf.ts';
export type { SmfRead, Classification, InputClass, ReasonCode, ChunkInfo, SmfEvent, TrackParse, TempoPoint, HeaderInfo } from './smf.ts';
export { serializeManagedTrack, decodeManagedTrack, checkNoteValue, MAX_END_TICK } from './managed.ts';
export type { ManagedTrack, ManagedNote, NoteValue, DecodedManaged } from './managed.ts';
export type { Issue, IssueClass, Severity, OpResult, OpStatus, CoreResult } from './issues.ts';
export {
  CORE_VERSION, importSource, createManagedTrack, applyOperations, exportSong, serializeSong, selfCheck,
  markPersisted, sourceBytes, sourceChannels, sortNotes,
} from './project.ts';
export type { Project, ProjectMeta, ImportResult, TrackOptions, ProjectResult, Operation, ExportResult, ExportHooks, SelfCheck } from './project.ts';
export {
  FORMAT_NAME, FORMAT_VERSION, FILE_JSON, FILE_SONG, FILE_SOURCE, serializeBundle, loadBundle, buildProjectJson,
  migrateProjectJson, parseVersion,
} from './bundle.ts';
export type { BundleFiles, BundleResult, LoadResult, LoadStatus, IdBindingReport } from './bundle.ts';
