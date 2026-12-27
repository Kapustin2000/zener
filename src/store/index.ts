// src/store/index.ts — step 3 of the Kysely+Prisma foundation (design decision
// 2026-09-23). Composes the shared DbPool with a typed Kysely runtime query
// layer. Prisma's role stops at schema/migrations authorship (see
// src/prisma/schema.prisma header and REPORT.md "Prisma runtime role finding"):
// no PrismaClient is constructed here, and none should be added without a
// report back to the owner first — this module intentionally has zero
// `@prisma/client` or `@prisma/adapter-pg` import.
import { Kysely, PostgresDialect } from 'kysely';
import type { Database } from './types.ts';
import { DbPool } from './pool.ts';
import type { Env } from './adapters/postgres-connection.ts';

export type { Database } from './types.ts';

/**
 * Composes the one shared `pg.Pool` (via `DbPool`) with a typed
 * `Kysely<Database>` query layer over that same pool. One `close()` tears
 * down both — there is no second pool hiding inside the Kysely dialect.
 */
export class Db {
  private readonly dbPool: DbPool;
  private kysely: Kysely<Database> | null = null;

  /** `poolMax`, when supplied, overrides pg's own default pool size — see `DbPool`'s
   * constructor doc. Every existing caller passes nothing and is unaffected. */
  constructor(env: Env = process.env, poolMax?: number) {
    this.dbPool = new DbPool(env, poolMax);
  }

  /** The shared `pg.Pool` this `Db` (and its Kysely instance) run over. */
  get pool() {
    return this.dbPool.getPool();
  }

  /**
   * The typed runtime query layer. Created lazily, on first access, sharing
   * `this.pool` — never a second, hidden pool.
   */
  get kyselyDb(): Kysely<Database> {
    if (this.kysely === null) {
      this.kysely = new Kysely<Database>({
        dialect: new PostgresDialect({ pool: this.pool }),
      });
    }
    return this.kysely;
  }

  /**
   * Idempotent teardown. Deliberately does NOT call `Kysely#destroy()`:
   * Kysely's `PostgresDriver.destroy()` unconditionally calls
   * `pool.end()` on the pool it was handed (see
   * `node_modules/kysely/dist/dialect/postgres/postgres-driver.js`), and
   * `pg.Pool#end()` REJECTS ("Called end on pool more than once") if
   * called a second time — so calling both `kysely.destroy()` and
   * `dbPool.close()` would race two independent `pool.end()` calls against
   * the one shared pool. `DbPool` is the single, exclusive owner of
   * `pool.end()`; routing every close through it is what makes "one
   * close() tears everything down" actually idempotent rather than merely
   * idempotent on its own path. After this resolves, both the Kysely
   * wrapper and the pool it queried through are unusable.
   */
  async close(): Promise<void> {
    await this.dbPool.close();
  }
}
