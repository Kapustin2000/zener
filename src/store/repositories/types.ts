// src/store/repositories/types.ts: types shared by the db/repositories modules
// (design decision C1: an exported type imported by another file lives in the module's
// types.ts). taskmgr/ keeps its own taskmgr/types.ts.
//
// Shim inventory: zero moves, zero re-export shims. The types other files import from here:
// AppendEvent (src/store/event-store/leased-session-writer.ts and its test) and
// ChainVerification (src/gateway/reads/postgres-reader.ts); event-stream.ts consumes the
// rest in-module. No re-export shims are needed or kept — nothing was moved out of the
// top-level siblings (event-stream.ts / registry-sql.ts / registry-kysely.ts declare none
// of these), and RegistrySqlClient stays in registry-sql.ts (no importer in another file).
import type { DB } from '../generated/kysely-types.ts';
import type { Redactable } from '#src/store/guard/redaction.ts';
import type { Correlation, Delivery, EventType } from '#src/store/guard/types.ts';

/** Column values of one event_stream row, excluding Postgres-assigned streamId and importManifestId. */
export interface EventStreamRowValues {
  sessionId: string; sessionSeq: number; id: string; schemaVersion: number;
  recordedAt: string; sourceAt: string | null; eventType: string; agentId: string; hostId: string;
  runId: string | null; taskId: string | null;
  rawEventBytes: Buffer; rawEventSha256: Buffer; previousEventSha256: Buffer | null; eventSha256: Buffer | null;
  redactionApplied: false; redactionCount: 0; redactionKinds: '[]';
}

// --- event_stream (event-stream.ts) --------------------------------------------------------

/**
 * Schema-less table map for the typed builder (same pattern as taskmgr/types.ts): the generated
 * keys are qualified to the default `store`, while the evidence schema is runtime-configurable
 * (a disposable one per test). event-stream.ts's eventStreamTrx()/eventStreamDb() are the only
 * casts; `.withSchema(schema)` then prints the caller's schema.
 */
export type EventStreamDB = {
  event_stream: DB['event_stream'];
  import_manifests: DB['import_manifests'];
};

/** One event to append to a session (Postgres assigns the session seq). Envelope keys stay snake_case (decision A1). Moved from persistence/sql/repository.ts. */
export interface AppendEvent {
  session_id: string;
  event_type: EventType;
  agent_id: string;
  host_id: string;
  correlation?: Correlation;
  payload: Redactable;
  delivery: Delivery;
  run_id?: string; task_id?: string; product_id?: string; project_id?: string;
  prd_id?: string; epic_id?: string; story_id?: string; source_at?: string; recorded_at?: string;
}

/** Provenance recorded in a writer's import_manifest row. */
export interface WriterIdentity { pid: number; host: string; started_at: string }

/** Highest committed seq of one session. */
export interface SessionTail { session_id: string; tail: number }

/** One committed row of a session as exact raw bytes. */
export interface SessionRawRow { session_seq: number; raw: Buffer }

export interface ChainIssue { streamId: number; problem: string }
export interface ChainVerification { ok: boolean; head: string; issues: ChainIssue[]; rowCount: number }
