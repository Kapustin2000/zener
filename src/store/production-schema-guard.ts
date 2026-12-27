// Structural guard against a test process writing the live schema. An unset schema variable
// resolves to `public`, so a test that forgets isolation would otherwise write real data.
// scrubStoreEnv() sets ZENER_TEST_RUN=1 in the jest parent; workers and spawned children inherit
// it. Only WRITE call sites call assertWritableSchema(): reads stay untouched, and outside a
// test run the function is a no-op.

import { env } from '../config/env.ts';

// Env var the scrub sets in the jest parent; inherited by workers and every child they spawn.
// Named here for cross-references (scripts/test/scrub-store-env.mjs, this file's own tests);
// the actual read goes through env.test.testRun (see isTestRun() below), not this constant —
// this module is production code and must not read process.env itself (see isTestRun()'s doc).
export const TEST_RUN_ENV_VAR = 'ZENER_TEST_RUN';

/** Schemas a test process may never write. */
export const PRODUCTION_SCHEMAS: ReadonlySet<string> = new Set(['public']);

/** Named so a refusal is greppable in test output and never mistaken for an ordinary Postgres error. */
export class TestWritesProductionSchemaError extends Error {
  readonly schema: string;
  constructor(schema: string) {
    super(
      `TEST_WRITES_PRODUCTION_SCHEMA: refusing to write production schema "${schema}" under ` +
        `${TEST_RUN_ENV_VAR}=1 — use a disposable schema instead`,
    );
    this.name = 'TEST_WRITES_PRODUCTION_SCHEMA';
    this.schema = schema;
  }
}

/**
 * True only under the jest-parent-set marker; never true in a real (non-test) process.
 * Reads `process.env` through `env.test.testRun` (src/config/env.ts) rather than directly —
 * this module is production code (imported from write paths reachable at runtime), and
 * src/config/env-boundary.test.ts's ratchet refuses any NEW production file outside
 * src/config/ that reads `process.env` itself.
 */
export function isTestRun(): boolean {
  return env.test.testRun;
}

/**
 * Call at every WRITE call site (never a read) immediately before the write
 * reaches Postgres, with the fully resolved schema name that write is about
 * to target. A no-op outside a test run; under the marker, throws
 * `TestWritesProductionSchemaError` for any of `PRODUCTION_SCHEMAS`.
 */
export function assertWritableSchema(schema: string): void {
  if (!isTestRun()) return;
  if (PRODUCTION_SCHEMAS.has(schema)) throw new TestWritesProductionSchemaError(schema);
}
