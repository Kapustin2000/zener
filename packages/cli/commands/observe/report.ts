// `harness observe report`: render the recorded session accountability report.
// Read-only projection; all accounting logic lives in session-report.ts.
import { buildSessionReport, renderSessionReport } from '../../../../src/gateway/metrics/session-report.ts';
import type { StoredEvent } from '../../../../src/store/guard/types.ts';
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { readAllEvents } from '../../../../src/gateway/reads/queries.ts';
import { scanOrchestratorUsage } from '../../../../src/gateway/metrics/orchestrator-usage.ts';

function recordedProviderModels(events: readonly StoredEvent[]): string[] {
  return [...new Set(events.filter((event) => event.event_type === 'usage_recorded')
    .map((event) => {
      const payload = event.payload;
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
      const value = payload as Record<string, unknown>;
      return typeof value.provider === 'string' && typeof value.model === 'string'
        ? `${value.provider}/${value.model}` : null;
    }).filter((value): value is string => value !== null))].sort();
}

export const REPORT_FLAG_SPEC = { value: [], boolean: ['json'] } as const;

export const report: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, REPORT_FLAG_SPEC);
  if ('error' in parsed) {
    ctx.stderr(`harness report: ${parsed.error}`);
    return { exitCode: 2 };
  }

  let events: StoredEvent[];
  try {
    events = await readAllEvents() as unknown as StoredEvent[];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.stderr(`harness report: STORE_READ_FAILED: ${reason}`);
    return { exitCode: 1 };
  }
  if (events.length === 0) {
    const reason = 'no recorded events were read from the store';
    if (parsed.parsed.flags.has('json')) {
      ctx.stdout(JSON.stringify({ outcome: 'no_report', reason_code: 'STORE_EMPTY', reason }));
    } else {
      ctx.stderr(`harness report: STORE_EMPTY: ${reason}`);
    }
    return { exitCode: 1 };
  }

  const sessionReport = buildSessionReport(events);
  const orchestrator = await scanOrchestratorUsage();
  const providerModels = recordedProviderModels(events);
  const disclosure = 'report totals are recorded-evidence totals for the listed provider/model lanes; orchestrator usage is reported separately and is never merged into child totals';
  const additive = { ...sessionReport,
    coverage_disclosure: { text: disclosure, included_provider_models: providerModels, orchestrator_separate: true },
    orchestrator_lane: { label: 'ORCHESTRATOR_OWN_USAGE_SEPARATE', ...orchestrator } };
  if (parsed.parsed.flags.has('json')) ctx.stdout(JSON.stringify(additive));
  else {
    ctx.stdout(`coverage: recorded provider/model lanes=${providerModels.join(', ') || '(none)'}`);
    ctx.stdout('coverage levels: usage_events and lane events count events; observations/exact/approximate/unknown are per-observation field coverage for one scope/lane/field; session, run, and task rollups overlap and must not be summed');
    ctx.stdout('orchestrator usage is reported separately and is never merged into child totals');
    ctx.stdout(renderSessionReport(sessionReport));
    ctx.stdout(`ORCHESTRATOR OWN USAGE (SEPARATE LANE) status=${orchestrator.status} observations=${orchestrator.totals.observations} total_tokens=${orchestrator.totals.total_tokens} cost_classification=${orchestrator.totals.cost.classification}`);
  }
  return { exitCode: 0 };
};
