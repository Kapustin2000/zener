// Extracted planner decision tick. The loop owns lifecycle policy; this module
// owns planning, launch slicing, and replayable decision recording.
import type { Recorder } from '#src/orchestration/core/recorder.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import { recordDecisionTick } from './decisions.ts';
import type { Plan, ReasonCode, TaskNode } from '../types.ts';

export interface DecisionTickPlanner {
  (
    nodes: readonly TaskNode[],
    running?: readonly string[],
    cap?: number,
    gate?: { providerUnavailable?: (node: TaskNode) => boolean },
  ): Plan;
}

export interface LockDeferral {
  id: string;
  code: ReasonCode;
  detail: string;
}

export interface DecisionTickInput {
  nodes: readonly TaskNode[];
  runningAtTick: readonly string[];
  effectiveCap: number;
  /**
   * Pure provider-availability check over the store events read ONCE for this
   * tick (`readEvents`, awaited before planning). The planner receives a
   * synchronous closure over that snapshot, so it stays pure and synchronous.
   */
  providerUnavailable?: (node: TaskNode, events: readonly StoredEvent[]) => boolean;
  /** The per-tick store read for `providerUnavailable`; required when it is set. */
  readEvents?: () => readonly StoredEvent[] | Promise<readonly StoredEvent[]>;
  plan: DecisionTickPlanner;
  launchOne: (id: string) => Promise<void>;
  isRunning: (id: string) => boolean;
  lockDeferrals: readonly LockDeferral[];
  recorder: Recorder;
  activeStates?: ReadonlyMap<string, string>;
  runningAfterTick: () => readonly string[];
  nowIso?: () => string;
  /** Admission event ids committed by launches in this tick. */
  launchedActionEventIds?: readonly string[];
}

export interface DecisionTickResult {
  plan: Plan;
  launchedThisTick: string[];
  toLaunch: string[];
  failedLaunches: string[];
  recordedPlan: Plan;
}

/** Execute one planner tick without importing or depending on the scheduler loop. */
export async function runDecisionTick(input: DecisionTickInput): Promise<DecisionTickResult> {
  const providerUnavailable = input.providerUnavailable;
  let gate: { providerUnavailable: (node: TaskNode) => boolean } | undefined;
  let censusFailure: string | null = null;
  if (providerUnavailable !== undefined) {
    if (input.readEvents === undefined) throw new TypeError('runDecisionTick: providerUnavailable requires readEvents');
    try {
      const events = await input.readEvents();
      gate = { providerUnavailable: (node) => providerUnavailable(node, events) };
    } catch (error) {
      censusFailure = error instanceof Error ? error.message : String(error);
    }
  }
  const plan = input.plan(input.nodes, input.runningAtTick, input.effectiveCap, gate);
  const limit = Math.min(plan.max_safe_concurrency, input.effectiveCap);
  const runnable = plan.runnable_now.slice(0, limit);
  const slotsFree = limit - input.runningAtTick.length;
  const toLaunch = censusFailure === null ? runnable.slice(0, Math.max(0, slotsFree)) : [];
  for (const id of toLaunch) await input.launchOne(id);
  const launchedThisTick = toLaunch.filter((id) => input.isRunning(id));

  const deferredIds = input.lockDeferrals.map((d) => d.id);
  const failedLaunches = toLaunch.filter(
    (id) => !launchedThisTick.includes(id) && !deferredIds.includes(id),
  );
  const blocked = [...plan.blocked];
  const decisions = [...plan.decisions];
  const omitted = plan.runnable_now.filter((id) => !toLaunch.includes(id));
  for (const id of omitted) {
    const detail = censusFailure === null
      ? `loop cap reached: effective max_concurrency=${input.effectiveCap}`
      : `scheduler occupancy census failed; tick deferred: ${censusFailure}`;
    decisions.push({ task_id: id, admitted: false, code: 'CONSERVATIVE_DEFAULT', detail });
  }
  for (const d of input.lockDeferrals) {
    decisions.push({ task_id: d.id, admitted: false, code: d.code, detail: d.detail });
  }
  if (censusFailure !== null) {
    for (const id of plan.runnable_now) {
      decisions.push({ task_id: id, admitted: false, code: 'CONSERVATIVE_DEFAULT', detail: `scheduler occupancy census failed; tick deferred: ${censusFailure}` });
    }
  }
  for (const id of failedLaunches) {
    const detail = `launch failed for ${id}`;
    blocked.push({ task_id: id, code: 'LAUNCH_FAILED', detail });
    decisions.push({ task_id: id, admitted: false, code: 'LAUNCH_FAILED', detail });
  }
  const recordedPlan: Plan = {
    ...plan,
    runnable_now: launchedThisTick,
    blocked,
    decisions,
  };
  await recordDecisionTick(input.recorder, recordedPlan, {
    nodes: input.nodes,
    running: input.runningAfterTick(),
    activeStates: input.activeStates,
    launchedActionEventIds: input.launchedActionEventIds,
    nowIso: input.nowIso,
  });
  return { plan, launchedThisTick, toLaunch, failedLaunches, recordedPlan };
}
