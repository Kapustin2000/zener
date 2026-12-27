// harness/scheduler/loop.ts — dependency-aware scheduler loop (S3).
// Erasable-types only. Implements the scheduler contract:
//   1. plan() -> take runnable_now bounded by max_safe_concurrency.
//   2. ONE reserved Herdr tab per running node; no two nodes share a tab.
//   3. Launch with EXPLICIT provider/model/thinking as an argv array.
//   4. EVERY planner decision (incl. each blocked node's reason code) is
//      recorded into the Store via the Recorder — never only in memory.
//   5. Child lifecycle tracked via pi-intercom parsing. Malformed message =>
//      retryable TASK failure, NEVER contact_unknown. Contact loss stays a
//      separate detection-only condition (no heartbeat/lease/token here).
//   6. Slot released ONLY after `verified`, never merely at `completed`.
//   7. Re-plan after EVERY completion or failure; a failed child frees its
//      slot so a different ready node starts.
//
// Injectable for tests: executor, clock, verify hook, and a fake intercom
// source. Never spawns a real child or a real Herdr tab in tests.

import {
  transition,
} from '../core/task.ts';
import type { Recorder } from '../core/recorder.ts';
import type { Env } from '#src/store/adapters/postgres-connection.ts';
import { inheritedEnv } from '#src/config/env.ts';
import type { HierarchyReference, TaskRecord } from '../core/types.ts';
// US014 usage call-site (usage-gap.md Edit 3): the scheduler records each
// verified child's REAL Pi-session usage at terminal time. The DEFAULT recorder
// is the real wiring — usage recording is wired, never an opt-in seam whose
// absence would silently disable it (the IA-005 never-called pattern).
import { recordLaunchUsage } from '#src/store/guard/usage-wiring.ts';
import type { LaunchUsageInput, LaunchUsageResult } from '#src/store/guard/types.ts';
import { recordingIntercomSource } from '#src/communication/intercom/recording-intercom-source.ts';
import type { Admission } from '#src/communication/intercom/intercom.ts';
import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import { closeRecordedTab } from '#src/runtime/telemetry/pane-events.ts'; // PANE-EMIT: pane lifecycle EVIDENCE ONLY
import type {
  TaskNode, Plan, ReasonCode,
  PlannerFn, PlannerGate, StoreWriteFailureCounter, SchedulerResult,
} from './types.ts';
// types-split C1 shims: the planner/result contract types MOVED to
// ./types.ts (shim inventory there); this re-export keeps importers outside
// src/orchestration/schedule/ unchanged.
export type { PlannerFn, PlannerGate, StoreWriteFailureCounter, SchedulerResult } from './types.ts';
import {
  MAX_CONCURRENCY_DEFAULT, MAX_CONCURRENCY_MIN, MAX_CONCURRENCY_MAX,
} from './types.ts';
import { createAttemptSupervisor, type AttemptLive, type AttemptEvidenceSource } from '#src/orchestration/dispatch/attempt/attempt-supervisor.ts';
import { makeDefaultVerifier, type VerifyOutcome } from '#src/orchestration/dispatch/runner/index.ts';
import { handleTerminal as handleTerminalExtracted } from '#src/orchestration/dispatch/attempt/completion.ts';
import { plan as plannerPlan } from './planning/planner.ts'; // S2's planner (may land after the loop)
import { runDecisionTick } from './planning/decision-tick.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import type { EventReader } from '#src/store/event-store/types.ts';
import { launchOne as launchOneExtracted } from '#src/orchestration/dispatch/attempt/launch.ts';
import { routeProtocolMessage, routeProtocolEof } from '#src/orchestration/dispatch/attempt/protocol-routing.ts';
import { runLoop } from './run-loop.ts';
import { ackOperatorMessage, readPendingMessages, MailboxError, type OperatorMessage } from '#src/communication/mailbox/operator-mailbox.ts';
import { resolveEffectiveCap } from './admission/cap.ts';
import {
  occupiedLaunchSlots, readLivePaneIds, type OccupancyCensus,
} from './admission/census.ts';
import { boundedOneLine } from './text.ts';
import { withAdmissionLock, AdmissionLockTimeoutError } from './admission/lock.ts';
import { readStoreEventsForAdmission } from './admission/store-read.ts';
import { rehydrateSchedulerEscalations } from './escalation.ts';
import type { IntercomMessage, IntercomSource } from './ports.ts';

export interface CapacityServiceHook {
  readonly start?: () => Promise<unknown> | unknown;
  readonly wake: () => Promise<unknown> | unknown;
  readonly setDispatch?: (dispatch: (task: { readonly taskId: string }) => Promise<void> | void) => void;
}

export class SchedulerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SchedulerError';
  }
}

// --- Injectable planner ----------------------------------------------------
// planner.ts (S2) owns the canonical implementation; the loop depends on the
// contract shape only, so tests can supply deterministic plans.
// (PlannerFn/PlannerGate moved to ./types.ts — C1 types-split, shim above.)

// Canonical default: S2's pure planner with default options. Injectable in
// tests via `plan`.
// SCHED-FIX: the loop now feeds the planner the REAL set of running task ids
// so the PATH_CONFLICT gate is reachable under the default wiring. When
// defaultPlanner is invoked standalone (no `running` argument), running is
// derived from node statuses — the same field the loop itself maintains.
// US014-T42: a supplied gate forwards provider unavailability as the planner's
// routeQuotaExhausted predicate, so PROVIDER_CAPACITY decisions carry the
// planner's own evidence trail (planner_decision provider predicate).
export const defaultPlanner: PlannerFn = (nodes, running, cap, gate) =>
  plannerPlan(nodes, {
    cap,
    running: running ?? nodes.filter((n) => n.status === 'running').map((n) => n.task_id),
    ...(gate?.providerUnavailable !== undefined ? { routeQuotaExhausted: gate.providerUnavailable } : {}),
  });

/** Build the declared-command verifier for a scheduler graph. */
export function defaultVerifierForNodes(nodes: readonly TaskNode[]) {
  const declared = new Map(nodes.map((node) => [
    node.task_id,
    node.check_command === undefined ? undefined : { argv: node.check_command },
  ]));
  return makeDefaultVerifier(declared);
}

// --- Options / result ------------------------------------------------------

// TIMING-BOUNDS: default admission deadline. What this bound bounds and the
// headroom reasoning are documented on SchedulerOptions.admissionTimeoutMs.
export const DEFAULT_ADMISSION_TIMEOUT_MS = 120_000;

export interface SchedulerOptions {
  nodes: TaskNode[]; // loop mutates `status`/`blocker` fields only
  plan: PlannerFn;
  recorder: Recorder;
  /** Connection env for the cross-process `pg_advisory_lock` admission lock. Default: inheritedEnv(). */
  dbEnv?: Env;
  /** Optional explicit read port for tests/embedders; production resolves authority per read. */
  eventReader?: Pick<EventReader, 'listSessions' | 'readCommitted'>;
  /**
   * Optional declared hierarchy provenance for scheduler-launched agents.
   * The scheduler has no implicit hierarchy source; absent means ABSENT, not
   * a value derived from task identity, labels, or filenames.
   */
  hierarchy?: HierarchyReference;
  /** Legacy construction seam; wrapped immediately by HerdrRuntimeGateway. */
  executor: unknown;
  runtime?: RuntimeGateway;
  /** Parent stdin/relay source. Messages observed here are parent_relay. */
  intercom: IntercomSource;
  /** Existing pi-intercom broker delivery seam for operator messages. */
  mailboxChannel?: import('#src/communication/mailbox/operator-mailbox.ts').IntercomDeliveryChannel;
  /** Optional per-child source factory. Messages observed here are pane_output. */
  paneOutputSource?: (pane_id: string) => IntercomSource;
  /** Optional root for per-task append-only protocol files. */
  protocolDir?: string;
  workspace: string;
  cwd: string;
  promptPath: (task_id: string) => string;
  /**
   * item A2 (composition-v2 Phase 2, scheduled path): when supplied, each
   * attempt reads its leaf agent definition file (`agentFile`) and launches
   * via spawn-v2 — see launch.ts's `LaunchDependencies.resolveLeafAgent`
   * doc for the full contract. Absent keeps every attempt on the legacy
   * "Read <brief> in full" launch, byte-identical to before this option
   * existed.
   */
  resolveLeafAgent?: (agentFile: string) => Promise<import('#src/gateway/spawn/types.ts').AgentDefinition>;
  /** This task's agent definition file (TaskRequest.agentFile, else the wave default), or null. */
  agentFile?: (task_id: string) => string | null;
  /**
   * item A2: per-task ALREADY-COMPOSED spawn-v2 evidence — set when the CLI
   * caller resolved+wrote this task's S/U before calling `startRun` (see
   * `LaunchDependencies.precomposed`'s doc, launch.ts). Wins over
   * `resolveLeafAgent` for a task it covers.
   */
  precomposed?: (task_id: string) => {
    systemPromptPath: string; taskCardPath: string;
    systemPromptHash: string; taskCardHash: string; agentName: string;
  } | undefined;
  clock?: () => number;        // epoch ms; default Date.now
  nowIso?: () => string;       // wall clock for records; default new Date().toISOString()
  /**
   * US014-T42: the EXPLICIT max_concurrency input (integer 1..18). Validated
   * fail-closed before anything is recorded or launched: 0, negatives, values
   * above 10, and non-integers are refused with a named code — never clamped.
   * When omitted together with maxSafeConcurrency the effective cap is the
   * policy default 10. Requested-vs-effective evidence is recorded in the
   * Store on every run_start.
   */
  maxConcurrency?: number;
  maxSafeConcurrency?: number; // legacy ceiling option; same 1..18 contract (default handled below)
  /**
   * US014-T42 item 5: provider capacity/backpressure predicate. true => this
   * node's provider route is unavailable or quota-exhausted. The predicate is
   * FORWARDED to the planner, which is the ONLY capacity classifier
   * (SCHEDULER-CONTRACT RULING 2); a true verdict surfaces as a
   * PROVIDER_CAPACITY decision and the node is never launched — no pane is
   * created for an agent that would die with `auth unavailable`.
   * Pure over `events`: the loop reads the store ONCE per tick (awaited) and
   * the planner gets a synchronous closure over that snapshot.
   */
  providerUnavailable?: (node: TaskNode, events: readonly StoredEvent[]) => boolean;
  /**
   * US014-T46: live runtime pane reader for occupancy reconciliation (the
   * admission gate, the run-start census, and the deadlock guard all read the
   * LIVE pane set through it). Defaults to reading `pane list` through
   * `executor` — one runtime path. A THROW here is FAIL-CLOSED: admission
   * defers with a named PANE_UNAVAILABLE reason; it is never degraded into an
   * empty (always-admit) live set.
   */
  listPanes?: () => Promise<unknown[]>;
  /**
   * REQUIRED verification hook (VERIFY-HOOK;: default
   * verification must be explicit/fail-closed — `() => true` is not an
   * acceptable production default). There is NO fallback: omitting it is a
   * compile-time error for TS callers, following the intercom-recorder
   * precedent (2f946f3: required dependency, no fallback), plus a named
   * runtime guard because strip-types erases types at runtime.
   *
   * Fail-closed: ONLY a returned `true` is a positive verdict. `false`, any
   * non-true value, or a thrown error is NOT verified (a throw propagates;
   * nothing gets marked verified). Legibility: "the verifier said no" and
   * "no verifier ran" are different facts and are persisted differently
   * (unverified_reason: 'verifier_rejected' vs 'verifier_not_run').
   * This hook wires the contract; it does not define what counts as proof —
   * each caller names its own policy here, explicitly.
   */
  verify: (node: TaskNode, record: TaskRecord) => Promise<boolean> | boolean;
  /** Optional outcome accessor paired with verify, for truthful reason codes. */
  verificationOutcome?: (task_id: string) => VerifyOutcome | undefined;
  protectedTabIds?: readonly string[];
  /**
   * Admission deadline: max ms from a child's launch to its first verified
   * protocol message (ADMISSION). This bounds the ADMISSION PROTOCOL STEP —
   * a step with a measured real-world floor (pi boot + context + skills:
   * 9.0s / 9.3s / 11.0s on this machine, DOGFOOD-REAL, n=3) — NOT raw
   * process liveness. Default 120_000ms: >10x headroom over the worst
   * observed boot, absorbing a full concurrent wave's CPU contention
   * (RULING 3: 4-6 concurrent boots), while still bounding failure
   * detection for a genuinely dead child. The previous default of 5000ms
   * was tuned against test doubles that answer instantly — the double was
   * more capable than the real dependency — and expired before any real
   * child could speak (DOGFOOD-REAL D1). Post-admission silence is
   * deliberately NOT bounded by this option: children legitimately think
   * for minutes, and a silence ceiling there would be invented liveness
   * infrastructure (declined repeatedly; zero contact-loss events in the
   * corpus). Unbounded admission waiting is equally not the fix: the bound
   * stays, injectable, and expiry is a retryable TASK failure.
   */
  admissionTimeoutMs?: number;
  storeWriteFailures?: StoreWriteFailureCounter;
  /**
   * US014 usage call-site (usage-gap.md Edit 3): records ONE verified child's
   * Pi-session usage at terminal time. DEFAULTS TO THE REAL `recordLaunchUsage`:
   * this seam exists so tests can inject fakes (never the real ~/.pi sessions),
   * NOT so a caller can switch recording off. The recorder is EVIDENCE about
   * the run, never a gate on it: a throw is persisted as an integrity_condition
   * (scope usage_record_error) and must never alter the task's terminal
   * outcome, its failure-class truth, or the pane reclaim.
   */
  recordUsage?: (input: LaunchUsageInput) => Promise<LaunchUsageResult>;
  stderr?: (message: string) => void;
  /** Explicit opt-in to the runtime capacity caller; absent means legacy behavior. */
  capacityService?: { enabled: boolean; service: CapacityServiceHook };
  /** Observe-only broker admission hook; it cannot gate or alter a launch. */
  observeAdmission?: (input: { readonly task_id: string; readonly run_id: string; readonly event_id: string }) => void;
  /**
   * TASK W3: execution <-> taskmgr truth link. Called at every terminal outcome (verified,
   * failed retry/final, killed); a no-op for a task id that does not exist in the taskmgr
   * schema (see execution-truth-link.ts's header). Absent means no taskmgr write, matching the
   * legacy behavior for any caller that does not construct one (e.g. a bare embedder run).
   */
  taskmgrTruthLink?: (input: import('#src/gateway/taskmgr/execution-truth-link.ts').TaskmgrTruthLinkInput) =>
    Promise<import('#src/gateway/taskmgr/execution-truth-link.ts').TaskmgrTruthLinkResult>;
}

// StoreWriteFailureCounter/SchedulerResult (the run's result surface) moved
// to ./types.ts — C1 types-split, shim above.

// --- Internals -------------------------------------------------------------

type EvidenceSource = AttemptEvidenceSource;
type Live = AttemptLive & { admission?: Admission };

interface SourceBinding {
  source: IntercomSource;
  evidenceSource: EvidenceSource;
  task_id?: string;
}

const PROTECTED_DEFAULT: readonly string[] = [];

export async function runScheduler(o: SchedulerOptions): Promise<SchedulerResult> {
  // VERIFY-HOOK: the verify hook is REQUIRED. The type makes omission a
  // compile-time error for TS callers; strip-types erases types at runtime,
  // so this guard names the missing contract immediately instead of letting
  // an untyped caller crash mid-loop. Fail-closed: no default exists.
  if (o.verify === undefined) {
    throw new SchedulerError('runScheduler: verify hook is required (no default verification exists)');
  }
  // US014-T42: the explicit max_concurrency input is validated BEFORE anything
  // is recorded or launched. An invalid value is a named, fail-closed refusal
  // (SchedulerError), never a clamp: 0 must not become 1, 16 must not become
  // 15, "four" must not become 4.
  const capResolution = resolveEffectiveCap({
    maxConcurrency: o.maxConcurrency,
    maxSafeConcurrency: o.maxSafeConcurrency,
  });
  if (capResolution.ok === false) {
    throw new SchedulerError(`max_concurrency refused: ${capResolution.code}: ${capResolution.detail}`);
  }
  const effectiveCap = capResolution.effective;
  const clock = o.clock ?? Date.now;
  const nowIso = o.nowIso ?? (() => new Date().toISOString());
  const verify = o.verify;
  const admissionTimeoutMs = o.admissionTimeoutMs ?? DEFAULT_ADMISSION_TIMEOUT_MS;
  const protectedTabs = o.protectedTabIds ?? PROTECTED_DEFAULT;
  const byId = new Map<string, TaskNode>(o.nodes.map((n) => [n.task_id, n]));
  rehydrateSchedulerEscalations(o.nodes, await readStoreEventsForAdmission(o.eventReader));
  const running = new Map<string, Live>();
  const completed: string[] = [];
  const failed: string[] = [];
  const unverified: string[] = [];
  let plans = 0;
  let launches = 0;

  const storeWriteFailures = o.storeWriteFailures ?? { count: 0 };
  // US014 usage call-site: the real wiring is the DEFAULT — an un-injected
  // scheduler records usage; a missing injection must never silently disable
  // it (the exact IA-005 "delivered but never called" defect this call site
  // exists to fix).
  const recordUsage = o.recordUsage ?? recordLaunchUsage;
  const stderr = o.stderr ?? ((message: string) => process.stderr.write(`${message}\n`));
  // Mailbox input is deliberately observational: it never changes planning,
  // admission, routing, or task state. The run id is read from the loop's
  // persisted run_start evidence because Recorder keeps its options private.
  const mailboxApplied = new Set<string>();
  const mailboxSurfaced = new Set<string>();
  let cachedMailboxRunId: string | null | undefined;
  const mailboxRunId = async (): Promise<string | null> => {
    if (cachedMailboxRunId !== undefined) return cachedMailboxRunId;
    // Scope to THIS recorder session. The store contains many runs and shards;
    // selecting the first corpus-wide run_start can bind and irreversibly ack
    // another run's mailbox.
    const runStart = (await o.recorder.readCommitted())
      .find((event) => event.event_type === 'run_start' && typeof event.run_id === 'string');
    cachedMailboxRunId = runStart?.run_id ?? null;
    return cachedMailboxRunId;
  };
  const processMailbox = async (): Promise<void> => {
    const runId = await mailboxRunId();
    if (runId === null) return;
    let pending: OperatorMessage[];
    try {
      pending = await readPendingMessages({}, runId);
    } catch (error) {
      stderr(`operator mailbox read failure: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const message of pending) {
      if (mailboxApplied.has(message.message_id)) continue;
      // Orchestrator messages are only surfaced to this stream. This is not
      // agent delivery, so the historical `applied` overclaim is superseded.
      if (message.target !== 'pi') {
        stderr(`operator message ${message.message_id}: ${message.text}`);
        mailboxSurfaced.add(message.message_id);
        try { await ackOperatorMessage({}, { runId, messageId: message.message_id, status: 'surfaced' }); } catch (error) {
          if (error instanceof MailboxError && error.code === 'already_applied') continue;
          stderr(`operator mailbox ack failure: ${error instanceof Error ? error.message : String(error)}`);
        }
        continue;
      }
      const session = message.pi_session_id;
      const addressable = session !== undefined && (await o.recorder.readCommitted()).some((event) => event.correlation.run_id === runId && event.correlation.child_session_id === session);
      if (!addressable) { stderr(`operator mailbox refused: unaddressable_session ${session ?? '(missing)'}`); continue; }
      if (o.mailboxChannel === undefined) { stderr(`operator mailbox unavailable: pi-intercom channel unavailable`); continue; }
      void mailboxSurfaced;
      try {
        const receipt = await o.mailboxChannel.send({ run_id: runId, session_id: session!, text: message.text, message_id: message.message_id });
        const observed = receipt !== null && receipt !== undefined && (receipt.received === true || receipt.injected === true);
        const sourceId = receipt?.source_event_id ?? null;
        const delivery = { capability: observed ? 'socket_delivered' as const : 'unknown' as const, exactly_once: false as const, source_event_id: sourceId };
        await ackOperatorMessage({}, { runId, messageId: message.message_id, status: observed ? 'applied' : 'delivered_unconfirmed', delivery });
      } catch (error) { stderr(`operator mailbox delivery failure: ${error instanceof Error ? error.message : String(error)}`); }
    }
  };
  const reportStoreWriteFailure = (operation: string, error: unknown): void => {
    storeWriteFailures.count += 1;
    stderr(`store write failure during ${operation}: ${error instanceof Error ? error.message : String(error)}`);
  };

  // Intercom persistence is observability only: a broken Store must not alter
  // message delivery, scheduling, or reason codes. The source decorator still
  // owns the recording seam, while this facade makes its append non-fatal.
  // Carry the run_id learned from an admission onto later terminal messages;
  // their wire text does not repeat that id.
  const observedChildRuns = new Map<string, string>();
  const nonFatalRecorder = new Proxy(o.recorder, {
    get(target, property, receiver) {
      if (property !== 'record') return Reflect.get(target, property, receiver);
      // Async so a Recorder rejection (after the E1 flip) is caught below too;
      // until then target.record still runs synchronously inside the try.
      return async (...args: Parameters<Recorder['record']>): Promise<Awaited<ReturnType<Recorder['record']>>> => {
        const input = args[0];
        const taskId = input.task_id ?? input.correlation?.task_id;
        const correlatedRunId = input.correlation?.run_id;
        if (taskId !== undefined && correlatedRunId !== undefined) {
          observedChildRuns.set(taskId, correlatedRunId);
        }
        const runId = correlatedRunId ??
          (taskId === undefined ? undefined : observedChildRuns.get(taskId));
        const terminalPayload = input.payload;
        try {
          return await target.record({ ...input, payload: terminalPayload, ...(runId === undefined ? {} : { run_id: runId }) });
        } catch (error) {
          reportStoreWriteFailure('record', error);
          return null as never;
        }
      };
    },
  }) as Recorder;
  const rawIntercom = o.intercom;
  const recordedSource = (raw: IntercomSource, evidenceSource: EvidenceSource, task_id?: string): SourceBinding => {
    const recorded = recordingIntercomSource(raw, nonFatalRecorder, {
      direction: 'child_to_parent',
      session_id: o.recorder.session_id,
      task_id,
    });
    return {
      evidenceSource,
      task_id,
      source: {
        ...recorded,
        // Closure is a channel fact, not a message: forward the raw source's
        // closed() past the recording decorator (which only wraps next()).
        closed: (): boolean => raw.closed?.() ?? false,
      },
    };
  };
  const relayBinding = recordedSource(rawIntercom, 'parent_relay');
  const bindings: SourceBinding[] = [relayBinding];
  const paneBindings = new Map<string, SourceBinding>();
  const pending = new Map<SourceBinding, Promise<{ binding: SourceBinding; message: IntercomMessage | null }>>();
  const sourceFailures = new Set<SourceBinding>();
  const removePaneBinding = (task_id: string): void => {
    const binding = paneBindings.get(task_id);
    if (!binding) return;
    paneBindings.delete(task_id);
    const index = bindings.indexOf(binding);
    if (index >= 0) bindings.splice(index, 1);
    pending.delete(binding);
    sourceFailures.delete(binding);
  };
  const observe = (binding: SourceBinding): void => {
    if (pending.has(binding) || sourceFailures.has(binding)) return;
    const request = binding.source.next(() => true)
      .then((message) => ({ binding, message }))
      .catch((error: unknown) => {
        sourceFailures.add(binding);
        stderr(`intercom source failure${binding.task_id === undefined ? '' : ` for ${binding.task_id}`}: ${error instanceof Error ? error.message : String(error)}`);
        return { binding, message: null };
      });
    pending.set(binding, request);
  };
  const observeNext = async (): Promise<{ binding: SourceBinding; message: IntercomMessage | null } | null> => {
    for (const binding of bindings) observe(binding);
    if (pending.size === 0) return null;
    const result = await Promise.race(pending.values());
    pending.delete(result.binding);
    return result;
  };

  // US014-T42: requested-vs-effective cap evidence at run start, plus the
  // cross-path occupancy census — a reader can see what was asked, what is
  // enforced, and how many slots were already held by OTHER launch paths.
  // US014-T46: the census is LIVE-reconciled evidence, never a raw count of
  // non-terminal records (the :125 lockout). The read is best-effort HERE
  // (evidence, not the gate): when the runtime cannot be read the run_start
  // records runtime_unreadable instead of an invented occupied count — the
  // GATE itself still fails closed per launch (PANE_UNAVAILABLE deferral).
  const runtime = o.runtime ?? new HerdrRuntimeGateway({ executor: o.executor as never, protectedTabIds: o.protectedTabIds ?? [] });
  let startCensus: OccupancyCensus | null = null;
  let startRuntimeUnreadable: string | null = null;
  try {
    startCensus = occupiedLaunchSlots(
      await readStoreEventsForAdmission(o.eventReader),
      { excludeTaskIds: [...running.keys()], livePaneIds: await readLivePaneIds(runtime) },
    );
  } catch (e) {
    startRuntimeUnreadable = boundedOneLine(e instanceof Error ? e.message : String(e), 256);
  }
  await o.recorder.runStart({
    scope: 'scheduler_loop', nodes: o.nodes.map((n) => n.task_id).sort(),
    concurrency: {
      requested: capResolution.requested,
      effective: effectiveCap,
      source: capResolution.source,
      range: `${MAX_CONCURRENCY_MIN}..${MAX_CONCURRENCY_MAX}`,
      ...(startCensus === null
        ? { runtime_unreadable: startRuntimeUnreadable }
        : {
            occupied: startCensus.count,
            free: Math.max(0, effectiveCap - startCensus.count),
            occupancy: {
              backed: startCensus.count - startCensus.unbacked_count,
              stale: startCensus.stale_count,
              unbacked: startCensus.unbacked_count,
            },
          }),
    },
  });

  const failTask = createAttemptSupervisor({
    byId, running, failed, unverified,
    recorder: o.recorder, runtime, verify, nowIso,
    protectedTabs, parentSessionId: o.recorder.session_id, promptPath: o.promptPath,
    taskmgrTruthLink: o.taskmgrTruthLink,
  });

  // US014-T42: per-tick admission-gate deferrals (cap reached under the
  // cross-process admission lock). These are scheduling choices, NOT launch
  // failures: each carries a named decision (CONSERVATIVE_DEFAULT for a full
  // cap, PANE_UNAVAILABLE for an unreadable runtime) into the tick's recorded
  // planner_decision, and a tick that makes no other progress and defers
  // everything is the deadlock guard's business.
  let lockDeferrals: Array<{ id: string; code: ReasonCode; detail: string }> = [];
  let currentTickActionEventIds: string[] | null = null;

  const launchOne = async (id: string): Promise<void> => {
    const node = byId.get(id);
    if (!node) throw new SchedulerError(`plan returned unknown task ${id}`);
    await launchOneExtracted({
      id, node, recorder: o.recorder, runtime, workspace: o.workspace, cwd: o.cwd,
      promptPath: o.promptPath, protocolDir: o.protocolDir, nowIso, clock, effectiveCap,
      capResolution: { requested: capResolution.requested, source: capResolution.source },
      protectedTabs, hierarchy: o.hierarchy,
      readLivePaneIds, occupiedLaunchSlots,
      readStoreEventsForAdmission: async () => await readStoreEventsForAdmission(o.eventReader),
      dbEnv: o.dbEnv ?? inheritedEnv(),
      resolveLeafAgent: o.resolveLeafAgent,
      taskAgentFile: o.agentFile === undefined ? null : o.agentFile(id),
      precomposed: o.precomposed?.(id),
      withAdmissionLock,
      isAdmissionLockTimeout: (error) => error instanceof AdmissionLockTimeoutError,
      running, lockDeferrals, reportStoreWriteFailure, failTask,
      paneOutputSource: o.paneOutputSource,
      recordedSource: (raw, source, taskId) => recordedSource(raw as IntercomSource, source, taskId),
      bindings, paneBindings, onLaunch: (admission) => {
        launches += 1;
        currentTickActionEventIds?.push(admission.event_id);
        // The Store has already admitted this task. Observation is deliberately
        // detached and fail-open: broker latency/down state cannot change the
        // real launch outcome.
        try {
          if (admission.run_id !== undefined) {
            o.observeAdmission?.({ task_id: id, run_id: admission.run_id, event_id: admission.event_id });
          }
        } catch (error) {
          stderr(`observe admission hook failed open: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    });
  };

  const handleTerminal = async (id: string, live: Live, summary: string, evidenceSource: EvidenceSource): Promise<void> => {
    const node = byId.get(id)!;
    await handleTerminalExtracted({
      id, node, live, summary, evidenceSource,
      recorder: o.recorder, verify, verificationOutcome: o.verificationOutcome,
      nowIso,
      reclaim: () => closeRecordedTab(o.recorder, {
        task_id: id,
        run_id: live.record.run_id,
        session_id: live.record.session_id,
      }, live.tab_id, protectedTabs, { runtime }),
      recordUsage, cwd: o.cwd, completed, running, unverified,
      failTask: async (taskId, taskLive, opts) => failTask(taskId, taskLive, opts),
      removePaneBinding,
      taskmgrTruthLink: o.taskmgrTruthLink,
    });
  };

  const unknownTaskFor = (detail: string): string | null => {
    // Best effort: derive the task from the running set when the message omits it.
    void detail;
    return running.size === 1 ? [...running.keys()][0]! : null;
  };

  // Route a message to its task even when the envelope omits task_id: the wire
  // payload itself names the task for admission/progress/completion messages.
  const taskIdOfMessage = (msg: IntercomMessage): string | null => {
    if (msg.task_id !== null) return msg.task_id;
    for (const tokenRe of [/task_id=([A-Za-z0-9][A-Za-z0-9_-]*)/, /^\s*([A-Z0-9][A-Za-z0-9_-]*)\s+(?:step|COMPLETE|ADMISSION)/]) {
      const m = msg.text.match(tokenRe);
      if (m && running.has(m[1]!)) return m[1]!;
    }
    return null;
  };

  const protocolDependencies = {
    byId, running, recorder: o.recorder, nowIso,
    failTask,
    taskIdOfMessage: (msg: IntercomMessage) => taskIdOfMessage(msg),
    unknownTaskFor,
    handleTerminal,
  };

  let observedBinding: SourceBinding | null = null;
  // protocolIntercom carries this origin tag from the source it already knows;
  // never infer protocol provenance from message shape, timing, or task id.
  let observedEvidenceSource: EvidenceSource = 'parent_relay';
  o.capacityService?.service.setDispatch?.(async (task) => launchOne(task.taskId));
  if (o.capacityService?.enabled === true) await o.capacityService.service.start?.();
  return runLoop({
    nodes: o.nodes, running, completed, failed, unverified, recorder: o.recorder,
    // The shard belongs to the run (US014-T37): the owning Recorder's own
    // session_id IS this scheduler run's correlation run_id at every
    // admission call site (orchestrator-admission.ts, local-harness.ts
    // `scheduled()`, the wave2 system-test driver). Feeding it through here
    // lets run-loop.ts's schedulerPaneId() tell the scheduler's own recorded
    // pane_assigned apart from a child's (always correlated under
    // `sched-<task_id>`, never this value).
    schedulerRunId: o.recorder.session_id,
    storeWriteFailures, capResolution, plans, launches, getLaunches: () => launches, lockDeferrals,
    admissionTimeoutMs, clock,
    tick: async () => {
      // Read between scheduler ticks. The reader is synchronous/non-blocking
      // from the scheduler's perspective and all mailbox failures are isolated.
      await processMailbox();
      const runningAtTick = [...running.keys()];
      const activeStates = new Map<string, string>();
      for (const id of runningAtTick) {
        const live = running.get(id);
        if (live) activeStates.set(id, live.record.state);
      }
      currentTickActionEventIds = [];
      try {
        return await runDecisionTick({
          nodes: o.nodes, runningAtTick, effectiveCap,
          providerUnavailable: o.providerUnavailable, readEvents: () => readStoreEventsForAdmission(o.eventReader, { strict: true }),
          plan: o.plan, launchOne,
          isRunning: (id) => byId.get(id)?.status === 'running', lockDeferrals,
          recorder: o.recorder, activeStates,
          runningAfterTick: () => [...running.keys()], nowIso,
          launchedActionEventIds: currentTickActionEventIds,
        });
      } finally {
        currentTickActionEventIds = null;
      }
    },
    observeNext: async () => {
      const observed = await observeNext();
      observedBinding = observed?.binding ?? null;
      if (observed === null) return null;
      if (observed.message !== null && observed.message !== undefined) {
        observedEvidenceSource = observed.message.channel === 'protocol_file'
          ? 'protocol_file'
          : observed.binding.evidenceSource;
        const id = taskIdOfMessage(observed.message);
        if (observed.binding.task_id === undefined || id === observed.binding.task_id) {
          return { message: observed.message };
        }
      }
      return { message: null };
    },
    relayClosed: () => rawIntercom.closed?.() ?? false,
    allSourcesClosed: () => bindings.every((binding) =>
      binding === relayBinding || sourceFailures.has(binding) || binding.source.closed?.() === true),
    routeMessage: async (message) => {
      if (observedBinding) {
        await routeProtocolMessage(message as IntercomMessage, observedEvidenceSource, protocolDependencies);
        if (o.capacityService?.enabled === true) await o.capacityService.service.wake();
      }
    },
    routeEof: async () => routeProtocolEof(protocolDependencies),
    failTask: async (id, live, options) => failTask(id, live as Live, options as Parameters<typeof failTask>[2]),
    readDeadlockCensus: async () => {
      try {
        return occupiedLaunchSlots(
          await readStoreEventsForAdmission(o.eventReader),
          { excludeTaskIds: [...running.keys()], livePaneIds: await readLivePaneIds(runtime) },
        );
      } catch { return null; }
    },
  });
}
