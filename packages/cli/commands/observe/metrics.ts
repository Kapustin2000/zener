// `harness metrics`: read-only delivery-loop health summary.
import type { StoredEvent } from '../../../../src/store/guard/types.ts';
import { measureDelivery } from '../../../../src/gateway/metrics/delivery-metrics.ts';
import type { DeliveryMetrics, LatencyDistribution } from '../../../../src/gateway/metrics/types.ts';
import { readAllEvents } from '../../../../src/gateway/reads/queries.ts';
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';


function latencySummary(value: LatencyDistribution) {
  return { samples: value.samples_ms.length, unknown: value.unknown,
    min_ms: value.min_ms, max_ms: value.max_ms, median_ms: value.median_ms };
}

/** Bounded operator-facing projection; deliberately omits event-sized arrays. */
export function summarizeMetrics(metrics: DeliveryMetrics) {
  return {
    funnel: metrics.funnel,
    terminal_coverage: {
      admissions: metrics.terminal_coverage.admissions,
      reached_terminal: metrics.terminal_coverage.reached_terminal,
      reached_none: metrics.terminal_coverage.reached_none,
      none_task_ids: metrics.terminal_coverage.none_task_ids.length,
    },
    reclaim: metrics.reclaim,
    duplication: {
      duplicate_task_ids: metrics.duplication.duplicate_task_ids.length,
      readmitted_after_kill_task_ids: metrics.duplication.readmitted_after_kill_task_ids.length,
    },
    usage: metrics.usage,
    latency: {
      admitted_to_materialisation: latencySummary(metrics.latency.admitted_to_materialisation),
      admitted_to_terminal: latencySummary(metrics.latency.admitted_to_terminal),
    },
  };
}

const emptyMetricsAbsence = () => ({
  classification: 'UNKNOWN' as const,
  reason: 'no recorded delivery events were read from the store',
});

export function formatMetrics(metrics: DeliveryMetrics): string[] {
  const f = metrics.funnel;
  const t = metrics.terminal_coverage;
  const r = metrics.reclaim;
  const d = metrics.duplication;
  const u = metrics.usage;
  const m = metrics.latency.admitted_to_materialisation;
  const term = metrics.latency.admitted_to_terminal;
  return [
    `metrics admissions=${f.admitted} started=${f.started} completed=${f.completed} verified=${f.verified}`,
    `  funnel_drop_off admitted_to_started=${f.drop_off[0]} started_to_completed=${f.drop_off[1]} completed_to_verified=${f.drop_off[2]}`,
    `  terminal admissions=${t.admissions} reached=${t.reached_terminal} none=${t.reached_none} none_task_ids=${t.none_task_ids.length}`,
    `  reclaim killed_after_completion=${r.killed_after_completion} killed_without_completion=${r.killed_without_completion}`,
    `  duplication duplicate_task_ids=${d.duplicate_task_ids.length} readmitted_after_kill_task_ids=${d.readmitted_after_kill_task_ids.length}`,
    `  usage runs=${u.runs_with_usage_recorded} input_tokens=${(u.fields.input_tokens?.EXACT ?? 0) + (u.fields.input_tokens?.APPROXIMATE ?? 0) + (u.fields.input_tokens?.UNKNOWN ?? 0)}`,
    `  latency materialisation_samples=${m.samples_ms.length} materialisation_unknown=${m.unknown} materialisation_min_ms=${m.min_ms ?? 'UNKNOWN'} materialisation_median_ms=${m.median_ms ?? 'UNKNOWN'} materialisation_max_ms=${m.max_ms ?? 'UNKNOWN'}`,
    `  latency terminal_samples=${term.samples_ms.length} terminal_unknown=${term.unknown} terminal_min_ms=${term.min_ms ?? 'UNKNOWN'} terminal_median_ms=${term.median_ms ?? 'UNKNOWN'} terminal_max_ms=${term.max_ms ?? 'UNKNOWN'}`,
  ];
}

export const METRICS_FLAG_SPEC = { value: [], boolean: ['json'] } as const;

export const metrics: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, METRICS_FLAG_SPEC);
  if ('error' in parsed) { ctx.stderr(`harness metrics: ${parsed.error}`); return { exitCode: 2 }; }
  let events: StoredEvent[];
  try { events = await readAllEvents() as unknown as StoredEvent[]; }
  catch (error) {
    ctx.stderr(`harness metrics: failed to read store: ${error instanceof Error ? error.message : String(error)}`);
    return { exitCode: 1 };
  }
  if (events.length === 0) {
    const absence = emptyMetricsAbsence();
    if (parsed.parsed.flags.has('json')) {
      ctx.stdout(JSON.stringify({ metrics: {}, absence }));
    } else {
      ctx.stdout(`metrics UNKNOWN reason=${absence.reason}`);
      ctx.stdout('  latency materialisation_samples=0 materialisation_unknown=UNKNOWN materialisation_min_ms=UNKNOWN materialisation_median_ms=UNKNOWN materialisation_max_ms=UNKNOWN');
      ctx.stdout('  latency terminal_samples=0 terminal_unknown=UNKNOWN terminal_min_ms=UNKNOWN terminal_median_ms=UNKNOWN terminal_max_ms=UNKNOWN');
    }
    return { exitCode: 0 };
  }
  const report = measureDelivery(events);
  if (parsed.parsed.flags.has('json')) ctx.stdout(JSON.stringify(summarizeMetrics(report)));
  else for (const line of formatMetrics(report)) ctx.stdout(line);
  return { exitCode: 0 };
};
