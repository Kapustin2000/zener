// packages/tui/dashboard/data.ts — the usage-aggregation + freshness-probe primitives
// shared by the v2 Explorer's data layer. RE-USES existing readers only (owner
// instruction): the usage aggregate (src/gateway/metrics/usage-aggregate.ts) and the
// event reader (src/gateway/reads/queries.ts readAllEvents, called by explorer-data.ts).
// Nothing here opens a second connection pool or forks a SQL query that already exists
// elsewhere.
//
// Trimmed 2026-09-27 (owner: move the UI to Ink, delete the v1 legacy flat-tab engine —
// v2 Explorer is the sole surviving UI). Removed: buildViewModel, toEntityRows,
// buildCensusSummary, and the buildNeedsYou call — all v1-ViewModel-only, no v2 consumer.
// Kept: isUsageEvent/buildUsageSummary/buildEventRows (reused by entity-detail.ts) and
// probeFreshness/freshnessProbesEqual (the cheap "has anything changed" poll-skip check,
// reused by the new Ink app's refresh loop — same perf discipline as before: a poll tick
// that finds nothing changed never re-reads/re-aggregates the whole event history).

import { sql } from 'kysely';
import type { Db } from '../../../src/store/index.ts';
import { aggregateUsageEvents } from '../../../src/gateway/metrics/usage-aggregate.ts';
import type { UsageRecordedPayload, StoredEvent } from '../../../src/store/guard/types.ts';
import type { RawEvent } from '../../../src/gateway/reads/types.ts';
import type { DashboardKpi, EventRow, FreshnessProbe, UsageSummary } from './types.ts';

const EVENTS_LIMIT = 30;
const DECISION_EVENT_TYPES = new Set(['planner_decision', 'decision_recorded', 'integrity_condition']);

export function isUsageEvent(event: RawEvent): event is RawEvent & StoredEvent<UsageRecordedPayload> {
  return event.event_type === 'usage_recorded' && event.payload !== null &&
    typeof event.payload === 'object' && !Array.isArray(event.payload) &&
    typeof (event.payload as Record<string, unknown>).source === 'string';
}

function isUsageUnobservable(event: RawEvent): boolean {
  if (event.event_type !== 'integrity_condition') return false;
  const payload = event.payload;
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload) &&
    (payload as Record<string, unknown>).condition === 'usage_unobservable';
}

export function buildUsageSummary(allEvents: readonly RawEvent[]): UsageSummary {
  const usageEvents = allEvents.filter(isUsageEvent);
  const evidence = allEvents.filter((event) => event.event_type !== 'usage_recorded');
  const report = aggregateUsageEvents(
    usageEvents as unknown as StoredEvent<UsageRecordedPayload>[],
    evidence as unknown as StoredEvent[],
  );
  const METRICS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
    'reasoning_tokens', 'total_tokens', 'duration', 'cost'] as const;
  const qualifiers = { EXACT: 0, APPROXIMATE: 0, UNKNOWN: 0 };
  for (const group of report.groups) {
    for (const metrics of [group.per_message.metrics, group.cumulative.metrics]) {
      for (const name of METRICS) qualifiers[metrics[name as keyof typeof metrics].value.classification] += 1;
    }
  }
  const modelCoverage = [...new Set(usageEvents.map((event) => `${event.payload.provider}/${event.payload.model}`))].sort();
  // Owner req 2026-09-26: per-provider/model tokens + $, each with its own evidence class —
  // preferring the cumulative snapshot (the authoritative per-session total) over the
  // per-message sum, since they would otherwise double-count the same usage.
  type ClassTotal = { value: number; pricingVersion: string };
  type ModelRollup = {
    provider: string; model: string;
    exactTokens: number; exactTokenMeasurements: number; exactCostUsd: number;
    approximateTokens: ClassTotal[]; approximateCosts: ClassTotal[];
    unknownTokenMeasurements: number; unknownCostMeasurements: number;
  };
  const exactCostsByModel = new Map<string, { value: number; measurements: number }>();
  // Cost is intentionally APPROXIMATE/UNKNOWN in the current producer type, but
  // retain valid EXACT values from older/forward-compatible event bytes rather than
  // turning an observed zero into absence (or treating every model as zero).
  for (const event of usageEvents) {
    const cost = event.payload.cost as unknown as { classification?: string; value?: unknown } | undefined;
    if (cost?.classification !== 'EXACT' || typeof cost.value !== 'number') continue;
    const key = `${event.payload.provider}/${event.payload.model}`;
    const previous = exactCostsByModel.get(key) ?? { value: 0, measurements: 0 };
    exactCostsByModel.set(key, { value: previous.value + cost.value, measurements: previous.measurements + 1 });
  }
  const byModelMap = new Map<string, ModelRollup>();
  for (const group of report.groups) {
    const source = group.cumulative.event_ids.length > 0 ? group.cumulative : group.per_message;
    const tokensV = source.metrics.total_tokens.value;
    const costV = source.metrics.cost.value;
    const key = `${group.key.provider}/${group.key.model}`;
    const exactCost = exactCostsByModel.get(key);
    const rollup = byModelMap.get(key) ?? { provider: group.key.provider, model: group.key.model, exactTokens: 0, exactTokenMeasurements: 0, exactCostUsd: exactCost?.value ?? 0, approximateTokens: [], approximateCosts: [], unknownTokenMeasurements: 0, unknownCostMeasurements: 0 };
    if (tokensV.classification === 'EXACT') { rollup.exactTokens += tokensV.value; rollup.exactTokenMeasurements += 1; }
    else if (tokensV.classification === 'APPROXIMATE') rollup.approximateTokens.push({ value: tokensV.value, pricingVersion: tokensV.pricing_version });
    else rollup.unknownTokenMeasurements += 1;
    if (costV.classification === 'APPROXIMATE') rollup.approximateCosts.push({ value: costV.value, pricingVersion: costV.pricing_version });
    else if (exactCost === undefined) rollup.unknownCostMeasurements += 1;
    byModelMap.set(key, rollup);
  }
  // Legacy scalar fields remain only for compatibility with callers not yet migrated;
  // the renderer and KPI use the class-separated fields above and never blend them.
  const byModel = [...byModelMap.values()].map((m) => ({ ...m,
    tokens: m.exactTokens, tokensClass: 'EXACT' as const, costUsd: m.exactCostUsd, costClass: 'EXACT' as const,
    exactCostMeasurements: exactCostsByModel.get(`${m.provider}/${m.model}`)?.measurements ?? 0,
    pricingVersion: m.approximateCosts[0]?.pricingVersion,
  })).sort((a, b) => (b.exactTokens + b.approximateTokens.reduce((n, v) => n + v.value, 0)) - (a.exactTokens + a.approximateTokens.reduce((n, v) => n + v.value, 0)));
  return {
    usageEvents: usageEvents.length,
    groups: report.groups.length,
    qualifiers,
    unobservableCount: evidence.filter(isUsageUnobservable).length,
    modelCoverage,
    byModel,
  };
}

/** Derive LIVE only from recorded evidence: a child admission must have a later
 * pane_assigned claim and no recorded terminal/reclaim event. Bare admissions are
 * deliberately excluded. This is poll-on-request Store evidence, not a runtime poll. */
export function buildDashboardKpi(allEvents: readonly RawEvent[], taskIds?: ReadonlySet<string>): DashboardKpi {
  const scoped = taskIds === undefined ? allEvents : allEvents.filter((e) => {
    const id = e.task_id ?? e.correlation?.task_id;
    return typeof id === 'string' && taskIds.has(id);
  });
  const admissions = new Map<string, string>();
  for (const e of scoped) {
    if (e.event_type !== 'child_admitted' || e.run_id === undefined) continue;
    admissions.set(e.run_id, e.recorded_at);
  }
  const assigned = new Map<string, string>();
  const terminal = new Set<string>();
  for (const e of scoped) {
    if (e.run_id === undefined) continue;
    if (e.event_type === 'pane_lifecycle') {
      const transition = (e.payload as Record<string, unknown> | null)?.transition;
      if (transition === 'pane_assigned') assigned.set(e.run_id, e.recorded_at);
      if (transition === 'pane_reclaimed') terminal.add(e.run_id);
    }
    if (['run_end', 'child_completed', 'child_failed', 'child_killed'].includes(e.event_type)) terminal.add(e.run_id);
  }
  const liveTimes = [...admissions].flatMap(([runId, admittedAt]) => {
    const paneAt = assigned.get(runId);
    return paneAt !== undefined && paneAt >= admittedAt && !terminal.has(runId) ? [paneAt] : [];
  });
  const usage = buildUsageSummary(scoped);
  // Preserve a measured zero as zero; null means there was no cost evidence at all.
  const exactModels = usage.byModel.filter((m) => (m.exactCostMeasurements ?? 0) > 0);
  const exactCostUsd = exactModels.length === 0 ? null : exactModels.reduce((sum, m) => sum + (m.exactCostUsd ?? 0), 0);
  const approximate = usage.byModel.flatMap((m) => m.approximateCosts ?? []);
  const approximateCostUsd = approximate.length === 0 ? null : approximate.reduce((sum, m) => sum + m.value, 0);
  const unknownCostMeasurements = usage.byModel.reduce((sum, m) => sum + (m.unknownCostMeasurements ?? 0), 0);
  return {
    live: liveTimes.length,
    liveAsOf: liveTimes.length === 0 ? null : liveTimes.sort().at(-1) ?? null,
    liveSource: liveTimes.length === 0 ? 'unknown' : 'recorded_pane_evidence',
    exactCostUsd,
    approximateCostUsd,
    approximatePricingVersion: approximate.map((m) => m.pricingVersion).find((v): v is string => v !== undefined) ?? null,
    unknownCostMeasurements,
  };
}

export function buildEventRows(allEvents: readonly RawEvent[]): EventRow[] {
  return allEvents
    .filter((event) => DECISION_EVENT_TYPES.has(event.event_type))
    .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at))
    .slice(-EVENTS_LIMIT)
    .reverse()
    .map((event) => {
      const payload = event.payload as Record<string, unknown> | null;
      const summary = event.event_type === 'decision_recorded'
        ? String(payload?.summary ?? payload?.decision_type ?? 'UNKNOWN')
        : event.event_type === 'integrity_condition'
          ? String(payload?.condition ?? 'UNKNOWN')
          : 'planner_decision';
      const correlationRunId = event.correlation?.run_id;
      return {
        recordedAt: event.recorded_at,
        eventType: event.event_type,
        runId: event.run_id ?? (typeof correlationRunId === 'string' ? correlationRunId : undefined),
        summary,
      };
    });
}

/** ONE cheap round trip: two index-only `max(id)` lookups (both tables are append-only —
 * event_stream and task_state_events, the log EVERY project/epic/task create/transition
 * writes to — so a higher id never goes missing and equality is a sound "nothing changed"
 * signal). No `count(*)` (a real scan on a large append-only table); the monotonic id
 * alone is sufficient. Used to skip the full frame rebuild on an idle store instead of
 * re-reading and re-aggregating the whole event history every poll tick. */
export async function probeFreshness(db: Db, schema: string): Promise<FreshnessProbe> {
  const row = await sql<{ event_max: string | null; task_max: string | null }>`
    select
      (select max(${sql.id('streamId')})::text from ${sql.id(schema, 'event_stream')}) as event_max,
      (select max(${sql.id('id')})::text from ${sql.id(schema, 'task_state_events')}) as task_max
  `.execute(db.kyselyDb);
  const r = row.rows[0];
  return { eventStreamMaxId: r?.event_max ?? null, taskStateMaxId: r?.task_max ?? null };
}

export function freshnessProbesEqual(a: FreshnessProbe, b: FreshnessProbe): boolean {
  return a.eventStreamMaxId === b.eventStreamMaxId && a.taskStateMaxId === b.taskStateMaxId;
}
