// Explicit Postgres-shaped in-memory double for unit tests. Production code
// still requires composeEvidenceStore; this helper only supplies the writer
// seam and registered EventReader while exercising higher-level behavior.
import path from 'node:path';
import { buildStoredEvent } from '#src/store/guard/build-stored-event.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import { setSessionWriterFactory, type SessionWriter } from '#src/store/session-writer.ts';
import type { EventReader } from '#src/store/event-store/types.ts';
import { registerPostgresReader } from '#src/gateway/reads/postgres-reader.ts';

const readersByRoot = new Map<string, EventReader>();

// `root` is now an opaque test-fixture key only (no
// filesystem meaning, no store-root concept) — kept as the parameter name
// callers already use, but it is used here exactly the way a disposable
// schema string is used in production: pure isolation identity.
export function installMemoryPostgresStore(root: string) {
  const canonical = path.resolve(root);
  const bySession = new Map<string, StoredEvent[]>();
  const reader: EventReader & { catchUp(): Promise<void> } = {
    catchUp: async () => {},
    listSessions: async () => [...bySession.keys()].sort(),
    readCommitted: async (sessionId) => ({ events: bySession.get(sessionId) ?? [], conditions: [] }),
  };
  const restoreFactory = setSessionWriterFactory(async (sessionId): Promise<SessionWriter> => {
    const events = bySession.get(sessionId) ?? [];
    bySession.set(sessionId, events);
    return {
      sessionId,
      get nextSessionSeq() { return events.length + 1; },
      async append(input) {
        const built = buildStoredEvent(sessionId, events.length + 1, input);
        if (built.ok === false) throw new Error((built as { message: string }).message);
        events.push(built.event);
        return built.event;
      },
      readCommitted: async () => events,
      close: async () => {},
    };
  });
  const restoreReader = registerPostgresReader(canonical, reader as never, () => ({ ok: true, issues: [] }));
  readersByRoot.set(canonical, reader);
  return {
    reader,
    events: () => [...bySession.values()].flat(),
    eventsBySession: bySession,
    appendEvent(sessionId: string, input: Parameters<SessionWriter['append']>[0]) {
      const events = bySession.get(sessionId) ?? [];
      bySession.set(sessionId, events);
      const built = buildStoredEvent(sessionId, events.length + 1, input);
      if (built.ok === false) throw new Error((built as { message: string }).message);
      events.push(built.event);
      return built.event;
    },
    /** Seed an already-built event verbatim (fixtures that need exact ids/seqs/timestamps). */
    seedEvent(event: StoredEvent) {
      const events = bySession.get(event.session_id) ?? [];
      bySession.set(event.session_id, events);
      events.push(event);
      return event;
    },
    close: () => { readersByRoot.delete(canonical); restoreReader(); restoreFactory(); },
  };
}

export type MemoryPostgresStore = ReturnType<typeof installMemoryPostgresStore>;

/** Resolve only an explicitly installed test store; never falls back to production selection. */
export function memoryPostgresEventReader(root: string): EventReader {
  const reader = readersByRoot.get(path.resolve(root));
  if (reader === undefined) throw new Error(`TEST_STORE_NOT_INSTALLED: ${root}`);
  return reader;
}
