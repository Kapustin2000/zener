import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '#src/config/env.ts';

export type ProviderPolicyMode = 'auto-deny' | 'deny-all' | 'off';
export type RouteSelection = 'automatic' | 'explicit';
export interface DeniedRoute { provider: string; model: string; rule: string }
export interface ProviderDenylist { mode: ProviderPolicyMode; deniedRoutes: readonly DeniedRoute[] }

const DEFAULT_CONFIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../config/provider-denylist.json');
export const DEFAULT_PROVIDER_DENYLIST: ProviderDenylist = {
  mode: 'auto-deny',
  deniedRoutes: [{ provider: 'zai-coding-cn', model: 'glm-*', rule: 'W42 owner rule: GLM is not used in this sprint' }],
};

export function parseProviderDenylist(raw: unknown): ProviderDenylist {
  if (raw === null || typeof raw !== 'object' || !Array.isArray((raw as Record<string, unknown>).deniedRoutes)) {
    throw new Error('provider deny-list config: deniedRoutes must be an array');
  }
  const config = raw as Record<string, unknown>;
  const mode = config.mode ?? 'auto-deny';
  if (mode !== 'auto-deny' && mode !== 'deny-all' && mode !== 'off') {
    throw new Error('provider deny-list config: mode must be auto-deny|deny-all|off');
  }
  const deniedRoutes = (config.deniedRoutes as unknown[]).map((entry, i): DeniedRoute => {
    if (entry === null || typeof entry !== 'object') throw new Error(`provider deny-list config: deniedRoutes[${i}] must be an object`);
    const item = entry as Record<string, unknown>;
    if (typeof item.provider !== 'string' || !item.provider || typeof item.model !== 'string' || !item.model || typeof item.rule !== 'string' || !item.rule) {
      throw new Error(`provider deny-list config: deniedRoutes[${i}] requires provider, model, and rule`);
    }
    return { provider: item.provider, model: item.model, rule: item.rule };
  });
  return { mode, deniedRoutes };
}

/** Load JSON policy; ZENER_PROVIDER_DENYLIST_CONFIG overrides the repository default. */
export function loadProviderDenylist(configPath = env.providerPolicy.denylistConfig ?? DEFAULT_CONFIG): ProviderDenylist {
  try { return parseProviderDenylist(JSON.parse(fs.readFileSync(configPath, 'utf8')) as unknown); }
  catch (error) { throw new Error(`provider deny-list config refused (${configPath}): ${error instanceof Error ? error.message : String(error)}`); }
}

export function deniedRouteReason(
  provider: string,
  model: string,
  denylist: ProviderDenylist = DEFAULT_PROVIDER_DENYLIST,
  selection: RouteSelection = 'automatic',
): string | null {
  if (denylist.mode === 'off' || (denylist.mode === 'auto-deny' && selection === 'explicit')) return null;
  for (const rule of denylist.deniedRoutes) {
    const modelMatches = rule.model.endsWith('*') ? model.startsWith(rule.model.slice(0, -1)) : model === rule.model;
    if (provider === rule.provider && modelMatches) return rule.rule;
  }
  return null;
}
