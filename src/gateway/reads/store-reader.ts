// src/gateway/reads/store-reader.ts: the one call production readers use to
// get the EventReader that ZENER_STORE_AUTHORITY selects (N7 reader lane;
// FLIP-CRITERIA G4 §1b, G7, G8). Callers that have a Deps object take an injected
// `reader` there and fall back to this; callers without one call it directly.
// Selection stays in postgres-reader.ts (selectSyncEvidenceReader): the Postgres
// reader registered at composition for its canonical root, caught up on this call,
// or a named fail-closed error. Select per read, not once per long-lived object: the
// catch-up (other processes' writes included) happens inside the selection.
import type { EventReader } from '#src/store/event-store/types.ts';
import { selectSyncEvidenceReader, rethrowStoreUnavailable } from './postgres-reader.ts';

// Re-exported at this sanctioned port-selection boundary (same reasoning as
// `selectStoreReader` below) so callers above this module never need to
// import the Postgres-specific module directly. Pure error mapper: rethrows
// only a `StoreUnavailableError`, swallows anything else — unchanged
// behaviour, moved import site (TASK 1.1, sdk-ports).
export const rethrowReadSelectionError = rethrowStoreUnavailable;

export interface StoreReaderOptions {
  /**
   * Suppress the selector's per-call `postgres_read_authority=...` stderr line.
   * Default true: the readers moved onto the selector never printed it. Only
   * queries.ts, which always has, passes false.
   */
  quiet?: boolean;
}

export async function selectStoreReader({ quiet = true }: StoreReaderOptions = {}): Promise<EventReader> {
  return await selectSyncEvidenceReader({ quiet });
}
