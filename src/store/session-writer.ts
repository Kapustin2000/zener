// src/store/session-writer.ts: the ONE way production code opens an event-store
// writer for a session (N7 WRITER C11, design §3c).
//
// Every producer uses this seam. The process composition installs the
// LeasedSessionWriter factory; opening before composition fails closed.
import type { SessionWriter, SessionWriterFactory } from './types.ts';
export type { SessionWriter, SessionWriterFactory } from './types.ts';

// No backend is implicitly installed. The process entry point must compose
// its Postgres store before any producer opens a session writer.
let factory: SessionWriterFactory | null = null;

export async function openSessionWriter(sessionId: string): Promise<SessionWriter> {
  if (factory === null) throw new Error('STORE_COMPOSITION_REQUIRED: Postgres evidence store is not composed');
  return await factory(sessionId);
}

/** Composition only. Returns a disposer that restores the previous factory; null clears it. */
export function setSessionWriterFactory(next: SessionWriterFactory | null): () => void {
  const previous = factory;
  factory = next;
  return () => { factory = previous; };
}
