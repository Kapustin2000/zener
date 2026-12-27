// application/supervision/types.ts — the module's type surface (C1 placement
// rule): every exported type/interface in this module imported by another file
// is declared here; this file contains types only, preserving zero runtime
// change.
//
// SHIM INVENTORY — runs.ts re-exports RunsContext with a type-only shim so
// importers outside the module keep their existing import path.

import type { StoredEvent } from '#src/store/guard/types.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import type { LocalHarnessDeps } from '../../composition/types.ts';

/** Everything the extracted runs/recovery path used to reach through `this`. */
export interface RunsContext {
  readonly now: () => Date;
  /** The committed-prefix evidence read (same discipline as the status command). */
  readonly readEvidenceEvents: () => Promise<StoredEvent[]>;
  /** The composition-required launch gateway (no implicit default). */
  readonly launchGateway: () => RuntimeGateway;
  readonly deps: LocalHarnessDeps;
}
