// Shim inventory: attempt-supervisor.ts re-exports SchedulerFailureClass, AttemptEvidenceSource, and AttemptLive for importers outside this module (including orchestration/schedule/loop.ts); launch.ts and protocol-routing.ts re-export their moved module contracts for tests and integration callers.
import type { TaskRecord, HierarchyReference } from '#src/orchestration/core/types.ts';
import type { Recorder } from '#src/orchestration/core/recorder.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type { TaskNode, ReasonCode, ConcurrencyEvidence } from '#src/orchestration/schedule/types.ts';
import type { Env } from '#src/store/adapters/postgres-connection.ts';
import type { AgentDefinition } from '#src/gateway/spawn/types.ts';
import type { Admission } from '#src/communication/intercom/intercom.ts';

export type SchedulerFailureClass = 'timeout' | 'crash' | 'invalid_launch' | 'marker_mismatch';
export type AttemptEvidenceSource = 'pane_output' | 'parent_relay' | 'protocol_file';

export interface AttemptLive {
  record: TaskRecord;
  tab_id: string;
  pane_id: string;
  evidenceSource: AttemptEvidenceSource;
  bootedAt: number;
}

export interface IntercomSource {
  next(filter?: (m: { task_id: string | null; text: string; at: number }) => boolean): Promise<{ task_id: string | null; text: string; at: number } | null>;
  closed?(): boolean;
}

export interface LaunchDeferral { id: string; code: ReasonCode; detail: string }
export interface LaunchDependencies {
  node: TaskNode;
  id: string;
  recorder: Recorder;
  runtime?: RuntimeGateway;
  executor?: unknown;
  workspace: string;
  cwd: string;
  promptPath: (task_id: string) => string;
  protocolDir?: string;
  nowIso: () => string;
  clock: () => number;
  effectiveCap: number;
  capResolution: { requested: number | null; source: 'explicit' | 'default' | 'legacy' };
  protectedTabs: readonly string[];
  hierarchy?: HierarchyReference;
  readLivePaneIds: (runtime: RuntimeGateway) => Promise<ReadonlySet<string>>;
  occupiedLaunchSlots(events: readonly unknown[], opts?: { excludeTaskIds?: readonly string[]; livePaneIds?: ReadonlySet<string> }): { count: number; stale_count: number; unbacked_count: number };
  readStoreEventsForAdmission: () => Promise<readonly unknown[]>;
  dbEnv?: Env;
  withAdmissionLock: (dbEnv: Env, fn: () => Promise<'launched' | 'deferred'>) => Promise<'launched' | 'deferred'>;
  isAdmissionLockTimeout: (error: unknown) => boolean;
  paneOutputSource?: (pane_id: string) => IntercomSource;
  running: Map<string, AttemptLive & { admission?: unknown }>;
  lockDeferrals: LaunchDeferral[];
  reportStoreWriteFailure: (operation: string, error: unknown) => void;
  failTask: (id: string, live: AttemptLive | undefined, opts: {
    code: ReasonCode; detail: string; failureClass: 'crash';
  }, attemptedRecord?: TaskRecord | null) => Promise<void>;
  recordedSource: (raw: IntercomSource, evidenceSource: AttemptEvidenceSource, task_id?: string) => unknown;
  bindings: unknown[];
  paneBindings: Map<string, unknown>;
  onLaunch: (admission: StoredEvent) => void;
  resolveLeafAgent?: (agentFile: string) => Promise<AgentDefinition>;
  /** This task's agent definition file (its own, else the wave default), or null when none was given. */
  taskAgentFile?: string | null;
  precomposed?: {
    systemPromptPath: string;
    taskCardPath: string;
    systemPromptHash: string;
    taskCardHash: string;
    agentName: string;
  };
}

export interface ProtocolMessage {
  task_id: string | null;
  text: string;
  at: number;
  channel?: 'protocol_file';
}

export type ProtocolLive = AttemptLive & { admission?: Admission; pi_session_id?: string; admission_source?: 'pi_hook' };
export interface ProtocolRoutingDependencies {
  byId: Map<string, TaskNode>;
  running: Map<string, ProtocolLive>;
  recorder: Recorder;
  nowIso: () => string;
  failTask: (id: string, live: ProtocolLive | undefined, opts: {
    code: ReasonCode;
    detail: string;
    malformed?: boolean;
    failureClass: SchedulerFailureClass;
  }) => Promise<void>;
  taskIdOfMessage: (msg: ProtocolMessage) => string | null;
  unknownTaskFor: (detail: string) => string | null;
  handleTerminal: (id: string, live: ProtocolLive, summary: string, evidenceSource: AttemptEvidenceSource) => Promise<void>;
}
