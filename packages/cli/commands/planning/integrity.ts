// `harness planning integrity`: record ONE named integrity_condition into a run's shard.
//
// Gap D-GAP-054: the orchestrator had real integrity findings (a phantom
// admission, out-of-band panes, a silent no-op leaf, a caller-authored
// completion hole) but no command to record them, so each was mis-recorded as
// a `decision_recorded`. A decision says "I chose something"; an integrity
// condition says "the system is in a named bad state". This command records
// the latter — and ONLY the latter. It is not a generic Store-write tool:
// `harness planning decide` exists for decisions, and no other event kind is writable
// through this surface.
//
// Session identity follows start-harness/decide: the control plane owns the
// session named by the run id, so this event lands in that run's shard under
// agent_id `harness-control-plane`. No new event kind, no schema field.
// E9-T5: the Recorder lives behind the maintenance seam
// (`src/gateway/maintenance/maintenance.ts`); this command validates, renders, and maps
// the outcome to an exit code.
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { recordIntegrityCondition } from '../../../../src/gateway/maintenance/maintenance.ts';

// Bounded payload limits, in the validation style of src/store/guard/schema.ts
// (decision_recorded branch): payloads are evidence, not prose dumps; oversized
// input is REJECTED with a named error, never truncated silently.
export const MAX_INTEGRITY_NAME_BYTES = 512;    // condition, classification — parity with MAX_DECISION_STRING_BYTES
export const MAX_INTEGRITY_DETAIL_BYTES = 1024; // detail — parity with MAX_DECISION_SUMMARY_BYTES

export const VALUE_FLAGS = ['run-id', 'task-id', 'condition', 'detail', 'classification'] as const;
export const BOOL_FLAGS = ['json'] as const;

// Schema-style bounded one-line prose check: non-empty, no newline, byte bound.
// Returns a named error string, or null when the value is valid.
function boundedProseError(value: unknown, field: string, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || /[\r\n]/.test(value)) {
    return `payload.${field}: required bounded one-line string`;
  }
  if (Buffer.byteLength(value, 'utf8') > max) {
    return `payload.${field}: exceeds max ${max} bytes`;
  }
  return null;
}

// Identity-style check for run/task ids (correlation/ids.ts semantics): ids are
// opaque tokens — non-empty, no whitespace or control characters, bounded.
function boundedIdError(value: unknown, field: string): string | null {
  if (typeof value !== 'string' || value.length === 0) {
    return `${field}: required non-empty string`;
  }
  if (/\s|[\x00-\x1f\x7f]/.test(value)) {
    return `${field}: must contain no whitespace or control characters`;
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_INTEGRITY_NAME_BYTES) {
    return `${field}: exceeds max ${MAX_INTEGRITY_NAME_BYTES} bytes`;
  }
  return null;
}

export const integrity: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) { ctx.stderr(`harness integrity: ${parsed.error}`); return { exitCode: 2 }; }
  const get = (name: string): string | undefined => {
    const v = parsed.parsed.flags.get(name);
    return typeof v === 'string' ? v : undefined;
  };

  const runId = get('run-id');
  const condition = get('condition');
  const detail = get('detail');
  const taskId = get('task-id');
  const classification = get('classification');
  const missing = [
    runId === undefined ? '--run-id' : null,
    condition === undefined ? '--condition' : null,
    detail === undefined ? '--detail' : null,
  ].filter((x): x is string => x !== null);
  if (missing.length > 0) {
    ctx.stderr(`harness integrity: missing required flag(s): ${missing.join(', ')} — a condition with no name is not a finding`);
    return { exitCode: 2 };
  }

  // Validate EVERY field BEFORE any Store resource is created: a rejected
  // input writes nothing — not an event, not an empty shard, not a lock.
  // Optional fields are validated ONLY when supplied — absence is not an error.
  const field = (e: string | null): string | null => e === null ? null : `harness integrity: rejected: ${e}`;
  const errors = [
    field(boundedIdError(runId, '--run-id')),
    field(boundedProseError(condition, 'condition', MAX_INTEGRITY_NAME_BYTES)),
    field(boundedProseError(detail, 'detail', MAX_INTEGRITY_DETAIL_BYTES)),
    ...(taskId === undefined ? [] : [field(boundedIdError(taskId, '--task-id'))]),
    ...(classification === undefined ? [] : [field(boundedProseError(classification, 'classification', MAX_INTEGRITY_NAME_BYTES))]),
  ].filter((x): x is string => x !== null);
  if (errors.length > 0) {
    ctx.stderr(errors.join('\n'));
    return { exitCode: 2 };
  }

  const outcome = await recordIntegrityCondition(
    { ...(ctx.now !== undefined ? { now: ctx.now } : {}) },
    {
      runId: runId as string,
      condition: condition as string,
      detail: detail as string,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(classification !== undefined ? { classification } : {}),
    },
  );
  if (outcome.kind === 'rejected') {
    // A rejected condition writes no bytes; report the named reason, never a partial success.
    ctx.stderr(`harness integrity: rejected: ${outcome.message}`);
    return { exitCode: 2 };
  }
  ctx.stdout(parsed.parsed.flags.has('json')
    ? JSON.stringify({ event_id: outcome.eventId, condition, run_id: runId, recorded_at: outcome.recordedAt })
    : `integrity condition recorded: ${outcome.eventId} (${condition})`);
  return { exitCode: 0 };
};
