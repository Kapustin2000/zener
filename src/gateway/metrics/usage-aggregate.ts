// harness/events/usage-aggregate.ts — pure, read-only accountability projection.
// Erasable-types only (stripped by Node by default).
//
// This module intentionally does not merge the two Pi usage sources: JSONL
// records are per-message observations, while RPC records are cumulative
// snapshots. Combining them would double-count the same provider usage.

import type {
  StoredEvent, UsageCost, UsageMeasurement, UsageRecordedPayload, UsageSource,
} from '#src/store/guard/types.ts';
import type {
  UsageSourceSemantics, UsageAggregateKey, MeasurementCoverage, UsageUnknownReason,
  AggregatedMeasurement, AggregatedCost, UsageMetrics, UsageSourceAggregate,
  UsageAggregate, UsageAggregateReport,
} from '#src/store/guard/types.ts';

type UsageEvent = StoredEvent<UsageRecordedPayload>;

const METRIC_FIELDS = [
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
  'reasoning_tokens', 'total_tokens', 'duration',
] as const;
type MetricField = (typeof METRIC_FIELDS)[number];

function unknownMeasurement(): UsageMeasurement {
  return { classification: 'UNKNOWN' };
}

function unknownCost(): UsageCost {
  return { classification: 'UNKNOWN' };
}

function coverage(values: readonly (UsageMeasurement | UsageCost | undefined)[]): MeasurementCoverage {
  const result: MeasurementCoverage = { observations: values.length, exact: 0, approximate: 0, unknown: 0 };
  for (const value of values) {
    if (value?.classification === 'EXACT') result.exact += 1;
    else if (value?.classification === 'APPROXIMATE') result.approximate += 1;
    else result.unknown += 1; // absent optional cost is unknown, never free
  }
  return result;
}

function aggregateMeasurement(values: readonly UsageMeasurement[], reason: UsageUnknownReason = 'run predates recording'): AggregatedMeasurement {
  const c = coverage(values);
  if (values.length === 0 || c.unknown > 0) return { value: unknownMeasurement(), coverage: c, reason };
  if (c.exact === values.length) {
    return { value: { classification: 'EXACT', value: values.reduce((n, v) => n + ('value' in v ? v.value : 0), 0) }, coverage: c };
  }
  const first = values[0];
  if (first === undefined) return { value: unknownMeasurement(), coverage: c, reason };
  if (c.approximate === values.length && first.classification === 'APPROXIMATE' &&
      values.every((v) => v.classification === 'APPROXIMATE' && v.rule === first.rule && v.pricing_version === first.pricing_version)) {
    return { value: { classification: 'APPROXIMATE', value: values.reduce((n, v) => n + ('value' in v ? v.value : 0), 0), rule: first.rule, pricing_version: first.pricing_version }, coverage: c };
  }
  return { value: unknownMeasurement(), coverage: c };
}

function aggregateCost(values: readonly (UsageCost | undefined)[], reason: UsageUnknownReason = 'run predates recording'): AggregatedCost {
  const c = coverage(values);
  if (values.length === 0 || c.unknown > 0 || c.approximate !== values.length) return { value: unknownCost(), coverage: c, reason };
  const first = values[0];
  if (first?.classification === 'APPROXIMATE' &&
      values.every((v) => v?.classification === 'APPROXIMATE' && v.rule === first.rule && v.pricing_version === first.pricing_version)) {
    return { value: { classification: 'APPROXIMATE', value: values.reduce((n, v) => n + (v as Extract<UsageCost, { classification: 'APPROXIMATE' }>).value, 0), rule: first.rule, pricing_version: first.pricing_version }, coverage: c };
  }
  return { value: unknownCost(), coverage: c };
}

function emptyMetrics(events: readonly UsageEvent[], reason: UsageUnknownReason): UsageMetrics {
  const measurements = (field: MetricField): AggregatedMeasurement =>
    aggregateMeasurement(events.map((event) => event.payload[field]), reason);
  return {
    input_tokens: measurements('input_tokens'), output_tokens: measurements('output_tokens'),
    cache_read_tokens: measurements('cache_read_tokens'), cache_write_tokens: measurements('cache_write_tokens'),
    reasoning_tokens: measurements('reasoning_tokens'), total_tokens: measurements('total_tokens'),
    duration: measurements('duration'), cost: aggregateCost(events.map((event) => event.payload.cost), reason),
  };
}

function sourceId(event: UsageEvent): string | null {
  const id = event.delivery.source_event_id;
  return typeof id === 'string' && id.length > 0 ? `${event.payload.source}:${event.session_id}:${id}` : null;
}

function eventTime(event: UsageEvent, index: number): [number, number, number] {
  const timestamp = Date.parse(event.recorded_at);
  // schema validation normally guarantees a parseable time; retain input order
  // as a deterministic final tie-breaker if a caller bypassed validation.
  return [Number.isNaN(timestamp) ? Number.NEGATIVE_INFINITY : timestamp, event.session_seq, index];
}

function later(a: { event: UsageEvent; index: number }, b: { event: UsageEvent; index: number }): boolean {
  const aa = eventTime(a.event, a.index);
  const bb = eventTime(b.event, b.index);
  return aa[0] > bb[0] || (aa[0] === bb[0] && (aa[1] > bb[1] || (aa[1] === bb[1] && aa[2] > bb[2])));
}

function keyFor(event: UsageEvent): string {
  const p = event.payload;
  return JSON.stringify([event.session_id, p.run_id, p.task_id, p.provider, p.model]);
}

function unknownReason(events: readonly UsageEvent[], evidence: readonly StoredEvent[]): UsageUnknownReason {
  if (events.length === 0) return 'run predates recording';
  // The wiring emits a named integrity condition when it could not observe a
  // child. Preserve that distinction instead of presenting it as provider
  // non-reporting. Other UNKNOWN fields are honest provider absence.
  const usageUnobservable = evidence.some((event) => {
    if (event.event_type !== 'integrity_condition') return false;
    const payload = event.payload;
    return payload !== null && typeof payload === 'object' && !Array.isArray(payload) &&
      (payload as Record<string, unknown>).condition === 'usage_unobservable';
  });
  if (usageUnobservable) {
    return 'not recorded by us';
  }
  return 'not reported by provider';
}

function evidenceMatches(event: StoredEvent, key: UsageAggregateKey): boolean {
  if (event.session_id !== key.session_id || event.event_type === 'usage_recorded') return false;
  const run = event.run_id ?? event.correlation.run_id;
  const task = event.task_id ?? event.correlation.task_id;
  // Session-only evidence is useful but explicitly does not claim unrecorded
  // run/task attribution; conflicting recorded values are excluded.
  return (run === undefined || run === key.run_id) && (task === undefined || task === key.task_id);
}

/**
 * Projects already-stored usage events without writing, validating, or inferring
 * new facts. Stable source dedupe is scoped by source + harness session + source
 * event ID. Events without that durable source identity are retained separately.
 */
export function aggregateUsageEvents(
  usageEvents: readonly UsageEvent[],
  evidenceEvents: readonly StoredEvent[] = [],
): UsageAggregateReport {
  const seenSourceIds = new Set<string>();
  const accepted: { event: UsageEvent; index: number }[] = [];
  const deduplicatedByGroup = new Map<string, string[]>();
  const ignored: string[] = [];

  usageEvents.forEach((event, index) => {
    if (event.event_type !== 'usage_recorded') {
      ignored.push(event.event_id);
      return;
    }
    const stableId = sourceId(event);
    if (stableId !== null && seenSourceIds.has(stableId)) {
      const key = keyFor(event);
      const ids = deduplicatedByGroup.get(key) ?? [];
      ids.push(event.event_id);
      deduplicatedByGroup.set(key, ids);
      return;
    }
    if (stableId !== null) seenSourceIds.add(stableId);
    accepted.push({ event, index });
  });

  const groups = new Map<string, { key: UsageAggregateKey; events: { event: UsageEvent; index: number }[] }>();
  for (const item of accepted) {
    const p = item.event.payload;
    const key: UsageAggregateKey = { session_id: item.event.session_id, run_id: p.run_id, task_id: p.task_id, provider: p.provider, model: p.model };
    const encoded = keyFor(item.event);
    const group = groups.get(encoded) ?? { key, events: [] };
    group.events.push(item);
    groups.set(encoded, group);
  }

  return {
    groups: [...groups.values()].map(({ key, events }) => {
      const messages = events.filter(({ event }) => event.payload.source === 'pi_session_jsonl');
      const snapshots = events.filter(({ event }) => event.payload.source === 'pi_rpc_session_stats');
      // A cumulative source is a snapshot, so retain only the most recently
      // recorded observation rather than summing snapshots.
      const latest = snapshots.reduce<{ event: UsageEvent; index: number } | null>((current, item) =>
        current === null || later(item, current) ? item : current, null);
      const messageEvents = messages.map((item) => item.event);
      const cumulativeEvents = latest === null ? [] : [latest.event];
      const ids = (items: readonly UsageEvent[]): string[] => items.map((event) => event.event_id);
      const sourceIds = (items: readonly UsageEvent[]): string[] => items.map(sourceId).filter((id): id is string => id !== null);
      const matchingEvidence = evidenceEvents.filter((event) => evidenceMatches(event, key));
      const evidence = matchingEvidence.map((event) => event.event_id);
      const allObserved = events.map((item) => item.event);
      const messageReason = unknownReason(messageEvents, matchingEvidence);
      const cumulativeReason = unknownReason(cumulativeEvents, matchingEvidence);
      return {
        key,
        per_message: { source: 'pi_session_jsonl', semantics: 'per_message', event_ids: ids(messageEvents), source_event_ids: sourceIds(messageEvents), metrics: emptyMetrics(messageEvents, messageReason) },
        cumulative: { source: 'pi_rpc_session_stats', semantics: 'cumulative_snapshot', event_ids: ids(cumulativeEvents), source_event_ids: sourceIds(cumulativeEvents), metrics: emptyMetrics(cumulativeEvents, cumulativeReason) },
        operational: { fanout: unknownMeasurement(), retry: unknownMeasurement(), wait: unknownMeasurement(), unexplained_usage: unknownMeasurement() },
        provenance: { usage_event_ids: ids(allObserved), evidence_event_ids: evidence, source_event_ids: sourceIds(allObserved), deduplicated_event_ids: deduplicatedByGroup.get(JSON.stringify([key.session_id, key.run_id, key.task_id, key.provider, key.model])) ?? [] },
      };
    }),
    ignored_event_ids: ignored,
  };
}
