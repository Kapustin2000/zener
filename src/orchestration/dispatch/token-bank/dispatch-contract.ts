import type { DispatchContract, ModelTier, DispatchContractIssue, DispatchContractValidation } from './types.ts';
export type { DispatchContract, DispatchContractIssueCode, DispatchContractIssue, DispatchContractValidation } from './types.ts';

/**
 * Validate explicit dispatch settings. This intentionally has no parent/default
 * parameter: missing provider or model is an error, never an invitation to inherit.
 */
export function validateDispatchContract(value: unknown): DispatchContractValidation {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { valid: false, issues: [{ code: 'invalid-contract', path: '$' }] };
  }

  const input = value as Record<string, unknown>;
  const issues: DispatchContractIssue[] = [];
  const provider = input.provider;
  const model = input.model;

  if (provider === undefined) issues.push({ code: 'missing-provider', path: 'provider' });
  else if (typeof provider !== 'string' || provider.trim() === '') {
    issues.push({ code: 'invalid-provider', path: 'provider' });
  }

  if (model === undefined) issues.push({ code: 'missing-model', path: 'model' });
  else if (typeof model !== 'string' || model.trim() === '') {
    issues.push({ code: 'invalid-model', path: 'model' });
  }

  const tier = input.tier;
  if (tier !== undefined && tier !== 1 && tier !== 2 && tier !== 3 && tier !== 4) {
    issues.push({ code: 'invalid-tier', path: 'tier' });
  }

  const reasoning = input.reasoning;
  if (reasoning !== undefined && (typeof reasoning !== 'string' || reasoning.trim() === '')) {
    issues.push({ code: 'invalid-reasoning', path: 'reasoning' });
  }

  if (issues.length > 0) return { valid: false, issues };

  return {
    valid: true,
    value: {
      provider: provider as string,
      model: model as string,
      ...(tier === undefined ? {} : { tier: tier as ModelTier }),
      ...(reasoning === undefined ? {} : { reasoning: reasoning as string }),
    },
    issues: [],
  };
}
