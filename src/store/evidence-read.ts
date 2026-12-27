// Authoritative, read-only traversal of all committed store sessions.
//
// The caller may supply its already-composed reader. Otherwise selection stays
// per-call so Postgres catch-up and the active-store choice cannot be captured
// at LocalHarness construction time.

import type { EvidenceReaderPort } from '#src/gateway/contract.ts';
import { selectStoreReader, rethrowReadSelectionError } from '#src/gateway/reads/store-reader.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';

export async function readStoreEvents(reader?: EvidenceReaderPort): Promise<StoredEvent[]> {
  const selectedReader = reader ?? await selectStoreReader();
  let sessionIds: readonly string[];
  try {
    sessionIds = await selectedReader.listSessions();
  } catch (error) {
    rethrowReadSelectionError(error);
    return []; // unreadable store: nothing recorded
  }
  const events: StoredEvent[] = [];
  for (const sessionId of sessionIds) {
    let committed: StoredEvent[];
    try {
      committed = (await selectedReader.readCommitted(sessionId)).events;
    } catch (error) {
      rethrowReadSelectionError(error);
      continue; // shard vanished or is unreadable: skip the file, as before
    }
    for (const event of committed) events.push(event);
  }
  return events;
}
