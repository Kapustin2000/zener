// Exported adapter types imported by files outside src/store/adapters:
// - Env: src/store/index.ts, src/store/event-store/types.ts, src/store/store-authority.ts,
//   src/orchestration/{observe,dispatch,schedule}, and src/gateway/{admission,composition}.
// - LiveSchemaHandle: src/store/adapters/postgres-live-schema.test.ts (via origin shim).
// - SchemaQueryable: src/store/adapters/postgres-schema.test.ts (via origin shim).
import type { Client } from 'pg';

export type Env = Record<string, string | undefined>;

export interface LiveSchemaHandle {
  client: Client;
  schema: string;
  serverVersion: string;
  major: number | null;
  /** Drops the per-run namespace (best effort) and closes the connection. Never throws. */
  close(): Promise<void>;
}

/** Minimal connection shape ensureSchema needs (pg.Client, pg.PoolClient and pg.Pool all satisfy it). */
export interface SchemaQueryable {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}
