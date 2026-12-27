// Shim inventory (C1 types-split, TASK harness-t-types-split-orchestration-dispatch-token-bank):
// dispatch-contract.ts re-exports DispatchContract, DispatchContractIssueCode,
// DispatchContractIssue, and DispatchContractValidation; probe-record.ts re-exports
// ProviderProbeResult, ProviderProbeRecord, ProbeRecordDecision, and ProbeRecordUpdate;
// probe-record-events.ts re-exports ProbeObservationInput. These shims preserve
// import compatibility for callers outside this module.
/** Model capability tier carried on an explicit dispatch contract. */
export type ModelTier = 1 | 2 | 3 | 4;

/** Explicit model selection for one child dispatch. Parent settings are never consulted. */
export interface DispatchContract {
  readonly provider: string;
  readonly model: string;
  readonly tier?: ModelTier;
  readonly reasoning?: string;
}

export type DispatchContractIssueCode =
  | 'invalid-contract'
  | 'missing-provider'
  | 'invalid-provider'
  | 'missing-model'
  | 'invalid-model'
  | 'invalid-tier'
  | 'invalid-reasoning';

export interface DispatchContractIssue {
  readonly code: DispatchContractIssueCode;
  readonly path: string;
}

export type DispatchContractValidation =
  | { readonly valid: true; readonly value: DispatchContract; readonly issues: readonly [] }
  | { readonly valid: false; readonly issues: readonly DispatchContractIssue[] };

/** Result of probing one provider before choosing it for a later dispatch. */
export type ProviderProbeResult =
  | { readonly kind: 'success' }
  | { readonly kind: 'no_credit' }
  | { readonly kind: 'unavailable' };

/** Latest probe-derived selection hint for a provider. This is not quota truth. */
export interface ProviderProbeRecord {
  readonly provider: string;
  readonly availability: 'available' | 'unavailable';
  readonly outcome: ProviderProbeResult['kind'];
}

export type ProbeRecordDecision =
  | { readonly action: 'mark-unavailable'; readonly provider: string; readonly outcome: 'no_credit' | 'unavailable' }
  | { readonly action: 'mark-available'; readonly provider: string }
  | { readonly action: 'invalid-provider'; readonly provider: string };

export interface ProbeRecordUpdate {
  readonly decision: ProbeRecordDecision;
  /** A new immutable snapshot with at most one latest record per provider. */
  readonly records: readonly ProviderProbeRecord[];
}

export interface ProbeObservationInput {
  readonly provider: string;
  readonly result: ProviderProbeResult;
  readonly runId?: string;
  readonly taskId?: string;
}
