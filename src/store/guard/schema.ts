// harness/events/schema.ts — persisted record schema, normalized kinds, limits, validation.
// Erasable-types only (stripped by Node by default).

import type {
  AgentRegisteredPayload, ChildPiSessionBindingPayload, Correlation, DecisionRecordedPayload,
  Delivery, DecisionType, EventType, HarnessEventKind, HistoricalAssociationPayload,
  LineageLinkPayload, ModelSwitchActor, ModelSwitchEvidenceStatus, ModelSwitchPayload,
  ModelSwitchScope, ModelSwitchThinking, PaneLifecycleTransition, RedactionInfo,
  SelfWatchdogHeartbeatAction, SelfWatchdogHeartbeatPayload, SnapshotHashChunks, StoredEvent,
  UsageCost, UsageMeasurement, UsageRecordedPayload, UsageSource, ValidateResult,
  EvidenceSource, RegistrationRole, PiEventKind, ControlPromptFallbackActor,
  ControlPromptFallbackPromptStatus, ControlPromptFallbackQueueFailure,
} from './types.ts';
import { isAllowedLeafRoute, resolveRoute } from '#src/orchestration/dispatch/routing/policy.ts';

export const SCHEMA_VERSION = 1 as const;

export const MAX_EVENT_BYTES = 256 * 1024; // 256 KiB payload limit — reject, never truncate silently
export const MAX_LINE_BYTES = 1024 * 1024; // 1 MiB max serialized line
// Registration text is untrusted agent input. Reject overlong declarations; never truncate.
export const MAX_REGISTRATION_STRING_BYTES = 4096;
export const MAX_REGISTRATION_CAPABILITIES = 64;
// Hierarchy references are untrusted provenance metadata, not identity or grants.
export const MAX_HIERARCHY_REFERENCE_STRING_BYTES = 4096;

// --- R1: hierarchy snapshot hash as fixed-size chunks -------------------------
// A whole 64-char sha256 hex string is destroyed by redaction's hex_b64_run
// catch-all (redaction.ts:109, `[A-Fa-f0-9]{32,}`) before persistence — a hash
// you cannot read back cannot verify a snapshot. Storing the hash as
// SNAPSHOT_HASH_CHUNK_COUNT chunks of SNAPSHOT_HASH_CHUNK_LENGTH hex chars
// keeps every stored value below the 32-char redaction threshold, and the full
// 64-char run never exists as a single value anywhere in the payload — so
// redaction has nothing to catch. The boundary is respected, not bypassed:
// no secret-shaped run is present at any depth, in memory or in serialized
// bytes (JSON quotes array elements, so `","` breaks the run on the wire).
// Chunk size and count are CONTRACT, not incidental: validated exactly below.
export const SNAPSHOT_HASH_CHUNK_COUNT = 4 as const;
export const SNAPSHOT_HASH_CHUNK_LENGTH = 16 as const;
export const SNAPSHOT_HASH_HEX_LENGTH =
  SNAPSHOT_HASH_CHUNK_COUNT * SNAPSHOT_HASH_CHUNK_LENGTH; // 64

// Explicit unknown sentinel for malformed or missing chunk input. A resolved
// hash is always exactly SNAPSHOT_HASH_HEX_LENGTH hex chars, so it can never
// collide with this sentinel.
export const SNAPSHOT_HASH_UNKNOWN = 'UNKNOWN' as const;

// Hex case is preserved byte-exactly on reassembly — never normalized.
const SNAPSHOT_HASH_CHUNK_RE = /^[0-9a-fA-F]{16}$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

export function isSha256Hex(v: unknown): v is string {
  return typeof v === 'string' && SHA256_HEX_RE.test(v);
}

// Split a 64-char sha256 hex string into four schema-validated 16-char chunks.
// Malformed input yields null — never truncated, never zero-filled, following
// the existing rejection-over-truncation precedent (a silently truncated hash
// still looks like a hash).
export function chunkSha256Hex(v: unknown): SnapshotHashChunks | null {
  if (!isSha256Hex(v)) return null;
  return [
    v.slice(0, 16), v.slice(16, 32), v.slice(32, 48), v.slice(48, 64),
  ] as const;
}

// Type guard for a schema-valid chunk array: exact count, exact per-chunk
// length, hex-only, and reassembled length 64 (implied by 4×16, asserted as
// part of the contract).
export function isValidSnapshotHashChunks(v: unknown): v is SnapshotHashChunks {
  if (!Array.isArray(v) || v.length !== SNAPSHOT_HASH_CHUNK_COUNT) return false;
  if (!v.every((c) => typeof c === 'string' && SNAPSHOT_HASH_CHUNK_RE.test(c))) return false;
  return v.join('').length === SNAPSHOT_HASH_HEX_LENGTH;
}

// Reassemble chunks into the original hash. Malformed or missing input yields
// SNAPSHOT_HASH_UNKNOWN — never a fabricated value, never zero-filled, never
// truncated.
export function joinSnapshotHashChunks(v: unknown): string {
  if (!isValidSnapshotHashChunks(v)) return SNAPSHOT_HASH_UNKNOWN;
  return v.join('');
}

// Normalized event kinds. `auto_retry_end` is declared exactly once (Pi's .d.ts repeats it).
export const PI_EVENT_KINDS = [
  'agent_start', 'agent_end', 'turn_start', 'turn_end',
  'message_start', 'message_update', 'message_end',
  'tool_execution_start', 'tool_execution_update', 'tool_execution_end',
  'agent_settled', 'queue_update', 'compaction_start', 'compaction_end',
  'entry_appended', 'session_info_changed', 'thinking_level_changed',
  'auto_retry_start', 'auto_retry_end',
  'summarization_retry_scheduled', 'summarization_retry_attempt_start',
  'summarization_retry_finished', 'bash_execution_update',
] as const;

const PRINCIPAL_RE = /^(?:run:[^\s]+|owner|operator:[A-Za-z0-9._-]+)$/;

// COMMS C2 vocabulary (CROSS-RUN-COMMS.md sections 3 and 6). Exported so the peer module and this guard share one list.
export const PEER_RESOURCE_KINDS = ['harness_product', 'tech_mainline_release', 'global_lane_ceiling'] as const;
export const PEER_DECISION_OUTCOMES = ['ack', 'refuse', 'closed', 'withdrawn', 'expired', 'arbitrated'] as const;
export const PEER_CONVERSATION_KINDS = ['request', 'inform'] as const;
/** design decision 3b07d044 Q5: default 6 turns, cap 12. */
export const PEER_MAX_TURNS_CAP = 12;
export const PEER_MAX_PURPOSE_TASKS = 8;
export const PEER_MAX_COMMITMENTS = 8;
export const PEER_SYSTEM_DECIDER = 'system:peer-expiry' as const;

export const HARNESS_EVENT_KINDS = [
  'run_start', 'run_end', 'agent_registered', 'orchestrator_scope_claimed',
  'child_admitted', 'child_started', 'child_completed', 'child_failed', 'child_killed',
  'marker_mismatch', 'quota_snapshot', 'lineage_link', 'integrity_condition',
  'planner_decision', // routine planner tick record — NOT an integrity anomaly
  'pane_lifecycle', // Herdr tab/pane LIFECYCLE EVIDENCE ONLY — never the completion protocol
  'usage_recorded',
  'child_pi_session_binding',
  // US-014-E: an EXPLICIT, agent-declared decision. This is a declared decision
  // record only — it is NOT hidden chain-of-thought and must never be described
  // as model-internal reasoning visibility.
  'decision_recorded',
  'operator_message', 'message_ack',
  // COMMS C1 (docs/architecture/multi-orchestrator/CROSS-RUN-COMMS.md section 1/3):
  // sender provenance. ONLY sha256 verifier chunks are ever stored - never a token.
  'run_credential_issued', 'principal_enrolled', 'credential_revoked',
  // COMMS C2 (CROSS-RUN-COMMS.md section 3): cross-run peer conversations, one `peer-conv-<id>` session each.
  'peer_conversation_opened', 'peer_message', 'peer_decision', 'peer_escalated', 'run_lane_cap_amended',
  'historical_association', 'model_switch',
  // OWNER ADDENDUM 6 point 5: the direct Herdr pane prompt is last-resort-only
  // (queue cannot reach a live pane) and EVERY use is journaled as this event.
  'control_prompt_fallback',
  'self_watchdog_heartbeat', 'operator_notify',
  // durable leaf completion report channel.
  // leaf_report = initial record (write-before-deliver guarantee).
  // leaf_report_ack = delivery-status update or consumed transition.
  'leaf_report', 'leaf_report_ack',
  // (token-bank probe-and-record
  // token-bank-probe-and-record.md): a raw, append-only ModelRequestObserved
  // fact — one real attempt's provider result. Availability snapshots are
  // derived on read by folding these through probe-record.ts's pure
  // recordProviderProbe, never mutated in place. Written directly via the
  // session shard (same precedent as quota_snapshot), not through Recorder's
  // lifecycle-kind allowlist, because it is provider-scoped evidence, not
  // task-lifecycle evidence.
  'provider_probe_recorded',
  // (orchestrator decision, option 1): one polymorphic kind for every
  // taskmgr entity state change (project/prd/epic/story/task), mirroring
  // the task_state_event table 1:1. Emitted through Recorder like any
  // other lifecycle fact (see LIFECYCLE_KINDS below).
  'entity_state_changed',
  // Taskmgr amendments are a distinct event kind so transition details can never forge them.
  'entity_amended',
  // TASK observer-v0 (docs/architecture/observer/README.md): the Observer's
  // one output event kind. Never a mutation — an observation, poke, or
  // notify-operator escalation the external Observer recorded about the
  // orchestrator/leaf mailbox. Added the same way entity_state_changed was:
  // a closed allow-list entry plus a dedicated validation block below.
  'observation_recorded',
  // HISTORICAL: emitted by the removed agent-manifest sync (public.agents dropped 2026-11-22).
  // Kept in the allow-list so recorded events still validate; nothing emits them any more.
  'agent_definition_synced', 'agent_definition_overwritten',
  // TASK option-b step 2: the leaf
  // lifecycle queue's durable, event-store replacement for the retired queue-based lifecycle
  // queue message. Carries exactly what lifecycleEventFromQueueMessage's queue payload
  // carried (kind/run_id/task_id/idempotency_key/attempt/enqueued_at/correlation ids/payload).
  // Added the same way entity_state_changed/observation_recorded were: a closed allow-list
  // entry here plus a dedicated validation block below.
  'leaf_lifecycle_report',
  // T07 provider failover: a leaf task was re-spawned on its explicit fallback route (policy.ts
  // FALLBACK_TABLE) after a provider limit. Payload {from,to,reason,task_id,old_run_id,new_run_id,...}.
  'route_failover',
  // Explainable action trace: metadata-only turn/tool boundary facts (validated below; never raw
  // prompts, tool inputs or outputs). Distinct from the Pi-native turn_*/tool_execution_* kinds.
  'action_turn_start', 'action_turn_end', 'action_tool_start', 'action_tool_end',
  // nc-zen-03c: per-channel outcome of one operator page, consumed from the operator-outbox
  // `delivery_result` line by the removed operator-outbox consumer (historical events).
  'delivery_result',
] as const;

export const ACTION_TRACE_KINDS = [
  'action_turn_start', 'action_turn_end', 'action_tool_start', 'action_tool_end',
] as const;
export const ACTION_TRACE_STATUSES = ['completed', 'failed', 'cancelled'] as const;

// entity_kind values valid on an entity_state_changed event (taskmgr.task_state_event.entity_kind).
export const ENTITY_STATE_CHANGED_KINDS = ['project', 'prd', 'epic', 'story', 'task'] as const;
export const ENTITY_AMENDABLE_FIELDS: Record<(typeof ENTITY_STATE_CHANGED_KINDS)[number] | 'product', readonly string[]> = {
  project: ['name', 'description', 'content', 'deletedAt'], epic: ['name', 'description', 'content', 'project', 'prd'], story: ['title', 'description', 'content', 'project', 'prd', 'epic'], task: ['title', 'description', 'content', 'ownedPaths', 'requiredProvider', 'requiredModel', 'requiredThinking'],
  prd: ['name', 'problem', 'solution', 'successCriteria', 'outOfScope', 'project'],
  product: ['repositoryPath', 'stateRoot', 'remote'],
};

// Reason codes valid on an observation_recorded event. v0 emits MAILBOX_UNACKED
// and DELIVERY_DEAD_LETTER only; the rest are the documented follow-up checks
// (see docs/architecture/observer/README.md's check table) and are accepted
// here so later checks need no further schema change.
// LEAF_LIFECYCLE_REPORT (option-b step 2): the Observer tick's marker reason for processing
// (or isolating a malformed) leaf_lifecycle_report event — mirrors alreadyPokedForWindow's
// use of observation_recorded as a restart-safe, Store-derived processed marker.
// 'FOLLOW_RUN' (follow-mode, Decision: ): the followed
// orchestrator run changed — see src/orchestration/observe/follow-resolution.ts.
export const OBSERVATION_RECORDED_REASONS = [
  'LEAF_SILENT_WHILE_WORKING', 'LEAF_REPORT_OVERDUE', 'PANE_DEAD_RUN_OPEN',
  'ORCHESTRATOR_SILENT', 'MAILBOX_UNACKED', 'SCHEDULE_DUE',
  'DELIVERY_DEAD_LETTER', 'CENSUS_MISMATCH', 'LEAF_LIFECYCLE_REPORT',
  'FOLLOW_RUN',
  'PROVIDER_LIMITED',
  // T-leaf-report-orchestrator-wake: the Observer tick's marker reason for a
  // processed (or workspace-binding-refused) leaf_report wake — see
  // src/orchestration/observe/leaf-report-wake.ts.
  'LEAF_REPORT_WAKE',
  // COMMS C4 watcher (CROSS-RUN-COMMS.md §6 A4/A7, row C4): restart-safe
  // observation_recorded markers for the peer watcher — A4 expiry decision
  // bookkeeping, A7 ping-pong operator page, peer-set wake pointers — see
  // src/orchestration/observe/peer-watch.ts. NOTE: additive entry required by
  // the C4 design answer (b) ("add the new finding kinds/reason codes"); the
  // C4 task's owned-paths list names only src/orchestration/observe/** — this
  // two-list addition is the minimal schema counterpart without which every
  // C4 marker append is rejected by this guard.
  'PEER_EXPIRY',
  'PEER_PING_PONG',
  'PEER_POKE',
] as const;
// 'lifecycle_processed' (option-b step 2): the leaf_lifecycle_report processed marker —
// same restart-safe dedupe pattern as the other findings, one row per report event id.
// 'follow_run_changed' (follow-mode): one row per followed-run transition (including
// none<->a run), restart-safe via currentFollowedRunId.
export const OBSERVATION_RECORDED_FINDINGS = ['observation', 'poke', 'notify_operator', 'resolved', 'lifecycle_processed', 'follow_run_changed', 'leaf_report_wake', 'peer_expiry', 'peer_pingpong', 'peer_poke'] as const;
export const OBSERVATION_RECORDED_CHANNELS = ['pi_intercom', 'herdr_agent_prompt', 'fake'] as const;

// Closed allow-list of `kind` values valid on a leaf_lifecycle_report event — the same three
// kinds lifecycleEventFromQueueMessage accepted from the retired queue-based queue transport.
export const LEAF_LIFECYCLE_REPORT_KINDS = ['REFILL', 'COMPLETE', 'FAILED'] as const;

// Validated `decision_type` values for `decision_recorded`. Unknown => REJECTED.
export const DECISION_TYPES = [
  'plan', 'dispatch', 'policy', 'verification', 'handoff', 'correction',
] as const;

// Bounded payload limits for decision records. Payloads are evidence, not prose
// dumps: long rationales are REJECTED so the operator surface stays readable.
export const MAX_DECISION_SUMMARY_BYTES = 1024;
export const MAX_DECISION_OPTIONS = 8;
export const MAX_DECISION_STRING_BYTES = 512;
// Operator directives may need multi-step context; keep this limit separate
// from the shorter decision and peer-message summaries.
export const MAX_OPERATOR_MESSAGE_BYTES = 4096;

// Validated `transition` values for `pane_lifecycle`. An unknown or missing
// transition is REJECTED — never a free-form string.
export const PANE_LIFECYCLE_TRANSITIONS = [
  'tab_created', 'pane_assigned', 'pane_reclaimed', 'pane_close_refused',
] as const;

export const MODEL_SWITCH_ACTORS = ['owner', 'orchestrator'] as const;
export const MODEL_SWITCH_SCOPES = ['orchestrator', 'leaf_task'] as const;
export const MODEL_SWITCH_THINKING = ['low', 'medium', 'high', 'UNKNOWN'] as const;
export const MODEL_SWITCH_EVIDENCE = ['RECORDED', 'UNKNOWN'] as const;

// S21 control_prompt_fallback — the audit record for the demoted last-resort
// direct pane prompt. One record per use, written on the SAME code path as the
// prompt itself (journal-first, fail-closed; formerly
// harness/transport/communication/prompt-fallback.ts, deleted 2026-09-24).
// The payload must answer: which pane/run/task, WHY the
// queue could not reach it, and WHO invoked the fallback. Frequency is
// monitored; the owner target is zero once queues are authoritative.
export const CONTROL_PROMPT_FALLBACK_QUEUE_FAILURES = [
  'queue_unreachable', // broker/queue transport itself failed
  'queue_timeout', // enqueued but no ack/heartbeat within bound
  'pane_not_live', // Store/runtime divergence: pane recorded but not live
  'session_binding_unknown', // cannot map task/run to a live Pi session
  'mailbox_unavailable', // control-queue mailbox path missing
  'UNKNOWN', // honest absence for observation records; the invocation path FORBIDS it
] as const;
// Same actor vocabulary as model switches: owner out-of-loop, orchestrator in-loop.
export const CONTROL_PROMPT_FALLBACK_ACTORS = ['owner', 'orchestrator'] as const;
// The prompt itself is free text: RECORDED means the redacted text is on the
// event; OMITTED_OVER_LIMIT is the named absence when it exceeded the bound.
export const CONTROL_PROMPT_FALLBACK_PROMPT_STATUS = [
  'RECORDED', 'OMITTED_OVER_LIMIT',
] as const;
export const MAX_PROMPT_FALLBACK_PROMPT_BYTES = 4096; // redacted, newline-collapsed prompt text
export const MAX_PROMPT_FALLBACK_DETAIL_BYTES = 1024; // queue_detail — evidence, not prose dumps

export const SELF_WATCHDOG_HEARTBEAT_ACTIONS = ['none', 'redispatch_requested', 'redispatch_refused', 'redispatch_failed'] as const;
// Completion provenance is optional during the staged migration: both the
// command and scheduler currently write child_completed. When present it is
// constrained to the honest evidence-source vocabulary. This records the
// scheduler's classification of where bytes arrived, not a self-proving
// property of the bytes themselves.
export const EVIDENCE_SOURCES = ['child_cli', 'pane_output', 'parent_relay', 'protocol_file'] as const;


export const USAGE_SOURCES = ['pi_session_jsonl', 'pi_rpc_session_stats'] as const;
// Parse provider data without inventing a value. Malformed or absent data is UNKNOWN.
export function usageMeasurementFromUnknown(value: unknown): UsageMeasurement {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return { classification: 'EXACT', value };
  }
  return { classification: 'UNKNOWN' };
}

export const REGISTRATION_ROLES = ['orchestrator', 'leaf', 'reviewer'] as const;
export const EVENT_KINDS: readonly EventType[] = [...PI_EVENT_KINDS, ...HARNESS_EVENT_KINDS];

/** Narrow a ValidateResult to its error list ([] when ok). `'errors' in r`
 *  narrows correctly under this project's `strict: false` tsconfig, where a
 *  boolean-literal discriminant check on `r.ok` alone does not exclude the
 *  other union member. */
export function validationErrors(r: ValidateResult<unknown>): readonly string[] {
  return 'errors' in r ? r.errors : [];
}

export function makeEventId(sessionId: string, sessionSeq: number): string {
  return `${sessionId}:${sessionSeq}`;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isUsageMeasurement(value: unknown): value is UsageMeasurement {
  if (!isPlainObject(value) || (value.classification !== 'EXACT' && value.classification !== 'APPROXIMATE' && value.classification !== 'UNKNOWN')) return false;
  if (value.classification === 'UNKNOWN') return Object.keys(value).length === 1;
  if (typeof value.value !== 'number' || !Number.isSafeInteger(value.value) || value.value < 0) return false;
  if (value.classification === 'EXACT') return Object.keys(value).length === 2;
  return value.rule === 'pi_rate_table' && typeof value.pricing_version === 'string' && value.pricing_version.length > 0 && value.pricing_version.length <= 128 && !/[\r\n]/.test(value.pricing_version) && Object.keys(value).length === 4;
}

function isUsageCost(value: unknown): value is UsageCost {
  if (!isPlainObject(value)) return false;
  if (value.classification === 'UNKNOWN') return Object.keys(value).length === 1;
  return value.classification === 'APPROXIMATE' && typeof value.value === 'number' && Number.isFinite(value.value) && value.value >= 0 && value.rule === 'pi_rate_table' && typeof value.pricing_version === 'string' && value.pricing_version.length > 0 && value.pricing_version.length <= 128 && !/[\r\n]/.test(value.pricing_version) && Object.keys(value).length === 4;
}

// Runtime validation. Malformed input is rejected explicitly with named errors;
// never coerced silently.
export function validateEvent(input: unknown): ValidateResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['event: not a plain object'] };
  }
  const e = input as Record<string, unknown>;

  if (typeof e.event_id !== 'string' || e.event_id.length === 0) {
    errors.push('event_id: required non-empty string');
  } else if (e.session_id !== undefined && e.session_seq !== undefined &&
             e.event_id !== makeEventId(String(e.session_id), Number(e.session_seq))) {
    errors.push('event_id: must equal <session_id>:<session_seq>');
  }
  if (e.schema_version !== SCHEMA_VERSION) {
    errors.push(`schema_version: must be ${SCHEMA_VERSION}`);
  }
  if (typeof e.recorded_at !== 'string' || !ISO_RE.test(e.recorded_at)) {
    errors.push('recorded_at: required ISO8601 UTC string');
  }
  if (e.source_at !== undefined && (typeof e.source_at !== 'string' || !ISO_RE.test(e.source_at))) {
    errors.push('source_at: when present must be ISO8601 string');
  }
  if (typeof e.session_seq !== 'number' || !Number.isInteger(e.session_seq) || e.session_seq < 1) {
    errors.push('session_seq: required integer >= 1');
  }
  for (const f of ['session_id', 'agent_id', 'host_id'] as const) {
    if (typeof e[f] !== 'string' || (e[f] as string).length === 0) {
      errors.push(`${f}: required non-empty string`);
    }
  }
  if (typeof e.event_type !== 'string' || !(EVENT_KINDS as readonly string[]).includes(e.event_type)) {
    errors.push(`event_type: unknown kind ${JSON.stringify(String(e.event_type))}`);
  }
  if (isPlainObject(e.payload) && e.payload.evidence_source !== undefined &&
      !EVIDENCE_SOURCES.includes(e.payload.evidence_source as EvidenceSource)) {
    errors.push('payload.evidence_source: unsupported evidence source');
  }
  if (e.event_type === 'historical_association') {
    const p = e.payload;
    if (!isPlainObject(p)) errors.push('payload: historical_association requires an object');
    else {
      const allowed = new Set(['association', 'task_id', 'related_id', 'source_ref']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      if (!['parent', 'epic', 'prd_chain'].includes(String(p.association))) errors.push('payload.association: invalid association');
      for (const field of ['task_id', 'related_id'] as const) {
        if (typeof p[field] !== 'string' || p[field].length === 0 || p[field].length > 256 || /[\r\n]/.test(p[field])) errors.push(`payload.${field}: required bounded one-line string`);
      }
      const ref = p.source_ref;
      if (!isPlainObject(ref)) errors.push('payload.source_ref: required concrete reference object');
      else {
        const refKeys = Object.keys(ref);
        if (refKeys.some((key) => !['path', 'line', 'commit', 'matched_text'].includes(key))) errors.push('payload.source_ref: unknown field');
        const brief = typeof ref.path === 'string' && ref.path.length > 0 && typeof ref.line === 'number' && Number.isInteger(ref.line) && ref.line > 0;
        const commit = typeof ref.commit === 'string' && /^[0-9a-fA-F]{7,64}$/.test(ref.commit);
        if (!brief && !commit) errors.push('payload.source_ref: requires path+positive line or commit sha');
        if (ref.matched_text !== undefined && (typeof ref.matched_text !== 'string' || ref.matched_text.length === 0 || ref.matched_text.length > 4096 || /[\r\n]/.test(ref.matched_text))) errors.push('payload.source_ref.matched_text: invalid bounded text');
      }
    }
  }
  if (e.event_type === 'pane_lifecycle') {
    const p = e.payload;
    if (!isPlainObject(p) || !PANE_LIFECYCLE_TRANSITIONS.includes(p.transition as PaneLifecycleTransition)) {
      errors.push(
        'payload.transition: pane_lifecycle requires one of ' +
        PANE_LIFECYCLE_TRANSITIONS.map((t) => JSON.stringify(t)).join(' | '));
    }
  }
  if (e.event_type === 'child_pi_session_binding') {
    const p = e.payload;
    const allowed = new Set(['status', 'task_id', 'run_id', 'pi_session_id', 'reason', 'source']);
    if (!isPlainObject(p)) errors.push('payload: child_pi_session_binding requires an object');
    else {
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      for (const field of ['task_id', 'run_id'] as const) {
        if (typeof p[field] !== 'string' || p[field].length === 0 || p[field].length > 256 || /[\r\n]/.test(p[field])) errors.push(`payload.${field}: required bounded one-line string`);
      }
      if (p.status !== 'reported' && p.status !== 'not_reported') errors.push('payload.status: invalid binding status');
      if (p.source !== 'pi_intercom' && p.source !== 'admission_environment' && p.source !== 'orchestrator_environment') errors.push('payload.source: invalid child binding source');
      if (!['child_reported', 'child_closed_without_report', 'provider_no_session_id', 'invalid_report', 'admission_environment', 'orchestrator_self_reported'].includes(String(p.reason))) errors.push('payload.reason: invalid binding reason');
      if (p.status === 'reported' && (typeof p.pi_session_id !== 'string' || p.pi_session_id.length === 0 || p.pi_session_id.length > 256 || /[\r\n\s]/.test(p.pi_session_id))) errors.push('payload.pi_session_id: reported binding requires bounded non-whitespace string');
      if (p.status === 'not_reported' && p.pi_session_id !== null) errors.push('payload.pi_session_id: not_reported binding requires null');
      if (p.status === 'reported' && p.reason !== 'child_reported' && p.reason !== 'admission_environment' && p.reason !== 'orchestrator_self_reported') errors.push('payload.reason: reported binding requires child_reported, admission_environment, or orchestrator_self_reported');
      if (p.status === 'not_reported' && p.reason === 'child_reported') errors.push('payload.reason: not_reported binding cannot use child_reported');
      if (p.source === 'admission_environment' && p.reason !== 'admission_environment') errors.push('payload.reason: admission_environment source requires admission_environment reason');
      if (p.reason === 'admission_environment' && p.source !== 'admission_environment') errors.push('payload.source: admission_environment reason requires admission_environment source');
      if (p.source === 'orchestrator_environment' && p.reason !== 'orchestrator_self_reported') errors.push('payload.reason: orchestrator_environment source requires orchestrator_self_reported reason');
      if (p.reason === 'orchestrator_self_reported' && p.source !== 'orchestrator_environment') errors.push('payload.source: orchestrator_self_reported reason requires orchestrator_environment source');
    }
  }
  if (e.event_type === 'usage_recorded') {
    const p = e.payload;
    const textFields = ['provider', 'model', 'task_id', 'run_id'] as const;
    if (!isPlainObject(p)) {
      errors.push('payload: usage_recorded requires an object');
    } else {
      const allowed = new Set([...textFields, 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'total_tokens', 'duration', 'source', 'cost']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      for (const field of textFields) {
        const value = p[field];
        if (typeof value !== 'string' || value.length === 0 || value.length > 256 || /[\r\n]/.test(value)) {
          errors.push(`payload.${field}: required bounded one-line string`);
        }
      }
      if (!USAGE_SOURCES.includes(p.source as UsageSource)) errors.push('payload.source: unsupported provenance source');
      for (const field of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens', 'total_tokens', 'duration'] as const) {
        const value = p[field];
        if (!isUsageMeasurement(value)) errors.push(`payload.${field}: invalid classified measurement`);
      }
      if (p.cost !== undefined && !isUsageCost(p.cost)) errors.push('payload.cost: must be APPROXIMATE with pricing_version or UNKNOWN');
    }
  }
  if (e.event_type === 'lineage_link') {
    const p = e.payload;
    const fields = ['parent_run_id', 'child_run_id', 'child_task_id'] as const;
    if (!isPlainObject(p)) {
      errors.push('payload: lineage_link requires an object');
    } else {
      // Older lineage_link records describe recorder-session succession with a
      // legacy payload. Preserve those records; the actual run-edge form is
      // strict whenever any of its named fields is present.
      const hasRunEdgeField = fields.some((field) => p[field] !== undefined);
      if (hasRunEdgeField) {
        const allowed = new Set(fields);
        for (const key of Object.keys(p)) if (!allowed.has(key as typeof fields[number])) {
          errors.push(`payload.${key}: unknown field`);
        }
        for (const field of fields) {
          const value = p[field];
          if (typeof value !== 'string' || value.length === 0 || value.length > 256 || /[\r\n]/.test(value)) {
            errors.push(`payload.${field}: required bounded one-line string`);
          }
        }
      }
    }
  }
  if (e.event_type === 'decision_recorded') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push('payload: decision_recorded requires an object');
    } else {
      const allowed = new Set(['decision_id', 'decision_type', 'summary', 'chosen',
        'options_considered', 'rationale', 'expected_action', 'supersedes']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      if (!DECISION_TYPES.includes(p.decision_type as DecisionType)) {
        errors.push('payload.decision_type: decision_recorded requires one of ' +
          DECISION_TYPES.map((t) => JSON.stringify(t)).join(' | '));
      }
      const bounded = (value: unknown, field: string, max: number, required: boolean): void => {
        if (value === undefined) {
          if (required) errors.push(`payload.${field}: required bounded one-line string`);
          return;
        }
        if (typeof value !== 'string' || value.length === 0 || /[\r\n]/.test(value)) {
          errors.push(`payload.${field}: required bounded one-line string`);
        } else if (Buffer.byteLength(value, 'utf8') > max) {
          errors.push(`payload.${field}: exceeds max ${max} bytes`);
        }
      };
      bounded(p.decision_id, 'decision_id', MAX_DECISION_STRING_BYTES, true);
      bounded(p.summary, 'summary', MAX_DECISION_SUMMARY_BYTES, true);
      bounded(p.chosen, 'chosen', MAX_DECISION_SUMMARY_BYTES, true);
      bounded(p.rationale, 'rationale', MAX_DECISION_SUMMARY_BYTES, false);
      bounded(p.expected_action, 'expected_action', MAX_DECISION_SUMMARY_BYTES, false);
      bounded(p.supersedes, 'supersedes', MAX_DECISION_STRING_BYTES, false);
      if (p.options_considered !== undefined) {
        if (!Array.isArray(p.options_considered)) {
          errors.push('payload.options_considered: must be a string array');
        } else if (p.options_considered.length > MAX_DECISION_OPTIONS) {
          errors.push(`payload.options_considered: exceeds max ${MAX_DECISION_OPTIONS} entries`);
        } else {
          p.options_considered.forEach((option, i) =>
            bounded(option, `options_considered[${i}]`, MAX_DECISION_STRING_BYTES, true));
        }
      }
    }
  }
  if (e.event_type === 'model_switch') {
    const p = e.payload;
    const allowed = new Set([
      'switch_id', 'provider', 'model', 'thinking', 'who_switched', 'scope', 'reason',
      'previous_provider', 'previous_model', 'previous_thinking', 'effective_at',
      'decision_id', 'policy_version', 'duplicate_of', 'evidence_status',
    ]);
    if (!isPlainObject(p)) {
      errors.push('payload: model_switch requires an object');
    } else {
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      const bounded = (value: unknown, field: string, max: number, required = false): void => {
        if (value === undefined) { if (required) errors.push(`payload.${field}: required bounded one-line string`); return; }
        if (typeof value !== 'string' || value.length === 0 || /[\r\n]/.test(value)) {
          errors.push(`payload.${field}: required bounded one-line string`);
        } else if (Buffer.byteLength(value, 'utf8') > max) {
          errors.push(`payload.${field}: exceeds max ${max} bytes`);
        }
      };
      bounded(p.switch_id, 'switch_id', 256, true);
      if (typeof p.switch_id === 'string' && /\s/.test(p.switch_id)) errors.push('payload.switch_id: invalid id');
      bounded(p.provider, 'provider', 256, true);
      bounded(p.model, 'model', 256, true);
      bounded(p.reason, 'reason', 1024, true);
      for (const field of ['previous_provider', 'previous_model', 'decision_id', 'policy_version'] as const) {
        const value = p[field];
        if (value !== undefined && value !== 'UNKNOWN') bounded(value, field, 256);
      }
      if (!MODEL_SWITCH_THINKING.includes(p.thinking as ModelSwitchThinking)) errors.push('payload.thinking: invalid classified thinking');
      if (!MODEL_SWITCH_ACTORS.includes(p.who_switched as ModelSwitchActor)) errors.push('payload.who_switched: invalid actor');
      if (!MODEL_SWITCH_SCOPES.includes(p.scope as ModelSwitchScope)) errors.push('payload.scope: invalid scope');
      if (p.who_switched === 'orchestrator' && p.scope === 'orchestrator') errors.push('payload: orchestrator cannot switch orchestrator');
      if (p.scope === 'leaf_task' && (typeof e.task_id !== 'string' || e.task_id.length === 0)) errors.push('task_id: required for leaf_task model_switch');
      if (p.previous_thinking !== undefined && !MODEL_SWITCH_THINKING.includes(p.previous_thinking as ModelSwitchThinking)) errors.push('payload.previous_thinking: invalid classified thinking');
      if (p.effective_at !== undefined && p.effective_at !== 'UNKNOWN' && (typeof p.effective_at !== 'string' || !ISO_RE.test(p.effective_at))) errors.push('payload.effective_at: must be ISO timestamp or UNKNOWN');
      if (p.duplicate_of !== undefined && p.duplicate_of !== null && (typeof p.duplicate_of !== 'string' || !/^[^\s:]+:\d+$/.test(p.duplicate_of))) errors.push('payload.duplicate_of: must be event id or null');
      if (p.evidence_status !== undefined && !MODEL_SWITCH_EVIDENCE.includes(p.evidence_status as ModelSwitchEvidenceStatus)) errors.push('payload.evidence_status: invalid status');
      if (p.scope === 'leaf_task' || p.scope === 'orchestrator') {
        // Schema validation checks the target route without changing any producer/control path.
        // UNKNOWN thinking records a late/partial observation, but never bypasses provider/model
        // allowlists. Opus is valid only for the owner-controlled orchestrator scope.
        // OWNER DECISION (2026-10-01): the orchestrator pin moved to claude-opus-5-5; the
        // previous claude-opus-5 and openai-codex/gpt-5.6-terra orchestrator routes stay
        // accepted so historical orchestrator rows keep replaying.
        const isOrchestratorOpus = p.scope === 'orchestrator' && p.provider === 'anthropic'
          && (p.model === 'claude-opus-5-5' || p.model === 'claude-opus-5');
        const isOrchestratorTerra = p.scope === 'orchestrator' && p.provider === 'openai-codex' && p.model === 'gpt-5.6-terra';
        // Leaf routes: one source of truth (policy.ts). Validation runs on the WRITE path
        // only (recorder/build-stored-event); stored rows are never re-validated on read.
        // The orchestrator scope keeps its pre-2026-10-01 acceptance set unchanged (orchestrator
        // admission is out of scope for the leaf allowlist ruling).
        const isLegacyOrchestratorScopeRoute = p.scope === 'orchestrator' && (p.provider === 'zai-coding-cn' ||
          (p.provider === 'openai-codex' && p.model === 'gpt-5.6-luna') ||
          (p.provider === 'anthropic' && ['claude-sonnet-5', 'claude-sonnet-5-5', 'claude-sonnet-4-6', 'claude-haiku-4-5'].includes(p.model as string)));
        const isLeafRoute = (p.scope === 'leaf_task' && isAllowedLeafRoute(p.provider, p.model)) || isLegacyOrchestratorScopeRoute;
        if (!isOrchestratorOpus && !isOrchestratorTerra && !isLeafRoute) errors.push('payload: target route refused by model policy');
        if (p.thinking !== 'UNKNOWN' && isOrchestratorOpus && !['low', 'medium', 'high'].includes(p.thinking as string)) errors.push('payload: target route refused by model policy');
        if (p.scope === 'leaf_task' && p.thinking !== 'UNKNOWN' && !resolveRoute({ provider: p.provider as string, model: p.model as string, thinking: p.thinking as string }).ok) errors.push('payload: target route refused by model policy');
        // Non-leaf (orchestrator) scope keeps its pre-ruling thinking refusals exactly; leaf scope is decided by policy.ts above.
        if (p.scope !== 'leaf_task' && p.thinking !== 'UNKNOWN' && p.provider === 'openai-codex' && p.thinking === 'high') errors.push('payload: target route refused by model policy');
        if (p.scope !== 'leaf_task' && p.thinking !== 'UNKNOWN' && p.provider === 'anthropic' && !isOrchestratorOpus && p.thinking === 'high') errors.push('payload: target route refused by model policy');
      }
      if (isPlainObject(e.correlation) && e.correlation.refs !== undefined) {
        if (!Array.isArray(e.correlation.refs) || e.correlation.refs.some((ref) => typeof ref !== 'string' || !/^[^\s:]+:\d+$/.test(ref))) errors.push('correlation.refs: invalid event id reference');
      }
    }
  }
  if (e.event_type === 'self_watchdog_heartbeat') {
    const p = e.payload;
    const allowed = new Set(['heartbeat_id', 'observed_at', 'idle_threshold_ms', 'idle', 'working_leaf_count', 'last_orchestrator_activity_at', 'action', 'dispatch_id', 'dispatch_identity', 'observation']);
    if (!isPlainObject(p)) errors.push('payload: self_watchdog_heartbeat requires an object');
    else {
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      const bounded = (value: unknown, field: string, max = 256): void => {
        if (typeof value !== 'string' || value.length === 0 || value.length > max || /[\r\n]/.test(value)) errors.push(`payload.${field}: required bounded one-line string`);
      };
      bounded(p.heartbeat_id, 'heartbeat_id');
      if (typeof p.observed_at !== 'string' || !ISO_RE.test(p.observed_at)) errors.push('payload.observed_at: required ISO timestamp');
      if (typeof p.idle_threshold_ms !== 'number' || !Number.isSafeInteger(p.idle_threshold_ms) || p.idle_threshold_ms < 1) errors.push('payload.idle_threshold_ms: required positive integer milliseconds');
      if (typeof p.idle !== 'boolean') errors.push('payload.idle: required boolean');
      if (typeof p.working_leaf_count !== 'number' || !Number.isSafeInteger(p.working_leaf_count) || p.working_leaf_count < 0) errors.push('payload.working_leaf_count: required non-negative integer');
      if (p.last_orchestrator_activity_at !== null && (typeof p.last_orchestrator_activity_at !== 'string' || !ISO_RE.test(p.last_orchestrator_activity_at))) errors.push('payload.last_orchestrator_activity_at: required ISO timestamp or null');
      if (!SELF_WATCHDOG_HEARTBEAT_ACTIONS.includes(p.action as SelfWatchdogHeartbeatAction)) errors.push('payload.action: invalid heartbeat action');
      if (p.dispatch_id !== null) bounded(p.dispatch_id, 'dispatch_id');
      if (p.dispatch_identity !== 'orchestrator') errors.push('payload.dispatch_identity: must be orchestrator');
      if (p.observation !== 'store_events_and_census') errors.push('payload.observation: must be store_events_and_census');
      if (p.action === 'none' && p.dispatch_id !== null) errors.push('payload.dispatch_id: must be null when action is none');
      if (p.action !== 'none' && p.dispatch_id === null) errors.push('payload.dispatch_id: required when action is not none');
    }
  }
  if (e.event_type === 'operator_notify') {
    const p = e.payload;
    if (!isPlainObject(p)) errors.push('payload: operator_notify requires an object');
    else {
      const allowed = new Set(['run_id', 'text', 'severity', 'message_kind']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      for (const field of ['run_id', 'text'] as const) {
        if (typeof p[field] !== 'string' || p[field].length === 0 || p[field].length > 4096 || /[\r\n]/.test(p[field])) errors.push(`payload.${field}: required bounded one-line string`);
      }
      if (!['blocker', 'major', 'info'].includes(String(p.severity))) errors.push('payload.severity: must be blocker | major | info');
      if (p.message_kind !== 'operator_notify') errors.push('payload.message_kind: operator_notify requires operator_notify');
    }
  }
  if (e.event_type === 'delivery_result') {
    const p = e.payload;
    if (!isPlainObject(p)) errors.push('payload: delivery_result requires an object');
    else {
      for (const key of Object.keys(p)) if (!['message_id', 'run_id', 'at', 'channels'].includes(key)) errors.push(`payload.${key}: unknown field`);
      for (const field of ['message_id', 'run_id', 'at'] as const) {
        if (typeof p[field] !== 'string' || p[field].length === 0 || p[field].length > 4096 || /[\r\n]/.test(p[field])) errors.push(`payload.${field}: required bounded one-line string`);
      }
      if (!Array.isArray(p.channels) || p.channels.length === 0 || p.channels.length > 8) errors.push('payload.channels: required array of 1..8 results');
      else p.channels.forEach((c: unknown, i: number) => {
        if (!isPlainObject(c)) { errors.push(`payload.channels[${i}]: object required`); return; }
        for (const key of Object.keys(c)) if (!['channel', 'status', 'detail'].includes(key)) errors.push(`payload.channels[${i}].${key}: unknown field`);
        if (!['outbox', 'intercom'].includes(String(c.channel))) errors.push(`payload.channels[${i}].channel: must be outbox | intercom`);
        if (!['delivered', 'skipped', 'failed'].includes(String(c.status))) errors.push(`payload.channels[${i}].status: must be delivered | skipped | failed`);
        if (typeof c.detail !== 'string' || c.detail.length > 4096 || /[\r\n]/.test(c.detail)) errors.push(`payload.channels[${i}].detail: required bounded one-line string`);
      });
    }
  }
  if (e.event_type === 'control_prompt_fallback') {
    const p = e.payload;
    const allowed = new Set([
      'fallback_id', 'pane_id', 'pi_session_id', 'queue_failure', 'queue_detail',
      'invoked_by', 'prompt_status', 'prompt_text',
    ]);
    if (!isPlainObject(p)) {
      errors.push('payload: control_prompt_fallback requires an object');
    } else {
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      const bounded = (value: unknown, field: string, max: number, required = false): void => {
        if (value === undefined) { if (required) errors.push(`payload.${field}: required bounded one-line string`); return; }
        if (typeof value !== 'string' || value.length === 0 || /[\r\n]/.test(value)) {
          errors.push(`payload.${field}: required bounded one-line string`);
        } else if (Buffer.byteLength(value, 'utf8') > max) {
          errors.push(`payload.${field}: exceeds max ${max} bytes`);
        }
      };
      bounded(p.fallback_id, 'fallback_id', 256, true);
      if (typeof p.fallback_id === 'string' && /\s/.test(p.fallback_id)) errors.push('payload.fallback_id: invalid id');
      bounded(p.pane_id, 'pane_id', 256, true);
      bounded(p.pi_session_id, 'pi_session_id', 256);
      bounded(p.queue_detail, 'queue_detail', MAX_PROMPT_FALLBACK_DETAIL_BYTES);
      bounded(p.prompt_text, 'prompt_text', MAX_PROMPT_FALLBACK_PROMPT_BYTES);
      if (!CONTROL_PROMPT_FALLBACK_QUEUE_FAILURES.includes(p.queue_failure as ControlPromptFallbackQueueFailure)) errors.push('payload.queue_failure: invalid classified queue failure');
      if (!CONTROL_PROMPT_FALLBACK_ACTORS.includes(p.invoked_by as ControlPromptFallbackActor)) errors.push('payload.invoked_by: invalid actor');
      if (!CONTROL_PROMPT_FALLBACK_PROMPT_STATUS.includes(p.prompt_status as ControlPromptFallbackPromptStatus)) errors.push('payload.prompt_status: invalid classified prompt status');
      if (p.prompt_status === 'RECORDED' && p.prompt_text === undefined) errors.push('payload.prompt_text: required when prompt_status is RECORDED');
      if (p.prompt_status === 'OMITTED_OVER_LIMIT' && p.prompt_text !== undefined) errors.push('payload.prompt_text: must be absent when prompt_status is OMITTED_OVER_LIMIT');
      // Auditability is a hard requirement (OWNER ADDENDUM 6 point 5): a
      // fallback without run/task scope cannot answer "which run/task".
      if (typeof e.run_id !== 'string' || e.run_id.length === 0) errors.push('run_id: required for control_prompt_fallback');
      if (typeof e.task_id !== 'string' || e.task_id.length === 0) errors.push('task_id: required for control_prompt_fallback');
    }
  }
  if (e.event_type === 'integrity_condition') {
    const p = e.payload;
    if (!isPlainObject(p)) errors.push('payload: integrity_condition requires an object');
    else if (p.condition === 'pane_census') {
      const allowed = new Set(['condition', 'observed_at', 'live_pane_count', 'admitted_pane_count', 'out_of_band_count', 'missing_pane_count', 'reclaim_unrecorded_count', 'finding_events_emitted', 'finding_events_truncated', 'clean', 'live_panes', 'viewer_run_id', 'foreign_scope_count']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      if (p.viewer_run_id !== undefined && (typeof p.viewer_run_id !== 'string' || p.viewer_run_id.length === 0 || Buffer.byteLength(p.viewer_run_id, 'utf8') > MAX_DECISION_STRING_BYTES || /[\r\n]/.test(p.viewer_run_id))) errors.push('payload.viewer_run_id: invalid bounded string');
      if (p.foreign_scope_count !== undefined && (!Number.isSafeInteger(p.foreign_scope_count) || (p.foreign_scope_count as number) < 0)) errors.push('payload.foreign_scope_count: must be a non-negative safe integer');
      if (p.live_panes !== undefined) {
        if (!Array.isArray(p.live_panes)) errors.push('payload.live_panes: must be an array when present');
        else for (const [i, pane] of p.live_panes.entries()) {
          if (!isPlainObject(pane)) { errors.push(`payload.live_panes[${i}]: must be an object`); continue; }
          const paneAllowed = new Set(['pane_id', 'task_id', 'run_id', 'tail', 'tail_observed_at']);
          for (const key of Object.keys(pane)) if (!paneAllowed.has(key)) errors.push(`payload.live_panes[${i}].${key}: unknown field`);
          if (typeof pane.pane_id !== 'string' || pane.pane_id.length === 0 || pane.pane_id.length > 256 || /[\r\n]/.test(pane.pane_id)) errors.push(`payload.live_panes[${i}].pane_id: invalid bounded string`);
          if (pane.tail !== undefined && (!Array.isArray(pane.tail) || pane.tail.length > 3 || pane.tail.some((line) => typeof line !== 'string' || line.length === 0 || line.length > 200 || /[\r\n]/.test(line)))) errors.push(`payload.live_panes[${i}].tail: must contain at most 3 bounded one-line strings`);
          if (pane.tail_observed_at !== undefined && pane.tail_observed_at !== null && (typeof pane.tail_observed_at !== 'string' || !ISO_RE.test(pane.tail_observed_at))) errors.push(`payload.live_panes[${i}].tail_observed_at: invalid timestamp`);
        }
      }
    }
  }
  if (e.event_type === 'run_credential_issued' || e.event_type === 'principal_enrolled' || e.event_type === 'credential_revoked') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push(`payload: ${e.event_type} requires an object`);
    } else {
      const allowed = e.event_type === 'run_credential_issued'
        ? new Set(['principal', 'credential_id', 'verifier_sha256_chunks', 'admitted_by', 'admitted_by_session_id', 'admitted_by_session_reason', 'run_session_id', 'run_session_reason'])
        : e.event_type === 'principal_enrolled'
          ? new Set(['principal', 'credential_id', 'verifier_sha256_chunks', 'enrolled_by', 'trust'])
          : new Set(['principal', 'credential_id', 'revoked_by', 'reason']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      const line = (value: unknown, field: string, required = true): void => {
        if (value === undefined) { if (required) errors.push(`payload.${field}: required bounded one-line string`); return; }
        if (typeof value !== 'string' || value.length === 0 || /[\r\n]/.test(value) || Buffer.byteLength(value, 'utf8') > MAX_DECISION_STRING_BYTES) errors.push(`payload.${field}: required bounded one-line string`);
      };
      line(p.principal, 'principal');
      line(p.credential_id, 'credential_id');
      if (typeof p.principal === 'string' && !PRINCIPAL_RE.test(p.principal)) errors.push('payload.principal: must be run:<id> | owner | operator:<name>');
      if (e.event_type === 'run_credential_issued' && typeof p.principal === 'string' && !p.principal.startsWith('run:')) errors.push('payload.principal: run_credential_issued requires run:<id>');
      if (e.event_type === 'principal_enrolled' && typeof p.principal === 'string' && p.principal.startsWith('run:')) errors.push('payload.principal: principal_enrolled refuses run:<id>');
      if (e.event_type !== 'credential_revoked' && !isValidSnapshotHashChunks(p.verifier_sha256_chunks)) errors.push('payload.verifier_sha256_chunks: must be 4 sha256 hex chunks of 16');
      if (e.event_type === 'run_credential_issued') {
        line(p.admitted_by, 'admitted_by'); line(p.admitted_by_session_id, 'admitted_by_session_id', false); line(p.run_session_id, 'run_session_id', false);
        if (p.admitted_by_session_id === undefined) line(p.admitted_by_session_reason, 'admitted_by_session_reason');
        if (p.run_session_id === undefined) line(p.run_session_reason, 'run_session_reason');
      } else if (e.event_type === 'principal_enrolled') {
        line(p.enrolled_by, 'enrolled_by');
        if (p.trust !== 'first_use' && p.trust !== 'owner_credential') errors.push('payload.trust: requires first_use | owner_credential');
      } else { line(p.revoked_by, 'revoked_by'); line(p.reason, 'reason'); }
    }
  }
  if (e.event_type === 'operator_message' || e.event_type === 'message_ack') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push(`payload: ${e.event_type} requires an object`);
    } else {
      const allowed = e.event_type === 'operator_message'
        ? new Set(['message_id', 'run_id', 'target', 'target_orchestrator', 'pi_session_id', 'text', 'priority', 'created_at', 'status', 'sender'])
        : new Set(['message_id', 'run_id', 'status', 'sender']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      const bounded = (value: unknown, field: string, max: number, required = true): void => {
        if (value === undefined) { if (required) errors.push(`payload.${field}: required bounded one-line string`); return; }
        if (typeof value !== 'string' || value.length === 0 || /[\r\n]/.test(value)) errors.push(`payload.${field}: required bounded one-line string`);
        else if (Buffer.byteLength(value, 'utf8') > max) errors.push(`payload.${field}: exceeds max ${max} bytes`);
      };
      bounded(p.message_id, 'message_id', MAX_DECISION_STRING_BYTES);
      bounded(p.run_id, 'run_id', MAX_DECISION_STRING_BYTES);
      if (p.sender !== undefined) {
        const sender = p.sender;
        if (!isPlainObject(sender)) errors.push('payload.sender: must be an object');
        else {
          for (const key of Object.keys(sender)) if (!['principal', 'credential_id', 'provenance', 'pane_match'].includes(key)) errors.push(`payload.sender.${key}: unknown field`);
          bounded(sender.principal, 'sender.principal', MAX_DECISION_STRING_BYTES);
          if (sender.provenance !== 'authenticated' && sender.provenance !== 'asserted') errors.push('payload.sender.provenance: requires authenticated | asserted');
          if (sender.provenance === 'authenticated') bounded(sender.credential_id, 'sender.credential_id', MAX_DECISION_STRING_BYTES);
          else if (sender.credential_id !== undefined) errors.push('payload.sender.credential_id: an asserted sender carries no credential');
          if (sender.pane_match !== undefined && sender.pane_match !== true && sender.pane_match !== false && sender.pane_match !== 'UNKNOWN') errors.push('payload.sender.pane_match: requires true | false | UNKNOWN');
        }
      }
      if (e.event_type === 'operator_message') {
        if (p.target !== undefined && p.target !== 'orchestrator' && p.target !== 'pi') errors.push('payload.target: operator_message requires orchestrator | pi');
        bounded(p.target_orchestrator, 'target_orchestrator', MAX_DECISION_STRING_BYTES);
        if (p.target === 'pi') bounded(p.pi_session_id, 'pi_session_id', MAX_DECISION_STRING_BYTES);
        if (p.pi_session_id !== undefined) bounded(p.pi_session_id, 'pi_session_id', MAX_DECISION_STRING_BYTES);

        bounded(p.text, 'text', MAX_OPERATOR_MESSAGE_BYTES);
        bounded(p.priority, 'priority', MAX_DECISION_STRING_BYTES);
        bounded(p.created_at, 'created_at', MAX_DECISION_STRING_BYTES);
        if (p.status !== 'pending') errors.push('payload.status: operator_message requires pending');
      } else if (!['acknowledged', 'surfaced', 'delivered_unconfirmed', 'applied'].includes(String(p.status))) {
        errors.push('payload.status: message_ack requires acknowledged | surfaced | delivered_unconfirmed | applied');
      }
    }
  }
  if (e.event_type === 'peer_conversation_opened' || e.event_type === 'peer_message' || e.event_type === 'peer_decision' || e.event_type === 'peer_escalated') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push(`payload: ${e.event_type} requires an object`);
    } else {
      const allowed = e.event_type === 'peer_conversation_opened'
        ? new Set(['conversation_id', 'initiator_run', 'responder_run', 'kind', 'purpose_task_ids', 'resource', 'max_turns', 'expires_at', 'text', 'sender'])
        : e.event_type === 'peer_message'
          ? new Set(['conversation_id', 'from_run', 'to_run', 'text', 'sender'])
          : e.event_type === 'peer_decision'
            ? new Set(['conversation_id', 'outcome', 'decided_by', 'reason', 'commitments', 'sender'])
            : new Set(['conversation_id', 'by', 'reason', 'sender']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      const line = (value: unknown, field: string, max: number, required = true): void => {
        if (value === undefined) { if (required) errors.push(`payload.${field}: required bounded one-line string`); return; }
        if (typeof value !== 'string' || value.length === 0 || /[\r\n]/.test(value)) errors.push(`payload.${field}: required bounded one-line string`);
        else if (Buffer.byteLength(value, 'utf8') > max) errors.push(`payload.${field}: exceeds max ${max} bytes`);
      };
      line(p.conversation_id, 'conversation_id', MAX_DECISION_STRING_BYTES);
      // Peer senders are authenticated-only from day one: no `asserted` mode (CROSS-RUN-COMMS.md 1.6).
      let senderPrincipal: string | undefined;
      const senderRequired = e.event_type !== 'peer_decision';
      if (p.sender === undefined) {
        if (senderRequired) errors.push('payload.sender: required authenticated sender block');
      } else if (!isPlainObject(p.sender)) {
        errors.push('payload.sender: must be an object');
      } else {
        const sender = p.sender;
        for (const key of Object.keys(sender)) if (!['principal', 'credential_id', 'provenance', 'pane_match'].includes(key)) errors.push(`payload.sender.${key}: unknown field`);
        line(sender.principal, 'sender.principal', MAX_DECISION_STRING_BYTES);
        line(sender.credential_id, 'sender.credential_id', MAX_DECISION_STRING_BYTES);
        if (sender.provenance !== 'authenticated') errors.push('payload.sender.provenance: peer events require authenticated');
        if (sender.pane_match !== undefined && sender.pane_match !== true && sender.pane_match !== false && sender.pane_match !== 'UNKNOWN') errors.push('payload.sender.pane_match: requires true | false | UNKNOWN');
        if (typeof sender.principal === 'string') {
          senderPrincipal = sender.principal;
          if (!PRINCIPAL_RE.test(sender.principal)) errors.push('payload.sender.principal: must be run:<id> | owner | operator:<name>');
        }
      }
      if (e.event_type === 'peer_conversation_opened') {
        line(p.initiator_run, 'initiator_run', MAX_DECISION_STRING_BYTES); line(p.responder_run, 'responder_run', MAX_DECISION_STRING_BYTES);
        if (p.initiator_run !== undefined && p.initiator_run === p.responder_run) errors.push('payload.responder_run: a run cannot open a conversation with itself');
        if (senderPrincipal !== undefined && senderPrincipal !== `run:${String(p.initiator_run)}`) errors.push('payload.sender.principal: must equal run:<initiator_run>');
        if (!(PEER_CONVERSATION_KINDS as readonly unknown[]).includes(p.kind)) errors.push('payload.kind: requires request | inform');
        if (!Array.isArray(p.purpose_task_ids) || p.purpose_task_ids.length < 1 || p.purpose_task_ids.length > PEER_MAX_PURPOSE_TASKS) errors.push(`payload.purpose_task_ids: requires 1..${PEER_MAX_PURPOSE_TASKS} task ids`);
        else for (const [i, id] of p.purpose_task_ids.entries()) line(id, `purpose_task_ids[${i}]`, MAX_DECISION_STRING_BYTES);
        if (!Number.isSafeInteger(p.max_turns) || (p.max_turns as number) < 1 || (p.max_turns as number) > PEER_MAX_TURNS_CAP) errors.push(`payload.max_turns: must be an integer 1..${PEER_MAX_TURNS_CAP}`);
        if (typeof p.expires_at !== 'string' || !ISO_RE.test(p.expires_at)) errors.push('payload.expires_at: invalid timestamp');
        line(p.text, 'text', MAX_DECISION_SUMMARY_BYTES);
        if (p.resource !== undefined) {
          const r = p.resource;
          if (!isPlainObject(r)) errors.push('payload.resource: must be an object');
          else {
            for (const key of Object.keys(r)) if (!['kind', 'ask', 'detail'].includes(key)) errors.push(`payload.resource.${key}: unknown field`);
            if (!(PEER_RESOURCE_KINDS as readonly unknown[]).includes(r.kind)) errors.push('payload.resource.kind: invalid resource kind');
            line(r.ask, 'resource.ask', MAX_DECISION_STRING_BYTES); line(r.detail, 'resource.detail', MAX_DECISION_SUMMARY_BYTES, false);
          }
        }
      } else if (e.event_type === 'peer_message') {
        line(p.from_run, 'from_run', MAX_DECISION_STRING_BYTES); line(p.to_run, 'to_run', MAX_DECISION_STRING_BYTES);
        if (p.from_run !== undefined && p.from_run === p.to_run) errors.push('payload.to_run: must differ from from_run');
        // from_run must equal the sender principal's run: checked, never trusted (CROSS-RUN-COMMS.md section 3).
        if (senderPrincipal !== undefined && senderPrincipal !== `run:${String(p.from_run)}`) errors.push('payload.sender.principal: must equal run:<from_run>');
        line(p.text, 'text', MAX_DECISION_SUMMARY_BYTES);
      } else if (e.event_type === 'peer_decision') {
        if (!(PEER_DECISION_OUTCOMES as readonly unknown[]).includes(p.outcome)) errors.push('payload.outcome: invalid decision outcome');
        line(p.decided_by, 'decided_by', MAX_DECISION_STRING_BYTES);
        line(p.reason, 'reason', MAX_DECISION_SUMMARY_BYTES, false);
        if (p.sender === undefined) {
          // A system decision (lazy expiry / peer terminal) carries no sender and may only be expired | withdrawn.
          if (p.decided_by !== PEER_SYSTEM_DECIDER) errors.push(`payload.decided_by: a decision without sender requires ${PEER_SYSTEM_DECIDER}`);
          if (p.outcome !== 'expired' && p.outcome !== 'withdrawn') errors.push('payload.outcome: a system decision may only be expired | withdrawn');
        } else {
          if (senderPrincipal !== undefined && p.decided_by !== senderPrincipal) errors.push('payload.decided_by: must equal sender.principal');
          if (p.outcome === 'expired') errors.push('payload.outcome: expired is system-only');
          if (p.outcome === 'arbitrated' && senderPrincipal !== 'owner') errors.push('payload.outcome: arbitrated requires the owner principal');
        }
        if (p.commitments !== undefined) {
          if (!Array.isArray(p.commitments) || p.commitments.length > PEER_MAX_COMMITMENTS) errors.push(`payload.commitments: at most ${PEER_MAX_COMMITMENTS} entries`);
          else for (const [i, c] of p.commitments.entries()) {
            if (!isPlainObject(c)) { errors.push(`payload.commitments[${i}]: must be an object`); continue; }
            for (const key of Object.keys(c)) if (!['kind', 'ref'].includes(key)) errors.push(`payload.commitments[${i}].${key}: unknown field`);
            line(c.kind, `commitments[${i}].kind`, MAX_DECISION_STRING_BYTES); line(c.ref, `commitments[${i}].ref`, MAX_DECISION_STRING_BYTES);
          }
        }
      } else {
        line(p.by, 'by', MAX_DECISION_STRING_BYTES); line(p.reason, 'reason', MAX_DECISION_SUMMARY_BYTES);
        if (senderPrincipal !== undefined && p.by !== senderPrincipal) errors.push('payload.by: must equal sender.principal');
      }
    }
  }
  if (e.event_type === 'run_lane_cap_amended') {
    const p = e.payload;
    if (!isPlainObject(p)) errors.push('payload: run_lane_cap_amended requires an object');
    else {
      for (const key of Object.keys(p)) if (!['run_id', 'lane_cap', 'provider_lane_cap', 'conversation_id', 'sender'].includes(key)) errors.push(`payload.${key}: unknown field`);
      if (typeof p.run_id !== 'string' || p.run_id.length === 0) errors.push('payload.run_id: required');
      // zener-t09: `provider_lane_cap` (owner-only, 1..18) may travel with or instead of `lane_cap`.
      const hasProviderCap = p.provider_lane_cap !== undefined;
      if (hasProviderCap) {
        if (!Number.isSafeInteger(p.provider_lane_cap) || Number(p.provider_lane_cap) < 1 || Number(p.provider_lane_cap) > 18) errors.push('payload.provider_lane_cap: must be an integer 1..18');
        if (!(isPlainObject(p.sender) && p.sender.principal === 'owner' && e.agent_id === 'owner')) errors.push('payload.provider_lane_cap: owner-only');
      }
      if ((p.lane_cap !== undefined || !hasProviderCap) && (!Number.isSafeInteger(p.lane_cap) || Number(p.lane_cap) < 1 || Number(p.lane_cap) > 18)) errors.push('payload.lane_cap: must be an integer 1..18');
      if (p.conversation_id !== undefined && (typeof p.conversation_id !== 'string' || p.conversation_id.length === 0)) errors.push('payload.conversation_id: invalid');
      if (!isPlainObject(p.sender) || p.sender.provenance !== 'authenticated' ||
          !(p.sender.principal === `run:${String(p.run_id)}` || (p.sender.principal === 'owner' && e.agent_id === 'owner'))) errors.push('payload.sender: must be authenticated owner run or the authenticated owner principal');
    }
  }
  if (e.event_type === 'entity_amended') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push('payload: entity_amended requires an object');
    } else {
      const allowed = new Set(['entity_kind', 'entity_id', 'field', 'old_value', 'new_value', 'actor', 'owner_exception']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      if (!(ENTITY_STATE_CHANGED_KINDS.includes(p.entity_kind as (typeof ENTITY_STATE_CHANGED_KINDS)[number]) || p.entity_kind === 'product')) errors.push('payload.entity_kind: invalid entity kind');
      if (typeof p.entity_id !== 'string' || p.entity_id.length === 0 || /[\s\r\n]/.test(p.entity_id)) errors.push('payload.entity_id: required bounded non-whitespace string');
      if (typeof p.field !== 'string' || p.field.length === 0 || /[\s\r\n]/.test(p.field)) errors.push('payload.field: required bounded one-line string');
      else if (!ENTITY_AMENDABLE_FIELDS[p.entity_kind as (typeof ENTITY_STATE_CHANGED_KINDS)[number] | 'product']?.includes(p.field)) errors.push('payload.field: not amendable for entity kind');
      if (p.old_value !== null && typeof p.old_value !== 'string') errors.push('payload.old_value: must be string or null');
      if (typeof p.new_value !== 'string' || p.new_value.length === 0) errors.push('payload.new_value: required non-empty string');
      else if (Buffer.byteLength(p.new_value, 'utf8') > 65536) errors.push('payload.new_value: exceeds content limit');
      if (typeof p.actor !== 'string' || p.actor.length === 0 || /[\r\n]/.test(p.actor)) errors.push('payload.actor: required bounded one-line string');
      if (p.owner_exception !== undefined && (!isPlainObject(p.owner_exception) || typeof p.owner_exception.messageId !== 'string' || !p.owner_exception.messageId || typeof p.owner_exception.actorRun !== 'string' || !p.owner_exception.actorRun)) errors.push('payload.owner_exception: requires messageId and actorRun');
    }
  }
  if (e.event_type === 'entity_state_changed') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push('payload: entity_state_changed requires an object');
    } else {
      const allowed = new Set(['entity_kind', 'entity_id', 'from_status', 'to_status', 'actor', 'detail']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      if (!ENTITY_STATE_CHANGED_KINDS.includes(p.entity_kind as (typeof ENTITY_STATE_CHANGED_KINDS)[number])) {
        errors.push('payload.entity_kind: must be project | prd | epic | story | task');
      }
      if (typeof p.entity_id !== 'string' || p.entity_id.length === 0 || p.entity_id.length > 256 || /[\s\r\n]/.test(p.entity_id)) {
        errors.push('payload.entity_id: required bounded non-whitespace string');
      }
      if (p.from_status !== null && (typeof p.from_status !== 'string' || p.from_status.length === 0)) {
        errors.push('payload.from_status: required, null (creation) or non-empty string');
      }
      if (typeof p.to_status !== 'string' || p.to_status.length === 0) {
        errors.push('payload.to_status: required non-empty string');
      }
      if (typeof p.actor !== 'string' || p.actor.length === 0) {
        errors.push('payload.actor: required non-empty string');
      }
      if (p.detail !== undefined && !isPlainObject(p.detail)) {
        errors.push('payload.detail: must be an object when present');
      }
    }
  }
  if (e.event_type === 'route_failover') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push('payload: route_failover requires an object');
    } else {
      const allowed = new Set(['from', 'to', 'reason', 'task_id', 'old_run_id', 'new_run_id', 'task_class', 'initiator', 'cooldown_until']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      const line = (v: unknown, max: number): boolean => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\r\n]/.test(v);
      for (const side of ['from', 'to'] as const) {
        const r = p[side];
        if (!isPlainObject(r) || !line(r.provider, 256) || !line(r.model, 256) || !line(r.thinking, 32)) {
          errors.push(`payload.${side}: required {provider, model, thinking} bounded one-line strings`);
        } else if (side === 'to' && !resolveRoute({ provider: r.provider as string, model: r.model as string, thinking: r.thinking as string }).ok) {
          errors.push('payload.to: target route refused by model policy');
        }
      }
      if (!line(p.reason, 1024)) errors.push('payload.reason: required bounded one-line string');
      if (!line(p.task_id, 256)) errors.push('payload.task_id: required bounded one-line string');
      if (!line(p.old_run_id, 256)) errors.push('payload.old_run_id: required bounded one-line string');
      if (!line(p.new_run_id, 256)) errors.push('payload.new_run_id: required bounded one-line string');
      if (p.task_class !== undefined && !line(p.task_class, 64)) errors.push('payload.task_class: bounded one-line string');
      if (p.initiator !== undefined && !line(p.initiator, 256)) errors.push('payload.initiator: bounded one-line string');
      if (p.cooldown_until !== undefined && !(typeof p.cooldown_until === 'number' && Number.isFinite(p.cooldown_until))) errors.push('payload.cooldown_until: epoch seconds number');
    }
  }
  if (e.event_type === 'observation_recorded') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push('payload: observation_recorded requires an object');
    } else {
      const allowed = new Set(['finding', 'reason', 'run_id', 'message_ids', 'attempt', 'channel', 'evidence_refs', 'detail']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      if (!OBSERVATION_RECORDED_FINDINGS.includes(p.finding as (typeof OBSERVATION_RECORDED_FINDINGS)[number])) {
        errors.push('payload.finding: must be observation | poke | notify_operator | resolved');
      }
      if (!OBSERVATION_RECORDED_REASONS.includes(p.reason as (typeof OBSERVATION_RECORDED_REASONS)[number])) {
        errors.push('payload.reason: unknown reason code');
      }
      if (typeof p.run_id !== 'string' || p.run_id.length === 0 || p.run_id.length > 256 || /[\r\n]/.test(p.run_id)) {
        errors.push('payload.run_id: required bounded one-line string');
      }
      if (!Array.isArray(p.message_ids) || p.message_ids.some((id) => typeof id !== 'string' || id.length === 0)) {
        errors.push('payload.message_ids: required array of non-empty strings');
      }
      if (typeof p.attempt !== 'number' || !Number.isInteger(p.attempt) || p.attempt < 0) {
        errors.push('payload.attempt: required non-negative integer');
      }
      if (p.channel !== null && !OBSERVATION_RECORDED_CHANNELS.includes(p.channel as (typeof OBSERVATION_RECORDED_CHANNELS)[number])) {
        errors.push('payload.channel: must be null | pi_intercom | herdr_agent_prompt | fake');
      }
      if (!Array.isArray(p.evidence_refs) || p.evidence_refs.some((ref) => typeof ref !== 'string' || ref.length === 0)) {
        errors.push('payload.evidence_refs: required array of non-empty strings');
      }
      if (p.detail !== null && typeof p.detail !== 'string') {
        errors.push('payload.detail: must be null or a string');
      }
    }
  }
  if (e.event_type === 'action_turn_start' || e.event_type === 'action_turn_end' ||
      e.event_type === 'action_tool_start' || e.event_type === 'action_tool_end') {
    const p = e.payload;
    const kind = e.event_type;
    const boundedLine = (v: unknown): boolean => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\r\n]/.test(v);
    const isMeta = (v: unknown): boolean => isPlainObject(v) && Object.keys(v).length === 2 && typeof v.supplied === 'boolean' &&
      (v.supplied ? typeof v.length === 'number' && Number.isInteger(v.length) && v.length >= 0 : v.length === null);
    if (!isPlainObject(p)) {
      errors.push(`payload: ${kind} requires an object`);
    } else {
      const allowed = new Set<string>(
        kind === 'action_turn_start' ? ['turn_id']
          : kind === 'action_turn_end' ? ['turn_id', 'status']
            : kind === 'action_tool_start' ? ['tool_call_id', 'tool_name', 'input']
              : ['tool_call_id', 'status', 'output', 'exit_code'],
      );
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field (action trace is metadata-only)`);
      if (kind === 'action_turn_start' || kind === 'action_turn_end') {
        if (!boundedLine(p.turn_id)) errors.push('payload.turn_id: required bounded one-line string');
      } else if (!boundedLine(p.tool_call_id)) errors.push('payload.tool_call_id: required bounded one-line string');
      if (kind === 'action_turn_end' || kind === 'action_tool_end') {
        if (!ACTION_TRACE_STATUSES.includes(p.status as (typeof ACTION_TRACE_STATUSES)[number])) errors.push('payload.status: must be completed | failed | cancelled');
      }
      if (kind === 'action_tool_start') {
        if (!boundedLine(p.tool_name)) errors.push('payload.tool_name: required bounded one-line string');
        if (!isMeta(p.input)) errors.push('payload.input: must be {supplied, length} metadata only');
      }
      if (kind === 'action_tool_end') {
        if (!isMeta(p.output)) errors.push('payload.output: must be {supplied, length} metadata only');
        if (p.exit_code !== undefined && (typeof p.exit_code !== 'number' || !Number.isInteger(p.exit_code))) errors.push('payload.exit_code: must be an integer when present');
      }
    }
  }
  if (e.event_type === 'leaf_lifecycle_report') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push('payload: leaf_lifecycle_report requires an object');
    } else {
      const allowed = new Set(['kind', 'run_id', 'task_id', 'idempotency_key', 'enqueued_at', 'attempt', 'pane_id', 'tab_id', 'action_id', 'result_id', 'payload']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      if (!LEAF_LIFECYCLE_REPORT_KINDS.includes(p.kind as (typeof LEAF_LIFECYCLE_REPORT_KINDS)[number])) {
        errors.push('payload.kind: must be REFILL | COMPLETE | FAILED');
      }
      if (typeof p.run_id !== 'string' || p.run_id.length === 0 || p.run_id.length > 256 || /[\r\n]/.test(p.run_id)) {
        errors.push('payload.run_id: required bounded one-line string');
      }
      if (typeof p.task_id !== 'string' || p.task_id.length === 0 || p.task_id.length > 256 || /[\r\n]/.test(p.task_id)) {
        errors.push('payload.task_id: required bounded one-line string');
      }
      if (typeof p.idempotency_key !== 'string' || p.idempotency_key.length === 0 || p.idempotency_key.length > 512) {
        errors.push('payload.idempotency_key: required bounded string');
      }
      if (p.enqueued_at !== undefined && typeof p.enqueued_at !== 'string') {
        errors.push('payload.enqueued_at: must be a string when present');
      }
      if (p.attempt !== undefined && (typeof p.attempt !== 'number' || !Number.isInteger(p.attempt) || p.attempt < 0)) {
        errors.push('payload.attempt: must be a non-negative integer when present');
      }
      for (const idField of ['pane_id', 'tab_id', 'action_id', 'result_id'] as const) {
        if (p[idField] !== undefined && (typeof p[idField] !== 'string' || (p[idField] as string).length === 0)) {
          errors.push(`payload.${idField}: must be a non-empty string when present`);
        }
      }
      if (p.payload !== undefined && !isPlainObject(p.payload)) {
        errors.push('payload.payload: must be an object when present');
      }
    }
  }
  if (e.event_type === 'agent_definition_synced') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push('payload: agent_definition_synced requires an object');
    } else {
      const allowed = new Set(['product_id', 'agent_count', 'changed_count', 'overwritten_count']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      if (typeof p.product_id !== 'string' || p.product_id.length === 0 || p.product_id.length > 256 || /[\r\n]/.test(p.product_id)) {
        errors.push('payload.product_id: required bounded one-line string');
      }
      for (const field of ['agent_count', 'changed_count', 'overwritten_count'] as const) {
        if (typeof p[field] !== 'number' || !Number.isInteger(p[field]) || (p[field] as number) < 0) {
          errors.push(`payload.${field}: required non-negative integer`);
        }
      }
    }
  }
  if (e.event_type === 'agent_definition_overwritten') {
    const p = e.payload;
    if (!isPlainObject(p)) {
      errors.push('payload: agent_definition_overwritten requires an object');
    } else {
      const allowed = new Set(['product_id', 'name', 'old_hash_chunks', 'new_hash_chunks']);
      for (const key of Object.keys(p)) if (!allowed.has(key)) errors.push(`payload.${key}: unknown field`);
      for (const field of ['product_id', 'name'] as const) {
        if (typeof p[field] !== 'string' || p[field].length === 0 || p[field].length > 256 || /[\r\n]/.test(p[field])) {
          errors.push(`payload.${field}: required bounded one-line string`);
        }
      }
      for (const field of ['old_hash_chunks', 'new_hash_chunks'] as const) {
        if (!isValidSnapshotHashChunks(p[field])) errors.push(`payload.${field}: required ${SNAPSHOT_HASH_CHUNK_COUNT}x${SNAPSHOT_HASH_CHUNK_LENGTH}-hex chunk array`);
      }
    }
  }
  if (e.event_type === 'agent_registered' && isPlainObject(e.payload)) {
    const p = e.payload;
    if (!REGISTRATION_ROLES.includes(p.role as RegistrationRole)) {
      errors.push('payload.role: agent_registered requires orchestrator | leaf | reviewer');
    }
    if (typeof p.responsibility !== 'string' || p.responsibility.length === 0) {
      errors.push('payload.responsibility: required non-empty one-line string');
    } else if (p.responsibility.includes('\\n') || p.responsibility.includes('\\r')) {
      errors.push('payload.responsibility: must be one line');
    } else if (Buffer.byteLength(p.responsibility, 'utf8') > MAX_REGISTRATION_STRING_BYTES) {
      errors.push(`payload.responsibility: exceeds max ${MAX_REGISTRATION_STRING_BYTES} bytes`);
    }
    if (!Array.isArray(p.capabilities)) {
      errors.push('payload.capabilities: required string array');
    } else {
      if (p.capabilities.length > MAX_REGISTRATION_CAPABILITIES) {
        errors.push(`payload.capabilities: exceeds max ${MAX_REGISTRATION_CAPABILITIES} entries`);
      }
      p.capabilities.forEach((cap, i) => {
        if (typeof cap !== 'string' || cap.length === 0) {
          errors.push(`payload.capabilities[${i}]: required non-empty string`);
        } else if (Buffer.byteLength(cap, 'utf8') > MAX_REGISTRATION_STRING_BYTES) {
          errors.push(`payload.capabilities[${i}]: exceeds max ${MAX_REGISTRATION_STRING_BYTES} bytes`);
        }
      });
    }
    for (const field of ['hierarchy_agent_id', 'hierarchy_snapshot_id', 'hierarchy_snapshot_hash'] as const) {
      const value = p[field];
      if (value !== undefined) {
        if (typeof value !== 'string' || value.length === 0) {
          errors.push(`payload.${field}: when present must be non-empty string`);
        } else if (Buffer.byteLength(value, 'utf8') > MAX_HIERARCHY_REFERENCE_STRING_BYTES) {
          errors.push(`payload.${field}: exceeds max ${MAX_HIERARCHY_REFERENCE_STRING_BYTES} bytes`);
        }
      }
    }
    // R1: chunked snapshot hash. Malformed arrays are REJECTED at the event
    // boundary with named errors — never coerced, never truncated (a silently
    // truncated hash still looks like a hash). The field is optional; absent is
    // valid and resolves to SNAPSHOT_HASH_UNKNOWN at read time.
    const chunks = p.hierarchy_snapshot_hash_chunks;
    if (chunks !== undefined) {
      if (!Array.isArray(chunks)) {
        errors.push('payload.hierarchy_snapshot_hash_chunks: when present must be an array of fixed-size hex chunks');
      } else {
        if (chunks.length !== SNAPSHOT_HASH_CHUNK_COUNT) {
          errors.push(`payload.hierarchy_snapshot_hash_chunks: must have exactly ${SNAPSHOT_HASH_CHUNK_COUNT} chunks, got ${chunks.length}`);
        }
        chunks.forEach((c: unknown, i: number) => {
          if (typeof c !== 'string' || !SNAPSHOT_HASH_CHUNK_RE.test(c)) {
            errors.push(`payload.hierarchy_snapshot_hash_chunks[${i}]: must be exactly ${SNAPSHOT_HASH_CHUNK_LENGTH} hex chars`);
          }
        });
        if (isValidSnapshotHashChunks(chunks) &&
            chunks.join('').length !== SNAPSHOT_HASH_HEX_LENGTH) {
          errors.push(`payload.hierarchy_snapshot_hash_chunks: reassembled length must be ${SNAPSHOT_HASH_HEX_LENGTH}`);
        }
      }
    }
  }
  if (!isPlainObject(e.correlation)) {
    errors.push('correlation: required object');
  } else {
    for (const field of ['action_id', 'result_id'] as const) {
      const value = e.correlation[field];
      if (value !== undefined && value !== null && (typeof value !== 'string' || value.length === 0 || value.length > 256 || /[\r\n\s]/.test(value))) {
        errors.push(`correlation.${field}: when present must be a bounded non-whitespace string`);
      }
    }
  }
  if (e.payload === undefined) {
    errors.push('payload: required (may be null)');
  }
  const d = e.delivery;
  if (!isPlainObject(d)) {
    errors.push('delivery: required object');
  } else {
    if (d.capability !== undefined && !['socket_delivered', 'queued', 'failed', 'unknown'].includes(String(d.capability))) {
      errors.push('delivery.capability: invalid value');
    }
    if (d.exactly_once !== false) {
      errors.push('delivery.exactly_once: must be false (exactly-once is not claimed)');
    }
    if (d.source_event_id !== null && d.source_event_id !== undefined && typeof d.source_event_id !== 'string') {
      errors.push('delivery.source_event_id: string or null');
    }
  }
  const r = e.redaction;
  if (!isPlainObject(r)) {
    errors.push('redaction: required object');
  } else {
    if (typeof r.applied !== 'boolean') errors.push('redaction.applied: required boolean');
    if (typeof r.count !== 'number' || !Number.isInteger(r.count) || r.count < 0) {
      errors.push('redaction.count: required non-negative integer');
    }
    if (!Array.isArray(r.kinds) || r.kinds.some((k) => typeof k !== 'string')) {
      errors.push('redaction.kinds: required string array');
    }
  }
  for (const f of ['run_id', 'task_id', 'product_id', 'project_id', 'prd_id', 'epic_id', 'story_id'] as const) {
    if (e[f] !== undefined && typeof e[f] !== 'string') {
      errors.push(`${f}: when present must be string`);
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, event: e as unknown as StoredEvent };
}
