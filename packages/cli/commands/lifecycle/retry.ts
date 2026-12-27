// cli/commands/retry.ts — `harness lifecycle retry`: new attempt for a retryable failure.
// Implements docs/contracts/CLI-CONTRACT.md `harness lifecycle retry`.
//
// E9-T7: the entire operation (policy gates, transitions, Recorder writes)
// lives in the application seam: `src/gateway/reads/queries.ts` `retryTask`. Every
// recorded payload is key-for-key identical to the pre-seam CLI code this
// replaced. This command parses flags, maps the outcome to exit codes, and
// renders.
//
// Seam semantics (unchanged):
// - Only valid when the record is `failed` AND the failure class is retryable.
//   `provider_auth` and `killed_timeout` are NOT retryable => exit 3.
//   Unknown/unclassified failure classes are ALSO refused (default-deny) —
//   retry is a deliberate act, never a reflex.
// - The new attempt REUSES the pinned provider/model/thinking from the prior
//   record. NEVER re-routes: no policy resolution happens here at all.
// - New record: same task_id, attempt+1, new run_id/session_id, lineage linked
//   to the prior attempt via a `lineage_link` event carrying both records.

import type { Command, CommandContext, CommandResult } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { retryTask, readStoreEvents } from '../../../../src/gateway/reads/queries.ts';
import { validateLeafRunOwner } from '../../../../src/orchestration/control/admission/scoped-ownership.ts';
import type { RetryOutcome } from '../../../../src/gateway/reads/types.ts';

export const VALUE_FLAGS = ['task-id', 'parent-run'] as const;
export const BOOL_FLAGS = ['json'] as const;

// Exit-code map for the seam's named outcomes (CLI contract; the numbers are
// part of the observable behaviour and never enter the seam).
function outcomeExit(outcome: RetryOutcome): number {
  switch (outcome.kind) {
    case 'completed': return 0;
    case 'no_record': return 1;
    case 'invalid_record': return 1;
    // Policy refusals: exit 3.
    default: return 3;
  }
}

export const retry: Command = async (ctx: CommandContext): Promise<CommandResult> => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) {
    ctx.stderr(`harness retry: ${parsed.error}`);
    return { exitCode: 2 };
  }
  const flags = parsed.parsed.flags;
  const taskId = flags.get('task-id');
  if (typeof taskId !== 'string' || taskId.length === 0) {
    ctx.stderr('harness retry: missing required flag --task-id');
    return { exitCode: 2 };
  }

  const events = await readStoreEvents(undefined, ctx.eventReader?.());
  const prior = events.find((e) => e.event_type === 'child_failed' && e.task_id === taskId && typeof e.run_id === 'string');
  if (prior !== undefined) {
    const ownerError = validateLeafRunOwner(events, prior.run_id!, typeof flags.get('parent-run') === 'string' ? flags.get('parent-run') as string : undefined);
    if (ownerError !== null) { ctx.stderr(`harness retry: ${ownerError}`); return { exitCode: 3 }; }
  }

  const outcome = await retryTask(
    { ...(ctx.eventReader === undefined ? {} : { eventReader: ctx.eventReader() }), ...(ctx.now === undefined ? {} : { now: ctx.now }) },
    { taskId },
  );

  if (outcome.kind !== 'completed') {
    ctx.stderr(`harness retry: ${outcome.message}`);
    return { exitCode: outcomeExit(outcome) };
  }

  if (flags.has('json')) {
    ctx.stdout(JSON.stringify({
      task_id: outcome.taskId,
      run_id: outcome.runId,
      attempt: outcome.attempt,
      provider: outcome.provider,
      model: outcome.model,
      prior_run_id: outcome.priorRunId,
      failure_class: outcome.failureClass,
    }));
  } else {
    ctx.stdout(`task_id=${outcome.taskId}`);
    ctx.stdout(`run_id=${outcome.runId}`);
    ctx.stdout(`attempt=${outcome.attempt}`);
    ctx.stdout(`provider=${outcome.provider}`);
    ctx.stdout(`model=${outcome.model}`);
    ctx.stdout(`prior_run_id=${outcome.priorRunId}`);
  }
  return { exitCode: 0 };
};
