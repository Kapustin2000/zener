import type { StoredEvent } from '#src/store/guard/types.ts';
import type { OrchestratorClaim } from './types.ts';
import { DEFAULT_PROVIDER_LANE_CAP, MIN_PROVIDER_LANE_CAP, MAX_PROVIDER_LANE_CAP } from './lane-cap.ts';

export type { OrchestratorClaim } from './types.ts';

const payload = (event: StoredEvent): Record<string, unknown> =>
  typeof event.payload === 'object' && event.payload !== null && !Array.isArray(event.payload)
    ? event.payload as Record<string, unknown> : {};

export function orchestratorClaims(events: readonly StoredEvent[]): OrchestratorClaim[] {
  const claims = new Map<string, OrchestratorClaim>();
  for (const e of events) {
    if (typeof e.run_id !== 'string') continue;
    if (e.event_type === 'orchestrator_scope_claimed') {
      const p = payload(e);
      const scope = Array.isArray(p['product_scope']) && p['product_scope'].every((x) => typeof x === 'string') ? p['product_scope'] as string[] : ['*'];
      const n = p['lane_cap'];
      claims.set(e.run_id, { runId: e.run_id, scope, laneCap: Number.isInteger(n) && Number(n) > 0 ? Number(n) : null, providerLaneCap: DEFAULT_PROVIDER_LANE_CAP });
    } else if (e.event_type === 'run_lane_cap_amended') {
      const p = payload(e);
      const claim = claims.get(e.run_id);
      const cap = p['lane_cap'];
      const sender = typeof p['sender'] === 'object' && p['sender'] !== null ? p['sender'] as Record<string, unknown> : {};
      // Two writers only. (1) Peer agreement: self-only and lower-only, invalid historical bytes cannot raise a cap.
      // (2) Owner amendment (`lifecycle amend-lane-cap`): the authenticated owner may RAISE or lower any live claim.
      const byOwner = e.agent_id === 'owner' && sender['principal'] === 'owner' && sender['provenance'] === 'authenticated';
      if (claim !== undefined && p['run_id'] === e.run_id && Number.isInteger(cap) && Number(cap) > 0 &&
          claim.laneCap !== null && (byOwner || Number(cap) < claim.laneCap)) claim.laneCap = Number(cap);
      // zener-t09: the provider-lane cap is OWNER-ONLY (a peer agreement can never change it, raise or lower).
      const pcap = p['provider_lane_cap'];
      if (claim !== undefined && byOwner && p['run_id'] === e.run_id && Number.isInteger(pcap) &&
          Number(pcap) >= MIN_PROVIDER_LANE_CAP && Number(pcap) <= MAX_PROVIDER_LANE_CAP) claim.providerLaneCap = Number(pcap);
    } else if (e.event_type === 'run_start' && Array.isArray(payload(e)['product_scope']) && !claims.has(e.run_id)) {
      const scope = payload(e)['product_scope'] as unknown[];
      if (scope.every((x) => typeof x === 'string')) claims.set(e.run_id, { runId: e.run_id, scope: scope as string[], laneCap: null, providerLaneCap: DEFAULT_PROVIDER_LANE_CAP });
    }
  }
  return [...claims.values()];
}

export function liveOrchestratorClaims(events: readonly StoredEvent[]): OrchestratorClaim[] {
  const ended = new Set(events.filter((e) => e.event_type === 'run_end' && typeof e.run_id === 'string').map((e) => e.run_id!));
  return orchestratorClaims(events).filter((claim) => !ended.has(claim.runId));
}

export function validateParentScope(events: readonly StoredEvent[], parentRunId: string | undefined, product: string): string | null {
  const allClaims = orchestratorClaims(events);
  const claims = liveOrchestratorClaims(events);
  const parentKnown = parentRunId === undefined ? undefined : allClaims.find((claim) => claim.runId === parentRunId);
  if (parentKnown !== undefined && !claims.some((claim) => claim.runId === parentRunId)) return 'ERR_PARENT_RUN_NOT_LIVE_ORCHESTRATOR';
  if (claims.length === 0 || (claims.length === 1 && claims[0]!.scope.includes('*'))) return null; // unscoped legacy wildcard behaviour
  if (!parentRunId) return 'ERR_PARENT_RUN_REQUIRED';
  const parent = claims.find((c) => c.runId === parentRunId);
  if (!parent) return 'ERR_PARENT_RUN_NOT_LIVE_ORCHESTRATOR';
  if (!parent.scope.includes('*') && !parent.scope.includes(product)) return 'ERR_TASK_OUT_OF_SCOPE';
  return null;
}

export function parentSessionForLeafRun(events: readonly StoredEvent[], leafRunId: string): string | null {
  for (const e of events) {
    const p = payload(e);
    const record = typeof p['record'] === 'object' && p['record'] !== null ? p['record'] as Record<string, unknown> : {};
    if (record['run_id'] === leafRunId && typeof record['parent_session_id'] === 'string') return record['parent_session_id'];
  }
  return null;
}

/**
 * `ownerAuthorised`: the caller proved the authenticated OWNER principal (`--as owner`). The owner may act on an
 * ORPHAN leaf, i.e. one whose owning orchestrator holds no live claim (ended, or never resolvable). A leaf whose owner
 * IS live still requires that exact orchestrator as actor: the owner credential never overrides a live owner.
 */
export function validateLeafRunOwner(events: readonly StoredEvent[], leafRunId: string, actorRunId: string | undefined, opts: { ownerAuthorised?: boolean } = {}): string | null {
  const allClaims = orchestratorClaims(events).filter((claim) => !claim.scope.includes('*'));
  const liveClaims = liveOrchestratorClaims(events).filter((claim) => !claim.scope.includes('*'));
  if (liveClaims.length === 0 && allClaims.length === 0) return null; // preserve legacy universal-orchestrator behaviour
  const link = events.find((e) => e.event_type === 'lineage_link' && (e.payload as Record<string, unknown>)['child_run_id'] === leafRunId);
  let owner = link === undefined ? undefined : (link.payload as Record<string, unknown>)['parent_run_id'];
  if (owner === undefined) {
    const parentSession = parentSessionForLeafRun(events, leafRunId);
    owner = allClaims.find((claim) => events.some((e) => e.event_type === 'orchestrator_scope_claimed' && e.run_id === claim.runId && e.session_id === parentSession))?.runId;
  }
  if (opts.ownerAuthorised === true && !(typeof owner === 'string' && liveClaims.some((claim) => claim.runId === owner))) return null;
  if (typeof owner !== 'string' || owner !== actorRunId) return 'ERR_NOT_OWNER';
  return liveClaims.some((claim) => claim.runId === owner) ? null : 'ERR_NOT_OWNER';
}
