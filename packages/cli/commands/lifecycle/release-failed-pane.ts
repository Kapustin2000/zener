import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { releaseFailedPane as release } from '../../../../src/gateway/maintenance/release-failed-pane.ts';
import { readStoreEvents } from '../../../../src/gateway/reads/queries.ts';
import { validateLeafRunOwner } from '../../../../src/orchestration/control/admission/scoped-ownership.ts';

export const RELEASE_FAILED_PANE_FLAG_SPEC = { value: ['run-id', 'pane-id', 'orchestrator-run', 'decision-id', 'parent-run'], boolean: ['json', 'help'] } as const;
export const releaseFailedPane: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, RELEASE_FAILED_PANE_FLAG_SPEC);
  if ('error' in parsed) { ctx.stderr(`harness release-failed-pane: ${parsed.error}`); return { exitCode: 2 }; }
  if (parsed.parsed.flags.has('help')) { ctx.stdout('lifecycle release-failed-pane --run-id RUN --pane-id PANE --orchestrator-run ORCH --decision-id D'); return { exitCode: 0 }; }
  const runId = parsed.parsed.flags.get('run-id');
  const paneId = parsed.parsed.flags.get('pane-id');
  const orchestratorRunId = parsed.parsed.flags.get('orchestrator-run');
  const decisionId = parsed.parsed.flags.get('decision-id');
  const actorRunId = parsed.parsed.flags.get('parent-run');
  if (typeof runId !== 'string' || !runId || typeof paneId !== 'string' || !paneId || typeof orchestratorRunId !== 'string' || !orchestratorRunId || typeof decisionId !== 'string' || !decisionId) {
    ctx.stderr('harness release-failed-pane: --run-id, --pane-id, --orchestrator-run and --decision-id are required'); return { exitCode: 2 };
  }
  const events = await readStoreEvents(undefined, ctx.eventReader?.());
  const ownerError = validateLeafRunOwner(events, runId, typeof actorRunId === 'string' ? actorRunId : undefined);
  if (ownerError !== null) { ctx.stderr(`harness release-failed-pane: ${ownerError}`); return { exitCode: 3 }; }
  const listPanes = ctx.executor ? async () => {
    const response = await ctx.executor!(['pane', 'list']);
    const result = response && typeof response === 'object' ? response.result as Record<string, unknown> : {};
    if (!Array.isArray(result['panes'])) throw new Error('runtime pane list response is invalid');
    return result['panes'] as { id: string; pane_id: string }[];
  } : undefined;
  const outcome = await release({ ...(ctx.executor ? { executor: ctx.executor } : {}), ...(listPanes ? { listPanes } : {}), ...(ctx.now ? { now: ctx.now } : {}) }, runId, paneId, orchestratorRunId, decisionId);
  if (outcome.kind === 'refused') { ctx.stderr(`harness release-failed-pane: ${outcome.reason}`); return { exitCode: 3 }; }
  ctx.stdout(`${outcome.kind} run_id=${runId} pane=${paneId}`);
  return { exitCode: 0 };
};
