import { resolveRoute } from './policy.ts';
import { deniedRouteReason, loadProviderDenylist } from './provider-denylist.ts';
import type { ModelSwitchThinking } from '#src/store/guard/types.ts';
export type { ModelSwitchRequest, ModelSwitchResult } from './types.ts';
import type { ModelSwitchRequest, ModelSwitchResult } from './types.ts';

export const ERR_ORCHESTRATOR_MODEL_SWITCH_OWNER_ONLY = 'ERR_ORCHESTRATOR_MODEL_SWITCH_OWNER_ONLY' as const;
export const MODEL_SWITCH_REASON_ROUTE_SELECTION = 'route_selection' as const;

/** Governance gate used by every route producer before a switch is recorded. */
export function modelSwitch(request: ModelSwitchRequest): ModelSwitchResult {
  if (request.scope === 'orchestrator' && request.who_switched !== 'owner') {
    return {
      ok: false,
      code: ERR_ORCHESTRATOR_MODEL_SWITCH_OWNER_ONLY,
      reason: `${ERR_ORCHESTRATOR_MODEL_SWITCH_OWNER_ONLY}: only owner may switch orchestrator model`,
    };
  }
  if (request.scope === 'leaf_task') {
    const route = resolveRoute({ provider: request.provider, model: request.model, thinking: request.thinking });
    if (route.ok === false) return { ok: false, code: route.code, reason: route.error };
    const denied = deniedRouteReason(request.provider, request.model, loadProviderDenylist(), 'explicit');
    if (denied !== null) return { ok: false, code: 'ERR_PROVIDER_DENYLISTED', reason: `ERR_PROVIDER_DENYLISTED: ${request.provider}/${request.model} denied by rule: ${denied}` };
  }
  return {
    ok: true,
    payload: {
      switch_id: request.switch_id ?? `switch-${request.scope}-${request.provider}-${request.model}`,
      provider: request.provider,
      model: request.model,
      thinking: request.thinking as ModelSwitchThinking,
      who_switched: request.who_switched,
      scope: request.scope,
      reason: request.reason,
      evidence_status: 'RECORDED',
    },
  };
}

export function leafModelSwitch(provider: string, model: string, thinking: string): ModelSwitchResult {
  return modelSwitch({ provider, model, thinking, who_switched: 'orchestrator', scope: 'leaf_task', reason: MODEL_SWITCH_REASON_ROUTE_SELECTION });
}
