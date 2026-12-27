// src/orchestration/dispatch/routing/policy.ts — provider/model launch policy as data + code.
// Erasable-types only.
//
// Invariants:
// - Provider AND model are MANDATORY. Missing either => named rejection.
//   NO defaulting, NO inheritance (project.open silently defaulted twice).
// - Leaf workers may run on EXACTLY the pairs in LEAF_ROUTE_ALLOWLIST below; provider policy may further restrict automatic selection.
//   Every other pair is refused by name. There is NO owner-exception path for
//   leaf routing: an exception could relax nothing (Opus is never a leaf), so
//   resolveRoute takes no exception argument and the CLI flag is refused.
// - Legacy default leaf: zai-coding-cn/glm-5.3-flash (never silently substituted); configurable deny-list policy may prohibit it.
// - NO IMPLICIT fallback: resolveRoute never substitutes a route. The ONLY sanctioned fallback
//   is the explicit FALLBACK_TABLE below (data), applied by `lifecycle failover` and recorded as
//   a Store `route_failover` event. Provider policy applies to automatic targets; manual `--to` is explicit.
// - oc-sdk-zen => REFUSED (401 insufficient credits, observed 2026-09-14).
// - Switching OFF Flash requires an explicit documented justification.
// - The orchestrator pin (anthropic/claude-opus-5-5) is NOT a leaf route and is
//   deliberately absent from the allowlist.

export const DEFAULT_LEAF_PROVIDER = 'zai-coding-cn';
export const DEFAULT_LEAF_MODEL = 'glm-5.3-flash';

export const CODEX_MODEL = 'gpt-6-luna';
// Decision: second Codex leaf tier (broad/complex leaf tasks).
export const CODEX_SOL_MODEL = 'gpt-6.1-sol';
// Decision: third Codex leaf tier, cheaper than sol ($1/$5 vs $2/$10 per 1M tokens).
export const CODEX_TERRA_MODEL = 'gpt-6.1-terra';
export const CODEX_LEAF_MODELS = [CODEX_MODEL, CODEX_SOL_MODEL, CODEX_TERRA_MODEL] as const;

// Single source of truth for leaf routes and their selectable thinking levels.
export const LEAF_ROUTE_ALLOWLIST = [
  { provider: DEFAULT_LEAF_PROVIDER, model: DEFAULT_LEAF_MODEL, thinking: ['low', 'medium', 'high'] },
  { provider: 'anthropic', model: 'claude-sonnet-5-5', thinking: ['low', 'medium'] },
  { provider: 'anthropic', model: 'claude-haiku-5-5', thinking: ['low', 'medium'] },
  { provider: 'openai-codex', model: CODEX_MODEL, thinking: ['low', 'medium', 'high'] },
  { provider: 'openai-codex', model: CODEX_SOL_MODEL, thinking: ['low', 'medium'] },
  { provider: 'openai-codex', model: CODEX_TERRA_MODEL, thinking: ['low', 'medium'] },
] as const;

export const OWNER_EXCEPTION_REFUSAL = 'ERR_OWNER_EXCEPTION_NOT_SUPPORTED: --owner-exception is refused: leaf routing is the fixed owner allowlist and no exception can admit another model';

export function isAllowedLeafRoute(provider: unknown, model: unknown): boolean {
  return LEAF_ROUTE_ALLOWLIST.some((r) => r.provider === provider && r.model === model);
}

export function allowedLeafThinking(provider: unknown, model: unknown): readonly string[] | undefined {
  return LEAF_ROUTE_ALLOWLIST.find((r) => r.provider === provider && r.model === model)?.thinking;
}

export const ANTHROPIC_LEAF_MODELS = [
  'claude-sonnet-5-5', 'claude-haiku-5-5',
] as const;

export const VALID_THINKING = ['low', 'medium', 'high'] as const;
export type {
  ThinkingLevel, RouteRefusalCode, RouteSpec, ResolvedRoute,
  RouteResult, SwitchReason,
} from './types.ts';
import type { RouteResult, RouteSpec, SwitchReason, ThinkingLevel } from './types.ts';
import { deniedRouteReason, loadProviderDenylist, type ProviderDenylist, type RouteSelection } from './provider-denylist.ts';

export const SWITCH_REASONS: readonly SwitchReason[] = [
  'concurrency_experiment', 'concurrency_comparison',
  'repeated_malformed_strict_format', 'flash_unavailable_or_rate_limited',
];

// True when moving `from` to `to` leaves the Flash default and therefore needs an
// explicit documented reason (one of SWITCH_REASONS).
export function requiresSwitchJustification(from: RouteSpec, to: RouteSpec): boolean {
  const leavesFlashDefault =
    from.provider === DEFAULT_LEAF_PROVIDER && from.model === DEFAULT_LEAF_MODEL;
  const targetIsFlashDefault =
    to.provider === DEFAULT_LEAF_PROVIDER && to.model === DEFAULT_LEAF_MODEL;
  if (targetIsFlashDefault) return false;
  // Any move targeting a non-Flash leaf needs justification; a move already off
  // Flash (e.g. codex luna -> another sanctioned non-Flash) also does.
  return leavesFlashDefault || !targetIsFlashDefault;
}

// Validate provider+model against policy. NEVER substitutes a missing value.
export function resolveRoute(spec: Partial<RouteSpec>): RouteResult {
  if (typeof spec.provider !== 'string' || spec.provider.length === 0) {
    return { ok: false, code: 'ERR_MISSING_PROVIDER', error: 'ERR_MISSING_PROVIDER: provider is mandatory; no defaulting, no inheritance' };
  }
  if (typeof spec.model !== 'string' || spec.model.length === 0) {
    return { ok: false, code: 'ERR_MISSING_MODEL', error: 'ERR_MISSING_MODEL: model is mandatory; no defaulting, no inheritance' };
  }
  if (spec.thinking !== undefined &&
      !(VALID_THINKING as readonly string[]).includes(spec.thinking)) {
    return { ok: false, code: 'ERR_INVALID_THINKING_LEVEL', error: `ERR_INVALID_THINKING_LEVEL: thinking must be one of ${VALID_THINKING.join('|')}` };
  }

  const isFlashDefault = spec.provider === DEFAULT_LEAF_PROVIDER && spec.model === DEFAULT_LEAF_MODEL;

  switch (spec.provider) {
    case DEFAULT_LEAF_PROVIDER:
      if (spec.model !== DEFAULT_LEAF_MODEL) {
        return { ok: false, code: 'ERR_UNKNOWN_MODEL_FOR_PROVIDER', error: `ERR_UNKNOWN_MODEL_FOR_PROVIDER: ${DEFAULT_LEAF_PROVIDER} is allowed only as ${DEFAULT_LEAF_MODEL}, got ${JSON.stringify(spec.model)}` };
      }
      break;
    case 'openai-codex':
      if (!(CODEX_LEAF_MODELS as readonly string[]).includes(spec.model)) {
        return { ok: false, code: 'ERR_UNKNOWN_MODEL_FOR_PROVIDER', error: `ERR_UNKNOWN_MODEL_FOR_PROVIDER: openai-codex is allowed only as ${CODEX_LEAF_MODELS.join('|')}, got ${JSON.stringify(spec.model)}` };
      }
      const allowedThinking = allowedLeafThinking(spec.provider, spec.model)!;
      if (spec.thinking !== undefined &&
          !allowedThinking.includes(spec.thinking)) {
        return { ok: false, code: 'ERR_THINKING_LEVEL_NOT_ALLOWED', error: `ERR_THINKING_LEVEL_NOT_ALLOWED: route ${spec.provider}/${spec.model} allows only ${allowedThinking.join('|')}, got ${JSON.stringify(spec.thinking)}` };
      }
      break;
    case 'anthropic':
      if (!(ANTHROPIC_LEAF_MODELS as readonly string[]).includes(spec.model)) {
        return { ok: false, code: 'ERR_PROVIDER_ORCHESTRATOR_ONLY', error: `ERR_PROVIDER_ORCHESTRATOR_ONLY: anthropic model ${JSON.stringify(spec.model)} is REFUSED for leaf work (Opus is never a leaf); leaf work is allowed only for ${ANTHROPIC_LEAF_MODELS.join('|')}` };
      }
      const allowedAnthropicThinking = allowedLeafThinking(spec.provider, spec.model)!;
      if (spec.thinking !== undefined &&
          !allowedAnthropicThinking.includes(spec.thinking)) {
        return { ok: false, code: 'ERR_THINKING_LEVEL_NOT_ALLOWED', error: `ERR_THINKING_LEVEL_NOT_ALLOWED: route ${spec.provider}/${spec.model} allows only ${allowedAnthropicThinking.join('|')}, got ${JSON.stringify(spec.thinking)}` };
      }
      break;
    case 'oc-sdk-zen':
      return { ok: false, code: 'ERR_PROVIDER_UNAVAILABLE', error: 'ERR_PROVIDER_UNAVAILABLE: oc-sdk-zen refused (401 insufficient credits, observed 2026-09-14)' };
    default:
      return { ok: false, code: 'ERR_UNKNOWN_PROVIDER', error: `ERR_UNKNOWN_PROVIDER: unknown provider ${JSON.stringify(spec.provider)}` };
  }

  return {
    ok: true,
    route: {
      provider: spec.provider,
      model: spec.model,
      thinking: spec.thinking as ThinkingLevel | undefined,
      is_default_leaf: isFlashDefault,
      switch_justification_required: !isFlashDefault,
    },
  };
}

// --- T07 provider failover: the EXPLICIT fallback table (data) --------------------------------
// Fallback is allowed ONLY through this table + `lifecycle failover` (never from spawn, never
// implicit), each use recorded as a Store `route_failover` {from,to,reason,task_id,old_run_id,
// new_run_id}. Every target is a route the LEAF_ROUTE_ALLOWLIST already admits (sonnet low/medium
// only, GLM low/high only); policy.test.ts proves that for EVERY row. security/payments are never
// routed to GLM (`FALLBACK_GLM_FORBIDDEN_CLASSES`, enforced on table lookups AND `--to`).
// Historical owner mapping 2026-10-09: codex luna security/payments/migration -> sonnet medium; luna code ->
// GLM high; codex sol -> sonnet medium; mechanical -> GLM. Default deny-list suppresses every GLM target;
// rows marked (ext) extend the owner mapping to sources it did not name (anthropic/GLM hitting a limit).
export const FALLBACK_TASK_CLASSES = ['security', 'payments', 'migration', 'code', 'mechanical', 'review'] as const;
export type FallbackTaskClass = (typeof FALLBACK_TASK_CLASSES)[number];
// Compatibility export: the shipped deny-list forbids GLM for every known class (and missing classes fail closed).
export const FALLBACK_GLM_FORBIDDEN_CLASSES: readonly FallbackTaskClass[] = [...FALLBACK_TASK_CLASSES];
/** A task whose class is unknown/unstated is treated as the MOST restrictive class, never as code. */
export const FALLBACK_DEFAULT_TASK_CLASS: FallbackTaskClass = 'security';

export interface FallbackRoute { provider: string; model: string; thinking: 'low' | 'medium' | 'high' }
export interface FallbackRule {
  from: { provider: string; model: string };
  taskClass: FallbackTaskClass;
  to: FallbackRoute;
}

const SONNET_MED: FallbackRoute = { provider: 'anthropic', model: 'claude-sonnet-5-5', thinking: 'medium' };
const SONNET_LOW: FallbackRoute = { provider: 'anthropic', model: 'claude-sonnet-5-5', thinking: 'low' };
const GLM_HIGH: FallbackRoute = { provider: DEFAULT_LEAF_PROVIDER, model: DEFAULT_LEAF_MODEL, thinking: 'high' };
const GLM_LOW: FallbackRoute = { provider: DEFAULT_LEAF_PROVIDER, model: DEFAULT_LEAF_MODEL, thinking: 'low' };
const LUNA_HIGH: FallbackRoute = { provider: 'openai-codex', model: CODEX_MODEL, thinking: 'high' };
const LUNA_MED: FallbackRoute = { provider: 'openai-codex', model: CODEX_MODEL, thinking: 'medium' };

const LUNA = { provider: 'openai-codex', model: CODEX_MODEL } as const;
const SOL = { provider: 'openai-codex', model: CODEX_SOL_MODEL } as const;
const TERRA = { provider: 'openai-codex', model: CODEX_TERRA_MODEL } as const;
const SONNET = { provider: 'anthropic', model: 'claude-sonnet-5-5' } as const;
const HAIKU = { provider: 'anthropic', model: 'claude-haiku-5-5' } as const;
const GLM = { provider: DEFAULT_LEAF_PROVIDER, model: DEFAULT_LEAF_MODEL } as const;

export const FALLBACK_TABLE: readonly FallbackRule[] = [
  // codex luna (owner mapping)
  { from: LUNA, taskClass: 'security', to: SONNET_MED },
  { from: LUNA, taskClass: 'payments', to: SONNET_MED },
  { from: LUNA, taskClass: 'migration', to: SONNET_MED },
  { from: LUNA, taskClass: 'code', to: GLM_HIGH },
  { from: LUNA, taskClass: 'mechanical', to: GLM_LOW },
  { from: LUNA, taskClass: 'review', to: SONNET_MED },
  // codex sol (owner mapping: sonnet medium; mechanical -> GLM)
  { from: SOL, taskClass: 'security', to: SONNET_MED },
  { from: SOL, taskClass: 'payments', to: SONNET_MED },
  { from: SOL, taskClass: 'migration', to: SONNET_MED },
  { from: SOL, taskClass: 'code', to: SONNET_MED },
  { from: SOL, taskClass: 'mechanical', to: GLM_LOW },
  { from: SOL, taskClass: 'review', to: SONNET_MED },
  // codex terra: same mapping as sol
  { from: TERRA, taskClass: 'security', to: SONNET_MED },
  { from: TERRA, taskClass: 'payments', to: SONNET_MED },
  { from: TERRA, taskClass: 'migration', to: SONNET_MED },
  { from: TERRA, taskClass: 'code', to: SONNET_MED },
  { from: TERRA, taskClass: 'mechanical', to: GLM_LOW },
  { from: TERRA, taskClass: 'review', to: SONNET_MED },
  // anthropic sonnet/haiku limited -> codex luna (ext)
  ...([SONNET, HAIKU] as const).flatMap((from): FallbackRule[] => [
    { from, taskClass: 'security', to: LUNA_HIGH },
    { from, taskClass: 'payments', to: LUNA_HIGH },
    { from, taskClass: 'migration', to: LUNA_HIGH },
    { from, taskClass: 'code', to: LUNA_MED },
    { from, taskClass: 'mechanical', to: GLM_LOW },
    { from, taskClass: 'review', to: LUNA_MED },
  ]),
  // GLM limited -> sonnet (ext)
  { from: GLM, taskClass: 'security', to: SONNET_MED },
  { from: GLM, taskClass: 'payments', to: SONNET_MED },
  { from: GLM, taskClass: 'migration', to: SONNET_MED },
  { from: GLM, taskClass: 'code', to: SONNET_MED },
  { from: GLM, taskClass: 'mechanical', to: SONNET_LOW },
  { from: GLM, taskClass: 'review', to: SONNET_MED },
];

/**
 * Spawn-time provider-policy guard. Lifecycle spawn supplies a concrete provider/model explicitly;
 * the task-card argument is retained for source compatibility and never controls routing policy.
 */
export function glmSpawnDenial(provider: string, _cardText: string, model = DEFAULT_LEAF_MODEL, denylist: ProviderDenylist = loadProviderDenylist(), selection: RouteSelection = 'explicit'): string | null {
  const reason = deniedRouteReason(provider, model, denylist, selection);
  return reason === null ? null : `ERR_SPAWN_PROVIDER_DENYLISTED: ${provider}/${model} denied by rule: ${reason}`;
}

export function isFallbackTaskClass(v: unknown): v is FallbackTaskClass {
  return typeof v === 'string' && (FALLBACK_TASK_CLASSES as readonly string[]).includes(v);
}

export type FallbackRefusalCode =
  | 'ERR_FALLBACK_UNKNOWN_CLASS' | 'ERR_FALLBACK_NO_ROUTE'
  | 'ERR_FALLBACK_GLM_FORBIDDEN_CLASS' | 'ERR_FALLBACK_PROVIDER_DENYLISTED' | 'ERR_FALLBACK_ROUTE_NOT_ALLOWED';
export type FallbackResult =
  | { ok: true; route: FallbackRoute }
  | { ok: false; code: FallbackRefusalCode; error: string };

/** Final gate for ANY fallback target (table row or `--to`): deny-list first, then the leaf allowlist. */
export function validateFallbackTarget(taskClass: FallbackTaskClass, to: FallbackRoute, denylist: ProviderDenylist = loadProviderDenylist(), selection: RouteSelection = 'automatic'): FallbackResult {
  const denied = deniedRouteReason(to.provider, to.model, denylist, selection);
  if (denied !== null) {
    return { ok: false, code: 'ERR_FALLBACK_PROVIDER_DENYLISTED', error: `ERR_FALLBACK_PROVIDER_DENYLISTED: ${to.provider}/${to.model} denied by rule: ${denied}` };
  }
  // zai-coding-cn honours only low/high thinking (never medium) — the fallback gate is stricter than resolveRoute here.
  if (to.provider === DEFAULT_LEAF_PROVIDER && to.thinking === 'medium') {
    return { ok: false, code: 'ERR_FALLBACK_ROUTE_NOT_ALLOWED', error: `ERR_FALLBACK_ROUTE_NOT_ALLOWED: ${DEFAULT_LEAF_PROVIDER} fallback allows only low|high thinking` };
  }
  const r = resolveRoute({ provider: to.provider, model: to.model, thinking: to.thinking });
  if (!r.ok) return { ok: false, code: 'ERR_FALLBACK_ROUTE_NOT_ALLOWED', error: `ERR_FALLBACK_ROUTE_NOT_ALLOWED: ${r.error}` };
  return { ok: true, route: to };
}

/** Table lookup: (failed provider/model, task class) -> fallback route. Pure; never substitutes outside the table. */
export function lookupFallback(from: { provider: string; model: string }, taskClass: unknown): FallbackResult {
  if (!isFallbackTaskClass(taskClass)) {
    return { ok: false, code: 'ERR_FALLBACK_UNKNOWN_CLASS', error: `ERR_FALLBACK_UNKNOWN_CLASS: task class must be one of ${FALLBACK_TASK_CLASSES.join('|')}, got ${JSON.stringify(taskClass)}` };
  }
  const rule = FALLBACK_TABLE.find((r) => r.from.provider === from.provider && r.from.model === from.model && r.taskClass === taskClass);
  if (rule === undefined) {
    return { ok: false, code: 'ERR_FALLBACK_NO_ROUTE', error: `ERR_FALLBACK_NO_ROUTE: no fallback row for ${from.provider}/${from.model} class ${taskClass}` };
  }
  return validateFallbackTarget(taskClass, rule.to);
}

/** Targets the table lists for a class (any source): the only routes `--to` may name. */
export function fallbackTargetsForClass(taskClass: FallbackTaskClass, selection: RouteSelection = 'automatic'): FallbackRoute[] {
  const seen = new Map<string, FallbackRoute>();
  for (const r of FALLBACK_TABLE) if (r.taskClass === taskClass) seen.set(`${r.to.provider}/${r.to.model}`, r.to);
  const denylist = loadProviderDenylist();
  return [...seen.values()].filter((route) => deniedRouteReason(route.provider, route.model, denylist, selection) === null);
}

/**
 * RETURN: the route a NEW spawn of `primary` should use. While the primary's provider is under a
 * provider-guard cooldown the table fallback is returned; once the cooldown expires (the predicate
 * reads the cooldown file) the primary route comes back. Never throws; a refused fallback keeps the primary.
 */
export function routeForNewSpawn(
  primary: FallbackRoute,
  taskClass: unknown,
  isCoolingDown: (provider: string) => boolean,
): { route: FallbackRoute; failedOver: boolean; refusal?: FallbackResult & { ok: false } } {
  const primaryDenylist = loadProviderDenylist();
  const primaryDenied = deniedRouteReason(primary.provider, primary.model, primaryDenylist);
  if (primaryDenied !== null) {
    return { route: primary, failedOver: false, refusal: { ok: false, code: 'ERR_FALLBACK_PROVIDER_DENYLISTED', error: `ERR_FALLBACK_PROVIDER_DENYLISTED: ${primary.provider}/${primary.model} denied by rule: ${primaryDenied}` } };
  }
  if (!isCoolingDown(primary.provider)) return { route: primary, failedOver: false };
  const fb = lookupFallback(primary, taskClass);
  if (!fb.ok || isCoolingDown(fb.route.provider)) {
    return { route: primary, failedOver: false, ...(fb.ok ? {} : { refusal: fb }) };
  }
  return { route: fb.route, failedOver: true };
}
