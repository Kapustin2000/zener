// application/recovery/occupancy.ts — maintenance: recorded occupancy-claim
// release (US014-T46, D-MVP-008), extracted from composition/local-harness.ts
// (design B1, stage 4 of the local-harness split; initiative:). Verbatim body;
// the LocalHarness facade re-exports it — no behavior, event-schema,
// wire-payload, or CLI change.

import type { EvidenceReaderPort } from '#src/gateway/contract.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import {
  boundedOneLine, occupancyEvidenceOf, occupiedLaunchSlots, readLivePaneIds,
} from '#src/gateway/admission/admission.ts';
import { readStoreEventsForAdmission } from '#src/orchestration/schedule/admission/store-read.ts';
import type { ReleaseOutcome } from '../../composition/types.ts';
import { RunLedger } from '../../composition/run-ledger.ts';

export async function releaseOccupancyClaim(
  deps: {
    listPanes?: () => Promise<unknown[]>;
    runtimeGateway?: Pick<RuntimeGateway, 'listAgents'>;
    evidenceReaderPort?: EvidenceReaderPort;
  },
  runId: string,
): Promise<ReleaseOutcome> {
  // The runtime read comes FIRST and is FAIL-CLOSED: on an unreadable runtime
  // a release must not proceed, or a live agent's claim could be retired.
  // TASK 1.1: no implicit `HerdrRuntimeGateway` default here any more —
  // callers that need one go through `releaseOccupancyClaimProduction`
  // (composition/production.ts), which fills `runtimeGateway` before this
  // is called. Neither supplied is a caller error, not a runtime default.
  let livePaneIds: ReadonlySet<string>;
  try {
    const runtime = deps.runtimeGateway ?? (deps.listPanes === undefined
      ? undefined
      : {
          listAgents: async () => (await deps.listPanes!()).map((pane) => {
            if (pane === null || typeof pane !== 'object' || Array.isArray(pane)) {
              throw new Error('runtime pane list: each pane must be an object');
            }
            const record = pane as Record<string, unknown>;
            const id = record['pane_id'] ?? record['id'];
            return { agentId: typeof id === 'string' ? id : '', status: 'unknown' as const };
          }),
        });
    if (runtime === undefined) {
      throw new Error(
        'releaseOccupancyClaim: runtimeGateway or listPanes is required (no implicit default) — ' +
        'use releaseOccupancyClaimProduction from composition/production.ts',
      );
    }
    livePaneIds = await readLivePaneIds(runtime);
  } catch (e) {
    return {
      kind: 'refused', code: 'PANE_UNAVAILABLE',
      message: `runtime pane list unreadable (fail-closed): ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const census = occupiedLaunchSlots(await readStoreEventsForAdmission(deps.evidenceReaderPort), { livePaneIds });
  const claim = [...census.slots, ...census.stale].find((sl) => sl.run_id === runId);
  if (claim === undefined) {
    return {
      kind: 'refused', code: 'ERR_CLAIM_NOT_OPEN',
      message: `run '${runId}' does not resolve to exactly one open occupancy claim (it may already be terminal, released, or unknown)`,
    };
  }
  if (claim.pane_id !== null && livePaneIds.has(claim.pane_id)) {
    return {
      kind: 'refused', code: 'ERR_CLAIM_PANE_LIVE',
      message: `claim '${runId}' holds LIVE pane ${claim.pane_id}; a live pane means a live agent — close the pane through the runtime instead`,
    };
  }
  const classification = claim.pane_id === null ? 'UNBACKED' : 'STALE';
  const detail = boundedOneLine(
    `occupancy claim ${runId} released (${classification}); pane ${claim.pane_id ?? 'none recorded'} is absent from the runtime census`,
    512);
  const ledger = new RunLedger();
  const recorder = await ledger.open(`release-${runId.toLowerCase()}`, () => new Date().toISOString(), {
    agent_id: 'harness-control-plane',
    host_id: 'localhost',
    run_id: claim.run_id ?? runId,
    correlation: {
      run_id: claim.run_id ?? runId,
      ...(claim.task_id === null ? {} : { task_id: claim.task_id }),
    },
  });
  try {
    await recorder.record({
      event_type: 'integrity_condition',
      ...(claim.task_id === null ? {} : { task_id: claim.task_id }),
      correlation: {
        run_id: claim.run_id ?? runId,
        ...(claim.task_id === null ? {} : { task_id: claim.task_id }),
      },
      payload: {
        condition: 'occupancy_claim_released',
        classification,
        run_id: claim.run_id ?? runId,
        ...(claim.task_id === null ? {} : { task_id: claim.task_id }),
        ...(claim.pane_id === null ? {} : { pane_id: claim.pane_id }),
        ...(claim.tab_id === null ? {} : { tab_id: claim.tab_id }),
        detail,
      },
    });
    await recorder.record({
      event_type: 'decision_recorded',
      ...(claim.task_id === null ? {} : { task_id: claim.task_id }),
      correlation: {
        run_id: claim.run_id ?? runId,
        ...(claim.task_id === null ? {} : { task_id: claim.task_id }),
      },
      payload: {
        decision_id: `dec-${runId}-occupancy-release`,
        decision_type: 'policy',
        summary: `occupancy claim released: ${runId} (${classification})`,
        chosen: 'RELEASE the occupancy claim',
        options_considered: ['release', 'keep the claim'],
        rationale: detail,
        expected_action: 'none; the claim no longer occupies a launch slot in any later census',
      },
    });
  } finally {
    await ledger.close();
  }
  // The after-census is the operator's proof the slot actually freed.
  const after = occupiedLaunchSlots(await readStoreEventsForAdmission(deps.evidenceReaderPort), { livePaneIds });
  return {
    kind: 'completed', released: runId, classification,
    occupancy: occupancyEvidenceOf(after, livePaneIds.size),
  };
}
