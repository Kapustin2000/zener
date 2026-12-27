// src/orchestration/schedule/admission/lock.ts — the cross-process
// admission critical section. Split out of loop.ts (scheduler/ reorg C1).
// No dependency on census.ts/gates.ts/cap.ts and no cycle back to loop.ts.
//
// was a `<storeRoot>/admission.lock` exclusive-create
// file with stale-pid takeover; now a Postgres session-level advisory lock on
// a FIXED key (host-wide, matching the singleton-orchestrator semantics this
// guard always had — see the deleted start-harness.ts non-default-store
// refusal). A dedicated pg.Client holds the lock for the critical section's
// duration and releases it explicitly; a crashed holder's connection drops
// with it, so Postgres releases the lock automatically — a strictly better
// guarantee than the old stale-file-takeover heuristic, with no OS-pid
// liveness check needed.
import pg from 'pg';
import { pgClientOptionsFromTarget, resolvePostgresConnection, type Env } from '#src/store/adapters/postgres-connection.ts';
// C1 types-split: AdmissionLockOptions moved to ../types.ts (shim below).
import type { AdmissionLockOptions } from '../types.ts';
export type { AdmissionLockOptions } from '../types.ts';

export class AdmissionLockTimeoutError extends Error {
  readonly code = 'ERR_ADMISSION_LOCK_TIMEOUT';
  constructor(message: string) {
    super(message);
    this.name = 'AdmissionLockTimeoutError';
  }
}

const ADMISSION_LOCK_TIMEOUT_MS = 5000;
const ADMISSION_LOCK_RETRY_MS = 5;
// Fixed, host-wide key: one shared Postgres instance, one admission critical
// section — never per-schema. Byte-identical semantics to the old file lock,
// which was also never scoped per store root (see start-harness.ts's deleted
// non-default-store refusal: "the singleton orchestrator guard is host-wide
// and must not be evadable by picking a different store").
const ADMISSION_LOCK_KEY = 'zener:admission-lock';

/**
 * Cross-process admission critical section. The slot reservation (the
 * child_admitted write) must be atomic with the occupancy read, or two
 * concurrently spawned processes can both read "one slot free" and both
 * admit. A session-level `pg_advisory_lock` on one fixed key, held by one
 * dedicated connection for the duration of `fn`, gives every process on this
 * host the same mutex without any filesystem coordination.
 */
export async function withAdmissionLock<T>(
  dbEnv: Env,
  fn: () => T | Promise<T>,
  opts?: AdmissionLockOptions,
): Promise<T> {
  const timeoutMs = opts?.timeoutMs ?? ADMISSION_LOCK_TIMEOUT_MS;
  const delayMs = opts?.delayMs ?? ADMISSION_LOCK_RETRY_MS;
  const client = new pg.Client(pgClientOptionsFromTarget(resolvePostgresConnection(dbEnv).target));
  client.on('error', () => {}); // liveness handled by query failures below, not by a background handler
  await client.connect();
  const started = Date.now();
  let acquired = false;
  try {
    for (;;) {
      const result = await client.query('select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired', [ADMISSION_LOCK_KEY]);
      if (result.rows[0]?.acquired === true) { acquired = true; break; }
      if (Date.now() - started >= timeoutMs) {
        throw new AdmissionLockTimeoutError(`admission lock contended for ${Date.now() - started}ms (timeout ${timeoutMs}ms)`);
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return await fn();
  } finally {
    if (acquired) {
      await client.query('select pg_advisory_unlock(hashtextextended($1, 0))', [ADMISSION_LOCK_KEY]).catch(() => undefined);
    }
    await client.end().catch(() => undefined);
  }
}
