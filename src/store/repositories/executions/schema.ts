// composition-v2 Phase 3: `agent_executions` lives in the SAME consolidated public-schema group
// as taskmgr/agents/event_stream (v8 phase1_consolidate_public). Reusing `taskmgrSchema()`'s
// resolver/guard here — same rationale as src/store/repositories/agents/schema.ts — keeps the
// "one schema, runtime-configurable for tests" story single-sourced instead of a third env knob.
import { taskmgrSchema } from '#src/store/repositories/taskmgr/schema.ts';
import type { QueryCreator, Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import type { ExecutionsDB } from './types.ts';

export const executionsSchema = taskmgrSchema;

/** Same cast-and-`.withSchema()` pattern as `taskmgrTrx()`/`agentsTrx()` — see taskmgrTrx's header for why the cast is safe. */
export function executionsTrx(trx: Transaction<Database>, schema: string): QueryCreator<ExecutionsDB> {
  return (trx as unknown as QueryCreator<ExecutionsDB>).withSchema(schema);
}
