// `harness planning decide`: record an EXPLICIT decision (US-014-E) into the admitted run.
//
// This is the only supported way for the in-loop orchestrator to put a decision
// into Store bytes. The payload is bounded and re-validated by the schema, and
// the Store redactor screens it before persistence. A decision record is a
// DECLARATION by the agent — it is not, and must not be reported as, visibility
// into model-internal reasoning.
// E9-T5: the Recorder lives behind the maintenance seam
// (`src/gateway/maintenance/maintenance.ts`); this command validates, renders, and maps
// the outcome to an exit code.
// DECISION_TYPES import ruling (orchestrator, E9-T5): src/store/guard/schema.ts
// is permitted ONLY for what it is — a constant list of event kinds/IDs
// (protocol-level), not for where it lives. Under the Epic 10 layout the pure
// kinds move to packages/protocol; anything in schema.ts that validates,
// writes, or hashes is implementation and must NOT be imported from the CLI.
import { DECISION_TYPES } from '../../../../src/store/guard/schema.ts';
import type { DecisionType } from '../../../../src/store/guard/types.ts';
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { recordDecision } from '../../../../src/gateway/maintenance/maintenance.ts';

export const VALUE_FLAGS = ['run-id', 'task-id', 'decision-id', 'type', 'summary', 'chosen',
  'options', 'rationale', 'expected-action', 'supersedes'] as const;
export const BOOL_FLAGS = ['json'] as const;

export const decide: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) { ctx.stderr(`harness decide: ${parsed.error}`); return { exitCode: 2 }; }
  const get = (name: string): string | undefined => {
    const v = parsed.parsed.flags.get(name);
    return typeof v === 'string' ? v : undefined;
  };

  const runId = get('run-id');
  const decisionId = get('decision-id');
  const type = get('type');
  const summary = get('summary');
  const chosen = get('chosen');
  const missing = [
    runId === undefined ? '--run-id' : null,
    decisionId === undefined ? '--decision-id' : null,
    type === undefined ? '--type' : null,
    summary === undefined ? '--summary' : null,
    chosen === undefined ? '--chosen' : null,
  ].filter((x): x is string => x !== null);
  if (missing.length > 0) {
    ctx.stderr(`harness decide: missing required flag(s): ${missing.join(', ')}`);
    return { exitCode: 2 };
  }
  if (!(DECISION_TYPES as readonly string[]).includes(type as string)) {
    ctx.stderr(`harness decide: --type must be one of ${DECISION_TYPES.join(' | ')}`);
    return { exitCode: 2 };
  }

  const optionsRaw = get('options');
  const options = optionsRaw === undefined
    ? undefined
    : optionsRaw.split(',').map((o) => o.trim()).filter((o) => o.length > 0);

  const taskId = get('task-id');
  const outcome = await recordDecision(
    { ...(ctx.now !== undefined ? { now: ctx.now } : {}) },
    {
      runId: runId as string,
      decisionId: decisionId as string,
      type: type as DecisionType,
      summary: summary as string,
      chosen: chosen as string,
      ...(options !== undefined ? { options } : {}),
      ...(get('rationale') !== undefined ? { rationale: get('rationale') as string } : {}),
      ...(get('expected-action') !== undefined ? { expectedAction: get('expected-action') as string } : {}),
      ...(get('supersedes') !== undefined ? { supersedes: get('supersedes') as string } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
    },
  );
  if (outcome.kind === 'rejected') {
    // A rejected decision writes no bytes; report the named reason, never a partial success.
    ctx.stderr(`harness decide: rejected: ${outcome.message}`);
    return { exitCode: 2 };
  }
  ctx.stdout(parsed.parsed.flags.has('json')
    ? JSON.stringify({ event_id: outcome.eventId, decision_id: decisionId, run_id: runId, recorded_at: outcome.recordedAt })
    : `decision recorded: ${outcome.eventId} (${decisionId})`);
  return { exitCode: 0 };
};
