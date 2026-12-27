// `taskmgr.task_state_event` (groups this with `task`, since
// its only writer is transition-task.ts). Covers both the old repository.ts `transition()`
// insert and the CLI `taskmgr task events` query that used to live inline in
// cli/commands/taskmgr.ts (raw `qschema()` string SQL — house rule: all SQL under
// src/store/repositories/, and via the typed builder, not a raw string).
import type { Insertable, Transaction } from 'kysely';
import type { Database } from '#src/store/index.ts';
import { taskmgrTrx } from './schema.ts';
import type { TaskmgrDB } from './types.ts';
import { unwrapTransaction } from '#src/store/kysely/utils/unwrap-transaction.ts';
import { toJsonb } from '#src/store/kysely/utils/jsonb.ts';

export async function listTaskStateEventsForEntityTrx(trx: Transaction<Database>, schema: string, entityKind: string, entityId: string) {
  return taskmgrTrx(trx, schema)
    .selectFrom('task_state_events')
    .selectAll()
    .where('entityKind', '=', entityKind)
    .where('entityId', '=', entityId)
    .orderBy('recordedAt')
    .orderBy('id')
    .execute();
}
export const listTaskStateEventsForEntity = unwrapTransaction(listTaskStateEventsForEntityTrx);
