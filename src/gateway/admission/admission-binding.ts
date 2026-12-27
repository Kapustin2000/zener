// Admission-time Pi session attribution. The CLI requests this application capability;
// inner-layer Recorder ownership stays behind the application seam.
import { Recorder } from '#src/orchestration/core/recorder.ts';

export interface AdmissionBindingInput {
  readonly taskId: string;
  readonly runId: string;
  readonly productId?: string;
  readonly projectId?: string;
  readonly piSessionId?: string;
}

export async function recordAdmissionBinding(input: AdmissionBindingInput): Promise<void> {
  const recorder = await Recorder.open(input.runId, {
    agent_id: 'harness', host_id: 'harness', run_id: input.runId,
    productId: input.productId, projectId: input.projectId,
  });
  const present = input.piSessionId !== undefined
    && !/[\s\r\n]/.test(input.piSessionId)
    && input.piSessionId.length <= 256;
  await recorder.record({
    event_type: 'child_pi_session_binding', task_id: input.taskId, run_id: input.runId,
    payload: present
      ? { status: 'reported', task_id: input.taskId, run_id: input.runId, pi_session_id: input.piSessionId, reason: 'admission_environment', source: 'admission_environment' }
      : { status: 'not_reported', task_id: input.taskId, run_id: input.runId, pi_session_id: null, reason: 'provider_no_session_id', source: 'pi_intercom' },
  });
  await recorder.close();
}
