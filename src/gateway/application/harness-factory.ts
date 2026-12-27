// src/gateway/application/harness-factory.ts — the production construction
// for the LocalHarness application seam (design B1, stage 5: moved from
// gateway/composition/production.ts). Only THIS module imports a concrete
// RuntimeGateway implementation (HerdrRuntimeGateway). The facade at
// gateway/composition/local-harness.ts sees only the `RuntimeGateway` port
// type and requires callers to supply it explicitly — no hidden
// `?? new HerdrRuntimeGateway()` default lives there any more. Callers that
// used to rely on that implicit default (the real CLI, and fixtures using
// the legacy `RuntimeAdapter` executor/listPanes/readPane shape) go through
// `createProductionLocalHarness` / `releaseOccupancyClaimProduction` (kept
// re-exported from composition/production.ts), which build the SAME
// HerdrRuntimeGateway, byte-identically, before construction.

import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import { createLocalHarness, releaseOccupancyClaim } from '#src/gateway/composition/local-harness.ts';
import type { LocalHarnessDeps, RuntimeAdapter, ReleaseOutcome } from '#src/gateway/composition/types.ts';
import type { EvidenceReaderPort, HarnessService } from '../contract.ts';

/**
 * Builds the default production `RuntimeGateway` from the legacy
 * `RuntimeAdapter` shape. Byte-identical to the inline construction
 * `local-harness.ts` used to do at each call site: only `executor` ever
 * carried through from `RuntimeAdapter` (`listPanes`/`readPane` are handled
 * by LocalHarness's own resolution, unaffected by this factory).
 */
export function buildRuntimeGateway(
  runtime?: RuntimeAdapter,
  options?: { readonly protectedTabIds?: readonly string[] },
): RuntimeGateway {
  return new HerdrRuntimeGateway({
    executor: runtime?.executor,
    ...(options?.protectedTabIds === undefined ? {} : { protectedTabIds: options.protectedTabIds }),
  });
}

/**
 * Production composition root for `createLocalHarness`. Fills
 * `defaultRuntimeGateway` — the LAUNCH-only fallback — from `deps.runtime`
 * when the caller did not inject an explicit `runtimeGateway`. Deliberately
 * does NOT set `runtimeGateway` itself: that field also opts a caller into
 * real pane READS (see the facade's `resolvedReadPane`), which must stay
 * off for a caller that only supplied a legacy `runtime.executor` without
 * `runtime.readPane` — byte-identical to the pre-TASK-1.1 default
 * construction, which was launch-only in exactly the same way.
 */
export function createProductionLocalHarness(deps: LocalHarnessDeps): HarnessService {
  return createLocalHarness({
    ...deps,
    ...(deps.runtimeGateway === undefined
      ? { defaultRuntimeGateway: deps.defaultRuntimeGateway ?? buildRuntimeGateway(deps.runtime) }
      : {}),
  });
}

/** Production composition root for `releaseOccupancyClaim`: fills `runtimeGateway` only when neither it nor the legacy `listPanes` adapter was supplied. */
export async function releaseOccupancyClaimProduction(
  deps: {
    readonly listPanes?: () => Promise<unknown[]>;
    readonly runtimeGateway?: Pick<RuntimeGateway, 'listAgents'>;
    readonly evidenceReaderPort?: EvidenceReaderPort;
  },
  runId: string,
): Promise<ReleaseOutcome> {
  const resolved = deps.runtimeGateway !== undefined || deps.listPanes !== undefined
    ? deps
    : { ...deps, runtimeGateway: buildRuntimeGateway() };
  return releaseOccupancyClaim(resolved, runId);
}
