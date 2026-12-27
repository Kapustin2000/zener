export type { IntegrityCondition } from './types.ts';

/** The session lease could not be acquired within its configured bound. */
export class SessionLeaseTimeoutError extends Error {
  readonly code = 'SESSION_LEASE_TIMEOUT';
  readonly schema: string;
  readonly sessionId: string;
  readonly holderPid: number | null;
  readonly waitedMs: number;

  constructor(
    schema: string,
    sessionId: string,
    holderPid: number | null,
    waitedMs: number,
  ) {
    super(`SESSION_LEASE_TIMEOUT: ${schema}/${sessionId} is held by ${holderPid ?? 'an unknown backend'} after ${waitedMs}ms`);
    this.name = 'SessionLeaseTimeoutError';
    this.schema = schema;
    this.sessionId = sessionId;
    this.holderPid = holderPid;
    this.waitedMs = waitedMs;
  }
}

/** The dedicated PostgreSQL backend that owned a session lease has gone away. */
export class SessionLeaseLostError extends Error {
  readonly code = 'SESSION_LEASE_LOST';
  readonly schema: string;
  readonly sessionId: string;

  constructor(schema: string, sessionId: string) {
    super(`SESSION_LEASE_LOST: ${schema}/${sessionId}`);
    this.name = 'SessionLeaseLostError';
    this.schema = schema;
    this.sessionId = sessionId;
  }
}
