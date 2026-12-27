// cli/commands/close.ts — `harness lifecycle close`: reclaim a verified task's pane.
// Selectable by --task-id, --run-id, or --pane-id (any combination).
// Refuses (exit 3):
//   - a task-only selector that resolves to MORE THAN ONE run — ambiguous.
//     It names every candidate run and picks nothing: a silent latest-wins
//     pick is exactly how a live agent's pane gets reclaimed (US014-T41,
//     IA-003: live orchestrator ORCH-20260917T110658565Z / pane w7:p9J vs
//     duplicate ghost admission ORCH-20260917T110831010Z; decision D-T23-001).
//   - unless the record state is `verified` (names the current state),
//   - a protected tab id (--protect csv).
// Refuses (exit 2, BEFORE any store read or write) a declared flag this
// command does not honour — --dry-run and --follow (S18-CLOSE-INERT-FLAGS):
// a flag accepted and silently ignored asserts a capability that does not
// exist, and for --dry-run that silence is dangerous, since close MUTATES.
// On success: the seam closes the tab via the executor, transitions
// verified -> pane_reclaimable, and persists via the Recorder.
// E9-T5: the store read, transition, tab close and Recorder live behind the
// maintenance seam (`src/gateway/maintenance/maintenance.ts`); this command parses flags,
// renders, and maps the outcome to an exit code.

import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { closeVerifiedTask } from '../../../../src/gateway/maintenance/maintenance.ts';
import type { CloseCandidate } from '../../../../src/gateway/maintenance/types.ts';

// S18-CLOSE-INERT-FLAGS: the flag contract is a single exported constant so the
// test suite can hold the parser to the PROPERTY that no accepted flag is
// silently inert (close.test.ts). A name in these lists is either honoured by
// this command, refused, or accepted only as dispatcher-owned pass-through
// (--help and --store are honoured by cli/harness.ts main()).
export const CLOSE_FLAG_SPEC = {
  value: ['task-id', 'run-id', 'pane-id', 'protect'],
  boolean: ['json', 'help', 'dry-run', 'follow'],
} as const;

// S18-CLOSE-INERT-FLAGS: a declared flag this command does not honour is
// REFUSED with the reason, never silently ignored. REJECTED over implemented
// because a truthful --dry-run must predict exactly what closeVerifiedTask
// would do — per-run resolution (US014-T41), the pane-evidence fallback,
// state and already-reclaimed refusals, protected tabs — and that logic
// lives behind a seam (src/gateway/maintenance/maintenance.ts) that exposes no read-only
// mode; duplicating it here would let the rehearsal silently diverge from
// the real close, and a wrong rehearsal is worse than a loud refusal. The
// refusal itself is the fix for the operator-safety danger: after it, no
// invocation carrying --dry-run can write anything, so the operator's belief
// that nothing will be written is always TRUE.
const REFUSED_FLAGS: ReadonlyMap<string, string> = new Map([
  ['dry-run', 'close mutates state and its seam exposes no read-only rehearsal mode: a dry-run would be a guess presented as a prediction; this refused invocation wrote nothing'],
  ['follow', 'close performs one close and exits: no watch mode exists'],
]);

// One evidence line per candidate. Every ambiguity refusal names EACH
// candidate record with its run — the operator must be able to see exactly
// which runs are in conflict before naming one explicitly.
function candidateLine(v: CloseCandidate): string {
  return `  task_id=${v.task_id} run_id=${v.run_id} state=${v.state} tab_id=${v.tab_id ?? '-'} pane_id=${v.pane_id ?? '-'} updated_at=${v.updated_at}`;
}

export const close: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, CLOSE_FLAG_SPEC);
  if ('error' in parsed) {
    ctx.stderr(`harness close: ${parsed.error}`);
    return { exitCode: 2 };
  }
  const flags = parsed.parsed.flags;
  // S18-CLOSE-INERT-FLAGS: refusal fires BEFORE any selector work or seam
  // call — a refused invocation must reach no store read and perform no
  // write, and the message must name the flag it refused.
  for (const [name, why] of REFUSED_FLAGS) {
    if (flags.has(name)) {
      ctx.stderr(`harness close: refusing --${name}: ${why}`);
      return { exitCode: 2 };
    }
  }
  const taskId = selector(flags, 'task-id');
  const runId = selector(flags, 'run-id');
  const paneId = selector(flags, 'pane-id');
  for (const [name, value] of [['task-id', taskId], ['run-id', runId], ['pane-id', paneId]] as const) {
    if (value === '') {
      ctx.stderr(`harness close: --${name} requires a non-empty value`);
      return { exitCode: 2 };
    }
  }
  if (taskId === undefined && runId === undefined && paneId === undefined) {
    ctx.stderr('harness close: one of --task-id, --run-id, or --pane-id is required');
    return { exitCode: 2 };
  }
  const protectArg = flags.get('protect');
  const protectedTabIds: string[] = typeof protectArg === 'string' && protectArg.length > 0
    ? protectArg.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
    : [];

  const outcome = await closeVerifiedTask(
    { ...(ctx.executor !== undefined ? { executor: ctx.executor } : {}), ...(ctx.now !== undefined ? { now: ctx.now } : {}) },
    { ...(taskId !== undefined ? { taskId } : {}), ...(runId !== undefined ? { runId } : {}), ...(paneId !== undefined ? { paneId } : {}), protectedTabIds },
  );

  switch (outcome.kind) {
    case 'no_match': {
      if (runId !== undefined) {
        ctx.stderr(`harness close: invalid --run-id '${runId}': no record matches that exact run id for the selected task or pane`);
        return { exitCode: 2 };
      }
      if (outcome.taskOnly) ctx.stderr(`harness close: no record for task ${outcome.taskId}`);
      else ctx.stderr(`harness close: no record matches ${outcome.selectors}`);
      return { exitCode: 1 };
    }
    case 'ambiguous': {
      ctx.stderr(outcome.taskOnly
        ? `harness close: REFUSED — task ${outcome.taskId} resolves to ${outcome.runCount} runs; ` +
          'refusing to pick one (a silent latest-wins pick is how a live agent gets reclaimed). ' +
          'Re-run with --run-id (or --pane-id) naming exactly one candidate:'
        : `harness close: REFUSED — ${outcome.candidateCount} records match ${outcome.selectors}; ` +
          'refusing to pick one. Narrow the selector until exactly one candidate remains:');
      for (const v of outcome.candidates) ctx.stderr(candidateLine(v));
      return { exitCode: 3 };
    }
    case 'refused_state':
    case 'refused_protected':
    case 'refused_evidence':
      ctx.stderr(`harness close: ${outcome.message}`);
      return { exitCode: 3 };
    case 'operational_failure':
    case 'transition_refused':
      ctx.stderr(`harness close: ${outcome.message}`);
      return { exitCode: 1 };
    case 'completed':
      if (flags.has('json')) {
        ctx.stdout(JSON.stringify({
          task_id: outcome.taskId, tab_id: outcome.tabId,
          state: outcome.state,
        }));
      } else {
        ctx.stdout(`closed task_id=${outcome.taskId} tab_id=${outcome.tabId} state=${outcome.state}`);
      }
      return { exitCode: 0 };
  }
};

// A value flag's string value, or undefined when absent. Empty strings are a
// usage error at the call site (an empty selector must never silently widen).
function selector(flags: Map<string, string | true>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === 'string' ? v : undefined;
}
