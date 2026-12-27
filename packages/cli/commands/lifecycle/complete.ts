// `harness lifecycle complete` records a completion CLAIM.  The current architecture
// cannot authenticate whether the caller is the child or its trusted parent:
// pane/environment values are forgeable.  Therefore provenance is honestly
// recorded as parent_relay (the weakest applicable source), never child_cli.
// E9-T5: the record read, task-state transitions and Recorder live behind the
// maintenance seam (`src/gateway/maintenance/maintenance.ts`); this command parses flags,
// renders, and maps the outcome to an exit code.
import type { Command, CommandContext, CommandResult } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { completeTaskClaim } from '../../../../src/gateway/maintenance/maintenance.ts';

export const COMPLETE_FLAG_SPEC = { value: ['task-id', 'evidence', 'outcome', 'run-id'], boolean: ['json', 'accept-leaf-report'] } as const;

export const complete: Command = async (ctx: CommandContext): Promise<CommandResult> => {
  const parsed = parseFlags(ctx.argv, COMPLETE_FLAG_SPEC);
  if ('error' in parsed) { ctx.stderr(`harness complete: ${parsed.error}`); return { exitCode: 2 }; }
  const taskId = parsed.parsed.flags.get('task-id');
  if (typeof taskId !== 'string' || taskId.length === 0) {
    ctx.stderr('harness complete: missing required flag --task-id'); return { exitCode: 2 };
  }
  const evidence = parsed.parsed.flags.get('evidence');
  const outcomeFlag = parsed.parsed.flags.get('outcome');
  if (outcomeFlag !== undefined && outcomeFlag !== 'blocked') {
    ctx.stderr('harness complete: --outcome must be blocked'); return { exitCode: 2 };
  }
  // zener-t09/ms-t02: without --run-id the LATEST run of the task is completed
  // (previous behaviour, byte-identical); with --run-id exactly that run is
  // completed, and a run that does not exist for the task is refused by name.
  const runIdFlag = parsed.parsed.flags.get('run-id');
  if (runIdFlag === '') {
    ctx.stderr('harness complete: --run-id requires a non-empty value'); return { exitCode: 2 };
  }
  // cwd rides in the deps: the persisted pane cwd is redacted, so the caller's
  // real workspace cwd is the only usable path for the completion usage probe.
  const outcome = await completeTaskClaim(
    { cwd: ctx.cwd, ...(ctx.now !== undefined ? { now: ctx.now } : {}) },
    { taskId, ...(typeof evidence === 'string' ? { evidence } : {}), ...(outcomeFlag === 'blocked' ? { outcome: 'blocked' as const } : {}), ...(typeof runIdFlag === 'string' && runIdFlag.length > 0 ? { runId: runIdFlag } : {}), ...(parsed.parsed.flags.has('accept-leaf-report') ? { acceptLeafReport: true } : {}) },
  );
  switch (outcome.kind) {
    case 'no_record':
      ctx.stderr(`harness complete: ${outcome.message}`);
      return { exitCode: 3 };
    case 'already_completed':
      if (parsed.parsed.flags.has('json')) ctx.stdout(JSON.stringify({ task_id: outcome.taskId, run_id: outcome.runId, state: 'completed' }));
      else ctx.stdout(`outcome=already_completed task_id=${outcome.taskId} run_id=${outcome.runId}`);
      return { exitCode: 0 };
    case 'no_such_run':
    case 'refused_state':
    case 'transition_refused':
      ctx.stderr(`harness complete: ${outcome.message}`);
      return { exitCode: 3 };
    case 'blocked':
      if (parsed.parsed.flags.has('json')) ctx.stdout(JSON.stringify({ task_id: outcome.taskId, run_id: outcome.runId, state: 'failed', reason: 'leaf_blocked', leaf_report_id: outcome.leafReportId }));
      else ctx.stdout(`outcome=blocked task_id=${outcome.taskId} run_id=${outcome.runId}`);
      return { exitCode: 0 };
    case 'completed':
      // A checked leaf-report reference is completion EVIDENCE, not a reason
      // code: it is never echoed as completion_reason.
      if (parsed.parsed.flags.has('json')) ctx.stdout(JSON.stringify({ task_id: outcome.taskId, run_id: outcome.runId, state: 'completed', evidence_source: 'parent_relay', ...(outcome.completionEvidence !== undefined ? { completion_evidence: outcome.completionEvidence } : typeof evidence === 'string' ? { completion_reason: evidence } : {}) }));
      else ctx.stdout(`outcome=completed task_id=${outcome.taskId} run_id=${outcome.runId}`);
      return { exitCode: 0 };
  }
};
