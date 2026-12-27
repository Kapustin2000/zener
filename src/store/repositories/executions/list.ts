// Read-only listing for `observe executions` — the executions read-model this repo's projector
// (src/gateway/executions/projector.ts) materializes from committed child-lifecycle events.
import type { Kysely } from 'kysely';
import type { Database } from '#src/store/index.ts';
import type { ExecutionsDB } from './types.ts';

export type ExecutionSummary = {
  runId: string;
  taskId: string | null;
  agentId: string | null;
  modelId: string;
  role: string;
  state: string;
  attempt: number;
  outcome: string | null;
  paneId: string | null;
  tabId: string | null;
  startedAt: string;
  endedAt: string | null;
  latestSourceEventId: string | null;
};

export type ExecutionsFilter = { taskId?: string; state?: string };

export async function listExecutions(
  db: Kysely<Database>, schema: string, filter: ExecutionsFilter = {},
): Promise<ExecutionSummary[]> {
  let q = db.withSchema(schema).selectFrom('agent_executions')
    .select([
      'id', 'taskId', 'agentId', 'modelId', 'role', 'state', 'attempt', 'outcome',
      'paneId', 'tabId', 'startedAt', 'endedAt', 'latestSourceEventId',
    ])
    .orderBy('startedAt');
  if (filter.taskId !== undefined) q = q.where('taskId', '=', filter.taskId);
  if (filter.state !== undefined) q = q.where('state', '=', filter.state);
  const rows = await q.execute();
  return rows.map((r) => ({
    runId: r.id, taskId: r.taskId, agentId: r.agentId, modelId: r.modelId, role: r.role,
    state: r.state, attempt: r.attempt, outcome: r.outcome,
    paneId: r.paneId, tabId: r.tabId,
    startedAt: r.startedAt.toISOString(), endedAt: r.endedAt ? r.endedAt.toISOString() : null,
    latestSourceEventId: r.latestSourceEventId,
  }));
}

/** True when any agent execution (run/admission) was ever recorded for the task. */
export async function taskHasAgentExecution(db: Kysely<Database>, schema: string, taskId: string): Promise<boolean> {
  const row = await (db as unknown as Kysely<ExecutionsDB>).withSchema(schema).selectFrom('agent_executions').select('id').where('taskId', '=', taskId).limit(1).executeTakeFirst();
  return row !== undefined;
}
