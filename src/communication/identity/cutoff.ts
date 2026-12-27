// COMMS C1 (3b07d044): `--author`-only (unauthenticated) sends are
// ACCEPTED-AS-ASSERTED before this instant and REFUSED from it onward. The clock is
// injectable everywhere (`MailboxDeps.now`, `CommandContext.now`) so the gate is testable
// on both sides without sleeping.
export const ASSERTED_SENDER_CUTOFF_ISO = '2026-10-02T00:00:00.000Z' as const;
const CUTOFF_MS = Date.parse(ASSERTED_SENDER_CUTOFF_ISO);

/** True when an unauthenticated (asserted) sender must be refused at `now`. */
export function assertedSenderRefused(now: Date): boolean {
  return now.getTime() >= CUTOFF_MS;
}
