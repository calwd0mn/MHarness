/** Node.js 后端装配 Session、持久化与恢复的入口。 */
export { createPersistedSession, readPersistedSessionHistory } from "./api/use-cases.ts";
export type { CreatePersistedSessionOptions, SessionCreationResult } from "./api/use-cases.ts";
export { OwnershipConflictError, SessionPersistence } from "./persistence.ts";
export type {
  SessionAccess,
  SessionHandle,
  SessionHandleBindOptions,
  SessionPersistenceCreateOptions,
  SessionPersistenceSnapshot,
} from "./persistence.ts";
export { ManagedSessionHandle } from "./handle-binding.ts";
export { SessionProjectionCoordinator } from "./projection-coordinator.ts";
export { isOwnInboxEnqueue } from "./list-metadata.ts";
export type { SessionProjectionCoordinatorOptions } from "./projection-coordinator.ts";
export { SessionProjectionStore } from "./projection.ts";
export type { SessionListMetadata, SessionProjectionRecord } from "./projection.ts";
export { MemorySessionPersistence, MemorySessionProjectionStore } from "./memory-persistence.ts";
export {
  exportSessionJsonl,
  exportSessionJsonlLines,
  formatSessionJsonlEvent,
  formatSessionJsonlHeader,
  importSessionJsonl,
  parseSessionJsonl,
} from "./jsonl.ts";
export type { ExportSessionJsonlOptions, ParsedSessionJsonl } from "./jsonl.ts";
export { projectInterruptedSession, recoverInterruptedSession } from "./recovery.ts";
export {
  collectReferencedAttachmentIds,
  collectReferencedAttachments,
  Session,
  SessionStore as MemorySessionStore,
} from "./session.ts";
export type { ReferencedAttachment } from "./session.ts";
export { selectForkCut } from "./fork.ts";
export { isValidSessionId } from "./session-id.ts";
export { sessionPositionSchema, snapshotSessionEvent, snapshotSessionJson } from "./events.ts";
export type { SessionCommitBatchOptions, SessionCommitter, SessionHeader, SurfaceNode } from "./session.ts";
export {
  assertValidSubagentHeader,
  freezeSubagentHeader,
  isSubagentProfile,
  isSubagentSessionHeader,
} from "./subagent-header.ts";
export type { SubagentProfile, SubagentSessionHeader } from "./subagent-header.ts";
export type { SessionAppendInput, SessionEvent } from "./events.ts";
export { fitSurfaceToolPrefix, indexSurfaceToolGroups, isCompleteSurfaceToolRange } from "./surface-tool-pairs.ts";
