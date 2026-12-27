// src/orchestration/schedule/planning/decisions.ts — replayable planner decision record (SD1).
// Erasable-types only.
//
// Turns a planner tick (a Plan over the frozen TaskNode graph) into
// machine-readable Store events via the existing Recorder. One record per
// planner tick, emitted as a `planner_decision` event whose payload
// carries everything a reader needs to reconstruct WHY each task was or was
// not launched — WITHOUT re-running the planner:
//
//   decided_at, cap, max_safe_concurrency, actual_concurrency,
//   runnable_now[], ready[], blocked[] (task_id + reason_code + detail),
//   per-candidate evaluated predicates (dependency / path / provider / pane,
//   each true/false with the evidence used), and intercom/completion state
//   per active task.
//
// HARD RULE (SCHEDULER-CONTRACT RULING 1/3): a tick where concurrency was
// reduced MUST record a reason_code for every task not launched. A decision
// record with an unexplained reduction is a BUG — asserted here, before any
// bytes are written. Validation and redaction stay inside the Recorder/shard
// writer; nothing here bypasses them. No new event kinds are invented
// (`planner_decision` was authorized as a narrow schema extension — a routine
// planner tick is NOT an `integrity_condition`, which stays reserved for real
// data-integrity anomalies).

import type { StoredEvent } from '#src/store/guard/types.ts';
import type { Recorder } from '#src/orchestration/core/recorder.ts';
import type { Plan, ReasonCode, TaskNode, DecisionTickPayload } from '../types.ts';
// C1 types-split: PLANNER_TICK_SCOPE (runtime const, imported here for the
// payload's scope field) and DecisionTickPayload moved to ../types.ts; these
// re-export shims keep every importer unchanged. types.ts imports nothing at
// runtime from planning/, so this edge is one-directional.
import { PLANNER_TICK_SCOPE } from '../types.ts';
export { PLANNER_TICK_SCOPE } from '../types.ts';
export type { DecisionTickPayload } from '../types.ts';
import { pathsOverlap } from './path-overlap.ts';
import { sortedUnique } from './sorted-unique.ts';

// --- payload shapes ---------------------------------------------------------

export interface PredicateResult {
  /** true => the predicate PASSES (does not block launch). */
  holds: boolean;
  /** Human-readable evidence: the named inputs observed. */
  evidence: string;
}

export interface TaskPredicates {
  dependency: PredicateResult;
  path: PredicateResult;
  provider: PredicateResult;
  pane: PredicateResult;
  policy: PredicateResult;
}

export interface BlockedEntry {
  task_id: string;
  reason_code: ReasonCode;
  detail: string;
}

export interface ActiveTaskState {
  task_id: string;
  run_id: string | null;
  session_id: string | null;
  /** intercom/completion state of the active child at tick time. */
  state: string;
}

export interface CandidateRecord {
  task_id: string;
  launched: boolean;
  /** undefined when launched (admitted has no reduction reason). */
  reason_code?: ReasonCode;
  detail: string;
  predicates: TaskPredicates;
}

// (DecisionTickPayload moved to ../types.ts — C1 types-split, shim above.)

// --- tick inputs ------------------------------------------------------------

export interface TickInput {
  /** Same node list the planner saw (statuses included). */
  nodes: readonly TaskNode[];
  /** task_ids actually running at tick time (drives actual_concurrency + path predicate). */
  running?: readonly string[];
  /** Full nodes for running tasks (drives path-overlap evidence). Defaults to filtering `nodes`. */
  runningNodes?: readonly TaskNode[];
  /** Same quota predicate handed to plan() — capacity is classified ONLY here. */
  routeQuotaExhausted?: (node: TaskNode) => boolean;
  /** Same pane predicate handed to plan() — pane unavailability is classified ONLY here. */
  paneUnavailable?: (node: TaskNode) => boolean;
  /** task_ids whose irreversible actions are authorized. */
  authorizedIrreversible?: readonly string[];
  /** intercom/completion state per active task (omit to default 'unknown'). */
  activeStates?: ReadonlyMap<string, string>;
  /** Injectable clock (ISO string) for `decided_at`. */
  nowIso?: () => string;
  /** Admission event ids committed by this tick's launch calls. */
  launchedActionEventIds?: readonly string[];
}

// --- predicate evaluation ---------------------------------------------------

/**
 * Evaluate, per candidate, the named predicates with the evidence used.
 * Mirrors the planner's gate order; capacity/pane come ONLY from the injected
 * predicates, never guessed (RULING 2).
 */
export function evaluatePredicates(node: TaskNode, input: TickInput): TaskPredicates {
  const done = new Set(
    input.nodes.filter((n) => n.status === 'done').map((n) => n.task_id),
  );
  const runningIds = new Set(input.running ?? []);
  const runningNodes = input.runningNodes
    ?? input.nodes.filter((n) => runningIds.has(n.task_id));
  const authorized = new Set(input.authorizedIrreversible ?? []);

  const missingDeps = sortedUnique(node.dependencies).filter((d) => !done.has(d));
  const missingContract = sortedUnique(node.contract_dependencies ?? [])
    .filter((d) => !done.has(d));
  const dependency: PredicateResult = missingDeps.length === 0 && missingContract.length === 0
    ? { holds: true, evidence: 'all dependencies and contract_dependencies are done' }
    : {
        holds: false,
        evidence:
          (missingDeps.length > 0
            ? `dependencies not done: ${missingDeps.join(', ')}` : '') +
          (missingContract.length > 0
            ? `${missingDeps.length > 0 ? '; ' : ''}contract_dependencies not done: ${missingContract.join(', ')}` : ''),
      };

  const conflicting = runningNodes
    .filter((r) => r.task_id !== node.task_id && pathsOverlap(r.owned_paths, node.owned_paths))
    .map((r) => r.task_id);
  const path: PredicateResult = conflicting.length === 0
    ? { holds: true, evidence: 'owned_paths do not overlap any running task' }
    : { holds: false, evidence: `owned_paths overlap running task(s): ${conflicting.join(', ')}` };

  const capacityHit = input.routeQuotaExhausted
    ? input.routeQuotaExhausted(node)
    : false;
  const provider: PredicateResult = {
    holds: !capacityHit,
    evidence: `routeQuotaExhausted(${node.required_provider}/${node.required_model}) => ${capacityHit}`,
  };

  const paneHit = input.paneUnavailable ? input.paneUnavailable(node) : false;
  const pane: PredicateResult = {
    holds: !paneHit,
    evidence: `paneUnavailable() => ${paneHit}`,
  };

  const unauthorized = node.reversibility === 'irreversible' && !authorized.has(node.task_id);
  const policy: PredicateResult = unauthorized
    ? { holds: false, evidence: `reversibility=irreversible and task not in authorizedIrreversible` }
    : { holds: true, evidence: `reversibility=${node.reversibility}` };

  return { dependency, path, provider, pane, policy };
}

// --- hard rule: no unexplained reduction ------------------------------------

function launchedIdsOf(plan: Plan): Set<string> {
  return new Set(plan.runnable_now);
}

/**
 * A tick "reduced concurrency" when some candidate was not launched: either a
 * blocked candidate exists or gate-passed tasks were cap-deferred. For such
 * ticks, EVERY candidate that was not launched (and is not already running or
 * done) MUST carry a reason_code. Throws AssertionError otherwise — this is a
 * BUG, not a decision.
 */
export function assertNoUnexplainedReduction(payload: DecisionTickPayload): void {
  const explanation = new Map<string, ReasonCode>();
  for (const b of [...payload.blocked, ...payload.deferred]) {
    explanation.set(b.task_id, b.reason_code);
  }
  for (const c of payload.candidates) {
    if (c.launched) continue;
    if (c.reason_code === undefined) {
      throw new Error(
        `UNEXPLAINED REDUCTION: candidate ${c.task_id} was not launched and carries no ` +
        `reason_code (scope=${payload.scope}, decided_at=${payload.decided_at}) — this is a BUG`,
      );
    }
    const fromPlan = explanation.get(c.task_id);
    if (fromPlan !== c.reason_code) {
      throw new Error(
        `UNEXPLAINED REDUCTION: candidate ${c.task_id} reason_code ${c.reason_code} is not ` +
        `the plan's recorded reason ${String(fromPlan)}`,
      );
    }
  }
  // Every non-launched, non-terminal candidate is explained exactly once.
  const runningSet = new Set(payload.running);
  for (const c of payload.candidates) {
    if (c.launched || runningSet.has(c.task_id)) continue;
    if (!explanation.has(c.task_id)) {
      throw new Error(
        `UNEXPLAINED REDUCTION: task ${c.task_id} was not launched but appears in neither ` +
        `blocked nor deferred (decided_at=${payload.decided_at})`,
      );
    }
  }
}

// --- build the tick payload ---------------------------------------------------

export function buildDecisionTick(plan: Plan, input: TickInput): DecisionTickPayload {
  const runningIds = sortedUnique(input.running ?? []);
  const runningSet = new Set(runningIds);
  const launched = launchedIdsOf(plan);

  const blockedReason = new Map<string, { code: ReasonCode; detail: string }>();
  for (const b of plan.blocked) blockedReason.set(b.task_id, { code: b.code, detail: b.detail });
  // Cap-deferrals are decisions (CONSERVATIVE_DEFAULT), not plan.blocked entries.
  const deferred: BlockedEntry[] = [];
  for (const d of plan.decisions) {
    if (d.admitted || d.code === undefined) continue;
    if (blockedReason.has(d.task_id)) continue;
    if (runningSet.has(d.task_id)) continue;
    if (launched.has(d.task_id)) continue;
    deferred.push({ task_id: d.task_id, reason_code: d.code, detail: d.detail ?? '' });
  }
  deferred.sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));

  const candidates: CandidateRecord[] = [];
  for (const node of input.nodes) {
    const isRunning = runningSet.has(node.task_id);
    if (node.status === 'done' || isRunning) continue; // not a launch candidate
    const predicates = evaluatePredicates(node, input);
    const isLaunched = launched.has(node.task_id);
    let reason: ReasonCode | undefined;
    let detail = '';
    if (!isLaunched) {
      const fromBlocked = blockedReason.get(node.task_id);
      const fromDeferred = deferred.find((d) => d.task_id === node.task_id);
      reason = fromBlocked?.code ?? fromDeferred?.reason_code;
      detail = fromBlocked?.detail ?? fromDeferred?.detail ?? '';
    }
    candidates.push({
      task_id: node.task_id,
      launched: isLaunched,
      ...(reason !== undefined ? { reason_code: reason } : {}),
      detail,
      predicates,
    });
  }
  candidates.sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));

  const runningNodes = (input.runningNodes ?? input.nodes)
    .filter((n) => runningSet.has(n.task_id));
  const active: ActiveTaskState[] = runningNodes.map((n) => ({
    task_id: n.task_id,
    run_id: n.run_id ?? null,
    session_id: n.session_id ?? null,
    state: input.activeStates?.get(n.task_id) ?? 'unknown',
  }));

  return {
    scope: PLANNER_TICK_SCOPE,
    decided_at: input.nowIso?.() ?? new Date().toISOString(),
    cap: plan.cap,
    max_safe_concurrency: plan.max_safe_concurrency,
    actual_concurrency: runningIds.length,
    running: runningIds,
    runnable_now: sortedUnique(plan.runnable_now),
    ready: sortedUnique(plan.ready),
    blocked: [...plan.blocked].map((b) => ({ task_id: b.task_id, reason_code: b.code, detail: b.detail }))
      .sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0)),
    deferred,
    candidates,
    active,
  };
}

// --- record the tick through the Recorder (validation + redaction inside) ----

/**
 * Build the tick payload, ASSERT the hard rule (no unexplained reduction),
 * then persist ONE `planner_decision` event via the existing Recorder.
 * Returns the stored event read back from the committed shard.
 */
export async function recordDecisionTick(recorder: Recorder, plan: Plan, input: TickInput): Promise<StoredEvent> {
  const payload = buildDecisionTick(plan, input);
  assertNoUnexplainedReduction(payload);
  const stored = await recorder.record({
    event_type: 'planner_decision',
    payload: payload as unknown as Record<string, unknown>,
    task_id: payload.candidates.length === 1 ? payload.candidates[0]!.task_id : undefined,
    ...(input.launchedActionEventIds === undefined || input.launchedActionEventIds.length === 0
      ? {}
      : { correlation: { refs: [...input.launchedActionEventIds] } }),
  });
  return stored;
}
