// src/orchestration/schedule/planning/planner.ts — OWNED BY S2.
// Pure, deterministic planner over the frozen types in ./types.ts
//. No I/O, no time, no randomness.
import type {
  Decision,
  Plan,
  ReasonCode,
  TaskNode,
} from '../types.ts';
import { pathsOverlap } from './path-overlap.ts';
import { sortedUnique } from './sorted-unique.ts';

// Owner policy alignment (2026-09-29): planner default matches the policy limit.
export const DEFAULT_MAX_SAFE_CONCURRENCY = 10;

export interface PlanOpts {
  /** Planner cap. Default 10 (the policy limit). */
  cap?: number;
  /** task_ids currently running — used for PATH_CONFLICT classification. */
  running?: readonly string[];
  /**
   * Route-quota predicate (RULING 2): true => this node's route quota is
   * exhausted => PROVIDER_CAPACITY. Route/provider capacity is classified
   * ONLY here. (The E9-T3 policy lane cap is a separate fact and is
   * classified ONLY in evaluateProviderLaneAdmission, harness/scheduler/loop.ts,
   * with its own code LANE_CAP_REACHED — never as PROVIDER_CAPACITY.)
   */
  routeQuotaExhausted?: (node: TaskNode) => boolean;
  /**
   * Pane predicate (RULING 2): true => no pane slot => PANE_UNAVAILABLE.
   * Pane unavailability is classified ONLY here.
   */
  paneUnavailable?: (node: TaskNode) => boolean;
  /**
   * task_ids whose irreversible actions are explicitly authorized.
   * Unauthorized irreversible nodes are POLICY_GATE-blocked.
   */
  authorizedIrreversible?: readonly string[];
}

// ---------------------------------------------------------------------------
// Deterministic helpers
// ---------------------------------------------------------------------------

/**
 * Nodes participating in any dependency cycle (dependencies OR
 * contract_dependencies edges). Deterministic: iterative DFS with sorted
 * neighbor exploration; a node is "in a cycle" iff it is on a back-edge path.
 */
function findCycleNodes(nodes: readonly TaskNode[]): Set<string> {
  const byId = new Map(nodes.map((n) => [n.task_id, n]));
  const edges = new Map<string, string[]>();
  for (const n of nodes) {
    edges.set(
      n.task_id,
      sortedUnique([...(n.dependencies ?? []), ...(n.contract_dependencies ?? [])])
        .filter((d) => byId.has(d)),
    );
  }
  const inCycle = new Set<string>();
  // state: 0 = unvisited, 1 = in stack, 2 = done
  const state = new Map<string, number>();
  for (const id of sortedUnique([...edges.keys()])) {
    if ((state.get(id) ?? 0) !== 0) continue;
    const stack: { id: string; i: number }[] = [{ id, i: 0 }];
    state.set(id, 1);
    while (stack.length > 0) {
      const top = stack.at(-1);
      if (top === undefined) throw new Error('cycle-detection stack unexpectedly empty');
      const next = edges.get(top.id) ?? [];
      if (top.i < next.length) {
        const nxt = next[top.i];
        if (nxt === undefined) throw new Error('cycle-detection edge unexpectedly missing');
        top.i += 1;
        const st = state.get(nxt) ?? 0;
        if (st === 0) {
          state.set(nxt, 1);
          stack.push({ id: nxt, i: 0 });
        } else if (st === 1) {
          // Back-edge: every node still on the stack from nxt onward is on a cycle.
          for (let k = stack.length - 1; k >= 0; k -= 1) {
            const stackNode = stack[k];
            if (stackNode === undefined) throw new Error('cycle-detection stack node unexpectedly missing');
            inCycle.add(stackNode.id);
            if (stackNode.id === nxt) break;
          }
        }
      } else {
        state.set(top.id, 2);
        stack.pop();
      }
    }
  }
  return inCycle;
}

// ---------------------------------------------------------------------------
// plan()
// ---------------------------------------------------------------------------

export function plan(nodes: readonly TaskNode[], opts: PlanOpts = {}): Plan {
  const cap = opts.cap ?? DEFAULT_MAX_SAFE_CONCURRENCY;
  const runningIds = new Set(opts.running ?? []);
  const authorized = new Set(opts.authorizedIrreversible ?? []);
  const byId = new Map(nodes.map((n) => [n.task_id, n]));
  const cycleNodes = findCycleNodes(nodes);

  const done = new Set(
    nodes.filter((n) => n.status === 'done').map((n) => n.task_id),
  );
  // Awaiting an orchestrator decision is non-executable, but its declared
  // paths remain reserved until that decision changes the task's state.
  const pathHolders = nodes.filter((n) => runningIds.has(n.task_id)
    || n.status === 'awaiting_orchestrator_decision');

  const blocked: Plan['blocked'][number][] = [];
  const decisions: Decision[] = [];
  const gatePassed: string[] = []; // passed all non-cap gates, status launchable

  for (const node of sortedUnique(nodes.map((n) => n.task_id)).map((id) => byId.get(id)!)) {
    const push = (admitted: boolean, code?: ReasonCode, detail?: string) => {
      decisions.push({ task_id: node.task_id, admitted, code, detail });
      if (!admitted && code !== undefined) {
        blocked.push({ task_id: node.task_id, code, detail: detail ?? '' });
      }
    };

    // Already-launched / finished statuses are not launch candidates.
    if (node.status === 'done') {
      decisions.push({ task_id: node.task_id, admitted: true });
      continue;
    }
    if (node.status === 'running') {
      decisions.push({ task_id: node.task_id, admitted: true, detail: 'already running' });
      continue;
    }
    if (node.status === 'failed') {
      push(false, 'LAUNCH_FAILED', `node status is failed (task_id=${node.task_id})`);
      continue;
    }
    if (node.status === 'awaiting_orchestrator_decision') {
      push(false, 'LAUNCH_FAILED', `awaiting orchestrator decision after retry exhaustion (task_id=${node.task_id})`);
      continue;
    }

    // --- static gates (fixed precedence; first hit is primary) -------------
    if (cycleNodes.has(node.task_id)) {
      push(false, 'CYCLE_REJECTED', `node participates in a dependency cycle (task_id=${node.task_id})`);
      continue;
    }

    const missingDeps = sortedUnique(node.dependencies).filter((d) => !done.has(d));
    if (missingDeps.length > 0) {
      push(false, 'DEP_WAIT', `waiting on predecessor output: dependencies not done: ${missingDeps.join(', ')}`);
      continue;
    }

    const missingContract = sortedUnique(node.contract_dependencies ?? []).filter((d) => !done.has(d));
    if (missingContract.length > 0) {
      push(false, 'CONTRACT_WAIT', `interface must be frozen/complete first: contract_dependencies not done: ${missingContract.join(', ')}`);
      continue;
    }

    if (node.reversibility === 'irreversible' && !authorized.has(node.task_id)) {
      push(false, 'POLICY_GATE', `irreversible action not authorized via opts (task_id=${node.task_id})`);
      continue;
    }

    // A candidate admitted earlier in this selection pass is already a path
    // holder, even though its node status is not `running` yet. This closes
    // the same-tick co-launch hole while preserving deterministic task_id
    // ordering (ascending candidates win).
    const conflicting = [
      ...pathHolders
        .filter((r) => r.task_id !== node.task_id && pathsOverlap(r.owned_paths, node.owned_paths))
        .map((r) => r.task_id),
      ...gatePassed.filter((id) => pathsOverlap(byId.get(id)!.owned_paths, node.owned_paths)),
    ].sort();
    if (conflicting.length > 0) {
      push(false, 'PATH_CONFLICT', `owned_paths overlap with active or decision-reserved node(s): ${conflicting.join(', ')}`);
      continue;
    }

    const capacityHit = opts.routeQuotaExhausted ? opts.routeQuotaExhausted(node) : false;
    const paneHit = opts.paneUnavailable ? opts.paneUnavailable(node) : false;
    if (capacityHit && paneHit) {
      // RULING 2: record both; stable primary = PROVIDER_CAPACITY.
      push(false, 'PROVIDER_CAPACITY', `primary=PROVIDER_CAPACITY (route quota exhausted); also recorded: PANE_UNAVAILABLE (no pane slot)`);
      continue;
    }
    if (capacityHit) {
      push(false, 'PROVIDER_CAPACITY', `route quota exhausted for ${node.required_provider}/${node.required_model}`);
      continue;
    }
    if (paneHit) {
      push(false, 'PANE_UNAVAILABLE', `no Herdr pane/tab slot available`);
      continue;
    }

    gatePassed.push(node.task_id);
  }

  // --- cap gate (RULING 3): CONSERVATIVE_DEFAULT with the cap value --------
  // Cap-deferral is a scheduling choice, not a constraint: cap-deferred nodes
  // stay in `ready`, are excluded from `runnable_now`, and carry a
  // CONSERVATIVE_DEFAULT decision — but are NOT in `blocked`.
  const ready: string[] = [...gatePassed];
  const runnableNow: string[] = gatePassed.slice(0, cap);
  for (const id of gatePassed.slice(cap)) {
    decisions.push({
      task_id: id,
      admitted: false,
      code: 'CONSERVATIVE_DEFAULT',
      detail: `planner cap reached: max_safe_concurrency=${cap}; node deferred (not a technical limit)`,
    });
  }
  for (const id of runnableNow) {
    decisions.push({ task_id: id, admitted: true });
  }
  decisions.sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));
  blocked.sort((a, b) => (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0));

  // --- parallel groups: maximal sets, no path overlap, size <= cap ---------
  const parallelGroups: string[][] = [];
  for (const id of runnableNow) {
    const node = byId.get(id)!;
    let placed = false;
    for (const group of parallelGroups) {
      const groupNodes = group.map((g) => byId.get(g)!);
      const conflicts = groupNodes.some(
        (g) => pathsOverlap(g.owned_paths, node.owned_paths),
      );
      if (!conflicts && group.length < cap) {
        group.push(id);
        placed = true;
        break;
      }
    }
    if (!placed) parallelGroups.push([id]);
  }

  // required_serial_order: runnable nodes that cannot parallelize with
  // another runnable node due to path overlap (deterministic, task_id asc).
  const requiredSerialOrder = runnableNow.filter((id) =>
    runnableNow.some(
      (other) =>
        other !== id &&
        pathsOverlap(byId.get(id)!.owned_paths, byId.get(other)!.owned_paths),
    ),
  );

  const maxSafeConcurrency = parallelGroups.reduce((m, g) => Math.max(m, g.length), 0);

  return {
    ready,
    blocked,
    runnable_now: runnableNow,
    parallel_groups: parallelGroups,
    max_safe_concurrency: maxSafeConcurrency,
    required_serial_order: requiredSerialOrder,
    decisions,
    cap,
  };
}

export type { Decision, Plan, ReasonCode, TaskNode } from '../types.ts';
