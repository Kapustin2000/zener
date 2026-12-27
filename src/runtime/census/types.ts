// Types for the pane census: reconciling RUNTIME panes against ADMITTED
// panes. See pane-census.ts for the logic and its honesty constraints.
// Exported type inventory: pane-census.ts (LiveCensusOptions shim).

import type { HerdrRuntimeGatewayOptions } from '../herdr/types.ts';
import type { RuntimeGateway } from '../ports/runtime-gateway.ts';

export const CENSUS_FINDING_KINDS = [
  'admitted_live', 'admitted_pane_missing', 'out_of_band_agent_pane',
  'non_agent_pane', 'out_of_scope', 'reclaim_unrecorded', 'foreign_scope', 'orphaned_leaf',
] as const;
export type CensusFindingKind = (typeof CENSUS_FINDING_KINDS)[number];

export interface LivePane {
  pane_id: string;
  tab_id?: string;
  agent?: string;
  agent_status?: string;
  cwd?: string;
  workspace_id?: string;
  /** Latest bounded, redacted pane output captured during this census. */
  tail?: readonly string[];
  tail_observed_at?: string;
}

export interface AdmittedPane {
  pane_id: string;
  /** Workspace admission evidence; legacy Herdr ids can also identify it. */
  workspace_id?: string;
  tab_id: string | null;
  run_id: string | null;
  task_id: string | null;
  role: string | null;
  reclaimed: boolean;
  // True when a `run_end` event NAMES this pane in its payload. That is the
  // Store's own positive release evidence for the claim (the only writer is
  // `void-admission`), so the pane's absence is expected, not a gap.
  // Optional for compatibility with existing constructors; absent = false.
  voided?: boolean;
  // recorded_at of the pane_assigned event that (last) claimed this pane, or
  // null when the claim bytes carry no readable timestamp. Presentation-level
  // age splits (cli/commands/census.ts) are derived from this; it changes no
  // classification here. Optional for the same compatibility reason.
  assigned_at?: string | null;
  /** Latest bounded, redacted pane output captured for an admitted live pane. */
  tail?: readonly string[];
  tail_observed_at?: string;
}

export interface CensusFinding {
  kind: CensusFindingKind;
  pane_id: string;
  tab_id: string | null;
  run_id: string | null;
  task_id: string | null;
  agent: string | null;
  detail: string;
  // recorded_at of the pane_assigned claim, present on the two "admitted but
  // not live" kinds (missing / reclaim_unrecorded) so presentation can split
  // fresh gaps from historical ones. Null when the claim carries no readable
  // timestamp; absent on live-side findings.
  assigned_at?: string | null;
  tail?: readonly string[];
  tail_observed_at?: string;
}

export interface CensusReport {
  observed_at: string;
  scope: CensusScope;
  live_pane_count: number;
  admitted_pane_count: number;
  findings: CensusFinding[];
  out_of_band: CensusFinding[];
  missing: CensusFinding[];
  reclaim_unrecorded: CensusFinding[]; // reported, but not a clean-blocking condition
  unattributed?: CensusFinding[];
  viewer_run_id?: string;
  clean: boolean; // true only when there is no integrity finding
}

export interface CensusScope {
  cwd?: string;          // only panes whose cwd equals this are owned by the census
  workspace_id?: string; // optional additional narrowing
}

export interface ReconcileOptions {
  scope?: CensusScope;
  observed_at?: string;
  // Runs already ended. Their absent panes are recording gaps, not live claims.
  terminated_run_ids?: ReadonlySet<string>;
  // Panes the census must not classify as out-of-band even without an admission
  // record — e.g. the operator's own supervising pane. Exemptions are explicit
  // and reported, never inferred silently.
  exempt_pane_ids?: readonly string[];
  /** Viewer identity for per-orchestrator reconciliation; omitted preserves host-wide output. */
  viewer_run_id?: string;
  /** Held orchestrator claims, keyed by run id. */
  claims?: ReadonlyMap<string, readonly string[]>;
  /** Leaf run -> owning orchestrator run, projected from lineage_link. */
  parent_run_by_run?: ReadonlyMap<string, string>;
}

export interface LiveCensusOptions extends ReconcileOptions {
  /** Passed to the default HerdrRuntimeGateway when no `runtime` is injected. */
  herdr?: HerdrRuntimeGatewayOptions;
  /** Runtime port for production composition; raw listPanes is a test compatibility seam. */
  runtime?: Pick<RuntimeGateway, 'listAgents'> & Partial<Pick<RuntimeGateway, 'readAgentOutput'>>;
  // Injected for tests; otherwise reads through runtime (default: HerdrRuntimeGateway).
  listPanes?: (opts?: HerdrRuntimeGatewayOptions) => Promise<unknown[]>;
  /** Optional runtime tail reader; injected for tests and kept out of the dashboard path. */
  readPaneOutput?: (paneId: string) => Promise<string>;
  tailObservedAt?: string;
}
