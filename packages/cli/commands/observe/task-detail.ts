// packages/cli/commands/observe/task-detail.ts — `harness observe task --task-id ID --json`: ON-DEMAND detail of ONE task for the
// Zener UI: the card as Markdown, the status history from task_state_events (BY TASK ID, never event_stream) and the dependency
// graph from task_dependencies. Read-only. Called only when a task is opened, never on the refresh timer.
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { Db } from '../../../../src/store/index.ts';
import { showEntity } from '../../../../src/gateway/taskmgr/read-entity.ts';
import { taskmgrSchema } from '../../../../src/store/repositories/taskmgr/schema.ts';
import { listTaskStateEventsForEntity } from '../../../../src/store/repositories/taskmgr/task-state-event.ts';
import { listAllTaskDependencies } from '../../../../src/store/repositories/taskmgr/task-dependency.ts';
import { buildTaskDetail, neighborhood } from '../../../tui/zener/task-detail-build.ts';
import { executionsSchema } from '../../../../src/store/repositories/executions/schema.ts';
import { listExecutions } from '../../../../src/store/repositories/executions/list.ts';

export const TASK_DETAIL_FLAG_SPEC = { value: ['task-id'], boolean: ['json', 'help'] } as const;
const HELP = `harness observe task — on-demand detail of one task for the Zener UI (read-only)

Usage: node packages/cli/harness.ts observe task --task-id ID --json
  Prints {task (with Markdown card), history (task_state_events of this task id), graph (task_dependencies, depth 2)}.
`;

export const taskDetail: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, TASK_DETAIL_FLAG_SPEC);
  if ('error' in parsed) { ctx.stderr(`harness observe task: ${parsed.error}`); return { exitCode: 2 }; }
  const flags = parsed.parsed.flags;
  if (flags.has('help')) { ctx.stdout(HELP); return { exitCode: 0 }; }
  const id = flags.get('task-id');
  if (typeof id !== 'string' || id.trim() === '') { ctx.stderr('harness observe task: --task-id is required'); return { exitCode: 2 }; }
  const db = new Db();
  try {
    const kdb = db.kyselyDb; const schema = taskmgrSchema();
    const task = await showEntity(kdb, 'task', id);
    if (task === undefined) { ctx.stderr(`harness observe task: TASK_NOT_FOUND: ${id}`); return { exitCode: 1 }; }
    const [events, edges, runs] = await Promise.all([listTaskStateEventsForEntity(kdb, schema, 'task', id), listAllTaskDependencies(kdb, schema), listExecutions(kdb, executionsSchema(), { taskId: id })]);
    const nodeTasks = new Map<string, Record<string, unknown>>();
    for (const nid of neighborhood(id, edges).keys()) if (nid !== id) { const t = await showEntity(kdb, 'task', nid); if (t !== undefined) nodeTasks.set(nid, t); }
    ctx.stdout(JSON.stringify(buildTaskDetail({ task, events: events as unknown as Record<string, unknown>[], runs, edges, nodeTasks, now: ctx.now?.() ?? new Date() })));
    return { exitCode: 0 };
  } catch (error) {
    ctx.stderr(`harness observe task: TASK_READ_FAILED: ${error instanceof Error ? error.message : String(error)}`);
    return { exitCode: 1 };
  } finally { await db.close(); }
};
