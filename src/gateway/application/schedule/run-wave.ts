// application/schedule/run-wave.ts — the scheduled wave path, extracted from
// composition/local-harness.ts (design B1, stage 2 of the local-harness split;
// initiative:).
//
// B4 discipline is preserved verbatim: `runScheduler` is called UNCHANGED.
// This module owns the `scheduled()` body and `taskToNode()` mapping plus the
// scheduler-view shaping; everything that used to be an instance member of
// LocalHarness arrives through an explicit `RunWaveContext` (clock, id
// generator port, composition deps, report sink, launch gateway). The
// LocalHarness facade keeps its `scheduled()`/`taskToNode()` members and
// delegates here — no behavior, event-schema, wire-payload, or CLI change.

import type { Recorder } from '#src/orchestration/core/recorder.ts';
import type { StoredEvent } from '#src/store/guard/types.ts';
import {
  runScheduler, defaultPlanner, defaultVerifierForNodes, type StoreWriteFailureCounter,
  type SchedulerResult,
} from '#src/orchestration/schedule/loop.ts';
import { parseMaxConcurrency, resolveEffectiveCap } from '#src/orchestration/schedule/admission/cap.ts';
import { providerBackpressureFromEvents } from '#src/orchestration/schedule/admission/gates.ts';
import { providerProbeUnavailableFromEvents } from '#src/orchestration/dispatch/token-bank/probe-record-events.ts';
import type { TaskNode } from '#src/orchestration/schedule/types.ts';
import { readAgentFile } from '#src/gateway/spawn/agent-file.ts';
import { Db } from '#src/store/index.ts';
import {
  syncTaskmgrExecutionTruth,
  type TaskmgrTruthLinkInput, type TaskmgrTruthLinkResult,
} from '#src/gateway/taskmgr/execution-truth-link.ts';
import { createCapacityService } from '#src/orchestration/control/capacity/capacity-service.ts';
import { createReadyQueue } from '#src/orchestration/control/admission/ready-queue.ts';
import type { QueuedTask } from '#src/orchestration/control/admission/types.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import type {
  RunRequest, TaskRequest, RunOutcome, TaskOutcome, SchedulerRunView, IdGenerator,
} from '../../contract.ts';
import type { LocalHarnessDeps } from '../../composition/types.ts';
import { RunLedger } from '../../composition/run-ledger.ts';

/** Everything the extracted wave path used to reach through `this`. */
export interface RunWaveContext {
  readonly now: () => Date;
  /** The IdGenerator port's run-id half (composition default: `makeRunId`). */
  readonly nextRunId: (now: Date) => string;
  readonly deps: LocalHarnessDeps;
  /** The stderr store-write-failure report sink (rendering stays in the CLI). */
  readonly report: (operation: string, error: unknown) => void;
  /** The composition-required launch gateway (no implicit default). */
  readonly launchGateway: () => RuntimeGateway;
}

export function schedulerViewOf(result: SchedulerResult, storeWriteFailures: number): SchedulerRunView {
  return {
    outcome: result.outcome,
    completed: [...result.completed],
    failed: [...result.failed],
    storeWriteFailures,
    result: result as unknown as Record<string, unknown>,
  };
}

export function taskToNode(t: TaskRequest): TaskNode {
  return {
    task_id: t.taskId,
    feature_id: t.featureId ?? t.taskId,
    dependencies: [...(t.dependsOn ?? [])],
    owned_paths: [...(t.ownedPaths ?? [])],
    required_provider: t.provider,
    required_model: t.model,
    required_thinking: (t.thinking ?? 'low') as 'low' | 'medium' | 'high',
    reversibility: t.reversibility === undefined || t.reversibility === 'reversible' ? 'reversible' : 'irreversible',
    status: 'ready',
    ...(t.verifyCommand === undefined ? {} : { check_command: [...t.verifyCommand] }),
  };
}

// --- scheduler path (B4: runScheduler called UNCHANGED) --------------------

export async function runScheduledWave(ctx: RunWaveContext, req: RunRequest): Promise<RunOutcome> {
  const now = ctx.now;
  const surface = req.surface ?? (req.tasks.length === 1 ? 'spawn' : 'wave');
  const capParsed = parseMaxConcurrency(
    req.maxConcurrency === undefined ? undefined : String(req.maxConcurrency),
  );
  if (capParsed.ok === false) {
    return { kind: 'invalid', reason: `max_concurrency refused: ${capParsed.code}: ${capParsed.detail}` };
  }
  const runId = req.runId ?? ctx.nextRunId(now());
  const session = runId; // the shard belongs to the RUN (US014-T37)
  const nodes: TaskNode[] = req.tasks.map((t) => taskToNode(t));
  const prompts = new Map(req.tasks.map((t) => [t.taskId, t.taskCardPath] as const));
  // Per-task agent definition file: the task's own, else the wave default, else null
  // (launch then refuses the task with AGENT_FILE_INVALID).
  const agentFiles = new Map(req.tasks.map((t) => [t.taskId, t.agentFile ?? req.defaultAgentFile ?? null] as const));
  // item A2: per-task ALREADY-COMPOSED spawn-v2 evidence, when the CLI
  // caller resolved+wrote it before calling startRun (run.ts's single-task
  // `--agent` path, both `--launch-only` and scheduled) — `taskCardPath`
  // carries the task-card (U) path in that case (TaskRequest's own
  // documented contract). Wins over lazy resolveLeafAgent for a task it
  // covers; absent (a taskmgr/wave task) falls through to resolveLeafAgent.
  const precomposed = new Map(req.tasks
    .filter((t) => t.systemPromptPath !== undefined)
    .map((t) => [t.taskId, {
      systemPromptPath: t.systemPromptPath!, taskCardPath: t.taskCardPath,
      systemPromptHash: t.systemPromptHash!, taskCardHash: t.taskCardHash!,
      agentName: t.agentName!,
    }] as const));

  const ledger = new RunLedger();
  const recorder = await ledger.open(
    session,
    () => now().toISOString(),
    {
      agent_id: 'harness-cli',
      host_id: 'localhost',
      productId: req.productId,
      run_id: runId,
      correlation: {
        parent_session_id: req.parentSession,
        child_session_id: session,
        run_id: runId,
        ...(surface === 'spawn' ? { task_id: req.tasks[0]!.taskId } : {}),
      },
    },
  );
  try {
    // Capacity refill is enabled by default. Passing autoRefill: false is
    // the explicit compatibility opt-out. The scheduler owns its initial
    // launches; the service is woken only after terminal evidence and reuses
    // the scheduler's own launch action through the late-bound accessor.
    let capacityHook: { enabled: true; service: ReturnType<typeof createCapacityService> } | undefined;
    if (req.autoRefill !== false) {
      const defaultCap = resolveEffectiveCap({});
      if (defaultCap.ok === false) throw new Error(`${defaultCap.code}: ${defaultCap.detail}`);
      const initialCap = capParsed.defaulted ? defaultCap.effective : capParsed.value;
      const capacityQueue = createReadyQueue(req.tasks.map((t) => ({
        taskId: t.taskId, provider: t.provider, model: t.model,
        dependencies: [...(t.dependsOn ?? [])],
      })));
      const initialReady = capacityQueue.ready().slice(0, Math.min(initialCap, 10));
      for (const task of initialReady) capacityQueue.markInProgress(task.taskId);
      const capacity = createCapacityService({
        queue: capacityQueue,
        recorder,
        ...(ctx.deps.runtimeGateway === undefined ? {} : { runtime: ctx.deps.runtimeGateway }),
        executor: ctx.deps.runtime?.executor,
        listPanes: ctx.deps.runtime?.listPanes,
        dispatch: (_queued: QueuedTask) => {
          throw new Error('capacity dispatch is not bound to the scheduler launch action');
        },
        totalCap: Math.min(initialCap, 10),
        glmCap: Math.min(7, Math.min(initialCap, 10)),
      });
      capacityHook = { enabled: true, service: capacity };
    }
    // Spawn surface: a Store write failure is observable but never fatal to
    // the scheduler outcome (the non-fatal record proxy + counter).
    let recorderForScheduler = recorder;
    let storeWriteFailures: StoreWriteFailureCounter | undefined;
    if (surface === 'spawn') {
      storeWriteFailures = { count: 0 };
      const counter = storeWriteFailures;
      const reportStoreWriteFailure = (operation: string, error: unknown): void => {
        ctx.report(operation, error);
      };
      recorderForScheduler = new Proxy(recorder, {
        get(target, property, receiver) {
          if (property !== 'record') return Reflect.get(target, property, receiver);
          return async (...args: Parameters<Recorder['record']>): Promise<Awaited<ReturnType<Recorder['record']>>> => {
            try { return await target.record(...args); } catch (error) {
              counter.count += 1;
              reportStoreWriteFailure('record', error);
              // Matches the identical non-fatal-record proxy in scheduler/loop.ts:398:
              // record()'s declared type never actually returns null, but this facade
              // deliberately does on a caught store-write failure.
              return null as never;
            }
          };
        },
      }) as Recorder;
    }

    const verifier = defaultVerifierForNodes(nodes);
    // The scheduled surface (this function) always requires an intercom transport;
    // only the separate launchOnly() surface tolerates its absence. A
    // missing one here was already a runtime crash on first scheduler use of it
    // (the field type is IntercomSource, not IntercomSource | undefined) -
    // this just names the invariant instead of failing lazily inside the scheduler.
    if (ctx.deps.intercom === undefined) {
      throw new Error('LocalHarness: scheduled runs require deps.intercom (launch-only runs use launchOnly() instead)');
    }
    const result = await runScheduler({
      nodes,
      plan: defaultPlanner,
      recorder: recorderForScheduler,
      dbEnv: ctx.deps.dbEnv,
      ...(ctx.deps.evidenceReaderPort === undefined ? {} : { eventReader: ctx.deps.evidenceReaderPort }),
      executor: ctx.deps.runtime?.executor,
      runtime: ctx.launchGateway(),
      intercom: ctx.deps.intercom,
      workspace: req.workspace,
      cwd: ctx.deps.cwd,
      ...(req.protocolDir === undefined ? {} : { protocolDir: req.protocolDir }),
      ...(storeWriteFailures !== undefined ? { storeWriteFailures } : {}),
      ...(surface === 'spawn' && ctx.deps.stderr !== undefined ? { stderr: ctx.deps.stderr } : {}),
      promptPath: (id: string) => prompts.get(id)!,
      // item A2: spawn-v2 composition for the scheduled path — enabled iff
      // this request declares a Product (req.productId). No productId (a bare
      // embedder/test request) keeps every attempt on the legacy
      // "Read <brief> in full" launch, byte-identical to before this
      // option existed.
      precomposed: (id: string) => precomposed.get(id),
      ...(req.productId === undefined ? {} : {
        agentFile: (id: string) => agentFiles.get(id) ?? null,
        resolveLeafAgent: ctx.deps.resolveLeafAgent ?? (async (agentFile: string) => await readAgentFile(agentFile, req.cwd)),
        taskmgrTruthLink: ctx.deps.taskmgrTruthLink
          ?? ((input: TaskmgrTruthLinkInput): Promise<TaskmgrTruthLinkResult> =>
            syncTaskmgrExecutionTruth(new Db().kyselyDb, input)),
      }),
      nowIso: () => now().toISOString(),
      maxConcurrency: capParsed.defaulted ? undefined : capParsed.value,
      // Spawn surface: the scheduler gate reconciles against the SAME live
      // runtime reader; wave keeps its historical wiring (pane output source).
      ...(surface === 'spawn' && ctx.deps.runtime?.listPanes !== undefined
        ? { listPanes: ctx.deps.runtime.listPanes }
        : {}),
      ...(surface === 'spawn'
        ? {
            // Pure over the events the loop reads once per tick. A
            // provider is unavailable when EITHER the reservation-based
            // backpressure gate says so OR the probe-then-record signal
            // (design decision 5.2 option c) does — no reservation
            // input required for the probe half; it is the availability
            // signal on its own.
            providerUnavailable: (n: TaskNode, events: readonly StoredEvent[]) =>
              providerBackpressureFromEvents(events, n.required_provider, now().getTime()) !== null ||
              providerProbeUnavailableFromEvents(events, n.required_provider),
          }
        : {}),
      // S15-T4: the pane-output source is wired on BOTH scheduled surfaces.
      // Previously `wave` only, which meant a `spawn` child's protocol
      // messages had NO path from its pane back to the scheduler, so
      // `child_started` could never be observed on the default spawn path
      // (TOMORROW-PLAN :98). The caller decides whether to supply one; the
      // surface no longer suppresses it.
      ...(ctx.deps.paneOutputSource !== undefined
        ? { paneOutputSource: ctx.deps.paneOutputSource }
        : {}),
      verify: verifier.verify,
      verificationOutcome: verifier.outcomeOf,
      ...(capacityHook === undefined ? {} : { capacityService: capacityHook }),
    });
    const view = schedulerViewOf(result, storeWriteFailures?.count ?? result.store_write_failures);
    const tasks: TaskOutcome[] = req.tasks.map((t) => ({
      taskId: t.taskId,
      runId: `sched-${t.taskId}`,
      sessionId: `sess-${t.taskId.toLowerCase()}`,
      scheduler: view,
    }));
    return result.failed.length === 0
      ? { kind: 'completed', runId, tasks }
      : {
          kind: 'failed', runId, tasks,
          failure: { reason: 'scheduler_failure', detail: `failed: ${result.failed.join(',')}` },
        };
  } finally {
    await ledger.close();
  }
}
