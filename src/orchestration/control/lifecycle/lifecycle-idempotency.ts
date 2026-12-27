/** Pure lifecycle decision policy. It decides; callers perform and record actions. */

import type {
  LifecycleAction,
  LifecycleDecisionKind,
  RecordedLifecycleState,
  LifecycleDecision,
} from './types.ts';

function decision(
  state: RecordedLifecycleState,
  action: LifecycleAction,
  kind: LifecycleDecisionKind,
  reason: string,
): LifecycleDecision {
  return {
    kind, action, taskId: state.taskId, attempt: state.attempt, reason,
    emitEvidence: kind === 'first',
  };
}

/**
 * Decide whether one lifecycle action may be applied to one recorded task.
 * This function has no I/O and never mutates state. A no-op is an explicit,
 * recorded-safe result; it must not be turned into a second evidence event.
 */
export function decideLifecycleAction(
  state: RecordedLifecycleState,
  action: LifecycleAction,
): LifecycleDecision {
  const priorAttempt = state.applied?.[action];
  if (priorAttempt === state.attempt) {
    return decision(state, action, 'noop',
      `${action} already applied for task ${state.taskId} attempt ${state.attempt}; safe no-op, no duplicate evidence`);
  }

  if (action === 'complete') {
    if (state.status === 'pending' || state.status === 'running') {
      return decision(state, action, 'first', `first completion for task ${state.taskId} attempt ${state.attempt}`);
    }
    if (state.status === 'failed' && state.failedAttempts?.includes(state.attempt)) {
      return decision(state, action, 'first',
        `genuine retry after failed attempt ${state.attempt}; new completion evidence is valid`);
    }
    return decision(state, action, 'refusal',
      `cannot complete task ${state.taskId}: current state is ${state.status}; action is not a retry`);
  }

  if (action === 'verify') {
    if (state.status === 'completed' || state.status === 'failed') {
      return decision(state, action, 'first', `first verification for task ${state.taskId} attempt ${state.attempt}`);
    }
    return decision(state, action, 'refusal',
      `cannot verify task ${state.taskId}: current state is ${state.status}; completion evidence is required`);
  }

  // close is the lifecycle name for the pane reclaim operation.
  if (state.status === 'verified') {
    return decision(state, action, 'first', `first reclaim for task ${state.taskId} attempt ${state.attempt}`);
  }
  if (state.status === 'pane_reclaimable') {
    return decision(state, action, 'refusal',
      `cannot close task ${state.taskId}: pane was already reclaimed, but no matching attempt record exists`);
  }
  return decision(state, action, 'refusal',
    `cannot close task ${state.taskId}: current state is ${state.status}; verification is required`);
}
