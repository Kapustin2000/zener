// Single source for the provider-lane cap (zener-t09). The default is 7; the authenticated OWNER may raise or
// lower it per live orchestrator run with `lifecycle amend-lane-cap --provider-lane-cap` (1..18), folded by
// `orchestratorClaims` into `OrchestratorClaim.providerLaneCap`. Both the scheduler gate and the admission
// repository import from here; nothing else may declare the number.
/** Default provider-lane cap: concurrent slots on the capped provider lane. */
export const DEFAULT_PROVIDER_LANE_CAP = 7;
/** Alias kept for the historical name used by the scheduler/admission exports and tests. */
export const MAX_PROVIDER_LANE_CONCURRENCY = DEFAULT_PROVIDER_LANE_CAP;
export const MIN_PROVIDER_LANE_CAP = 1;
/** Owner-amendable ceiling; equals the host-wide GLOBAL_CEILING. */
export const MAX_PROVIDER_LANE_CAP = 18;
/** The only provider lane currently subject to the provider-lane cap. */
export const CAPPED_PROVIDER_LANE = 'zai-coding-cn';
