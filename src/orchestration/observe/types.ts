// src/orchestration/observe/types.ts — Observer v0 types.
//
// The Observer is an EXTERNAL, read-only-except-directives watcher: it never
// mutates orchestrator/leaf task state. It fuses two truth sources (herdr pane
// state, Postgres event/mailbox/taskmgr state) on every check and derives all
// of its own state from the Store, so a restarted Observer loses nothing.
// See docs/architecture/observer/README.md for the ADR this implements.

// v0 implements MAILBOX_UNACKED only; the remaining reason codes are the
// documented follow-up surface (see the ADR's check table) and are listed
// here so config/observation payloads have one closed vocabulary from day one.
// Cross-file type inventory (C1): IdleLeafCensusRecord, IdleRedispatchDeps,
// LeafReportWakeDeps, LeafReportWakeResult,
// ObservationRecordedPayload, PaneTerminalNotice, PaneTerminalPane,
// PaneTerminalSource, PaneTerminalDeps, PokeChannelDeps, and TickDeps live here;
// origin modules retain type-only re-export shims.
import type { resolveOrchestratorTarget } from './target-resolution.ts';
import type { BrokerSenderOptions } from '#src/communication/broker/broker-sender.ts';
import type { PiIntercomSender } from '#src/communication/intercom/intercom-delivery.ts';
import type { agentPrompt } from '#src/runtime/herdr/herdr-cli.ts';
import type { ProviderFailoverMode, ProviderLimitedDeps } from './provider-limited.ts';
import type { PowerGuardDeps } from './power-guard.ts';

export const OBSERVER_REASON_CODES = [
  'LEAF_SILENT_WHILE_WORKING',
  'LEAF_REPORT_OVERDUE',
  'PANE_DEAD_RUN_OPEN',
  'ORCHESTRATOR_SILENT',
  'MAILBOX_UNACKED',
  'SCHEDULE_DUE',
  'DELIVERY_DEAD_LETTER',
  'CENSUS_MISMATCH',
  // option-b step 2: leaf_lifecycle_report processed/isolated marker reason.
  'LEAF_LIFECYCLE_REPORT',
  // follow-mode: the followed-orchestrator-run
  // changed — see follow-resolution.ts.
  'FOLLOW_RUN',
  // T-leaf-report-orchestrator-wake: a recorded leaf_report woke (or was
  // refused for, by workspace binding) the orchestrator — see leaf-report-wake.ts.
  'LEAF_REPORT_WAKE',
  // COMMS C4 watcher (CROSS-RUN-COMMS.md §6 A4/A7, row C4) — see peer-watch.ts:
  // A4 Observer-driven expiry marker, A7 ping-pong operator page (level major),
  // and the pointer-only peer-set wake markers.
  'PEER_EXPIRY',
  'PEER_PING_PONG',
  'PEER_POKE',
  // T07 provider failover: leaves stalled on a provider usage/rate limit — see provider-limited.ts.
  'PROVIDER_LIMITED',
] as const;
export type ObserverReasonCode = (typeof OBSERVER_REASON_CODES)[number];

// 'lifecycle_processed' (option-b step 2): restart-safe processed marker for a
// leaf_lifecycle_report event — see lifecycle-report.ts.
// 'follow_run_changed' (follow-mode): restart-safe marker every time the
// followed orchestrator run changes (including none<->a run) — see
// follow-resolution.ts's currentFollowedRunId.
export const OBSERVER_FINDING_KINDS = ['observation', 'poke', 'notify_operator', 'resolved', 'lifecycle_processed', 'follow_run_changed', 'leaf_report_wake', 'peer_expiry', 'peer_pingpong', 'peer_poke'] as const;
export type ObserverFindingKind = (typeof OBSERVER_FINDING_KINDS)[number];

export const OBSERVER_POKE_CHANNELS = ['pi_intercom', 'herdr_agent_prompt', 'fake'] as const;
export type ObserverPokeChannel = (typeof OBSERVER_POKE_CHANNELS)[number];

export interface ObserverThresholds {
  /** T: tick interval, ms. Default 30_000. */
  intervalMs: number;
  /** N: leaf silence threshold, ms. Default 600_000 (10m). Reserved for LEAF_SILENT_WHILE_WORKING. */
  leafSilenceMs: number;
  /** M: orchestrator silence threshold, ms. Default 300_000 (5m). Reserved for ORCHESTRATOR_SILENT. */
  orchestratorSilenceMs: number;
  /** K: unacked pokes before the escalation is recorded (finding notify_operator). Default 3. */
  pokesBeforeNotify: number;
}

export const DEFAULT_OBSERVER_THRESHOLDS: ObserverThresholds = {
  intervalMs: 30_000,
  leafSilenceMs: 10 * 60 * 1000,
  orchestratorSilenceMs: 5 * 60 * 1000,
  pokesBeforeNotify: 3,
};

/** How the orchestrator's poke target (pane id / pi session) is resolved. */
export interface ObserverTargetConfig {
  /**
   * Explicit run id to scope mailbox/pane reads to — PINNED MODE (debugging
   * only: `observer start --run-id <id>`), unchanged v0 behavior.
   * Undefined = FOLLOW MODE (production default): the run is re-resolved
   * every tick from Store evidence by follow-resolution.ts. See
   * docs/architecture/observer/README.md §Follow vs pinned mode.
   */
  runId?: string;
  /** Override for the orchestrator's herdr pane id. Default: resolved from `pane_lifecycle` (transition=pane_assigned, role=orchestrator) Store evidence for `runId`. */
  paneId?: string;
  /** Override for the orchestrator's pi-intercom session id. Default: unresolved (v0 measured fact — see ADR: no orchestrator pi_session_id is recorded in production today). */
  piSessionId?: string;
}

export interface ObserverConfig {
  thresholds: ObserverThresholds;
  target: ObserverTargetConfig;
  /** When true, poke/notify sends are appended to `fakeSinkPath` instead of a real channel. Smoke/test only — never set in production. */
  fakePokeSink?: string;
  /** T07: what the Observer does about leaves stalled on a provider limit. 'poke' (default) tells the owning orchestrator one line; 'auto' runs `lifecycle failover --scan`; 'off' disables. */
  providerFailover?: ProviderFailoverMode;
}

/** Per-message poke ladder state, entirely re-derived each tick from `observation_recorded` events already in the Store — nothing is held only in memory across restarts. */
export interface PokeLadderState {
  messageId: string;
  attempts: number;
  lastPokeAt: number | null;
  notified: boolean;
  /** True once a `finding: "observation"` row exists for this message — "first seen unacked" fires exactly once, ever, restart-safe. */
  firstSeenObserved: boolean;
  /** True once a `finding: "resolved"` row exists for this message — the ack-after-tracking transition fires exactly once. */
  resolved: boolean;
}

export interface PokeOutcome {
  channel: ObserverPokeChannel;
  sent: boolean;
  error?: string;
}

export interface IdleLeafCensusRecord {
  readonly pane_id: string;
  /** Parent orchestrator run from lineage_link; required for per-run idle accounting. */
  readonly owner_run_id?: string;
  readonly working: boolean;
  readonly terminal: boolean;
  /** T07: leaf status `provider_limited` — limit evidence in its pane/reports. Never counts as working. */
  readonly provider_limited?: boolean;
  readonly last_activity_at?: number;
}

export interface LeafReportWakeDeps {
  /** Absolute path of the workspace this Observer serves. Reports bound elsewhere are refused by name. */
  workspace: string;
  /** Sends one wake for a batch of reports observed together. */
  wake: (report: { reportId: string; reportIds?: string[]; runId: string; taskId: string; taskIds?: string[]; eventId: string; text: string })
    => Promise<{ sent: boolean; channel: ObserverPokeChannel | null; error?: string }>;
  /** Debounce and busy-target policy; production uses 45s / 10m. */
  debounceMs?: number;
  targetWorking?: (runId: string) => Promise<boolean>;
}

export interface LeafReportWakeResult {
  wokenCount: number;
  refusedCount: number;
  failedCount: number;
}

export interface ObservationRecordedPayload {
  finding: ObserverFindingKind;
  reason: ObserverReasonCode;
  run_id: string;
  message_ids: string[];
  attempt: number;
  channel: ObserverPokeChannel | null;
  evidence_refs: string[];
  detail: string | null;
}

export interface PaneTerminalNotice {
  key: string;
  paneId: string;
  runId: string;
  taskId: string;
  ownerRunId: string | null;
  state: string;
  text: string;
}

export interface PaneTerminalPane {
  paneId: string;
  runId: string | null;
  taskId: string | null;
  ownerRunId: string | null;
  taskStatus: string | null;
}

export interface PaneTerminalSource {
  readPanes(): Promise<readonly PaneTerminalPane[]>;
}

export interface PaneTerminalDeps {
  source: PaneTerminalSource;
  notify?: (notice: PaneTerminalNotice & { ownerRunId: string }) => Promise<{ sent: boolean; channel: ObserverPokeChannel | null; error?: string }>;
  fallbackOwnerRunId?: string | null;
}

export interface IdleRedispatchDeps {
  idleAfterMs: number;
  census: () => Promise<readonly IdleLeafCensusRecord[]>;
  /** PRIMARY idle signal (herdr agent_status). When set, replaces the Store-event-only decision. */
  herdr?: import('./herdr-idle.ts').HerdrIdleDeps;
  orchestratorAgentIds?: readonly string[];
}

export interface TickDeps {
  poke?: PokeChannelDeps;
  now?: () => number;
  resolveTarget?: typeof resolveOrchestratorTarget;
  idleRedispatch?: IdleRedispatchDeps;
  leafReportWakes?: LeafReportWakeDeps;
  paneTerminal?: PaneTerminalDeps;
  /** nc-zen-02: dead-leaf-without-event watchdog (herdr pane state x Store silence), wakes the owner. */
  deadLeaf?: import('./dead-leaf.ts').DeadLeafDeps;
  /** T07: provider-limit stall pass (cooldown write + one-line poke or auto failover). */
  providerLimited?: ProviderLimitedDeps;
  /** W42 power guard: 60 s pmset sample + admission state file. Production default wired by loop.ts. */
  powerGuard?: PowerGuardDeps;
}

export interface PokeChannelDeps {
  loadBroker?: (opts?: BrokerSenderOptions) => Promise<PiIntercomSender | undefined>;
  agentPrompt?: typeof agentPrompt;
  writeFakeSink?: (path: string, line: string) => void;
}

export interface ObserverTickResult {
  tickAt: string;
  leader: boolean;
  unackedCount: number;
  poked: readonly { messageId: string; attempt: number; channel: ObserverPokeChannel }[];
  notified: readonly { messageId: string; attempt: number }[];
  /** True when this tick sent an ORCHESTRATOR_SILENT idle nudge (ported from the retired self-watchdog). */
  idleNudged: boolean;
  /** Count of leaf_report events that woke the orchestrator this tick (T-leaf-report-orchestrator-wake). */
  leafReportsWoken: number;
  /** Count of leaf_report events refused this tick for a missing/mismatched workspace binding (named gap, never woken). */
  leafReportsWakeRefused: number;
  /** Follow mode only: the orchestrator run this tick worked against, or null when none is currently admitted+assigned+non-terminal. Pinned mode always reports the pinned run id. */
  followedRunId: string | null;
  /** T07: leaves with provider-limit evidence this tick (present only when the pass is wired). */
  providerLimitedLeaves?: number;
  /** T07: one-line pokes (or auto failover runs) delivered this tick. */
  providerLimitedActions?: number;
  /** W42 power guard: present only when the pass is wired. */
  powerGuard?: { sampled: boolean; paused: boolean; notified: string | null; percent: number | null };
  /** All active runs in follow mode; pinned mode contains its single run. */
  followedRunIds: readonly string[];
}
