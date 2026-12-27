// harness/app/product.ts — E12-T2: reading rule for product_id, and the
// refusal that makes it required for NEW events without rewriting history.
//
// `product_id` is a new OPTIONAL top-level field
// (schema.ts) precisely because 4080+ historical events predate it and must
// never be rewritten (AEV-R4). A reader encountering an event without
// product_id reports UNKNOWN — a named absence, never a default, never
// "assume the current Product". §6: no retroactive labelling of historical
// evidence.
//
// Named-absence convention used here: this repo's existing convention for a
// *resolved scalar field* that may be unrecoverable is a plain string
// sentinel literal 'UNKNOWN' — see `SNAPSHOT_HASH_UNKNOWN` (schema.ts:33-36,
// returned by `joinSnapshotHashChunks` for malformed/missing chunk input)
// and the `unknown` reconciliation classification (harness/app/reconcile.ts
// ReconciliationClassification, "the census could not be read (fail-closed).
// Everything is UNKNOWN; nothing is absent."). The richer `{ provenance:
// 'ABSENT' | 'UNKNOWN', reason }` object shape (harness/ui/nuxt/app/
// composables/useControlRoomJoin.ts) belongs to the UI join layer, which
// this app-layer module does not own or import from — resolving a Product id
// is a plain scalar read, so the plain string-sentinel convention is the one
// that fits, and it is followed rather than inventing a third shape.
//
// Node built-ins only. Erasable types only.

import type { StoredEvent } from '#src/store/guard/types.ts';
import type { ProductId, ResolvedProductId, RequireProductIdResult } from './types.ts';
export type { ProductId, ResolvedProductId, RequireProductIdResult } from './types.ts';

/** The named absence: an event that carries no product_id. Never a default. */
export const PRODUCT_UNKNOWN = 'UNKNOWN' as const;

/**
 * Read the Product an event belongs to. An event with a non-empty
 * `product_id` reads as that id, verbatim. An event with no `product_id` (or
 * a malformed one) reads as PRODUCT_UNKNOWN — this is the ONLY path for
 * historical events (4080+ recorded before this field existed) and it is
 * never backfilled, defaulted, or inferred from any other field.
 */
export function resolveProductId(event: Pick<StoredEvent, 'product_id'>): ResolvedProductId {
  const value = event.product_id;
  if (typeof value === 'string' && value.length > 0) return value;
  return PRODUCT_UNKNOWN;
}
