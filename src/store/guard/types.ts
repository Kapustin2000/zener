import type {
  CONTROL_PROMPT_FALLBACK_ACTORS, CONTROL_PROMPT_FALLBACK_PROMPT_STATUS,
  CONTROL_PROMPT_FALLBACK_QUEUE_FAILURES, DECISION_TYPES, EVIDENCE_SOURCES,
  HARNESS_EVENT_KINDS, MODEL_SWITCH_ACTORS, MODEL_SWITCH_EVIDENCE,
  MODEL_SWITCH_SCOPES, MODEL_SWITCH_THINKING, PANE_LIFECYCLE_TRANSITIONS,
  PI_EVENT_KINDS, REGISTRATION_ROLES, SELF_WATCHDOG_HEARTBEAT_ACTIONS,
  USAGE_SOURCES,
} from './schema.ts';
import type { SESSION_REPORT_METRICS } from '#src/gateway/metrics/session-report.ts';
export type Redactable = string | number | boolean | null | undefined | readonly Redactable[] | { readonly [k: string]: Redactable };

export interface RedactionResult<T> {
  value: T;
  applied: boolean;
  count: number;
  kinds: string[];
}

export type SnapshotHashChunks = readonly [string, string, string, string];
export type DeliveryCapability = 'socket_delivered' | 'queued' | 'failed' | 'unknown';
export interface Delivery { capability: DeliveryCapability; exactly_once: false; source_event_id: string | null; }
export interface RedactionInfo { applied: boolean; count: number; kinds: string[]; }
export interface Correlation {
  parent_session_id?: string | null; child_session_id?: string | null; sender_id?: string | null;
  recipient_id?: string | null; run_id?: string | null; task_id?: string | null;
  source_event_id?: string | null; delivery_attempt_id?: string | null;
  action_id?: string | null; result_id?: string | null; refs?: string[];
}
export type DecisionType = (typeof DECISION_TYPES)[number];
export interface LineageLinkPayload { parent_run_id: string; child_run_id: string; child_task_id: string; }
export interface DecisionRecordedPayload {
  decision_id: string; decision_type: DecisionType; summary: string; chosen: string;
  options_considered?: string[]; rationale?: string; expected_action?: string; supersedes?: string;
}
export type PaneLifecycleTransition = (typeof PANE_LIFECYCLE_TRANSITIONS)[number];
export type PiEventKind = (typeof PI_EVENT_KINDS)[number];
export type HarnessEventKind = (typeof HARNESS_EVENT_KINDS)[number];
export type ModelSwitchActor = (typeof MODEL_SWITCH_ACTORS)[number];
export type ModelSwitchScope = (typeof MODEL_SWITCH_SCOPES)[number];
export type ModelSwitchThinking = (typeof MODEL_SWITCH_THINKING)[number];
export type ModelSwitchEvidenceStatus = (typeof MODEL_SWITCH_EVIDENCE)[number];
export interface ModelSwitchPayload {
  switch_id: string; provider: string; model: string; thinking: ModelSwitchThinking;
  who_switched: ModelSwitchActor; scope: ModelSwitchScope; reason: string;
  previous_provider?: string; previous_model?: string; previous_thinking?: ModelSwitchThinking;
  effective_at?: string; decision_id?: string; policy_version?: string;
  duplicate_of?: string | null; evidence_status?: ModelSwitchEvidenceStatus;
}
export type ControlPromptFallbackQueueFailure = (typeof CONTROL_PROMPT_FALLBACK_QUEUE_FAILURES)[number];
export type ControlPromptFallbackActor = (typeof CONTROL_PROMPT_FALLBACK_ACTORS)[number];
export type ControlPromptFallbackPromptStatus = (typeof CONTROL_PROMPT_FALLBACK_PROMPT_STATUS)[number];
export type SelfWatchdogHeartbeatAction = (typeof SELF_WATCHDOG_HEARTBEAT_ACTIONS)[number];
export type SelfWatchdogHeartbeatPayload = {
  heartbeat_id: string; observed_at: string; idle_threshold_ms: number; idle: boolean;
  working_leaf_count: number; last_orchestrator_activity_at: string | null;
  action: SelfWatchdogHeartbeatAction; dispatch_id: string | null;
  dispatch_identity: 'orchestrator'; observation: 'store_events_and_census';
};
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];
export type EventType = PiEventKind | HarnessEventKind;
export type UsageSource = (typeof USAGE_SOURCES)[number];
export type UsageMeasurement =
  | { classification: 'EXACT'; value: number }
  | { classification: 'APPROXIMATE'; value: number; rule: 'pi_rate_table'; pricing_version: string }
  | { classification: 'UNKNOWN' };
export type UsageCost =
  | { classification: 'APPROXIMATE'; value: number; rule: 'pi_rate_table'; pricing_version: string }
  | { classification: 'UNKNOWN' };
export type ChildPiSessionBindingStatus = 'reported' | 'not_reported';
export type ChildPiSessionBindingReason = 'child_reported' | 'child_closed_without_report' | 'provider_no_session_id' | 'invalid_report' | 'admission_environment' | 'orchestrator_self_reported';
export interface ChildPiSessionBindingPayload {
  status: ChildPiSessionBindingStatus; task_id: string; run_id: string; pi_session_id: string | null;
  reason: ChildPiSessionBindingReason;
  source: 'pi_intercom' | 'admission_environment' | 'orchestrator_environment';
}
export interface HistoricalAssociationPayload {
  association: 'parent' | 'epic' | 'prd_chain'; task_id: string; related_id: string;
  source_ref: { path?: string; line?: number; commit?: string; matched_text?: string };
}
// (orchestrator decision, option 1): one polymorphic event kind
// mirroring taskmgr.task_state_event 1:1, so the projector maps
// one event to one row. Creation = from_status null; the entity's creation fields (title,
// parent ids, etc.) live in detail.fields so the projector can materialize the row from the
// event alone. Model/thinking changes use detail {field,from,to,reason} per
// the executions projection.
export type EntityStateChangedKind = 'project' | 'prd' | 'epic' | 'story' | 'task';
export type EntityStateChangedPayload = {
  entity_kind: EntityStateChangedKind; entity_id: string;
  from_status: string | null; to_status: string;
  actor: string; detail?: Record<string, unknown>;
};
export type EntityAmendedPayload = {
  entity_kind: EntityStateChangedKind | 'product'; entity_id: string; field: string;
  old_value: string | null; new_value: string; actor: string;
  owner_exception?: { messageId: string; actorRun: string };
};
export interface UsageRecordedPayload {
  provider: string; model: string; task_id: string; run_id: string;
  input_tokens: UsageMeasurement; output_tokens: UsageMeasurement;
  cache_read_tokens: UsageMeasurement; cache_write_tokens: UsageMeasurement;
  reasoning_tokens: UsageMeasurement; total_tokens: UsageMeasurement; duration: UsageMeasurement;
  source: UsageSource; cost?: UsageCost;
}
export type RegistrationRole = (typeof REGISTRATION_ROLES)[number];
export interface AgentRegisteredPayload {
  role: RegistrationRole; responsibility: string; capabilities: string[];
  hierarchy_agent_id?: string; hierarchy_snapshot_id?: string; hierarchy_snapshot_hash?: string;
  hierarchy_snapshot_hash_chunks?: SnapshotHashChunks;
}
export interface StoredEvent<P = unknown> {
  event_id: string; schema_version: number; recorded_at: string; source_at?: string;
  session_seq: number; session_id: string; agent_id: string; host_id: string; event_type: EventType;
  correlation: Correlation; payload: P; delivery: Delivery; redaction: RedactionInfo;
  run_id?: string; task_id?: string; product_id?: string; project_id?: string;
  prd_id?: string; epic_id?: string; story_id?: string;
}
export type ValidateResult<P = unknown> =
  | { ok: true; event: StoredEvent<P> }
  | { ok: false; errors: string[] };

export type ThresholdAction = 'reduce_fanout' | 'prepare_handoff' | 'stop_new_launches';

/** Percent-of-limit at which each graduated action triggers. */
export interface Thresholds {
  reduce_fanout: number;
  prepare_handoff: number;
  stop_new_launches: number;
}

export type ThresholdOverrides = Partial<Thresholds>;

/**
 * Graduated guardrail actions. `unverified` is not a threshold action: it is
 * what a verdict reports when the measured portion is UNKNOWN, refusing to
 * claim `proceed` — silently treating UNKNOWN as zero is exactly the
 * proceed-shaped bug this module exists to prevent.
 */
export type BudgetAction = 'proceed' | ThresholdAction | 'unverified';

export type VerdictConfidence = 'EXACT' | 'APPROXIMATE' | 'DEGRADED_BY_UNKNOWN';

/** Aggregate metric the limit is measured against. */
export type BudgetMetric =
  | 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens'
  | 'reasoning_tokens' | 'total_tokens' | 'duration' | 'cost';

/**
 * The budget input. Scope is explicit: an account/subscription quota is NOT a
 * task budget, and this module refuses to attribute one to a task.
 */
export type BudgetLimitInput =
  | { scope: 'task'; metric: BudgetMetric; limit: number }
  | { scope: 'account'; metric: BudgetMetric; limit: number; basis?: string };

/** Names one unknown portion of a measured lane, with its observation coverage. */
export interface UnknownPortion {
  field: string;
  coverage: MeasurementCoverage;
}

export type ObservedValue = UsageMeasurement | UsageCost;

/** Lane with a classified measurement: the ratio is computed and confidence is carried. */
export interface EvaluatedLaneVerdict {
  kind: 'evaluated';
  source: UsageSource;
  metric: BudgetMetric;
  limit: number;
  observed: ObservedValue; // classification EXACT or APPROXIMATE; value present
  utilization_percent: number; // (observed * 100) / limit — display only; comparisons are exact
  remaining: number; // limit - observed value; negative when over budget
  threshold_crossed: ThresholdAction | null; // governing (most severe) crossed threshold; null when below all
  threshold_percent: number | null; // configured percent for threshold_crossed
  action: BudgetAction;
  confidence: 'EXACT' | 'APPROXIMATE';
  unknown_portion: readonly UnknownPortion[]; // always empty for evaluated verdicts
}

/**
 * Lane whose measured metric is UNKNOWN. Carries no derived number at all —
 * no observed value, no utilization, no remaining, no threshold claim — and
 * names the unknown portion instead.
 */
export interface DegradedLaneVerdict {
  kind: 'degraded_by_unknown';
  source: UsageSource;
  metric: BudgetMetric;
  limit: number;
  observed: { classification: 'UNKNOWN' };
  action: 'unverified';
  confidence: 'DEGRADED_BY_UNKNOWN';
  unknown_portion: readonly UnknownPortion[];
}

export type TaskLaneVerdict = EvaluatedLaneVerdict | DegradedLaneVerdict;

export type RefusalCode = 'ACCOUNT_LEVEL_QUOTA' | 'INVALID_LIMIT' | 'INVALID_THRESHOLDS';

export type BudgetGuardrailReport =
  | {
      kind: 'evaluated';
      scope: 'task';
      metric: BudgetMetric;
      thresholds: Readonly<Thresholds>; // resolved thresholds actually used
      verdicts: readonly TaskLaneVerdict[]; // one per source lane; lanes are never merged
      overall_action: BudgetAction; // severity maximum across lanes, never a merged measurement
    }
  | {
      kind: 'refused';
      refusal_code: RefusalCode;
      refusal_reason: string;
      attributable_to_task: false;
      metric: BudgetMetric;
    };

export type ReportConfidence = VerdictConfidence;

export type SessionReportMetric = (typeof SESSION_REPORT_METRICS)[number];

/** One measured number with its carried classification and confidence. */
export interface ClassifiedValue {
  field: SessionReportMetric;
  // Classification carried verbatim from the imported aggregation. UNKNOWN is
  // a first-class outcome, never a missing number to be filled in.
  value: UsageMeasurement | UsageCost;
  confidence: ReportConfidence;
  coverage: MeasurementCoverage;
  /** Present for UNKNOWN values so the absence is actionable, not just a label. */
  reason?: string;
}

export type LaneId = 'per_message' | 'cumulative';

export interface LaneRollup {
  lane: LaneId;
  source: UsageSource;
  semantics: UsageSourceSemantics;
  // Fixed SESSION_REPORT_METRICS order; renderer and tests rely on it.
  metrics: ClassifiedValue[];
  event_ids: string[];       // accepted usage events contributing to this lane
  provider_models: string[]; // sorted distinct "provider/model" keys with events in this lane
}

export interface RollupCore {
  // false when zero accepted usage events contributed: every metric below is
  // UNKNOWN at zero observations — never a zero.
  measured: boolean;
  // per-message and cumulative stay separate lanes; they are never merged.
  lanes: readonly [LaneRollup, LaneRollup];
  confidence: ReportConfidence;
  unknown_portions: readonly UnknownPortion[];
  usage_event_ids: readonly string[];
  deduplicated_event_ids: readonly string[];
}

export interface SessionScopeRollup extends RollupCore { scope: 'session'; }

export interface RunScopeRollup extends RollupCore { scope: 'run'; run_id: string; }

export interface TaskScopeRollup extends RollupCore { scope: 'task'; task_id: string; run_ids: readonly string[]; }

export type QuotaScope = 'account' | 'task' | 'unattributed';

/**
 * quota_snapshot evidence, recorded verbatim. Regardless of scope, quota
 * numbers contribute to no rollup anywhere in this module; scope only decides
 * the named attributability flag (fail closed on unknown scope).
 */
export interface QuotaEvidence {
  event_id: string;
  scope: QuotaScope;
  attributable_to_task: boolean;
  run_id: string | null;
  task_id: string | null;
  condition: string | null;
  metric: string | null;
  limit: number | null;
  basis: string | null;
  refusal_code: string | null;
}

export interface SessionReport {
  session_ids: readonly string[];
  inputs: {
    events: number;          // all events given
    usage_recorded: number;  // well-formed usage events projected
    quota_snapshots: number;
    other_evidence: number;  // remaining events (run/task discovery evidence)
    malformed_usage: number; // usage-shaped events excluded whole, never partially parsed
  };
  malformed_usage_event_ids: readonly string[];
  session: SessionScopeRollup;
  runs: readonly RunScopeRollup[];   // sorted by run_id
  tasks: readonly TaskScopeRollup[]; // sorted by task_id
  quota_evidence: readonly QuotaEvidence[]; // sorted by event_id
}

export type UsageSourceSemantics = 'per_message' | 'cumulative_snapshot';

export type UsageAggregateKey = {
  session_id: string;
  run_id: string;
  task_id: string;
  provider: string;
  model: string;
};

export interface MeasurementCoverage {
  observations: number;
  exact: number;
  approximate: number;
  unknown: number;
}

export type UsageUnknownReason =
  | 'not reported by provider'
  | 'not recorded by us'
  | 'run predates recording'
  | 'incompatible measurement classifications'
  | 'incompatible cost classifications';

export interface AggregatedMeasurement {
  value: UsageMeasurement;
  coverage: MeasurementCoverage;
  /** Required whenever value is UNKNOWN; absence is an accountability defect. */
  reason?: UsageUnknownReason;
}

export interface AggregatedCost {
  value: UsageCost;
  coverage: MeasurementCoverage;
  /** Required whenever value is UNKNOWN; absence is an accountability defect. */
  reason?: UsageUnknownReason;
}

export interface UsageMetrics {
  input_tokens: AggregatedMeasurement;
  output_tokens: AggregatedMeasurement;
  cache_read_tokens: AggregatedMeasurement;
  cache_write_tokens: AggregatedMeasurement;
  reasoning_tokens: AggregatedMeasurement;
  total_tokens: AggregatedMeasurement;
  duration: AggregatedMeasurement;
  cost: AggregatedCost;
}

export interface UsageSourceAggregate {
  source: UsageSource;
  semantics: UsageSourceSemantics;
  // Accepted record event IDs, after stable-source dedupe and (for RPC) latest
  // snapshot replacement. These IDs make every displayed number auditable.
  event_ids: string[];
  source_event_ids: string[];
  metrics: UsageMetrics;
}

export interface UsageAggregate {
  key: UsageAggregateKey;
  per_message: UsageSourceAggregate;
  cumulative: UsageSourceAggregate;
  // The current schema has no measured fanout/retry/wait fields.  They remain
  // explicit UNKNOWN rather than turning the absence of evidence into zero.
  operational: {
    fanout: UsageMeasurement;
    retry: UsageMeasurement;
    wait: UsageMeasurement;
    unexplained_usage: UsageMeasurement;
  };
  provenance: {
    usage_event_ids: string[];
    evidence_event_ids: string[];
    // Source IDs are qualified as <source>:<session_id>:<source_event_id>;
    // an unqualified Pi entry ID is not globally unique.
    source_event_ids: string[];
    deduplicated_event_ids: string[];
  };
}

export interface UsageAggregateReport {
  groups: UsageAggregate[];
  ignored_event_ids: string[];
}

// --- source shapes (parsed, never trusted) -----------------------------------

export interface PiUsage {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  reasoning?: unknown;
  totalTokens?: unknown;
  cost?: unknown;
}

export interface PiSessionUsageEntry {
  line: number;          // 1-based line number in the session file
  entry_id: string | null; // Pi entry id — a REAL stable source id (unlike AgentSessionEvent)
  source_at: string | null; // ISO8601 when the entry carries a parseable timestamp
  provider: string;
  model: string;
  usage: PiUsage;
}

export interface SessionScan {
  entries: PiSessionUsageEntry[];   // assistant messages carrying a usage object
  assistantMessages: number;        // ALL assistant messages observed
  assistantWithoutUsage: number;    // absence is evidence — these are UNKNOWN, not free
  malformedLines: number;           // unparseable lines: counted, never silently dropped
  lines: number;
}

// --- payload builders ---------------------------------------------------------

export interface UsageIdentity {
  provider: string;
  model: string;
  task_id: string;
  run_id: string;
}

// get_session_stats `data` (docs/rpc.md) → UsageRecordedPayload. The RPC
// response carries cumulative tokens/cost but NO provider/model and NO
// reasoning tokens — the caller supplies identity; reasoning stays UNKNOWN.
export interface RpcSessionStatsData {
  tokens?: unknown;
  cost?: unknown;
}

// --- producer: emit real events into a store shard ----------------------------

export interface ProduceOptions {
  sessionPath: string;   // external Pi session JSONL to read (read-only)
  sessionId: string;     // shard identity; event_id = <sessionId>:<session_seq>
  agent_id: string;
  host_id: string;
  identity: UsageIdentity; // task/run attribution for the emitted events
  correlation?: Correlation;
  limit?: number;        // emit at most N events (bounded runs); default all
}

export interface ProduceResult {
  scan: SessionScan;
  events: StoredEvent[];
}

// --- per-provider census -------------------------------------------------------

export interface CensusBucket {
  provider: string;
  model: string;
  files: number;
  assistantMessages: number;
  withUsage: number;       // usage object present
  nonzeroUsage: number;    // ≥1 strictly positive token field → observable
  allZeroUsage: number;    // usage present but every field zero/unreported
  noUsage: number;         // assistant messages with NO usage object
  maxTotalTokens: number;
  maxTotalFile: string;
}

export interface CensusResult {
  filesScanned: number;
  bytesScanned: number;
  buckets: CensusBucket[]; // sorted by assistantMessages desc
}

// Why a launch's usage can be unobservable. Recorded verbatim in the
// integrity_condition event; never collapsed into a synthetic zero.
export type UnobservableReason =
  | 'session_dir_missing'     // no pi sessions directory for this cwd
  | 'session_not_found'       // explicit piSessionId matches no file
  | 'no_binding_evidence'     // no file carries the run token or the brief pointer
  | 'ambiguous_binding'       // >1 candidate — refusing to guess which child is which
  | 'no_usage_observations';

// bound, but the session has no assistant usage yet

export interface LaunchUsageInput {
  runId: string;      // the launch's run id — event/correlation attribution
  sessionId?: string; // optional shard key override (e.g. the child's `sess-<task>` session id,
                      // the key `harness usage --session` filters on); default: runId
  taskId: string;     // task attribution (payload + event)
  provider: string;   // pinned provider (from the admission route)
  model: string;      // pinned model
  cwd: string;        // the child's cwd — selects pi's default sessions directory
  piSessionId?: string;   // strongest binding: exact pi session id, if known
  taskCardPath?: string;     // the task card path as embedded in the pinned file-pointer prompt
  since?: string;         // ISO8601 lower bound (e.g. child_started) to disambiguate re-launches
  agentId?: string;       // recorder identity; default 'harness-cli'
  hostId?: string;        // default 'localhost'
  agentDir?: string;      // pi agent dir override (tests); default $PI_CODING_AGENT_DIR or ~/.pi/agent
  piSessionsRoot?: string;// explicit pi sessions dir override (tests / non-default layouts)
  limit?: number;         // emit at most N events per bound session; default all
}

export interface LaunchUsageResult {
  outcome: 'recorded' | 'unknown_recorded';
  reason?: UnobservableReason;
  sessionFiles: string[];      // pi session files bound as evidence (empty when unbound)
  usageEventIds: string[];     // usage_recorded ids appended to the launch shard
  conditionEventIds: string[]; // integrity_condition ids carrying the reason (UNKNOWN outcomes)
}

export interface AppendInput {
  event_type: EventType;
  agent_id: string;
  host_id: string;
  correlation?: Correlation;
  payload: Redactable;
  delivery: Delivery;
  run_id?: string;
  task_id?: string;
  product_id?: string;
  project_id?: string;
  prd_id?: string;
  epic_id?: string;
  story_id?: string;
  source_at?: string;
  recorded_at?: string; // overrides commit time (test/replay only)
}

export type BuiltEvent =
  | { ok: true; event: StoredEvent; line: string }
  | { ok: false; message: string };
