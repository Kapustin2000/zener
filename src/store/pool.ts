// src/store/pool.ts — the single shared pg.Pool for the runtime query layer.
//
// Decision: start Kysely+Prisma for real. This module is
// step 2 of the foundation: one DbPool class owning exactly one pg.Pool,
// built from postgres-connection.ts's resolution (the single Postgres target
// resolution path — see that file's header). No hidden per-caller pools.
//
// LIFECYCLE DESIGN — read this before changing anything here.
//
// Prior lesson: a
// naive fix that calls `client.unref()` inside `pool.on('connect', ...)` is
// UNSAFE. That hook fires once, immediately after a connection is
// established and BEFORE any query has run on it. If nothing else holds the
// Node event loop open at that moment, the process can exit while a query is
// still in flight on that very connection — the unref races the query, not
// "the critical work", because a pg.Pool serves many queries over its
// lifetime and there is no single "after critical work" moment for a pool
// (unlike a one-shot Client with exactly one query, which postgres-reader.ts
// unrefs safely because there IS a single "after" point there).
//
// This module does NOT hand-roll a ref/unref tracker. `pg.Pool` already
// ships the correct mechanism, gated behind the `allowExitOnIdle` option
// (see node_modules/pg-pool/index.js):
//   - `_acquireClient()` calls `client.ref()` on every client handed out of
//     the idle queue (index.js:161) — i.e. exactly when a query is about to
//     use it.
//   - `_release()` calls `client.unref()` (index.js:423-424) only when a
//     client is placed BACK on the idle queue after its query has already
//     completed (index.js:390-422 runs first and returns early for a client
//     that is ending, expired, or over `maxUses` — those go through
//     `_remove()`, not `_release`'s unref path).
// So the unref this module relies on is pg's own, and it only ever fires
// on a client that has just finished a query and gone idle — never on a
// client mid-query, and never at connect time. This sidesteps the S25 bug
// class entirely instead of re-implementing acquire/release tracking.
//
// Net effect:
//   - While any query is in flight, at least one client is ref'd (checked
//     out, not idle) — the event loop stays open and the query completes.
//   - Once the pool is fully idle (no callers, nothing in flight), every
//     idle client is unref'd and a forgotten pool no longer holds the
//     process open — it exits naturally instead of hanging forever.
//   - `close()` remains the correct, deterministic, always-recommended
//     cleanup path — the unref behaviour is a safety net for callers who
//     forget it, not a replacement for it.
//
// `src/store/pool.test.ts` reproduces the naive connect-time-unref failure
// directly (to ground this design in evidence, not narrative) and proves
// this module's design does not share it.
import { Pool } from 'pg';
import type { PoolConfig } from 'pg';
import {
  pgClientOptionsFromTarget,
  resolvePostgresConnection,
  type Env,
} from './adapters/postgres-connection.ts';

/**
 * Owns exactly one `pg.Pool`, built lazily (never at import time, never at
 * construction time — only on first real use) from the single Postgres
 * target resolution path in `postgres-connection.ts`. No consumer of this
 * class may construct its own pool; every consumer shares the one this
 * class creates.
 */
export class DbPool {
  private readonly env: Env;
  private readonly poolMax: number | undefined;
  private pool: Pool | null = null;
  private closePromise: Promise<void> | null = null;

  /** `poolMax` overrides pg's default pool size (10) for this pool only. */
  constructor(env: Env = process.env, poolMax?: number) {
    this.env = env;
    this.poolMax = poolMax;
  }

  /**
   * The shared pool, created on first access. Safe to call repeatedly and
   * from multiple consumers — always returns the same instance. Throws if
   * called after `close()` has started, since a closed pool must never be
   * silently recreated (that would hide a lifecycle bug behind a new pool
   * instead of surfacing it).
   */
  getPool(): Pool {
    if (this.closePromise !== null) {
      throw new Error('DbPool.getPool() called after close(): a closed pool is never recreated');
    }
    if (this.pool === null) {
      const { target } = resolvePostgresConnection(this.env);
      const options = pgClientOptionsFromTarget(target);
      const poolConfig: PoolConfig = {
        ...options,
        // See the file-header design note: this is pg's own safe ref/unref
        // mechanism, tied to actual acquire/release, not a hand-rolled one.
        allowExitOnIdle: true,
        ...(this.poolMax === undefined ? {} : { max: this.poolMax }),
      };
      this.pool = new Pool(poolConfig);
    }
    return this.pool;
  }

  /**
   * Idempotent teardown. Safe to call multiple times or concurrently — every
   * caller after the first awaits the same in-flight (or already-settled)
   * close. A pool that was never created closes as a no-op.
   */
  async close(): Promise<void> {
    const alreadyClosing = this.closePromise;
    if (alreadyClosing !== null) {
      return alreadyClosing;
    }
    const closing = this.pool === null ? Promise.resolve() : this.pool.end();
    this.closePromise = closing;
    return closing;
  }
}
