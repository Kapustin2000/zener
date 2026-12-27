// harness/core/recorder.ts — persist orchestration lifecycle through the existing Store.
// Erasable-types only.
//
// - Wraps a SessionWriter from src/store/session-writer.ts (one writer per session).
// - Validates EVERY event with harness/events/schema.ts BEFORE append.
//   Invalid => explicit error, nothing written (no bytes reach disk).
// - Emits ONLY existing HARNESS_EVENT_KINDS. Redaction happens inside the shard
//   writer (before persistence) — the recorder must not bypass or duplicate it.
// - Records parent/child correlation on every event so an orchestration run is
//   reconstructable from the shard alone.

import { randomUUID } from 'node:crypto';
import { validateEvent, makeEventId, SCHEMA_VERSION, chunkSha256Hex, HARNESS_EVENT_KINDS, ACTION_TRACE_KINDS } from '#src/store/guard/schema.ts';
import type { HarnessEventKind, StoredEvent, Correlation, DecisionRecordedPayload, HistoricalAssociationPayload, Delivery } from '#src/store/guard/types.ts';
import type { Redactable } from '#src/store/guard/redaction.ts';
import { openSessionWriter, type SessionWriter } from '#src/store/session-writer.ts';
import type { CorrelationInput, CorrelationRecord, HierarchyReference, RecorderOptions } from './types.ts';
export type { CorrelationInput, CorrelationRecord, HierarchyReference, RecorderOptions } from './types.ts';

// --- Identity validation + correlation builder ------------------------------
// Inlined from the deleted src/evidence/correlation/ids.ts:
// this is the ONLY consumer of correlation()/correlationFromSchema(). Ids are
// opaque tokens: non-empty, no whitespace, no control chars, bounded length.
const ID_MAX = 256;
const ID_RE = /^[^\s\x00-\x1f\x7f]+$/;

function assertId(value: string, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${what}: must be a non-empty string`);
  }
  if (value.length > ID_MAX) {
    throw new TypeError(`${what}: exceeds ${ID_MAX} characters`);
  }
  if (!ID_RE.test(value)) {
    throw new TypeError(`${what}: must contain no whitespace or control characters`);
  }
  return value;
}

export function correlation(input: CorrelationInput = {}): CorrelationRecord {
  return {
    parent_session_id: input.parent_session_id !== undefined ? assertId(String(input.parent_session_id), 'session_id') : null,
    child_session_id: input.child_session_id !== undefined ? assertId(String(input.child_session_id), 'session_id') : null,
    sender_id: input.sender_id !== undefined ? assertId(String(input.sender_id), 'agent_id') : null,
    recipient_id: input.recipient_id !== undefined ? assertId(String(input.recipient_id), 'agent_id') : null,
    run_id: input.run_id !== undefined ? assertId(String(input.run_id), 'run_id') : null,
    task_id: input.task_id !== undefined ? assertId(String(input.task_id), 'task_id') : null,
    // Explicit rule: never fabricate. Absent/undefined means null, verbatim.
    source_event_id: input.source_event_id === undefined ? null : input.source_event_id,
    delivery_attempt_id: input.delivery_attempt_id === undefined ? null : input.delivery_attempt_id,
    ...(input.action_id !== undefined && input.action_id !== null ? { action_id: input.action_id } : {}),
    ...(input.result_id !== undefined && input.result_id !== null ? { result_id: input.result_id } : {}),
    refs: input.refs ? [...input.refs] : [],
  };
}

// Adapt a schema.ts Correlation (optional fields) into a CorrelationRecord.
// Missing source_event_id stays null; it is never inferred or generated.
export function correlationFromSchema(c: Correlation | undefined): CorrelationRecord {
  return correlation({
    parent_session_id: c?.parent_session_id ?? undefined,
    child_session_id: c?.child_session_id ?? undefined,
    sender_id: c?.sender_id ?? undefined,
    recipient_id: c?.recipient_id ?? undefined,
    run_id: c?.run_id ?? undefined,
    task_id: c?.task_id ?? undefined,
    source_event_id: c?.source_event_id ?? null,
    delivery_attempt_id: c?.delivery_attempt_id ?? null,
    action_id: c?.action_id ?? null,
    result_id: c?.result_id ?? null,
    refs: c?.refs,
  });
}

export class RecorderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecorderError';
  }
}

// The lifecycle kinds a recorder is allowed to emit. All are already in the
// schema; no new kinds are invented.
export const LIFECYCLE_KINDS: readonly HarnessEventKind[] = [
  'run_start', 'run_end', 'agent_registered', 'orchestrator_scope_claimed',
  // Action-trace boundaries (schema-declared, metadata-only) go through the same serialized
  // Recorder as lifecycle evidence, preserving session ordering for spawned leaves.
  ...ACTION_TRACE_KINDS,
  'child_admitted', 'child_started', 'child_completed', 'child_failed', 'child_killed',
  'marker_mismatch', 'lineage_link', 'integrity_condition',
  'planner_decision', // routine planner tick record (SD1) — distinct from integrity_condition
  'pane_lifecycle', // Herdr pane lifecycle evidence ONLY — never the completion protocol
  'child_pi_session_binding',
  'decision_recorded', // US-014-E declared decision — NOT hidden chain-of-thought
  'historical_association',
  'entity_state_changed', // TASK taskmgr-projector.1: taskmgr create/transition, event-first
  'entity_amended', // explicit taskmgr amendment; never emitted by transition
  // HISTORICAL: removed agent-manifest sync audit trail; kept so recorded events still parse.
  'agent_definition_synced', 'agent_definition_overwritten',
];

export function isLifecycleKind(kind: string): kind is HarnessEventKind {
  return (LIFECYCLE_KINDS as readonly string[]).includes(kind);
}

const DELIVERY: Delivery = {
  capability: 'socket_delivered',
  exactly_once: false, // exactly-once is NOT claimed
  source_event_id: null,
};

export class Recorder {
  // N7 WRITER C21: any SessionWriter (Postgres-authoritative; the concrete backend is chosen at composition).
  readonly shard: SessionWriter;
  private readonly opts: RecorderOptions;
  // Provenance is scoped to the lifecycle identity, never inferred by time or
  // event order. Results only inherit an action id that this recorder already
  // persisted for the same task/run scope.
  private readonly actionIds = new Map<string, string>();
  // One in-flight operation at a time, in call order: provenance (actionIds) and
  // session_seq are decided exactly as the synchronous Recorder decided them.
  private tail: Promise<void> = Promise.resolve();

  constructor(shard: SessionWriter, opts: RecorderOptions) {
    this.shard = shard;
    this.opts = opts;
    if (typeof opts.agent_id !== 'string' || opts.agent_id.length === 0) {
      throw new RecorderError('agent_id: required non-empty string');
    }
    if (typeof opts.host_id !== 'string' || opts.host_id.length === 0) {
      throw new RecorderError('host_id: required non-empty string');
    }
  }

  static async open(session_id: string, opts: RecorderOptions): Promise<Recorder> {
    return new Recorder(await openSessionWriter(session_id), opts);
  }

  private serial<T>(op: () => Promise<T>): Promise<T> {
    const run = this.tail.then(op);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  get nextSessionSeq(): number {
    return this.shard.nextSessionSeq;
  }

  get session_id(): string {
    return this.shard.sessionId;
  }

  // Validate an event EXACTLY as it will be persisted, BEFORE any bytes are
  // written. Returns named errors on failure.
  validateBeforeAppend(input: {
    event_type: string;
    payload: unknown;
    correlation?: CorrelationInput;
    task_id?: string;
    run_id?: string;
  }): { ok: true } | { ok: false; errors: string[] } {
    if (!isLifecycleKind(input.event_type)) {
      return {
        ok: false,
        errors: [
          `event_type: ${JSON.stringify(input.event_type)} is not a lifecycle kind ` +
          `(allowed: ${LIFECYCLE_KINDS.join(', ')})`,
        ],
      };
    }
    if (input.payload === undefined) {
      return { ok: false, errors: ['payload: required (may be null)'] };
    }
    if (typeof input.payload !== 'object' || input.payload === null || Array.isArray(input.payload)) {
      return { ok: false, errors: ['payload: must be a plain object'] };
    }
    const probe: StoredEvent = {
      event_id: makeEventId(this.shard.sessionId, this.shard.nextSessionSeq),
      schema_version: SCHEMA_VERSION,
      recorded_at: this.opts.now?.() ?? new Date().toISOString(),
      session_seq: this.shard.nextSessionSeq,
      session_id: this.shard.sessionId,
      agent_id: this.opts.agent_id,
      host_id: this.opts.host_id,
      event_type: input.event_type,
      correlation: this.buildCorrelation(input.correlation),
      payload: input.payload,
      delivery: DELIVERY,
      redaction: { applied: false, count: 0, kinds: [] },
      ...(input.run_id !== undefined ? { run_id: input.run_id } :
        this.opts.run_id !== undefined ? { run_id: this.opts.run_id } : {}),
      ...(input.task_id !== undefined ? { task_id: input.task_id } : {}),
      ...(this.opts.productId !== undefined ? { product_id: this.opts.productId } : {}),
      ...(this.opts.projectId !== undefined ? { project_id: this.opts.projectId } : {}),
      ...(this.opts.prdId !== undefined ? { prd_id: this.opts.prdId } : {}),
      ...(this.opts.epicId !== undefined ? { epic_id: this.opts.epicId } : {}),
      ...(this.opts.storyId !== undefined ? { story_id: this.opts.storyId } : {}),
    };
    const v = validateEvent(probe);
    return v.ok ? { ok: true } : { ok: false, errors: 'errors' in v ? v.errors : [] };
  }

  private buildCorrelation(extra?: CorrelationInput): Correlation {
    return correlation({ ...(this.opts.correlation ?? {}), ...(extra ?? {}) });
  }

  private provenanceScope(input: {
    task_id?: string;
    run_id?: string;
    correlation?: CorrelationInput;
  }): string {
    const task = input.task_id ?? input.correlation?.task_id;
    const run = input.run_id ?? input.correlation?.run_id ?? this.opts.run_id;
    return `${run ?? ''}:${task ?? ''}`;
  }

  // Record one lifecycle event. Validation happens BEFORE append; the shard
  // writer re-validates the final (redacted) event before the single fsync'd
  // write, so an invalid event can never partially reach disk.
  record(input: {
    event_type: HarnessEventKind;
    payload: Record<string, unknown>;
    correlation?: CorrelationInput;
    task_id?: string;
    run_id?: string;
    source_at?: string;
  }): Promise<StoredEvent> {
    return this.serial(() => this.recordNow(input));
  }

  private async recordNow(input: Parameters<Recorder['record']>[0]): Promise<StoredEvent> {
    if (!isLifecycleKind(input.event_type)) {
      throw new RecorderError(
        `event_type: ${JSON.stringify(input.event_type)} is not a lifecycle kind ` +
        `(allowed: ${LIFECYCLE_KINDS.join(', ')})`);
    }
    const pre = this.validateBeforeAppend(input);
    if (!pre.ok) {
      throw new RecorderError(`event rejected before write: ${'errors' in pre ? pre.errors.join('; ') : ''}`);
    }
    const actionEvent = input.event_type === 'child_admitted' || input.event_type === 'child_started';
    const resultEvent = input.event_type === 'child_completed' || input.event_type === 'child_failed' ||
      input.event_type === 'child_killed' || input.event_type === 'marker_mismatch';
    const scope = this.provenanceScope(input);
    const suppliedAction = input.correlation?.action_id;
    const suppliedResult = input.correlation?.result_id;
    const actionId = actionEvent
      ? (suppliedAction ?? this.actionIds.get(scope) ?? randomUUID())
      : resultEvent
        ? (suppliedAction ?? this.actionIds.get(scope))
        : undefined;
    // Without a persisted action this result has no provenance to extend;
    // keep the historical nine-key envelope rather than inventing a pairing.
    const resultId = resultEvent && (actionId !== undefined || suppliedResult !== undefined)
      ? (suppliedResult ?? randomUUID())
      : undefined;
    const provenance: CorrelationInput = {
      ...(input.correlation ?? {}),
      ...(actionId === undefined ? {} : { action_id: actionId }),
      ...(resultId === undefined ? {} : { result_id: resultId }),
    };
    const event = await this.shard.append({
      event_type: input.event_type,
      agent_id: this.opts.agent_id,
      host_id: this.opts.host_id,
      correlation: this.buildCorrelation(provenance),
      payload: input.payload as Redactable,
      delivery: DELIVERY,
      ...(input.run_id !== undefined ? { run_id: input.run_id } :
        this.opts.run_id !== undefined ? { run_id: this.opts.run_id } : {}),
      ...(input.task_id !== undefined ? { task_id: input.task_id } : {}),
      ...(this.opts.productId !== undefined ? { product_id: this.opts.productId } : {}),
      ...(this.opts.projectId !== undefined ? { project_id: this.opts.projectId } : {}),
      ...(this.opts.prdId !== undefined ? { prd_id: this.opts.prdId } : {}),
      ...(this.opts.epicId !== undefined ? { epic_id: this.opts.epicId } : {}),
      ...(this.opts.storyId !== undefined ? { story_id: this.opts.storyId } : {}),
      ...(input.source_at !== undefined ? { source_at: input.source_at } : {}),
    });
    // Only remember an action after its bytes were accepted by the shard.
    if (actionEvent && actionId !== undefined) this.actionIds.set(scope, actionId);
    return event;
  }

  // Lifecycle convenience methods — one per legal orchestration milestone.
  // US014-T37 (IA-006): every child-scoped method takes an optional
  // per-event `correlation` override so a CALLER can stamp the child's
  // task_id/run_id into correlation, not just at top level. Without it, a
  // shared wave/loop recorder (whose BASE correlation names no task)
  // persists correlation.task_id=null on child events — exactly the defect
  // that made scheduler-path tasks unreconstructable by status/stop.
  runStart(payload: Record<string, unknown>): Promise<StoredEvent> {
    return this.record({ event_type: 'run_start', payload });
  }
  runEnd(payload: Record<string, unknown>): Promise<StoredEvent> {
    return this.record({ event_type: 'run_end', payload });
  }
  childAdmitted(task_id: string, payload: Record<string, unknown>, correlation?: CorrelationInput): Promise<StoredEvent> {
    return this.record({ event_type: 'child_admitted', payload, task_id, ...(correlation === undefined ? {} : { correlation }) });
  }
  childStarted(task_id: string, payload: Record<string, unknown>, correlation?: CorrelationInput): Promise<StoredEvent> {
    return this.record({ event_type: 'child_started', payload, task_id, ...(correlation === undefined ? {} : { correlation }) });
  }
  childCompleted(task_id: string, payload: Record<string, unknown>, run_id?: string, correlation?: CorrelationInput): Promise<StoredEvent> {
    return this.record({
      event_type: 'child_completed', payload, task_id,
      ...(run_id === undefined ? {} : { run_id }),
      ...(correlation === undefined ? {} : { correlation }),
    });
  }
  childFailed(task_id: string, payload: Record<string, unknown>, run_id?: string, correlation?: CorrelationInput): Promise<StoredEvent> {
    return this.record({
      event_type: 'child_failed', payload, task_id,
      ...(run_id === undefined ? {} : { run_id }),
      ...(correlation === undefined ? {} : { correlation }),
    });
  }
  childKilled(task_id: string, payload: Record<string, unknown>, correlation?: CorrelationInput): Promise<StoredEvent> {
    return this.record({ event_type: 'child_killed', payload, task_id, ...(correlation === undefined ? {} : { correlation }) });
  }
  markerMismatch(task_id: string, payload: Record<string, unknown>, run_id?: string, correlation?: CorrelationInput): Promise<StoredEvent> {
    // A marker mismatch is a TASK-level failure signal (maps to child_failed
    // semantics downstream) — never a contact loss.
    return this.record({
      event_type: 'marker_mismatch', payload, task_id,
      ...(run_id === undefined ? {} : { run_id }),
      ...(correlation === undefined ? {} : { correlation }),
    });
  }
  lineageLink(payload: Record<string, unknown>): Promise<StoredEvent> {
    return this.record({ event_type: 'lineage_link', payload });
  }
  // US014-S18: matches the decisionRecorded(payload, opts?) convention below —
  // an optional-args tail object, not a required positional task_id like
  // childAdmitted/childKilled/markerMismatch — because many legitimate
  // integrity_condition callers (session-level pane_census summaries, ad-hoc
  // orchestrator conditions) have no single task to name. A caller that DOES
  // already know a task_id (e.g. pane-census's per-finding conditions) can now
  // route it into the canonical task_id/correlation.task_id fields instead of
  // having nowhere to put it but an uninspected payload key.
  integrityCondition(payload: Record<string, unknown>, opts?: {
    task_id?: string;
    run_id?: string;
    correlation?: CorrelationInput;
  }): Promise<StoredEvent> {
    return this.record({
      event_type: 'integrity_condition',
      payload,
      ...(opts?.task_id === undefined ? {} : { task_id: opts.task_id }),
      ...(opts?.run_id === undefined ? {} : { run_id: opts.run_id }),
      ...(opts?.correlation === undefined ? {} : { correlation: opts.correlation }),
    });
  }

  // US-014-E. Records an EXPLICIT decision the agent declares, with a bounded
  // payload the Store redactor still screens. This is a declared record only:
  // it does not expose model-internal reasoning, and absence of a decision
  // record is an UNKNOWN gap, never an implied silent decision.
  decisionRecorded(payload: DecisionRecordedPayload, opts?: {
    task_id?: string;
    correlation?: CorrelationInput;
  }): Promise<StoredEvent> {
    return this.record({
      event_type: 'decision_recorded',
      payload: { ...payload },
      ...(opts?.task_id === undefined ? {} : { task_id: opts.task_id }),
      ...(opts?.correlation === undefined ? {} : { correlation: opts.correlation }),
    });
  }

  historicalAssociation(payload: HistoricalAssociationPayload, opts?: {
    task_id?: string;
    correlation?: CorrelationInput;
  }): Promise<StoredEvent> {
    return this.record({
      event_type: 'historical_association',
      payload: { ...payload },
      ...(opts?.task_id === undefined ? {} : { task_id: opts.task_id }),
      ...(opts?.correlation === undefined ? {} : { correlation: opts.correlation }),
    });
  }

  // The action/result half of the US-014-E chain: an event that CITES a prior
  // decision event_id through correlation.refs. A caller that omits the ref
  // produces an uncorrelated action, which downstream reporting names as a gap.
  recordCitingDecision(input: {
    event_type: HarnessEventKind;
    payload: Record<string, unknown>;
    decision_event_id: string;
    task_id?: string;
    run_id?: string;
    correlation?: CorrelationInput;
  }): Promise<StoredEvent> {
    const base = input.correlation ?? {};
    const refs = [...((base as { refs?: string[] }).refs ?? [])];
    if (!refs.includes(input.decision_event_id)) refs.push(input.decision_event_id);
    return this.record({
      event_type: input.event_type,
      payload: input.payload,
      correlation: {
        ...base,
        ...(input.run_id === undefined ? {} : { run_id: input.run_id }),
        ...(input.task_id === undefined ? {} : { task_id: input.task_id }),
        refs,
      },
      ...(input.task_id === undefined ? {} : { task_id: input.task_id }),
      ...(input.run_id === undefined ? {} : { run_id: input.run_id }),
    });
  }

  // Registration is advisory metadata: capabilities are a DECLARATION, not a
  // grant or authorization decision. Recording failure must never abort launch.
  async agentRegistered(
    role: 'orchestrator' | 'leaf' | 'reviewer',
    responsibility: string,
    capabilities: string[],
    task_id?: string,
    hierarchy?: HierarchyReference,
  ): Promise<StoredEvent | null> {
    try {
      const reference = hierarchy ?? this.opts.hierarchy;
      const payload = {
        role,
        responsibility,
        capabilities,
        ...(reference?.hierarchy_agent_id === undefined ? {} : { hierarchy_agent_id: reference.hierarchy_agent_id }),
        ...(reference?.hierarchy_snapshot_id === undefined ? {} : { hierarchy_snapshot_id: reference.hierarchy_snapshot_id }),
        ...(reference?.hierarchy_snapshot_hash === undefined ? {} : {
          hierarchy_snapshot_hash: reference.hierarchy_snapshot_hash,
          ...(chunkSha256Hex(reference.hierarchy_snapshot_hash) === null ? {} : {
            hierarchy_snapshot_hash_chunks: chunkSha256Hex(reference.hierarchy_snapshot_hash),
          }),
        }),
      };
      return await this.record({
        event_type: 'agent_registered',
        payload,
        ...(task_id === undefined ? {} : { task_id }),
      });
    } catch {
      return null;
    }
  }

  readCommitted(): Promise<StoredEvent[]> {
    return this.serial(() => this.shard.readCommitted());
  }

  close(): Promise<void> {
    return this.serial(() => this.shard.close());
  }
}
