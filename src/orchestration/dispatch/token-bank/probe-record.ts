import type {
  ProbeRecordDecision, ProbeRecordUpdate, ProviderProbeRecord, ProviderProbeResult,
} from './types.ts';
export type {
  ProbeRecordDecision, ProbeRecordUpdate, ProviderProbeRecord, ProviderProbeResult,
} from './types.ts';

/**
 * Apply one probe result to the selection hints. A no-credit or unavailable
 * result marks that provider as unavailable; success supersedes any previous
 * failure and remains available. This pure record is advisory to later
 * provider selection and does not mutate quota or scheduler state.
 */
export function recordProviderProbe(
  records: readonly ProviderProbeRecord[],
  provider: string,
  result: ProviderProbeResult,
): ProbeRecordUpdate {
  if (provider.trim() === '') {
    return { decision: { action: 'invalid-provider', provider }, records };
  }

  const availability = result.kind === 'success' ? 'available' : 'unavailable';
  const nextRecord: ProviderProbeRecord = {
    provider,
    availability,
    outcome: result.kind,
  };
  const nextRecords = records.filter((record) => record.provider !== provider);
  nextRecords.push(nextRecord);

  return {
    decision: result.kind === 'success'
      ? { action: 'mark-available', provider }
      : { action: 'mark-unavailable', provider, outcome: result.kind },
    records: nextRecords,
  };
}

/** Whether the latest probe hint excludes this provider from selection. */
export function isProviderProbeUnavailable(
  records: readonly ProviderProbeRecord[],
  provider: string,
): boolean {
  return records.some((record) => record.provider === provider && record.availability === 'unavailable');
}
