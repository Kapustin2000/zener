// src/orchestration/observe/leader-lock.ts — single-instance guard.
//
// Same shape as src/orchestration/schedule/admission/lock.ts (a fixed-key
// pg_try_advisory_lock on a dedicated connection), but SEMANTICALLY DIFFERENT:
// the admission lock is a blocking critical section held for the duration of
// one function. The Observer's is a non-blocking LEADERSHIP guard held for
// the lifetime of the process — `pg_try_advisory_lock` never retries; a
// second instance simply fails to acquire, logs "not leader", and idles
// (never blocks waiting for the first to exit). No launchd/pidfile/queue: the
// lock IS the coordination.
import pg from 'pg';
import { pgClientOptionsFromTarget, resolvePostgresConnection, type Env } from '#src/store/adapters/postgres-connection.ts';

// Distinct key from ADMISSION_LOCK_KEY ('zener:admission-lock') — the two
// guards protect unrelated critical sections and must never contend with
// each other.
const OBSERVER_LEADER_LOCK_KEY = 'zener:observer-leader';

export interface ObserverLeaderHandle {
  readonly leader: boolean;
  release(): Promise<void>;
}

/** Non-blocking: tries once, returns immediately either way. */
export async function tryAcquireObserverLeadership(dbEnv: Env, lockKey = OBSERVER_LEADER_LOCK_KEY): Promise<ObserverLeaderHandle> {
  const client = new pg.Client(pgClientOptionsFromTarget(resolvePostgresConnection(dbEnv).target));
  client.on('error', () => {}); // liveness handled by query failures, not a background handler (matches admission/lock.ts)
  await client.connect();
  const result = await client.query('select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired', [lockKey]);
  const leader = result.rows[0]?.acquired === true;
  let released = false;
  return {
    leader,
    async release() {
      if (released) return;
      released = true;
      if (leader) await client.query('select pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]).catch(() => undefined);
      await client.end().catch(() => undefined);
    },
  };
}
