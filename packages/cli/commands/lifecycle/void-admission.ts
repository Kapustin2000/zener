// `harness lifecycle void-admission`: retire one unbacked admission claim without
// pretending that a pane was ever reclaimed. This operation is deliberately
// run-scoped: task_id is not an identity because multiple runs may share it.
// E9-T5: the store reads, live-pane census and Recorder writes live behind
// the maintenance seam (`src/gateway/maintenance/maintenance.ts`); this command parses
// flags, renders, and maps the outcome to an exit code.
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { voidOrchestratorAdmission } from '../../../../src/gateway/maintenance/maintenance.ts';

export const VALUE_FLAGS = ['run-id', 'decision-id'] as const;
export const BOOL_FLAGS = ['json'] as const;

export const voidAdmission: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) { ctx.stderr(`harness void-admission: ${parsed.error}`); return { exitCode: 2 }; }
  const get = (name: string): string | undefined => {
    const value = parsed.parsed.flags.get(name);
    return typeof value === 'string' ? value : undefined;
  };
  const runId = get('run-id');
  const decisionId = get('decision-id');
  const missing = [runId === undefined ? '--run-id' : null, decisionId === undefined ? '--decision-id' : null]
    .filter((value): value is string => value !== null);
  if (missing.length > 0) {
    ctx.stderr(`harness void-admission: missing required flag(s): ${missing.join(', ')}`);
    return { exitCode: 2 };
  }

  const outcome = await voidOrchestratorAdmission(
    {
      ...(ctx.listPanes !== undefined ? { listPanes: ctx.listPanes } : {}),
      ...(ctx.now !== undefined ? { now: ctx.now } : {}),
    },
    {
      runId: runId as string,
      decisionId: decisionId as string,
      ...(ctx.callerRunId !== undefined ? { callerRunId: ctx.callerRunId } : {}),
    },
  );

  switch (outcome.kind) {
    case 'no_claim':
      ctx.stderr(`harness void-admission: ${outcome.message}`);
      return { exitCode: 2 };
    case 'pane_list_unreadable':
    case 'pane_live':
      ctx.stderr(`harness void-admission: ${outcome.message}`);
      return { exitCode: 3 };
    case 'already_ended':
    case 'self_void':
    case 'decision_unknown':
      ctx.stderr(`harness void-admission: ${outcome.message}`);
      return { exitCode: 3 };
    case 'completed':
      if (parsed.parsed.flags.has('json')) ctx.stdout(JSON.stringify({ run_id: outcome.runId, state: 'voided', pane_id: outcome.paneId }));
      else ctx.stdout(`voided run_id=${outcome.runId} pane=${outcome.paneId}`);
      return { exitCode: 0 };
  }
};
