// `harness lifecycle orchestrator-end`: forward-only self-termination evidence.
import fs from 'node:fs';
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { runCredentialPath } from '../../../../src/communication/identity/credential.ts';
import { Recorder } from '../../../../src/orchestration/core/recorder.ts';
import { readRawEvents, recordOrchestratorEnd } from '../../../../src/gateway/maintenance/maintenance.ts';

export const VALUE_FLAGS = ['run-id', 'evidence'] as const;
export const BOOL_FLAGS = ['json'] as const;
const MAX_EVIDENCE_BYTES = 1024;

async function revokeRunCredential(runId: string): Promise<void> {
  const events = await readRawEvents();
  const issued = events.find((event) => event.event_type === 'run_credential_issued' &&
    (event.run_id === runId || (event.correlation as Record<string, unknown> | undefined)?.run_id === runId));
  const credentialId = issued?.payload['credential_id'];
  if (typeof credentialId === 'string' && credentialId.length > 0) {
    const recorder = await Recorder.open(runId, {
      agent_id: 'harness-control-plane', host_id: 'localhost', run_id: runId,
      correlation: { run_id: runId }, now: () => new Date().toISOString(),
    });
    try {
      await recorder.shard.append({ event_type: 'credential_revoked', agent_id: 'harness-control-plane', host_id: 'localhost', run_id: runId,
        correlation: { run_id: runId }, delivery: { capability: 'queued', exactly_once: false, source_event_id: null },
        payload: { principal: `run:${runId}`, credential_id: credentialId, revoked_by: 'orchestrator-end', reason: 'orchestrator_end' } });
    } finally { await recorder.close(); }
  }
  fs.rmSync(runCredentialPath(runId), { force: true });
}

function valid(value: string | undefined, field: string): string | null {
  if (value === undefined || value.length === 0 || /[\r\n]/.test(value)) return `${field}: required bounded one-line string`;
  if (Buffer.byteLength(value, 'utf8') > MAX_EVIDENCE_BYTES) return `${field}: exceeds max ${MAX_EVIDENCE_BYTES} bytes`;
  return null;
}

export const orchestratorEnd: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) { ctx.stderr(`harness orchestrator-end: ${parsed.error}`); return { exitCode: 2 }; }
  const get = (name: string): string | undefined => {
    const value = parsed.parsed.flags.get(name);
    return typeof value === 'string' ? value : undefined;
  };
  const runId = get('run-id');
  const evidence = get('evidence');
  const missing = [runId === undefined ? '--run-id' : null, evidence === undefined ? '--evidence' : null]
    .filter((value): value is string => value !== null);
  if (missing.length > 0) {
    ctx.stderr(`harness orchestrator-end: missing required flag(s): ${missing.join(', ')}`);
    return { exitCode: 2 };
  }
  const errors = [valid(runId, '--run-id'), valid(evidence, '--evidence')]
    .filter((value): value is string => value !== null);
  if (errors.length > 0) {
    ctx.stderr(`harness orchestrator-end: rejected: ${errors.join('; ')}`);
    return { exitCode: 2 };
  }
  const outcome = await recordOrchestratorEnd({ ...(ctx.now !== undefined ? { now: ctx.now } : {}) }, {
    runId: runId as string, evidence: evidence as string,
  });
  if (outcome.kind === 'recorded') {
    await revokeRunCredential(outcome.runId);
    ctx.stdout(parsed.parsed.flags.has('json')
      ? JSON.stringify({ event_id: outcome.eventId, run_id: outcome.runId, recorded_at: outcome.recordedAt })
      : `orchestrator ended: ${outcome.runId}`);
    return { exitCode: 0 };
  }
  ctx.stderr(`harness orchestrator-end: ${outcome.message}`);
  return { exitCode: outcome.kind === 'rejected' ? 2 : 3 };
};
