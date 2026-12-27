// `harness lifecycle amend-lane-cap`: the authenticated OWNER raises or lowers a live orchestrator's lane cap
// without restarting it. Peer agreements (CROSS-RUN-COMMS.md 5.3) stay self-only and lower-only; this is the
// owner-authorised path (`orchestratorClaims` folds an owner-signed `run_lane_cap_amended`).
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import { openSessionWriter } from '../../../../src/store/session-writer.ts';
import { resolveSender } from '../../../../src/communication/identity/sender.ts';
import { selectStoreReader } from '../../../../src/gateway/reads/store-reader.ts';
import { liveOrchestratorClaims } from '../../../../src/orchestration/control/admission/scoped-ownership.ts';
import { MIN_PROVIDER_LANE_CAP, MAX_PROVIDER_LANE_CAP } from '../../../../src/orchestration/control/admission/lane-cap.ts';
import type { StoredEvent } from '../../../../src/store/guard/types.ts';

export const VALUE_FLAGS = ['run-id', 'lane-cap', 'provider-lane-cap', 'identity-file', 'as'] as const;
export const BOOL_FLAGS = ['json'] as const;
/** Mirrors the `run_lane_cap_amended` guard (1..18) and the `--lane-cap` range of `start-harness`. */
const MIN_CAP = 1;
const MAX_CAP = 18;

export const amendLaneCap: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) { ctx.stderr(`harness amend-lane-cap: ${parsed.error}`); return { exitCode: 2 }; }
  const flags = parsed.parsed.flags;
  const get = (name: string): string | undefined => { const v = flags.get(name); return typeof v === 'string' ? v : undefined; };
  const runId = get('run-id'); const rawCap = get('lane-cap'); const rawProviderCap = get('provider-lane-cap');
  if (runId === undefined || runId.length === 0 || (rawCap === undefined && rawProviderCap === undefined)) { ctx.stderr('harness amend-lane-cap: missing required flag(s): --run-id and --lane-cap and/or --provider-lane-cap'); return { exitCode: 2 }; }
  if (rawCap !== undefined && (!/^[0-9]+$/.test(rawCap) || Number(rawCap) < MIN_CAP || Number(rawCap) > MAX_CAP)) { ctx.stderr(`harness amend-lane-cap: --lane-cap must be an integer from ${MIN_CAP} to ${MAX_CAP}`); return { exitCode: 2 }; }
  if (rawProviderCap !== undefined && (!/^[0-9]+$/.test(rawProviderCap) || Number(rawProviderCap) < MIN_PROVIDER_LANE_CAP || Number(rawProviderCap) > MAX_PROVIDER_LANE_CAP)) { ctx.stderr(`harness amend-lane-cap: --provider-lane-cap must be an integer from ${MIN_PROVIDER_LANE_CAP} to ${MAX_PROVIDER_LANE_CAP}`); return { exitCode: 2 }; }
  const laneCap = rawCap === undefined ? undefined : Number(rawCap);
  const providerLaneCap = rawProviderCap === undefined ? undefined : Number(rawProviderCap);
  const refuse = (code: string, detail: string) => { ctx.stderr(`harness amend-lane-cap: REFUSED: ${code}: ${detail}`); return { exitCode: 3 }; };
  try {
    const identityFile = get('identity-file');
    const sender = await resolveSender({}, { ...(identityFile === undefined ? { as: get('as') ?? 'owner' } : {}), ...(identityFile === undefined ? {} : { identityFile }) });
    if (sender.principal !== 'owner') return refuse('owner_required', `lane cap amendment needs the owner credential (authenticated as ${sender.principal})`);
    const reader = await selectStoreReader();
    const events: StoredEvent[] = [];
    for (const sessionId of await reader.listSessions()) events.push(...(await reader.readCommitted(sessionId)).events);
    const claim = liveOrchestratorClaims(events).find((c) => c.runId === runId);
    if (claim === undefined) return refuse('unknown_run', `${runId} is not a live orchestrator claim`);
    if (laneCap !== undefined && claim.laneCap === null) return refuse('no_lane_cap', `${runId} was admitted without a lane cap; nothing to amend`);
    const laneUnchanged = laneCap === undefined || claim.laneCap === laneCap;
    const providerUnchanged = providerLaneCap === undefined || claim.providerLaneCap === providerLaneCap;
    if (laneUnchanged && providerUnchanged) return refuse('unchanged', `${runId} already has ${laneCap !== undefined ? `lane cap ${laneCap}` : ''}${laneCap !== undefined && providerLaneCap !== undefined ? ' and ' : ''}${providerLaneCap !== undefined ? `provider lane cap ${providerLaneCap}` : ''}`);
    const writer = await openSessionWriter(runId);
    try {
      const recordedAt = (ctx.now?.() ?? new Date()).toISOString();
      const row = await writer.append({ event_type: 'run_lane_cap_amended', agent_id: 'owner', run_id: runId, host_id: 'localhost',
        payload: { run_id: runId, ...(laneCap === undefined ? {} : { lane_cap: laneCap }), ...(providerLaneCap === undefined ? {} : { provider_lane_cap: providerLaneCap }), sender: { principal: sender.principal, credential_id: sender.credential_id, provenance: sender.provenance, pane_match: sender.pane_match } } as never,
        delivery: { capability: 'queued', exactly_once: false, source_event_id: null }, recorded_at: recordedAt });
      const result = { run_id: runId, previous_lane_cap: claim.laneCap, lane_cap: laneCap ?? claim.laneCap, previous_provider_lane_cap: claim.providerLaneCap, provider_lane_cap: providerLaneCap ?? claim.providerLaneCap, event_id: (row as { event_id?: string } | undefined)?.event_id ?? null };
      ctx.stdout(flags.has('json') ? JSON.stringify(result) : `lane cap amended: ${runId} lane_cap ${claim.laneCap} -> ${laneCap ?? claim.laneCap}; provider_lane_cap ${claim.providerLaneCap} -> ${providerLaneCap ?? claim.providerLaneCap}`);
      return { exitCode: 0 };
    } finally { await writer.close(); }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith('sender_')) return refuse(msg.split(':')[0]!, msg);
    ctx.stderr(`harness amend-lane-cap: ${msg}`); return { exitCode: 1 };
  }
};
