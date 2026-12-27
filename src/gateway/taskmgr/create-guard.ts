/**
 * Process-local guard for orchestrator-authored task creates.
 *
 * This is deliberately a pure in-memory policy service: it does not claim to
 * be durable across restarts and it does not write an audit record. Callers
 * can persist the returned diagnostic with their own existing audit channel.
 */
import type { TaskCreateGuardInput, TaskCreateGuardDiagnostic, TaskCreateGuardResult, TaskCreateGuardOptions } from './types.ts';
export type { TaskCreateGuardInput, TaskCreateGuardDiagnostic, TaskCreateGuardResult, TaskCreateGuardOptions } from './types.ts';

const DEFAULT_MAX_CREATES_PER_RUN = 5;
const ORCHESTRATOR_ACTOR = /^orchestrator:([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;

/**
 * Creates a synchronous guard whose counters are isolated to this process.
 * Orchestrator actors must use `orchestrator:<run-id>`; each run receives an
 * independent create budget. Non-orchestrator actors are audited by this
 * service but do not consume the orchestrator budget.
 */
export function createTaskCreateGuard(options: TaskCreateGuardOptions = {}) {
  const maxCreatesPerRun = options.maxCreatesPerRun ?? DEFAULT_MAX_CREATES_PER_RUN;
  if (!Number.isInteger(maxCreatesPerRun) || maxCreatesPerRun < 1) {
    throw new RangeError('maxCreatesPerRun must be a positive integer');
  }

  const taskIdsByRun = new Map<string, Set<string>>();

  return {
    checkAndRecord(input: TaskCreateGuardInput): TaskCreateGuardResult {
      const actor = input.actor?.trim();
      if (!actor) {
        return refused('ACTOR_REQUIRED', { task_id: input.taskId });
      }

      if (actor === 'orchestrator' || actor.startsWith('orchestrator:')) {
        const match = ORCHESTRATOR_ACTOR.exec(actor);
        if (!match) {
          return refused('ORCHESTRATOR_ACTOR_INVALID', { actor, task_id: input.taskId });
        }

        const runId = match[1]!;
        if (!input.taskId) {
          return refused('ORCHESTRATOR_TASK_ID_REQUIRED', { actor, run_id: runId });
        }
        const createdTaskIds = taskIdsByRun.get(runId) ?? new Set<string>();
        const isRetry = createdTaskIds.has(input.taskId);
        const createCount = createdTaskIds.size;
        if (createCount >= maxCreatesPerRun) {
          return refused('RUN_CREATE_LIMIT_REACHED', {
            actor,
            run_id: runId,
            task_id: input.taskId,
            create_count: createCount,
            max_creates: maxCreatesPerRun,
          });
        }

        const nextCount = isRetry ? createCount : createCount + 1;
        if (!isRetry) {
          createdTaskIds.add(input.taskId);
          taskIdsByRun.set(runId, createdTaskIds);
        }
        return allowed({
          actor,
          run_id: runId,
          task_id: input.taskId,
          create_count: nextCount,
          max_creates: maxCreatesPerRun,
        });
      }

      return allowed({ actor, task_id: input.taskId });
    },

    countForRun(runId: string): number {
      return taskIdsByRun.get(runId)?.size ?? 0;
    },
  };
}

function allowed(fields: Omit<TaskCreateGuardDiagnostic, 'operation' | 'decision' | 'reason_code'>): TaskCreateGuardResult {
  return {
    allowed: true,
    diagnostic: { operation: 'task.create', decision: 'allow', reason_code: 'ALLOWED', ...fields },
  };
}

function refused(
  reasonCode: Exclude<TaskCreateGuardDiagnostic['reason_code'], 'ALLOWED'>,
  fields: Omit<TaskCreateGuardDiagnostic, 'operation' | 'decision' | 'reason_code'>,
): TaskCreateGuardResult {
  return {
    allowed: false,
    diagnostic: { operation: 'task.create', decision: 'refuse', reason_code: reasonCode, ...fields },
  };
}
