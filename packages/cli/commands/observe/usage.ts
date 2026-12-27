// `harness observe usage`: project recorded usage into a task-scoped budget verdict.
// This is deliberately a presentation/evidence command: it never feeds the
// scheduler and never combines per-message with cumulative observations.
// E9-T7: the quota_snapshot recording lives in the application seam
// (src/gateway/reads/queries.ts); this command parses flags, aggregates, renders.
import { aggregateUsageEvents } from '../../../../src/gateway/metrics/usage-aggregate.ts';
import { evaluateBudgetGuardrails } from '../../../../src/gateway/metrics/budget-guard.ts';
import type { BudgetAction, BudgetMetric } from '../../../../src/store/guard/types.ts';
import type { UsageRecordedPayload, StoredEvent } from '../../../../src/store/guard/types.ts';
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { readAllEvents, recordQuotaSnapshots } from '../../../../src/gateway/reads/queries.ts';
import type { RawEvent } from '../../../../src/gateway/reads/types.ts';
import { scanOrchestratorUsage } from '../../../../src/gateway/metrics/orchestrator-usage.ts';

const METRICS: readonly BudgetMetric[] = [
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
  'reasoning_tokens', 'total_tokens', 'duration', 'cost',
];

function text(flags: Map<string, string | true>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = flags.get(name);
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function isUsageEvent(event: RawEvent): event is RawEvent & StoredEvent<UsageRecordedPayload> {
  return event.event_type === 'usage_recorded' && event.payload !== null &&
    typeof event.payload === 'object' && !Array.isArray(event.payload) &&
    typeof (event.payload as Record<string, unknown>).source === 'string';
}

function accountabilityFor(usageEvents: readonly (RawEvent & StoredEvent<UsageRecordedPayload>)[], scoped: readonly RawEvent[], report: ReturnType<typeof aggregateUsageEvents>) {
  const measurements = report.groups.flatMap((group) => [
    ...[group.per_message.metrics, group.cumulative.metrics].flatMap((metrics) =>
      METRICS.map((name) => metrics[name as keyof typeof metrics])),
  ]);
  const qualifiers = { EXACT: 0, APPROXIMATE: 0, UNKNOWN: 0 };
  for (const measurement of measurements) qualifiers[measurement.value.classification] += 1;
  const runIds = new Set(usageEvents.map((event) => event.payload.run_id));
  const scopedRunIds = new Set(scoped.map((event) => event.run_id ?? event.correlation?.run_id)
    .filter((id): id is string => typeof id === 'string'));
  return {
    qualifiers,
    totals_per_qualifier: qualifiers,
    coverage: {
      runs_with_usage: runIds.size, runs_in_scope: scopedRunIds.size, runs_in_session: scopedRunIds.size,
      distinct_runs_with_usage: runIds.size,
      aggregate_metric_cells: measurements.length,
      aggregate_metric_cells_denominator: 'groups × lanes × fields',
    },
    unexplained_remainder: measurements.filter((measurement) =>
      measurement.value.classification === 'UNKNOWN' && measurement.reason === undefined).length,
    unexplained_remainder_reason: 'UNKNOWN values cannot be honestly allocated to a task or converted into a total',
    task_level_total: null,
    rule: 'UNKNOWN and account-level quota are never summed or attributed to task-level cost',
  };
}

function admittedOrchestratorRun(events: readonly RawEvent[]): string | undefined {
  const starts = events.filter(e => e.event_type === 'run_start' && (e.payload as Record<string, unknown> | null)?.role === 'orchestrator');
  return starts.sort((a, b) => String(a.recorded_at ?? '').localeCompare(String(b.recorded_at ?? ''))).at(-1)?.run_id ?? undefined;
}

function recordedModelCoverage(events: readonly StoredEvent<UsageRecordedPayload>[]): string[] {
  return [...new Set(events.map((event) => `${event.payload.provider}/${event.payload.model}`))].sort();
}

function actionExit(action: BudgetAction): number {
  // Threshold actions are advisory observations; only the explicit stop action
  // is a policy refusal. UNKNOWN is exit 2 so callers cannot mistake degraded
  // evidence for permission to proceed, while retaining the CLI's usage-error
  // channel for an unverifiable budget input.
  if (action === 'stop_new_launches') return 3;
  if (action === 'unverified') return 2;
  return 0;
}

export const USAGE_FLAG_SPEC = {
  value: ['run-id', 'orchestrator-run-id', 'task-id', 'session', 'session-id', 'metric', 'limit'],
  boolean: ['json', 'summary', 'aggregate'],
} as const;

export const usage: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, USAGE_FLAG_SPEC);
  if ('error' in parsed) { ctx.stderr(`harness usage: ${parsed.error}`); return { exitCode: 2 }; }
  const flags = parsed.parsed.flags;
  const runId = text(flags, 'run-id');
  const sessionId = text(flags, 'session', 'session-id');
  const metric = text(flags, 'metric') as BudgetMetric | undefined;
  const limitRaw = text(flags, 'limit');
  const summary = flags.has('summary') || flags.has('aggregate') ||
    (runId === undefined && sessionId === undefined && metric === undefined && limitRaw === undefined);
  if (summary) {
    if (runId !== undefined || metric !== undefined || limitRaw !== undefined) {
      ctx.stderr('harness usage: summary mode accepts --session only'); return { exitCode: 2 };
    }
    const all = await readAllEvents(undefined, ctx.eventReader?.());
    const scoped = sessionId === undefined ? all : all.filter((event) => event.session_id === sessionId);
    const usageEvents = scoped.filter(isUsageEvent);
    const evidence = scoped.filter((event) => event.event_type !== 'usage_recorded');
    const report = aggregateUsageEvents(usageEvents as unknown as StoredEvent<UsageRecordedPayload>[], evidence as unknown as StoredEvent[]);
    const accountability = accountabilityFor(usageEvents, scoped, report);
    const orchestratorRunId = text(flags, 'orchestrator-run-id') ?? admittedOrchestratorRun(all);
    const orchestrator = await scanOrchestratorUsage({ runId: orchestratorRunId });
    const modelCoverage = recordedModelCoverage(usageEvents);
    const disclosure = 'child totals include only recorded usage events for the listed provider/model lanes; orchestrator usage is reported separately and is never merged into child totals';
    const result = { outcome: 'accountability_summary', session_id: sessionId,
      usage_events: usageEvents.length, groups: report.groups.length, accountability,
      coverage_disclosure: { text: disclosure, included_provider_models: modelCoverage, orchestrator_separate: true },
      orchestrator_lane: { label: 'ORCHESTRATOR_OWN_USAGE_SEPARATE', ...orchestrator } };
    if (flags.has('json')) ctx.stdout(JSON.stringify(result));
    else {
      const scope = sessionId === undefined ? 'store' : `session=${sessionId}`;
      ctx.stdout(`usage accountability scope=${scope} events=${usageEvents.length} groups=${report.groups.length}`);
      ctx.stdout(`qualifiers (aggregate metric cells; denominator=groups×lanes×fields=${accountability.coverage.aggregate_metric_cells}) EXACT=${accountability.qualifiers.EXACT} APPROXIMATE=${accountability.qualifiers.APPROXIMATE} UNKNOWN=${accountability.qualifiers.UNKNOWN}`);
      ctx.stdout(`distinct_runs_with_usage=${accountability.coverage.distinct_runs_with_usage} runs_with_usage=${accountability.coverage.runs_with_usage} (distinct run count)`);
      ctx.stdout(`coverage: recorded child provider/model lanes=${modelCoverage.join(', ') || '(none)'}; orchestrator usage is reported separately and is never merged into child totals`);
      ctx.stdout(`unexplained_remainder=${accountability.unexplained_remainder}: ${accountability.unexplained_remainder_reason}`);
      const cost = orchestrator.totals.cost.classification === 'UNKNOWN' ? 'UNKNOWN (no value)' : `$${orchestrator.totals.cost.value!.toFixed(2)}`;
      const measured = orchestrator.status === 'FOUND' && orchestrator.totals.observations > 0;
      ctx.stdout(`ORCHESTRATOR OWN USAGE (SEPARATE LANE) run_id=${orchestrator.run_id} status=${orchestrator.status} observations=${measured ? orchestrator.totals.observations : 'UNKNOWN'} total_tokens=${measured ? orchestrator.totals.total_tokens : 'UNKNOWN'} cost=${cost} cost_classification=${orchestrator.totals.cost.classification}`);
      ctx.stdout(`rule: ${accountability.rule}`);
    }
    return { exitCode: 0 };
  }
  const missing = [runId === undefined ? '--run-id' : null, sessionId === undefined ? '--session' : null,
    metric === undefined ? '--metric' : null, limitRaw === undefined ? '--limit' : null]
    .filter((x): x is string => x !== null);
  if (missing.length > 0) { ctx.stderr(`harness usage: missing required flag(s): ${missing.join(', ')}`); return { exitCode: 2 }; }
  if (!METRICS.includes(metric!)) {
    ctx.stderr(`harness usage: --metric must be one of ${METRICS.join(' | ')}`);
    return { exitCode: 2 };
  }
  const limit = Number(limitRaw);
  if (!Number.isFinite(limit) || limit <= 0) {
    ctx.stderr('harness usage: --limit must be a finite number greater than 0');
    return { exitCode: 2 };
  }

  const all = await readAllEvents(undefined, ctx.eventReader?.());
  const scoped = all.filter((event) => event.session_id === sessionId &&
    (event.run_id === runId || event.correlation?.run_id === runId));
  const usageEvents = scoped.filter(isUsageEvent);
  if (usageEvents.length === 0) {
    const result = { outcome: 'no_usage_recorded', run_id: runId, session_id: sessionId,
      usage_events: 0, message: 'no usage events recorded; this is not an implied zero or a clean pass' };
    ctx.stdout(flags.has('json') ? JSON.stringify(result) : result.message);
    return { exitCode: 2 };
  }

  const evidence = scoped.filter((event) => event.event_type !== 'usage_recorded');
  const report = aggregateUsageEvents(usageEvents as unknown as StoredEvent<UsageRecordedPayload>[], evidence as unknown as StoredEvent[]);
  const evaluated = report.groups.map((aggregate) => ({
    aggregate,
    guardrails: evaluateBudgetGuardrails(aggregate, { scope: 'task', metric: metric!, limit }),
  }));
  const actions = evaluated.map((item) => item.guardrails.kind === 'evaluated' ? item.guardrails.overall_action : 'unverified');
  const overallAction = actions.includes('stop_new_launches') ? 'stop_new_launches' :
    actions.includes('prepare_handoff') ? 'prepare_handoff' : actions.includes('reduce_fanout') ? 'reduce_fanout' :
      actions.includes('unverified') ? 'unverified' : 'proceed';

  // quota_snapshot evidence is recorded through the application seam
  // (queries.recordQuotaSnapshots): same shard, same payload keys, same
  // delivery block as before the seam existed.
  const accountability = accountabilityFor(usageEvents, scoped, report);

  const recorded = await recordQuotaSnapshots(
    { sessionId: sessionId!, runId: runId!, metric: metric!, limit, items: evaluated },
  );

  const orchestratorRunId = text(flags, 'orchestrator-run-id') ?? admittedOrchestratorRun(all);
  const orchestrator = await scanOrchestratorUsage({ runId: orchestratorRunId });
  const modelCoverage = recordedModelCoverage(usageEvents);
  const disclosure = 'child totals include only recorded usage events for the listed provider/model lanes; orchestrator usage is reported separately and is never merged into child totals';
  const result = { outcome: overallAction, run_id: runId, session_id: sessionId, metric, limit,
    usage_events: usageEvents.length, groups: evaluated, accountability, evidence_event_ids: recorded,
    coverage_disclosure: { text: disclosure, included_provider_models: modelCoverage, orchestrator_separate: true },
    orchestrator_lane: { label: 'ORCHESTRATOR_OWN_USAGE_SEPARATE', ...orchestrator } };
  if (flags.has('json')) ctx.stdout(JSON.stringify(result));
  else {
    ctx.stdout(`usage outcome=${overallAction} run=${runId} session=${sessionId} metric=${metric} events=${usageEvents.length}`);
    ctx.stdout(`accountability (aggregate metric cells; denominator=groups×lanes×fields=${accountability.coverage.aggregate_metric_cells}) EXACT=${accountability.qualifiers.EXACT} APPROXIMATE=${accountability.qualifiers.APPROXIMATE} UNKNOWN=${accountability.qualifiers.UNKNOWN} distinct_runs_with_usage=${accountability.coverage.distinct_runs_with_usage} runs_with_usage=${accountability.coverage.runs_with_usage} unexplained_remainder=${accountability.unexplained_remainder}`);
    ctx.stdout(`coverage: recorded child provider/model lanes=${modelCoverage.join(', ') || '(none)'}; orchestrator usage is reported separately and is never merged into child totals`);
    ctx.stdout(`ORCHESTRATOR OWN USAGE (SEPARATE LANE) status=${orchestrator.status} observations=${orchestrator.totals.observations} total_tokens=${orchestrator.totals.total_tokens}`);
    ctx.stdout('rule: UNKNOWN and account-level quota are never summed or attributed to task-level cost');
    ctx.stdout(`verdict evidence recorded: ${recorded.join(', ')}`);
  }
  return { exitCode: actionExit(overallAction as BudgetAction) };
};
