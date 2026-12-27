import type { Recorder } from '#src/orchestration/core/recorder.ts';
import type { CorrelationInput } from '#src/orchestration/core/types.ts';

export interface PiSessionBinding { task_id: string; run_id: string; pi_session_id: string; }
const reportedRecorders = new WeakMap<object, Set<string>>();
const missingRecorders = new WeakMap<object, Set<string>>();
const correlationFor = (binding: Pick<PiSessionBinding, 'task_id' | 'run_id'>): CorrelationInput => ({ task_id: binding.task_id, run_id: binding.run_id });

export async function recordPiSessionBinding(recorder: Recorder, binding: PiSessionBinding): Promise<void> {
  if (typeof (recorder as unknown as { record?: unknown }).record !== 'function') return;
  await recorder.record({ event_type: 'child_pi_session_binding', task_id: binding.task_id, run_id: binding.run_id,
    correlation: correlationFor(binding), payload: { status: 'reported', task_id: binding.task_id, run_id: binding.run_id,
      pi_session_id: binding.pi_session_id, reason: 'child_reported', source: 'pi_intercom' } });
  const reported = reportedRecorders.get(recorder) ?? new Set<string>();
  reported.add(`${binding.run_id}:${binding.task_id}`);
  reportedRecorders.set(recorder, reported);
}

export async function recordMissingPiSessionBinding(recorder: Recorder, input: { task_id: string; run_id: string; reason?: 'child_closed_without_report' | 'provider_no_session_id' | 'invalid_report' }): Promise<void> {
  if (typeof (recorder as unknown as { record?: unknown }).record !== 'function') return;
  const key = `${input.run_id}:${input.task_id}`;
  if (reportedRecorders.get(recorder)?.has(key) || missingRecorders.get(recorder)?.has(key)) return;
  const reason = input.reason ?? 'child_closed_without_report';
  await recorder.record({ event_type: 'child_pi_session_binding', task_id: input.task_id, run_id: input.run_id,
    correlation: correlationFor(input), payload: { status: 'not_reported', task_id: input.task_id, run_id: input.run_id,
      pi_session_id: null, reason, source: 'pi_intercom' } });
  const missing = missingRecorders.get(recorder) ?? new Set<string>();
  missing.add(key);
  missingRecorders.set(recorder, missing);
}
