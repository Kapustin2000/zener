// COMMS C1 sender resolution (CROSS-RUN-COMMS.md section 1.5, rule P1): the sender
// principal is DERIVED from a verified credential, never taken from the caller.
import { timingSafeEqual } from 'node:crypto';
import type { EventReader } from '#src/store/event-store/types.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import { env } from '#src/config/env.ts';
import { selectStoreReader } from '#src/gateway/reads/store-reader.ts';
import { rethrowStoreUnavailable } from '#src/gateway/reads/postgres-reader.ts';
import { MailboxError } from '../mailbox/operator-mailbox.ts';
import { digestOf, principalCredentialPath, readCredentialFile, verifierDigest } from './credential.ts';
// C1 shim (types-split P1): ResolvedSender moved to ./types.ts; this type-only
// re-export keeps every importer of sender.ts (mailbox/operator-mailbox.ts,
// peer/service.ts, comms CLI verbs) unchanged (SHIM INVENTORY in ./types.ts).
export type { ResolvedSender } from './types.ts';
import type { IdentityPaths, ResolvedSender } from './types.ts';

export const RUN_IDENTITY_ENV = 'ZENER_RUN_IDENTITY_FILE' as const;

export interface SenderDeps extends IdentityPaths { reader?: EventReader; env?: Readonly<Record<string, string | undefined>>; }
export interface SenderInput { identityFile?: string; /** `--as owner|operator:<name>` */ as?: string; }

async function readAll(reader: EventReader): Promise<StoredEvent[]> {
  const out: StoredEvent[] = [];
  for (const sessionId of await reader.listSessions()) {
    try { out.push(...(await reader.readCommitted(sessionId)).events); } catch (error) { rethrowStoreUnavailable(error); }
  }
  return out;
}
const p = (e: StoredEvent): Record<string, unknown> => e.payload as Record<string, unknown>;

/** Throws MailboxError('sender_unauthenticated' | 'sender_run_terminal' | 'sender_credential_revoked'). */
export async function resolveSender(deps: SenderDeps, input: SenderInput = {}): Promise<ResolvedSender> {
  const ambient = deps.env;
  const ambientIdentity = ambient === undefined ? env.comms.runIdentityFile : ambient[RUN_IDENTITY_ENV];
  const ambientPane = ambient === undefined ? env.comms.herdrPaneId : ambient['HERDR_PANE_ID'];
  // Precedence: explicit --identity-file, then an explicit --as principal file, then the ambient run env.
  // (An explicit --as must not be silently overridden by the pane's run credential.)
  const file = input.identityFile ?? (input.as !== undefined ? safePrincipalPath(input.as, deps) : undefined) ?? ambientIdentity;
  if (file === undefined || file.length === 0) throw new MailboxError('sender_unauthenticated', 'no credential: pass --identity-file, --as, or run inside an admitted run');
  const read = readCredentialFile(file);
  if (!read.ok) throw new MailboxError('sender_unauthenticated', read.reason);
  const presented = digestOf(read.token);
  const events = await readAll(deps.reader ?? await selectStoreReader());
  let match: { principal: string; credentialId: string } | undefined;
  for (const e of events) {
    if (e.event_type !== 'run_credential_issued' && e.event_type !== 'principal_enrolled') continue;
    const stored = verifierDigest(p(e).verifier_sha256_chunks);
    if (stored !== null && stored.length === presented.length && timingSafeEqual(stored, presented)) {
      match = { principal: String(p(e).principal), credentialId: String(p(e).credential_id) };
    }
  }
  if (match === undefined) throw new MailboxError('sender_unauthenticated', 'credential does not match any issued or enrolled verifier');
  if (input.as !== undefined && match.principal !== input.as) throw new MailboxError('sender_unauthenticated', `credential is not ${input.as}`);
  if (events.some((e) => e.event_type === 'credential_revoked' && p(e).credential_id === match!.credentialId)) {
    throw new MailboxError('sender_credential_revoked', `credential for ${match.principal} was revoked`);
  }
  let paneMatch: boolean | 'UNKNOWN' = 'UNKNOWN';
  if (match.principal.startsWith('run:')) {
    const runId = match.principal.slice('run:'.length);
    if (events.some((e) => e.event_type === 'run_end' && e.run_id === runId)) throw new MailboxError('sender_run_terminal', `run ${runId} is terminal`);
    const assigned = events.find((e) => e.event_type === 'pane_lifecycle' && e.run_id === runId && p(e).transition === 'pane_assigned');
    const here = ambientPane;
    // Recorded only, never a refusal: the env var can be spoofed (Q1).
    if (assigned !== undefined && typeof p(assigned).pane_id === 'string' && here !== undefined && here.length > 0) paneMatch = p(assigned).pane_id === here;
  }
  return { principal: match.principal, credential_id: match.credentialId, provenance: 'authenticated', pane_match: paneMatch };
}

function safePrincipalPath(principal: string, deps: IdentityPaths): string {
  if (principal !== 'owner' && !/^operator:[A-Za-z0-9._-]+$/.test(principal)) throw new MailboxError('sender_unauthenticated', '--as accepts owner | operator:<name> only');
  return principalCredentialPath(principal, deps);
}

/** Does any live owner enrolment exist? (first-owner enrolment is trust-on-first-use, owner Q6). */
export async function ownerEnrolled(deps: SenderDeps): Promise<boolean> {
  const events = await readAll(deps.reader ?? await selectStoreReader());
  const revoked = new Set(events.filter((e) => e.event_type === 'credential_revoked').map((e) => String(p(e).credential_id)));
  return events.some((e) => e.event_type === 'principal_enrolled' && p(e).principal === 'owner' && !revoked.has(String(p(e).credential_id)));
}
