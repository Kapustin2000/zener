// Adapted from a reference codebase's kysely/utils/unwrap-transaction.ts. That version casts
// its module-global `db` singleton directly to `Transaction<DB>` — safe there only because a
// Kysely instance and a Transaction share the same query-builder surface, so a "standalone"
// call never actually opens a transaction. This codebase has no such singleton (`Db`,
// src/store/index.ts, is constructed explicitly per caller), so this version's standalone
// wrapper takes the caller's own `Kysely<TDB>` and genuinely runs `fn` inside
// `db.transaction().execute(...)`, committing on return and rolling back on throw.
import type { Kysely, Transaction } from 'kysely';

/**
 * Turns a `*Trx` repository function (one that takes a `Transaction<TDB>` first) into its
 * standalone twin: a function that takes a `Kysely<TDB>` instead, opens one transaction, and
 * runs the original function inside it. Compose several `*Trx` calls under one
 * `db.transaction().execute(trx => ...)` in application code when they must share a single
 * transaction; use the standalone wrapper only when a call stands alone.
 */
export function unwrapTransaction<TDB, TArgs extends unknown[], TResult>(
  fn: (trx: Transaction<TDB>, ...args: TArgs) => Promise<TResult>,
): (db: Kysely<TDB>, ...args: TArgs) => Promise<TResult> {
  return (db, ...args) => db.transaction().execute((trx) => fn(trx, ...args));
}
