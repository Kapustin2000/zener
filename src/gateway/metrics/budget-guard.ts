// harness/events/budget-guard.ts — pure budget guardrail verdicts over a UsageAggregate.
// Erasable-types only (stripped by Node by default). Zero dependencies.
//
// Purity contract: no IO, no Store writes, no clock reads. The caller records.
//
// Boundaries this module must never cross (US014-T2):
// 1. UNKNOWN usage is never arithmetically converted. A lane whose measured
//    metric is UNKNOWN yields a DEGRADED_BY_UNKNOWN verdict that names the
//    unknown portion with its observation coverage; it carries no observed
//    number, no utilization, no remaining budget, and no threshold claim.
//    `proceed` is never claimed over an unmeasured portion.
// 2. Account/subscription-level quota is never attributed to a task. An
//    account-scoped limit input is refused, and the refusal is a named field.
// 3. The two Pi usage sources are never merged (per-message sums and the
//    cumulative snapshot would double-count): each lane gets its own verdict.
//    overall_action is a severity maximum over lane verdicts, never a merged
//    measurement.

import type { MeasurementCoverage, UsageAggregate } from '#src/store/guard/types.ts';
import type { UsageCost, UsageMeasurement, UsageSource, ThresholdAction, Thresholds, ThresholdOverrides, BudgetAction, VerdictConfidence, BudgetMetric, BudgetLimitInput, UnknownPortion, ObservedValue, EvaluatedLaneVerdict, DegradedLaneVerdict, TaskLaneVerdict, RefusalCode, BudgetGuardrailReport } from '#src/store/guard/types.ts';

/** Defaults mirror the operating policy: 50% / 75% / 90%. */
export const DEFAULT_BUDGET_THRESHOLDS: Readonly<Thresholds> = {
  reduce_fanout: 50,
  prepare_handoff: 75,
  stop_new_launches: 90,
};

const LANES = [
  { key: 'per_message', source: 'pi_session_jsonl' },
  { key: 'cumulative', source: 'pi_rpc_session_stats' },
] as const;

const THRESHOLD_ORDER: readonly ThresholdAction[] = [
  'reduce_fanout', 'prepare_handoff', 'stop_new_launches',
];

const ACTION_SEVERITY: Readonly<Record<BudgetAction, number>> = {
  proceed: 0, unverified: 1, reduce_fanout: 2, prepare_handoff: 3, stop_new_launches: 4,
};

// Overrides are caller input: malformed or non-graduated thresholds are
// rejected (named refusal), never coerced into a silently different policy.
function resolveThresholds(overrides?: ThresholdOverrides): Thresholds | null {
  const merged: Thresholds = { ...DEFAULT_BUDGET_THRESHOLDS, ...overrides };
  for (const action of THRESHOLD_ORDER) {
    const percent = merged[action];
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent <= 0 || percent > 100) return null;
  }
  const [low, mid, high] = THRESHOLD_ORDER.map((action) => merged[action]);
  if (low === undefined || mid === undefined || high === undefined) return null;
  return low < mid && mid < high ? merged : null;
}

/**
 * Pure budget guardrail: turns a task-scoped UsageAggregate plus one explicit
 * limit into per-source verdicts at the configured thresholds (defaults 50 /
 * 75 / 90; `>=` semantics — a value exactly at a boundary crosses it).
 *
 * Threshold comparison is cross-multiplication (observed * 100 vs percent *
 * limit) — never a division — so exact integer observations compare exactly
 * and an UNKNOWN measurement can never reach arithmetic. Cost is APPROXIMATE
 * by construction; its verdict carries confidence APPROXIMATE, never EXACT.
 */
export function evaluateBudgetGuardrails(
  aggregate: UsageAggregate,
  limit: BudgetLimitInput,
  overrides?: ThresholdOverrides,
): BudgetGuardrailReport {
  if (limit.scope === 'account') {
    const basis = limit.basis ? ` (${limit.basis})` : '';
    return {
      kind: 'refused',
      refusal_code: 'ACCOUNT_LEVEL_QUOTA',
      refusal_reason:
        `input quota is account/subscription-scoped${basis}; refusing to attribute it to task ` +
        `${aggregate.key.task_id}. Re-scope the limit to the task or supply task-attributable measurements.`,
      attributable_to_task: false,
      metric: limit.metric,
    };
  }
  if (typeof limit.limit !== 'number' || !Number.isFinite(limit.limit) || limit.limit <= 0) {
    return {
      kind: 'refused',
      refusal_code: 'INVALID_LIMIT',
      refusal_reason:
        `task-scoped limit must be a finite number > 0 (got ${String(limit.limit)}); a zero or ` +
        'absent limit would make utilization meaningless or a division by zero',
      attributable_to_task: false,
      metric: limit.metric,
    };
  }
  const thresholds = resolveThresholds(overrides);
  if (thresholds === null) {
    return {
      kind: 'refused',
      refusal_code: 'INVALID_THRESHOLDS',
      refusal_reason:
        'threshold overrides must be finite percents in (0, 100] and strictly increasing from ' +
        'reduce_fanout through stop_new_launches',
      attributable_to_task: false,
      metric: limit.metric,
    };
  }

  const verdicts: TaskLaneVerdict[] = LANES.map((lane): TaskLaneVerdict => {
    const aggregated = aggregate[lane.key].metrics[limit.metric];
    const observed = aggregated.value;
    if (observed.classification === 'UNKNOWN') {
      return {
        kind: 'degraded_by_unknown' as const,
        source: lane.source,
        metric: limit.metric,
        limit: limit.limit,
        observed: { classification: 'UNKNOWN' as const },
        action: 'unverified' as const,
        confidence: 'DEGRADED_BY_UNKNOWN' as const,
        unknown_portion: [{
          field: `${lane.key}.metrics.${limit.metric}`,
          coverage: aggregated.coverage,
        }],
      };
    }
    const value = observed.value;
    const crossed = THRESHOLD_ORDER.filter((action) => value * 100 >= thresholds[action] * limit.limit);
    const governing = crossed.length > 0 ? (crossed[crossed.length - 1] ?? null) : null;
    return {
      kind: 'evaluated' as const,
      source: lane.source,
      metric: limit.metric,
      limit: limit.limit,
      observed,
      utilization_percent: (value * 100) / limit.limit,
      remaining: limit.limit - value,
      threshold_crossed: governing,
      threshold_percent: governing === null ? null : thresholds[governing],
      action: governing ?? 'proceed',
      confidence: observed.classification,
      unknown_portion: [],
    };
  });

  // overall_action is a severity maximum, never a merged measurement:
  // - a lane's threshold action stands on its own evidence;
  // - 'unverified' dominates 'proceed' when any lane holds unknown observations
  //   (hidden usage) or when no lane produced a measurement at all, because
  //   claiming proceed would silently treat the unmeasured portion as zero.
  const evaluated = verdicts.filter((verdict): verdict is EvaluatedLaneVerdict => verdict.kind === 'evaluated');
  const hiddenUnknown = verdicts.some((verdict) =>
    verdict.kind === 'degraded_by_unknown' &&
    verdict.unknown_portion.some((portion) => portion.coverage.observations > 0));
  let overall: BudgetAction = hiddenUnknown || evaluated.length === 0 ? 'unverified' : 'proceed';
  for (const verdict of evaluated) {
    if (ACTION_SEVERITY[verdict.action] > ACTION_SEVERITY[overall]) overall = verdict.action;
  }

  return {
    kind: 'evaluated',
    scope: 'task',
    metric: limit.metric,
    thresholds,
    verdicts,
    overall_action: overall,
  };
}
