import type { TaskNode } from './types.ts';

type EscalationEvidence = {
  event_type: string;
  task_id?: string;
  recorded_at?: string;
  payload?: unknown;
};

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/** Reapply unresolved escalation evidence before planning a fresh scheduler run. */
export function rehydrateSchedulerEscalations(
  nodes: readonly TaskNode[], events: readonly EscalationEvidence[],
): void {
  const byId = new Map(nodes.map((node) => [node.task_id, node]));
  const pending = new Map<string, Record<string, unknown>>();
  const resolved = new Map<string, Record<string, unknown>>();
  // Store reads group events by session shard, so cross-session array order is
  // not event order. Replay timestamped records chronologically while keeping
  // the reader's stable order for equal/legacy timestamps.
  const orderedEvents = events.map((event, index) => ({ event, index, time: Date.parse(event.recorded_at ?? '') }))
    .sort((a, b) => {
      const aValid = Number.isFinite(a.time);
      const bValid = Number.isFinite(b.time);
      if (aValid !== bValid) return aValid ? -1 : 1;
      return aValid && a.time !== b.time ? a.time - b.time : a.index - b.index;
    });
  for (const { event } of orderedEvents) {
    if (event.event_type !== 'integrity_condition') continue;
    const payload = object(event.payload);
    if (!payload) continue;
    const taskId = event.task_id;
    if (!taskId) continue;
    if (payload.scope === 'scheduler_retry_escalation'
      && payload.condition === 'awaiting_orchestrator_decision') {
      pending.set(taskId, payload);
      resolved.delete(taskId);
    } else if (payload.scope === 'scheduler_retry_escalation_resolution') {
      if (pending.has(taskId)) {
        pending.delete(taskId);
        resolved.set(taskId, payload);
      }
    }
  }
  for (const [taskId, evidence] of pending) {
    const node = byId.get(taskId);
    if (!node) continue;
    const paths = evidence.owned_paths;
    if (Array.isArray(paths) && paths.every((path) => typeof path === 'string')) {
      Object.assign(node, { owned_paths: [...paths] });
    }
    node.status = 'awaiting_orchestrator_decision';
    node.blocker = {
      code: 'LAUNCH_FAILED',
      detail: `awaiting orchestrator decision after retry exhaustion (task_id=${taskId})`,
    };
  }
  for (const [taskId, decision] of resolved) {
    const node = byId.get(taskId);
    if (!node) continue;
    const action = decision.action;
    if (action === 'abandon') {
      node.status = 'failed';
      node.blocker = { code: 'LAUNCH_FAILED', detail: `abandoned by orchestrator decision ${String(decision.decision_id ?? '')}` };
    } else if (action === 'retry' || action === 'replan') {
      if (action === 'replan' && Array.isArray(decision.owned_paths)
        && decision.owned_paths.every((path) => typeof path === 'string')) {
        Object.assign(node, { owned_paths: [...decision.owned_paths] });
      }
      node.status = 'ready';
      delete node.blocker;
    }
  }
}
