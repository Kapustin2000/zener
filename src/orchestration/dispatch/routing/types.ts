// Exported types imported by other files (shim inventory):
// policy.ts: ThinkingLevel, RouteRefusalCode, RouteSpec, ResolvedRoute, RouteResult, SwitchReason
// model-switch.ts: ModelSwitchRequest, ModelSwitchResult

export type ThinkingLevel = (typeof import('./policy.ts').VALID_THINKING)[number];

export type RouteRefusalCode =
  | 'ERR_MISSING_PROVIDER'
  | 'ERR_MISSING_MODEL'
  | 'ERR_PROVIDER_ORCHESTRATOR_ONLY'
  | 'ERR_PROVIDER_UNAVAILABLE'
  | 'ERR_UNKNOWN_PROVIDER'
  | 'ERR_UNKNOWN_MODEL_FOR_PROVIDER'
  | 'ERR_THINKING_LEVEL_NOT_ALLOWED'
  | 'ERR_INVALID_THINKING_LEVEL'
  | 'ERR_PROVIDER_DENYLISTED';

export interface RouteSpec {
  provider: string;
  model: string;
  thinking?: string;
}

export interface ResolvedRoute {
  provider: string;
  model: string;
  thinking: ThinkingLevel | undefined;
  is_default_leaf: boolean;
  switch_justification_required: boolean;
}

export type RouteResult =
  | { ok: true; route: ResolvedRoute }
  | { ok: false; code: RouteRefusalCode; error: string };

export type SwitchReason =
  | 'concurrency_experiment'
  | 'concurrency_comparison'
  | 'repeated_malformed_strict_format'
  | 'flash_unavailable_or_rate_limited';

export type ModelSwitchRequest = {
  provider: string;
  model: string;
  thinking: string;
  who_switched: import('#src/store/guard/types.ts').ModelSwitchActor;
  scope: import('#src/store/guard/types.ts').ModelSwitchScope;
  reason: string;
  switch_id?: string;
};

export type ModelSwitchResult =
  | { ok: true; payload: import('#src/store/guard/types.ts').ModelSwitchPayload }
  | { ok: false; code: 'ERR_ORCHESTRATOR_MODEL_SWITCH_OWNER_ONLY' | string; reason: string };
