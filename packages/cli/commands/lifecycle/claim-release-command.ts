// Shared flag parsing and rendering for the two claim-release verbs
// (`void-leaf-admission`, `reclaim-record`). Not a verb itself. The guards,
// Store reads and writes live behind src/gateway/maintenance/claim-release.ts;
// this file parses flags, renders, and maps outcomes to exit codes.
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import type { MaintenanceDeps } from '../../../../src/gateway/maintenance/types.ts';
import type { ClaimReleaseInput, ClaimReleaseOutcome } from '../../../../src/gateway/maintenance/types.ts';
import { resolveSender } from '../../../../src/communication/identity/sender.ts';
import { readStoreEvents } from '../../../../src/gateway/reads/queries.ts';
import { validateLeafRunOwner } from '../../../../src/orchestration/control/admission/scoped-ownership.ts';

export const VALUE_FLAGS = ['run-id', 'pane-id', 'decision-id', 'quiet-hours', 'parent-run', 'as', 'identity-file'] as const;
export const BOOL_FLAGS = ['json'] as const;

/** Default quiet window: no evidence on the run or pane for a full day. */
export const DEFAULT_QUIET_HOURS = 24;

type ReleaseOperation = (deps: MaintenanceDeps, input: ClaimReleaseInput) => Promise<ClaimReleaseOutcome>;

export function claimReleaseCommand(verb: string, operation: ReleaseOperation): Command {
  return async (ctx) => {
    const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
    if ('error' in parsed) { ctx.stderr(`harness ${verb}: ${parsed.error}`); return { exitCode: 2 }; }
    const get = (name: string): string | undefined => {
      const value = parsed.parsed.flags.get(name);
      return typeof value === 'string' ? value : undefined;
    };
    const runId = get('run-id');
    const paneId = get('pane-id');
    const decisionId = get('decision-id');
    const missing = [
      runId === undefined ? '--run-id' : null,
      paneId === undefined ? '--pane-id' : null,
      decisionId === undefined ? '--decision-id' : null,
    ].filter((value): value is string => value !== null);
    if (missing.length > 0) {
      ctx.stderr(`harness ${verb}: missing required flag(s): ${missing.join(', ')}`);
      return { exitCode: 2 };
    }
    // Orphan path: the authenticated OWNER (`--as owner`, as for amend-lane-cap) may act on a leaf whose owning
    // orchestrator is not live. A live owner still requires --parent-run to be that orchestrator.
    let actor: string | undefined;
    if (get('as') !== undefined || get('identity-file') !== undefined) {
      try {
        const identityFile = get('identity-file');
        const sender = await resolveSender({}, { ...(identityFile === undefined ? { as: get('as') as string } : { identityFile }) });
        if (sender.principal !== 'owner' || sender.provenance !== 'authenticated') {
          ctx.stderr(`harness ${verb}: REFUSED: owner_required: orphan release needs the owner credential (authenticated as ${sender.principal})`);
          return { exitCode: 3 };
        }
        actor = sender.principal;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        ctx.stderr(`harness ${verb}: REFUSED: ${msg}`); return { exitCode: 3 };
      }
    }
    const ownerError = validateLeafRunOwner(await readStoreEvents(undefined, ctx.eventReader?.()), runId as string, get('parent-run'), { ownerAuthorised: actor !== undefined });
    if (ownerError !== null) { ctx.stderr(`harness ${verb}: ${ownerError}`); return { exitCode: 3 }; }
    const quietRaw = get('quiet-hours');
    const quietHours = quietRaw === undefined ? DEFAULT_QUIET_HOURS : Number(quietRaw);
    if (!Number.isFinite(quietHours) || quietHours <= 0) {
      ctx.stderr(`harness ${verb}: --quiet-hours must be a positive number (got '${quietRaw}')`);
      return { exitCode: 2 };
    }

    const outcome = await operation(
      {
        ...(ctx.listPanes !== undefined ? { listPanes: ctx.listPanes } : {}),
        ...(ctx.now !== undefined ? { now: ctx.now } : {}),
      },
      {
        runId: runId as string, paneId: paneId as string, decisionId: decisionId as string, quietHours,
        ...(actor !== undefined ? { actor } : {}),
        ...(ctx.callerRunId !== undefined ? { callerRunId: ctx.callerRunId } : {}),
      },
    );
    if (outcome.kind === 'refused') {
      ctx.stderr(`harness ${verb}: ${outcome.message}`);
      return { exitCode: outcome.reason === 'no_claim' ? 2 : 3 };
    }
    if (parsed.parsed.flags.has('json')) {
      ctx.stdout(JSON.stringify({ run_id: outcome.runId, pane_id: outcome.paneId, tab_id: outcome.tabId,
        task_id: outcome.taskId, session_id: outcome.sessionId, state: outcome.state }));
    } else {
      ctx.stdout(`${outcome.state} run_id=${outcome.runId} pane=${outcome.paneId} session=${outcome.sessionId}`);
    }
    return { exitCode: 0 };
  };
}
