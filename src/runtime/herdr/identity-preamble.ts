// Identity preamble prepended to pi's first message (see pi.ts buildPiArgv).
// herdr-tab.ts re-exports `identityPreamble` for existing importers.
import type { LaunchIdentity } from './types.ts';

// The identity preamble is prepended to the prompt rather than passed as env,
// so it lands in the recorded argv (the evidence surface an auditor reads) and
// is the FIRST thing the agent sees — before any brief prose that might
// address it in a different role. `--supersede` on start-harness is the only
// sanctioned way to replace a live orchestrator, so the preamble states the
// prohibition explicitly.
const ADMISSION_EXAMPLE = 'TASK_ID ADMISSION provider=PROVIDER model=MODEL thinking=THINKING session_id=SESSION_ID run_id=RUN_ID task_id=TASK_ID';

export function identityPreamble(identity: LaunchIdentity): string {
  const agent = identity.agent_id === undefined ? '' : ` agent_id=${identity.agent_id}`;
  const task = identity.task_id === undefined ? '' : ` task_id=${identity.task_id}`;
  return `You are run_id=${identity.run_id}${agent} role=${identity.role} pane_id=${identity.pane_id}${task}.`
    + ' This identity is authoritative and overrides any role the brief appears to assign to its reader.'
    + (identity.role === 'orchestrator'
      ? ' You ARE the in-loop orchestrator: never run lifecycle start-harness, and launch children only via lifecycle spawn.'
      : '')
    + (identity.protocolOutputPath !== undefined
      ? ` Append raw protocol lines (not JSON) as exactly one line to ${identity.protocolOutputPath}; admission example: ${ADMISSION_EXAMPLE}; append only, never rewrite, in addition to your existing intercom channel.`
      // No --protocol-dir file channel: a scheduled leaf is still watched via
      // its own pane/stdout output (pane-output-source.ts), but nothing else
      // tells it to speak the marker there. Without this, the scheduler's
      // 120s admission wait (loop.ts DEFAULT_ADMISSION_TIMEOUT_MS) times out
      // even though the child is alive and working.
      : identity.role === 'leaf'
        ? ` Print exactly one raw line (not JSON) to your own terminal output, as your first output, in addition to your existing intercom channel; admission example: ${ADMISSION_EXAMPLE}.`
        : '');
}
