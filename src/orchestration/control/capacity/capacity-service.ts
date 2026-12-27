// Production caller for the event-driven capacity loop.
// This module owns composition only; admission/launch remains injected by the caller.
import { createRuntimeBridge } from './runtime-bridge.ts';
import type { CapacityServiceOptions, CapacityService } from './types.ts';
// types-split C1 shims: the service contract types MOVED to
// ./types.ts (shim inventory there); this re-export keeps importers outside
// src/orchestration/control/capacity/ unchanged.
export type { CapacityServiceOptions, CapacityService } from './types.ts';

function validCap(name: string, value: number, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer in 1..${max}`);
  }
  return value;
}

/** Compose queue + runtime bridge + capacity loop for a production caller. */
export function createCapacityService(options: CapacityServiceOptions): CapacityService {
  const totalCap = validCap('totalCap', options.totalCap ?? 10, 10);
  const glmCap = validCap('glmCap', options.glmCap ?? 7, 7);
  if (glmCap > totalCap) throw new Error('glmCap cannot exceed totalCap');
  let dispatch = options.dispatch;
  const loop = createRuntimeBridge({
    ...options,
    queue: options.queue,
    dispatch: (task) => dispatch(task),
    capacity: { ...(options.capacity ?? {}), totalCap, glmCap },
  });
  return {
    start: () => loop.process(),
    wake: () => loop.process(),
    process: () => loop.process(),
    setDispatch: (next) => { dispatch = next; },
    get lastResult() { return loop.lastResult; },
  };
}
