// harness/events/session-report.ts — end-to-end session accountability report.
// Erasable-types only (stripped by Node by default). Zero dependencies.
//
// Pure projection: Store events in, structured report out, plus a deterministic
// plain-text renderer (same bytes in -> same bytes out; no clock, no locale, no
// randomness). Aggregation is NOT reimplemented here: every number descends
// from aggregateUsageEvents(); this module only selects the imported groups
// into task/run/session scopes and merges those results under rules at least
// as conservative as the importer's (any UNKNOWN dominates; EXACT sums;
// APPROXIMATE merges only within an identical rule + pricing_version).
//
// Hard rules (US014-T26):
// 1. UNKNOWN usage is never imputed, averaged, prorated, or zero-filled. A
//    scope with any unknown portion reports that metric as UNKNOWN with
//    confidence DEGRADED_BY_UNKNOWN and names the portion's coverage.
// 2. Account-level quota never becomes task-level cost. quota_snapshot
//    evidence is listed verbatim; none of its numbers enter any rollup under
//    any scope. Unknown quota scope is treated as NOT attributable (fail
//    closed), mirroring budget-guard's ACCOUNT_LEVEL_QUOTA refusal.
// 3. The two Pi usage sources are never merged: per-message sums and the
//    cumulative snapshot stay separate lanes, exactly as in
//    usage-aggregate.ts and budget-guard.ts.
// 4. A run or task with zero usage events is reported with UNKNOWN numbers at
//    zero observations — absence of evidence is not evidence of zero cost.
// 5. Confidence vocabulary is the existing one — EXACT / APPROXIMATE /
//    DEGRADED_BY_UNKNOWN (reused from budget-guard). No parallel vocabulary.

import { USAGE_SOURCES } from '#src/store/guard/schema.ts';
import type {
  StoredEvent, UsageCost, UsageMeasurement, UsageRecordedPayload, UsageSource,
} from '#src/store/guard/types.ts';
import { aggregateUsageEvents } from './usage-aggregate.ts';
import type {
  AggregatedCost, AggregatedMeasurement, MeasurementCoverage, UsageAggregate,
  UsageSourceSemantics,
} from '#src/store/guard/types.ts';
import type { UnknownPortion, VerdictConfidence } from '#src/store/guard/types.ts';
import type {
  ReportConfidence, SessionReportMetric, ClassifiedValue, LaneId, LaneRollup, RollupCore,
  SessionScopeRollup, RunScopeRollup, TaskScopeRollup, QuotaScope, QuotaEvidence, SessionReport,
} from '#src/store/guard/types.ts';

const MEASUREMENT_FIELDS = [
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
  'reasoning_tokens', 'total_tokens', 'duration',
] as const;

/** Fixed metric order for the structured report and the renderer. */
export const SESSION_REPORT_METRICS = [...MEASUREMENT_FIELDS, 'cost'] as const;

const LANES = [
  { key: 'per_message', source: 'pi_session_jsonl', semantics: 'per_message' },
  { key: 'cumulative', source: 'pi_rpc_session_stats', semantics: 'cumulative_snapshot' },
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Locale-independent, deterministic ordering (never localeCompare).
function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function unionInOrder(lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const id of list) {
      if (!seen.has(id)) { seen.add(id); out.push(id); }
    }
  }
  return out;
}

function emptyCoverage(): MeasurementCoverage {
  return { observations: 0, exact: 0, approximate: 0, unknown: 0 };
}

function addCoverage(target: MeasurementCoverage, part: MeasurementCoverage): void {
  target.observations += part.observations;
  target.exact += part.exact;
  target.approximate += part.approximate;
  target.unknown += part.unknown;
}

/**
 * Merge imported aggregates across groups of one scope+lane. At least as
 * conservative as the importer: any UNKNOWN dominates; EXACT sums; APPROXIMATE
 * merges only within an identical rule + pricing_version; a mixed
 * EXACT/APPROXIMATE merge degrades to UNKNOWN (never an average, never a
 * partial sum presented as a total).
 */
function combineMeasurements(parts: readonly AggregatedMeasurement[]): AggregatedMeasurement {
  const coverage = emptyCoverage();
  for (const part of parts) addCoverage(coverage, part.coverage);
  const values = parts.map((part) => part.value);
  if (values.length === 0 || values.some((value) => value.classification === 'UNKNOWN')) {
    return { value: { classification: 'UNKNOWN' }, coverage,
      reason: parts.find((part) => part.reason)?.reason ?? (values.length === 0 ? 'run predates recording' : undefined) };
  }
  if (values.every((value) => value.classification === 'EXACT')) {
    let sum = 0;
    for (const value of values) if (value.classification === 'EXACT') sum += value.value;
    return { value: { classification: 'EXACT', value: sum }, coverage };
  }
  const first = values[0];
  if (first === undefined) return { value: { classification: 'UNKNOWN' }, coverage, reason: 'run predates recording' };
  if (first.classification === 'APPROXIMATE' &&
      values.every((value) => value.classification === 'APPROXIMATE' &&
        value.rule === first.rule && value.pricing_version === first.pricing_version)) {
    let sum = 0;
    for (const value of values) if (value.classification === 'APPROXIMATE') sum += value.value;
    return {
      value: { classification: 'APPROXIMATE', value: sum, rule: first.rule, pricing_version: first.pricing_version },
      coverage,
    };
  }
  return { value: { classification: 'UNKNOWN' }, coverage, reason: 'incompatible measurement classifications' };
}

// Cost has no EXACT classification anywhere in the schema; the merge mirrors
// combineMeasurements minus the EXACT branch.
function combineCosts(parts: readonly AggregatedCost[]): AggregatedCost {
  const coverage = emptyCoverage();
  for (const part of parts) addCoverage(coverage, part.coverage);
  const values = parts.map((part) => part.value);
  if (values.length === 0 || values.some((value) => value.classification === 'UNKNOWN')) {
    return { value: { classification: 'UNKNOWN' }, coverage,
      reason: parts.find((part) => part.reason)?.reason ?? (values.length === 0 ? 'run predates recording' : undefined) };
  }
  const first = values[0];
  if (first === undefined) return { value: { classification: 'UNKNOWN' }, coverage, reason: 'run predates recording' };
  if (first.classification === 'APPROXIMATE' &&
      values.every((value) => value.classification === 'APPROXIMATE' &&
        value.rule === first.rule && value.pricing_version === first.pricing_version)) {
    let sum = 0;
    for (const value of values) if (value.classification === 'APPROXIMATE') sum += value.value;
    return {
      value: { classification: 'APPROXIMATE', value: sum, rule: first.rule, pricing_version: first.pricing_version },
      coverage,
    };
  }
  return { value: { classification: 'UNKNOWN' }, coverage, reason: 'incompatible cost classifications' };
}

function confidenceOf(value: UsageMeasurement | UsageCost): ReportConfidence {
  if (value.classification === 'EXACT') return 'EXACT';
  if (value.classification === 'APPROXIMATE') return 'APPROXIMATE';
  return 'DEGRADED_BY_UNKNOWN';
}

// Scope-level confidence mirrors budget-guard's overall_action rule: an
// unknown portion WITH observations (hidden usage, or a cost never reported)
// degrades the whole scope, while an unknown portion at zero observations
// (e.g. the empty cumulative lane of a per-message-only task) is explicitly
// named but does not dominate the overall verdict.
function scopeConfidence(measured: boolean, lanes: readonly [LaneRollup, LaneRollup]): ReportConfidence {
  if (!measured) return 'DEGRADED_BY_UNKNOWN';
  let anyApproximate = false;
  for (const lane of lanes) {
    for (const metric of lane.metrics) {
      if (metric.confidence === 'DEGRADED_BY_UNKNOWN') {
        if (metric.coverage.observations > 0) return 'DEGRADED_BY_UNKNOWN';
        continue;
      }
      if (metric.confidence === 'APPROXIMATE') anyApproximate = true;
    }
  }
  return anyApproximate ? 'APPROXIMATE' : 'EXACT';
}

function buildLaneRollup(lane: (typeof LANES)[number], groups: readonly UsageAggregate[]): LaneRollup {
  const parts = groups.map((group) => group[lane.key]);
  const metrics: ClassifiedValue[] = [];
  for (const field of MEASUREMENT_FIELDS) {
    const combined = combineMeasurements(parts.map((part) => part.metrics[field]));
    metrics.push({ field, value: combined.value, confidence: confidenceOf(combined.value), coverage: combined.coverage, ...(combined.reason === undefined ? {} : { reason: combined.reason }) });
  }
  const cost = combineCosts(parts.map((part) => part.metrics.cost));
  metrics.push({ field: 'cost', value: cost.value, confidence: confidenceOf(cost.value), coverage: cost.coverage, ...(cost.reason === undefined ? {} : { reason: cost.reason }) });
  return {
    lane: lane.key,
    source: lane.source,
    semantics: lane.semantics,
    metrics,
    event_ids: unionInOrder(parts.map((part) => part.event_ids)),
    provider_models: [...new Set(groups
      .filter((group) => group[lane.key].event_ids.length > 0)
      .map((group) => `${group.key.provider}/${group.key.model}`))].sort(byString),
  };
}

function buildScopeRollup(label: string, groups: readonly UsageAggregate[]): RollupCore {
  const measured = groups.length > 0;
  const lanes: [LaneRollup, LaneRollup] = [
    buildLaneRollup(LANES[0], groups),
    buildLaneRollup(LANES[1], groups),
  ];
  const unknown_portions: UnknownPortion[] = [];
  for (const lane of lanes) {
    for (const metric of lane.metrics) {
      if (metric.confidence === 'DEGRADED_BY_UNKNOWN') {
        unknown_portions.push({ field: `${label}/${lane.lane}.metrics.${metric.field}`, coverage: metric.coverage });
      }
    }
  }
  return {
    measured,
    lanes,
    confidence: scopeConfidence(measured, lanes),
    unknown_portions,
    usage_event_ids: unionInOrder(groups.map((group) => group.provenance.usage_event_ids)),
    deduplicated_event_ids: unionInOrder(groups.map((group) => group.provenance.deduplicated_event_ids)),
  };
}

function quotaEvidenceOf(event: StoredEvent): QuotaEvidence {
  const payload = isPlainObject(event.payload) ? event.payload : {};
  const correlation = isPlainObject(event.correlation) ? event.correlation : {};
  const text = (value: unknown): string | null =>
    typeof value === 'string' && value.length > 0 ? value : null;
  const finite = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  const scope: QuotaScope = payload.scope === 'account' ? 'account'
    : payload.scope === 'task' ? 'task' : 'unattributed';
  const guardrails = isPlainObject(payload.guardrails) ? payload.guardrails : {};
  return {
    event_id: event.event_id,
    scope,
    // Fail closed: only an explicit task scope is task-attributable.
    attributable_to_task: scope === 'task',
    run_id: text(event.run_id ?? correlation.run_id),
    task_id: text(event.task_id ?? correlation.task_id),
    condition: text(payload.condition),
    metric: text(payload.metric),
    limit: finite(payload.limit),
    basis: text(payload.basis),
    refusal_code: text(payload.refusal_code) ?? text(guardrails.refusal_code),
  };
}

// --- Malformed-usage gate (US014-T34, T29 review MAJOR) ---------------------
// The gate mirrors the payload shape schema.ts validateEvent() enforces for
// usage_recorded, field by field, because this module reads every one of those
// fields — source, provider, model, run_id, task_id, the seven measurements and
// the optional cost — directly or through aggregateUsageEvents(). A payload
// failing ANY check is refused whole: counted in inputs.malformed_usage and
// named in malformed_usage_event_ids, never partially parsed. The gate
// previously checked only payload.source, which let a schema-invalid but
// gate-valid event be partially parsed and mislabeled (e.g. task_id: 42 with
// output_tokens: "garbage" contributed its input_tokens to the session total
// while remaining attributable to no run and no task).

const USAGE_PAYLOAD_TEXT_FIELDS = ['provider', 'model', 'task_id', 'run_id'] as const;

function isUsageMeasurementShape(value: unknown): boolean {
  if (!isPlainObject(value) ||
      (value.classification !== 'EXACT' && value.classification !== 'APPROXIMATE' &&
       value.classification !== 'UNKNOWN')) return false;
  if (value.classification === 'UNKNOWN') return Object.keys(value).length === 1;
  if (typeof value.value !== 'number' || !Number.isSafeInteger(value.value) || value.value < 0) return false;
  if (value.classification === 'EXACT') return Object.keys(value).length === 2;
  return value.rule === 'pi_rate_table' &&
    typeof value.pricing_version === 'string' &&
    value.pricing_version.length > 0 && value.pricing_version.length <= 128 &&
    !/[\r\n]/.test(value.pricing_version) && Object.keys(value).length === 4;
}

function isUsageCostShape(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.classification === 'UNKNOWN') return Object.keys(value).length === 1;
  return value.classification === 'APPROXIMATE' &&
    typeof value.value === 'number' && Number.isFinite(value.value) && value.value >= 0 &&
    value.rule === 'pi_rate_table' &&
    typeof value.pricing_version === 'string' &&
    value.pricing_version.length > 0 && value.pricing_version.length <= 128 &&
    !/[\r\n]/.test(value.pricing_version) && Object.keys(value).length === 4;
}

function isWellFormedUsagePayload(payload: unknown): boolean {
  if (!isPlainObject(payload)) return false;
  const allowed = new Set<string>([
    ...USAGE_PAYLOAD_TEXT_FIELDS, ...MEASUREMENT_FIELDS, 'source', 'cost',
  ]);
  for (const key of Object.keys(payload)) if (!allowed.has(key)) return false;
  for (const field of USAGE_PAYLOAD_TEXT_FIELDS) {
    const value = payload[field];
    if (typeof value !== 'string' || value.length === 0 || value.length > 256 ||
        /[\r\n]/.test(value)) return false;
  }
  if (typeof payload.source !== 'string' ||
      !(USAGE_SOURCES as readonly string[]).includes(payload.source)) return false;
  for (const field of MEASUREMENT_FIELDS) {
    if (!isUsageMeasurementShape(payload[field])) return false;
  }
  return payload.cost === undefined || isUsageCostShape(payload.cost);
}

/**
 * Pure projection from Store events to a session accountability report. All
 * usage numbers come from the imported aggregateUsageEvents(); quota_snapshot
 * events are carried as verbatim evidence and never contribute a number; runs
 * or tasks observed only through evidence appear as unmeasured (UNKNOWN), not
 * as zero.
 */
export function buildSessionReport(events: readonly StoredEvent[]): SessionReport {
  const usageEvents: StoredEvent<UsageRecordedPayload>[] = [];
  const malformedUsageEventIds: string[] = [];
  const evidenceEvents: StoredEvent[] = [];
  let quotaCount = 0;

  for (const event of events) {
    if (event.event_type === 'usage_recorded') {
      if (isWellFormedUsagePayload(event.payload)) {
        usageEvents.push(event as StoredEvent<UsageRecordedPayload>);
      } else {
        malformedUsageEventIds.push(event.event_id); // never partially parsed
      }
      continue;
    }
    if (event.event_type === 'quota_snapshot') quotaCount += 1;
    evidenceEvents.push(event);
  }

  const aggregate = aggregateUsageEvents(usageEvents, evidenceEvents);
  const groups = [...aggregate.groups].sort((a, b) =>
    byString(a.key.session_id, b.key.session_id) || byString(a.key.run_id, b.key.run_id) ||
    byString(a.key.task_id, b.key.task_id) || byString(a.key.provider, b.key.provider) ||
    byString(a.key.model, b.key.model));

  // Run/task discovery: every event may carry attribution (top-level or
  // correlation), and usage payloads are the aggregation's grouping authority.
  const runIds = new Set<string>();
  const taskRunIds = new Map<string, Set<string>>();
  const noteAttribution = (runId: unknown, taskId: unknown): void => {
    const run = typeof runId === 'string' && runId.length > 0 ? runId : null;
    const task = typeof taskId === 'string' && taskId.length > 0 ? taskId : null;
    if (run !== null) runIds.add(run);
    if (task !== null) {
      const runs = taskRunIds.get(task) ?? new Set<string>();
      if (run !== null) runs.add(run);
      taskRunIds.set(task, runs);
    }
  };
  for (const event of events) {
    const correlation = isPlainObject(event.correlation) ? event.correlation : {};
    noteAttribution(event.run_id ?? correlation.run_id, event.task_id ?? correlation.task_id);
  }
  for (const event of usageEvents) noteAttribution(event.payload.run_id, event.payload.task_id);

  const session: SessionScopeRollup = { scope: 'session', ...buildScopeRollup('session', groups) };
  const runs: RunScopeRollup[] = [...runIds].sort(byString).map((runId) => ({
    scope: 'run' as const,
    run_id: runId,
    ...buildScopeRollup(`run:${runId}`, groups.filter((group) => group.key.run_id === runId)),
  }));
  const tasks: TaskScopeRollup[] = [...taskRunIds.keys()].sort(byString).map((taskId) => ({
    scope: 'task' as const,
    task_id: taskId,
    run_ids: [...(taskRunIds.get(taskId) ?? [])].sort(byString),
    ...buildScopeRollup(`task:${taskId}`, groups.filter((group) => group.key.task_id === taskId)),
  }));

  const quota_evidence = events
    .filter((event) => event.event_type === 'quota_snapshot')
    .map(quotaEvidenceOf)
    .sort((a, b) => byString(a.event_id, b.event_id));

  return {
    session_ids: [...new Set(events.map((event) => event.session_id))].sort(byString),
    inputs: {
      events: events.length,
      usage_recorded: usageEvents.length,
      quota_snapshots: quotaCount,
      other_evidence: evidenceEvents.length - quotaCount,
      malformed_usage: malformedUsageEventIds.length,
    },
    malformed_usage_event_ids: malformedUsageEventIds,
    session,
    runs,
    tasks,
    quota_evidence,
  };
}

function renderMetric(metric: ClassifiedValue): string {
  const coverage = `observations=${metric.coverage.observations} exact=${metric.coverage.exact} ` +
    `approximate=${metric.coverage.approximate} unknown=${metric.coverage.unknown}`;
  if (metric.value.classification === 'UNKNOWN') {
    return `${metric.field}: UNKNOWN (confidence=${metric.confidence} ${coverage} reason=${metric.reason ?? 'not specified'})`;
  }
  const rule = metric.value.classification === 'APPROXIMATE'
    ? ` rule=${metric.value.rule} pricing_version=${metric.value.pricing_version}`
    : '';
  return `${metric.field}: ${String(metric.value.value)} (confidence=${metric.confidence}${rule} ${coverage})`;
}

function renderRollup(lines: string[], heading: string, rollup: RollupCore): void {
  const usage = rollup.measured
    ? `usage_events=${rollup.usage_event_ids.length}`
    : 'usage_events=0 (no usage recorded: UNKNOWN, not zero)';
  lines.push(`${heading} confidence=${rollup.confidence} ${usage}`);
  for (const lane of rollup.lanes) {
    lines.push(`  lane ${lane.lane} source=${lane.source} semantics=${lane.semantics} events=${lane.event_ids.length}`);
    for (const metric of lane.metrics) lines.push(`    ${renderMetric(metric)}`);
  }
}

/**
 * Deterministic plain-text rendering: no clock, no locale, no randomness; scope
 * and metric order is fixed, so identical input bytes yield identical output
 * bytes.
 */
export function renderSessionReport(report: SessionReport): string {
  const lines: string[] = [];
  lines.push('SESSION ACCOUNTABILITY REPORT');
  lines.push(`session_ids: ${report.session_ids.join(', ') || '(none)'}`);
  lines.push(
    `inputs: events=${report.inputs.events} usage_recorded=${report.inputs.usage_recorded} ` +
    `quota_snapshots=${report.inputs.quota_snapshots} other_evidence=${report.inputs.other_evidence} ` +
    `malformed_usage=${report.inputs.malformed_usage}`);
  lines.push('confidence: EXACT | APPROXIMATE | DEGRADED_BY_UNKNOWN; UNKNOWN is never imputed, averaged, prorated, or zero-filled');
  lines.push('quota evidence numbers never enter any rollup below');
  lines.push('');
  renderRollup(lines, '[session]', report.session);
  for (const run of report.runs) renderRollup(lines, `[run] run_id=${run.run_id}`, run);
  for (const task of report.tasks) {
    renderRollup(lines, `[task] task_id=${task.task_id} runs=${task.run_ids.join(',') || 'none'}`, task);
  }
  lines.push('quota evidence (verbatim; never attributed to task-level cost):');
  if (report.quota_evidence.length === 0) lines.push('  (none)');
  for (const quota of report.quota_evidence) {
    lines.push(
      `  ${quota.event_id} scope=${quota.scope} attributable_to_task=${quota.attributable_to_task} ` +
      `condition=${quota.condition ?? 'UNKNOWN'} metric=${quota.metric ?? 'UNKNOWN'} ` +
      `limit=${quota.limit === null ? 'UNKNOWN' : String(quota.limit)} refusal_code=${quota.refusal_code ?? 'UNKNOWN'}`);
  }
  if (report.malformed_usage_event_ids.length > 0) {
    lines.push(`malformed usage events excluded from every number: ${report.malformed_usage_event_ids.join(', ')}`);
  }
  return `${lines.join('\n')}\n`;
}
