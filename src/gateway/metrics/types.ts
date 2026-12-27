// Compatibility shim inventory (re-exported by original modules):
// - delivery-metrics.ts: LatencyDistribution, UsageCoverage, FunnelDropOffDetail,
//   NamedMeasurement, DeliveryMetrics
// - orchestrator-usage.ts: UsageClassification, UsageReason,
//   OrchestratorObservation, OrchestratorUsageResult
// Types for the delivery-funnel metrics and the orchestrator usage scan. See
// delivery-metrics.ts and orchestrator-usage.ts for the logic.
//
// efficiency-ledger.ts (and its LedgerFigure/LedgerLatency/EfficiencyLedger
// types) was removed 2026-09-25 (dead code;).

// --- delivery-metrics ----------------------------------------------------------

export interface LatencyDistribution {
  readonly samples_ms: readonly number[];
  readonly unknown: number;
  readonly min_ms: number | null;
  readonly max_ms: number | null;
  readonly median_ms: number | null;
}

export interface UsageCoverage {
  readonly runs_with_usage_recorded: number;
  readonly fields: Readonly<Record<string, Readonly<Record<'EXACT' | 'APPROXIMATE' | 'UNKNOWN', number>>>>;
}

export interface FunnelDropOffDetail {
  readonly stage: 'admitted_to_started' | 'started_to_completed' | 'completed_to_verified';
  readonly value: number | null;
  readonly classification: 'MEASURED' | 'NAMED' | 'UNKNOWN';
  readonly reason: string;
}

export interface NamedMeasurement {
  readonly value: number | null;
  readonly classification: 'MEASURED' | 'NAMED' | 'UNKNOWN';
  readonly reason: string;
}

export interface DeliveryMetrics {
  readonly funnel: {
    readonly admitted: number;
    readonly started: number;
    readonly completed: number;
    readonly verified: number;
    readonly drop_off: readonly number[];
    /** Numeric legacy values plus an honest interpretation of each stage. */
    readonly drop_off_details: readonly FunnelDropOffDetail[];
  };
  readonly terminal_coverage: {
    readonly admissions: number;
    readonly reached_terminal: number;
    readonly reached_none: number;
    readonly none_task_ids: readonly string[];
    /** Recorded-event coverage for claims with neither a terminal nor run_end event. */
    readonly unterminated_total: number;
    /** All open claims are abandoned-or-unknown without a runtime pane census. */
    readonly unterminated_abandoned_or_unknown: number;
    /** Runtime pane state is not encoded in recorded events, so liveness is named UNKNOWN. */
    readonly unterminated_live: NamedMeasurement;
  };
  readonly reclaim: { readonly killed_after_completion: number; readonly killed_without_completion: number };
  readonly duplication: {
    readonly duplicate_task_ids: readonly string[];
    readonly readmitted_after_kill_task_ids: readonly string[];
  };
  readonly usage: UsageCoverage;
  readonly latency: {
    readonly admitted_to_materialisation: LatencyDistribution;
    readonly admitted_to_terminal: LatencyDistribution;
  };
}

// --- orchestrator-usage ----------------------------------------------------------

export type UsageClassification = 'EXACT' | 'APPROXIMATE' | 'UNKNOWN';
export type UsageReason = 'not reported by provider' | 'not recorded by us' | 'run predates recording';
export interface OrchestratorObservation {
  readonly run_id: string;
  readonly task_id: string;
  readonly provider: string;
  readonly model: string;
  readonly input_tokens: { classification: UsageClassification; value?: number };
  readonly output_tokens: { classification: UsageClassification; value?: number };
  readonly cache_read_tokens: { classification: UsageClassification; value?: number };
  readonly cache_write_tokens: { classification: UsageClassification; value?: number; reason?: UsageReason };
  readonly reasoning_tokens: { classification: UsageClassification; value?: number };
  readonly total_tokens: { classification: UsageClassification; value?: number };
  readonly duration: { classification: 'UNKNOWN'; reason: UsageReason };
  readonly cost: { classification: UsageClassification; value?: number; rule?: 'pi_rate_table'; pricing_version?: string; reason?: UsageReason };
}
export interface OrchestratorUsageResult {
  readonly status: 'FOUND' | 'NOT_FOUND';
  readonly absence_reason?: string;
  readonly session_path: string | null;
  readonly run_id: string;
  readonly task_id: string;
  readonly observations: readonly OrchestratorObservation[];
  readonly totals: { readonly observations: number; readonly input_tokens: number; readonly output_tokens: number; readonly reasoning_tokens: number; readonly total_tokens: number; readonly cache_read_tokens: number; readonly cache_write_tokens: null; readonly duration: null; readonly cost: { classification: UsageClassification; value?: number; rule?: 'pi_rate_table'; pricing_version?: string; reason?: UsageReason } };
}
