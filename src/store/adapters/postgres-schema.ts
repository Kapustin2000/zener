// Moved from harness/persistence/postgres/postgres-schema.ts (S25/S26 db
// restructure, FILE 2) — move-only, pure constants,
// no behavior change. Every importer's path was updated to this location.
//
// Dependency-free Postgres target representation. JSONL remains runtime authority.
//
// Decision: identity uniqueness
// is `unique nulls not distinct` so two UNKNOWN rows for one dimension collide —
// the pre-ruling `unique (dimension, presence, value)` silently accepted them.
// PostgreSQL >= 15 is therefore REQUIRED. The requirement lives in the machine-
// readable POSTGRES_SCHEMA_MIN_MAJOR_VERSION below (gated fail-closed by
// postgresMajorSatisfiesSchema), never only in prose. The unchosen Option B
// functional-index fallback must not reappear. Server-side enforcement remains
// named gap G2: open.

import type { SchemaQueryable } from './types.ts';
export type { SchemaQueryable } from './types.ts';

/** Minimum PostgreSQL major version POSTGRES_SCHEMA_SQL requires (UNIQUE NULLS NOT DISTINCT). */
export const POSTGRES_SCHEMA_MIN_MAJOR_VERSION = 15;

/** Fail-closed version gate: refuses pre-15 majors and any unknown/unparseable version. */
export function postgresMajorSatisfiesSchema(major: number): boolean {
  return Number.isSafeInteger(major) && major >= POSTGRES_SCHEMA_MIN_MAJOR_VERSION;
}

// Columns are camelCase (migration 20260924180000_camelcase_columns); every camelCase
// identifier is double-quoted, since Postgres folds an unquoted identifier to lowercase.
// Kept column-for-column equal to the migrated production store tables. CHECK constraints
// are named explicitly: the rename migration kept production's original snake_case CHECK names,
// and Postgres would otherwise derive new ones from the camelCase columns.
export const POSTGRES_SCHEMA_SQL = `
create table event_stream (
  "streamId" bigint generated always as identity,
  "sessionId" text not null, "sessionSeq" integer not null constraint event_stream_session_seq_check check ("sessionSeq" >= 1),
  "id" text primary key, "schemaVersion" integer not null, "recordedAt" timestamptz not null,
  "sourceAt" timestamptz, "eventType" text not null, "agentId" text not null, "hostId" text not null,
  "runId" text, "taskId" text, "rawEventBytes" bytea not null, "rawEventSha256" bytea not null,
  "previousEventSha256" bytea, "eventSha256" bytea, "redactionApplied" boolean not null,
  "redactionCount" integer not null constraint event_stream_redaction_count_check check ("redactionCount" >= 0), "redactionKinds" jsonb not null,
  "importManifestId" bigint not null, unique ("sessionId", "sessionSeq")
);
create table import_manifests (
  "id" bigint generated always as identity constraint import_manifest_pkey primary key, "sourceKind" text not null constraint import_manifest_source_kind_check check ("sourceKind" = 'jsonl'),
  "selectionJson" jsonb not null, "entriesSha256" bytea not null, "sourceEventCount" bigint not null,
  "sourceByteCount" bigint not null, "createdAt" timestamptz not null,
  status text not null constraint import_manifest_status_check check (status in ('staged','verified','published','quarantined'))
);
create table identity_values (
  "id" bigint generated always as identity constraint identity_value_pkey primary key,
  dimension text not null, presence text not null constraint identity_value_presence_check check (presence in ('UNKNOWN','SUPPLIED')),
  value text, constraint identity_value_dimension_presence_value_key unique nulls not distinct (dimension, presence, value),
  constraint identity_value_check check ((presence = 'UNKNOWN' and value is null) or (presence = 'SUPPLIED' and value is not null))
);
create table identity_for_events (
  "eventId" text not null constraint "identity_for_event_eventId_fkey" references event_stream("id"), dimension text not null,
  "identityValueId" bigint not null constraint "identity_for_event_identityValueId_fkey" references identity_values("id"),
  constraint identity_for_event_pkey primary key ("eventId", dimension)
);
alter table event_stream add constraint event_stream_import_manifest_fkey foreign key ("importManifestId") references import_manifests("id") on delete restrict;
create unique index import_manifests_entries_sha256_uq on import_manifests("entriesSha256");
create or replace function append_only_violation() returns trigger language plpgsql as $$
begin raise exception 'append_only_violation: % rows cannot be updated or deleted', TG_TABLE_NAME using errcode = 'P0001'; end;
$$;
create trigger trg_event_stream_append_only before update or delete on event_stream for each row execute function append_only_violation();
create trigger trg_identity_values_append_only before update or delete on identity_values for each row execute function append_only_violation();
create trigger trg_identity_for_events_append_only before update or delete on identity_for_events for each row execute function append_only_violation();
`;

/**
 * Create the event-store tables in `schema` (idempotent). Production store DDL is owned by
 * src/prisma/migrations; this is the disposable-schema setup live tests and evidence scripts
 * use. It comes without the JSONL-daemon
 * checkpoint tables (migration_file_state, migration_progress), which no remaining code reads.
 * Leaves the connection's search_path set to `schema`, as before.
 */
export async function ensureSchema(c: SchemaQueryable, schema: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`unsafe schema: ${schema}`);
  await c.query(`create schema if not exists "${schema}"`);
  await c.query(`set search_path to "${schema}"`);
  const exists = await c.query("select to_regclass('event_stream') as name");
  if (!exists.rows[0]!.name) await c.query(POSTGRES_SCHEMA_SQL);
  await c.query('create unique index if not exists import_manifests_entries_sha256_uq on import_manifests("entriesSha256")');
}
