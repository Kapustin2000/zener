// `harness observe executions` — composition-v2 Phase 3: read-only listing over the
// `public.agent_executions` read-model, materialized by
// src/gateway/executions/projector.ts's `catchUpExecutionsProjector`. Runs a synchronous
// catch-up (same pattern as taskmgr's create-entity.ts/transition-task.ts calling
// `catchUpProjector` before reading their own writes) so this command's own output never depends
// on a separate projector process having run first — a fresh spawn/admission/completion event
// is visible here as soon as it's committed.
//
// Deliberately does NOT replace `agents list`/`agents context` (composition-v2-preflight.md §5
// flagged that as a possible future swap; cli/commands/agents/definitions.ts's header already
// commits this codebase to keeping those two separate). Swapping them would change pinned output
// (cli/commands/agents/agents.test.ts asserts the event-derived shape verbatim, including a
// negative test that no prompt/argv leaks) for no requirement this lane needs to satisfy — this
// command is purely additive.
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { Db } from '../../../../src/store/index.ts';
import { executionsSchema } from '../../../../src/store/repositories/executions/schema.ts';
import { catchUpExecutionsProjector } from '../../../../src/gateway/executions/projector.ts';
import { listExecutions } from '../../../../src/store/repositories/executions/list.ts';

export const EXECUTIONS_FLAG_SPEC = { value: ['task-id', 'state'], boolean: ['json'] } as const;

export const executions: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, EXECUTIONS_FLAG_SPEC);
  if (!parsed.ok) { ctx.stderr(`harness observe executions: ${parsed.error}`); return { exitCode: 2 }; }
  const taskId = parsed.parsed.flags.get('task-id');
  const state = parsed.parsed.flags.get('state');
  const json = parsed.parsed.flags.has('json');

  const db = new Db();
  const schema = executionsSchema();
  // Catch up fully: one call claims one batch, so loop until a batch claims nothing.
  const failed: string[] = [];
  for (;;) {
    const batch = await catchUpExecutionsProjector(db.kyselyDb, {});
    for (const f of batch.failed) failed.push(JSON.stringify(f));
    if (batch.lastEventId === null) break;
  }
  if (failed.length > 0) ctx.stderr(`observe executions: ${failed.length} event(s) isolated as failed: ${failed.join(' ')}`);
  const rows = await listExecutions(db.kyselyDb, schema, {
    taskId: typeof taskId === 'string' ? taskId : undefined,
    state: typeof state === 'string' ? state : undefined,
  });

  if (json) { ctx.stdout(JSON.stringify(rows)); return { exitCode: 0 }; }
  if (rows.length === 0) { ctx.stdout('(no execution records)'); return { exitCode: 0 }; }
  for (const r of rows) {
    ctx.stdout(
      `run_id=${r.runId} task_id=${r.taskId ?? '-'} agent_id=${r.agentId ?? '-'} model=${r.modelId} role=${r.role} ` +
      `state=${r.state} attempt=${r.attempt} outcome=${r.outcome ?? '-'} ` +
      `tab_id=${r.tabId ?? '-'} pane_id=${r.paneId ?? '-'} started_at=${r.startedAt} ended_at=${r.endedAt ?? '-'}`,
    );
  }
  return { exitCode: 0 };
};
