// application/launch/launch-only.ts — the launch-only path (the spawn-like
// surface), extracted from composition/local-harness.ts (design B1, stage 3
// of the local-harness split; initiative:).
//
// The former `LocalHarness.launchOnly` body is moved VERBATIM and split into
// the three phases the design names: `admitLaunchOnly` (cap parse + record +
// ledger/recorder + THE shared admission gate + refusal decision),
// `materialiseLaunch` (protocol dir, pane create/assign, pinned run, argv,
// the launch-failure path) and `reportLaunchOutcome` (liveness observation
// and every terminal outcome shape). Everything that used to be an instance
// member of LocalHarness arrives through an explicit `LaunchOnlyContext`;
// the LocalHarness facade keeps its `launchOnly` member and delegates here.
// No behavior, event-schema, wire-payload, or CLI change.

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { env, resolvedStoreEnv } from '#src/config/env.ts';
import type { Recorder } from '#src/orchestration/core/recorder.ts';
import type { TaskRecord } from '#src/orchestration/core/types.ts';
import { makeTaskRecord, transition } from '#src/orchestration/core/task.ts';
import { chunkSha256Hex } from '#src/store/guard/schema.ts';
import {
  makeTabLabel,
} from '#src/runtime/herdr/herdr-tab.ts';
import type { CreatedTab } from '#src/runtime/herdr/types.ts';
import type { AgentReadOptions, RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import {
  observeLaunchLiveness,
  LAUNCH_LIVENESS_WINDOW_MS,
  type LaunchLivenessOutcome,
} from '#src/communication/intercom/pane-output-source.ts';
import { safeRecordPaneTransition, closeRecordedTab, paneLifecycleIds } from '#src/runtime/telemetry/pane-events.ts';
import { type StoreWriteFailureCounter } from '#src/orchestration/schedule/loop.ts';
import { parseMaxConcurrency, resolveEffectiveCap } from '#src/orchestration/schedule/admission/cap.ts';
import { readStoreEventsForAdmission } from '#src/orchestration/schedule/admission/store-read.ts';
import {
  admitOnce, AdmissionLockTimeoutError, boundedOneLine, refusalEvidenceLine,
} from '../../admission/admission.ts';
import type {
  RunRequest, TaskRequest, RunOutcome, FailureEvidence,
  RefusalCode, RefusalEvidence, LivenessView, OccupancyEvidence,
} from '../../contract.ts';
import type { SpawnEvidence } from '../../types.ts';
import type { LegacyPaneInfo, LocalHarnessDeps } from '../../composition/types.ts';
import { RunLedger } from '../../composition/run-ledger.ts';

/** Everything the extracted launch-only path used to reach through `this`. */
export interface LaunchOnlyContext {
  readonly deps: LocalHarnessDeps;
  readonly now: () => Date;
  /** The IdGenerator port's run-id half (composition default: `makeRunId`). */
  readonly nextRunId: (now: Date) => string;
  /** The stderr store-write-failure report sink (rendering stays in the CLI). */
  readonly report: (operation: string, error: unknown) => void;
  /** The composition-required launch gateway (no implicit default). */
  readonly launchGateway: () => RuntimeGateway;
  /** Resolved lazily, exactly at the points the facade used to resolve it. */
  readonly listPanes: () => () => Promise<LegacyPaneInfo[]>;
  readonly readPane: () => ((paneId: string, opts?: AgentReadOptions) => Promise<string>) | undefined;
}

/** The admission phase's product: either a finished outcome or the admitted state. */
export type AdmittedLaunch =
  | { readonly kind: 'not-admitted'; readonly outcome: RunOutcome }
  | {
    readonly kind: 'admitted';
    readonly runId: string;
    readonly taskId: string;
    readonly thinking: 'low' | 'medium' | 'high';
    readonly record: TaskRecord;
    readonly ledger: RunLedger;
    readonly recorder: Recorder;
    readonly storeWriteFailures: StoreWriteFailureCounter;
    readonly admission: Awaited<ReturnType<typeof admitOnce>>['decision'];
    readonly admissionOccupancy: OccupancyEvidence | null;
  };

// --- admission (cap parse, record, recorder, THE shared admission gate) -----

export async function admitLaunchOnly(ctx: LaunchOnlyContext, req: RunRequest, task: TaskRequest): Promise<AdmittedLaunch> {
  try { resolvedStoreEnv(); } catch (error) {
    return { kind: 'not-admitted', outcome: { kind: 'invalid', reason: error instanceof Error ? error.message : String(error) } };
  }
  const now = ctx.now;
  const nowMs = (): number => now().getTime();
  const runId = req.runId ?? ctx.nextRunId(now());
  const taskId = task.taskId;
  const thinking = task.thinking ?? 'low';
  const hierarchy = task.hierarchy;

  const capParsed = parseMaxConcurrency(
    req.maxConcurrency === undefined ? undefined : String(req.maxConcurrency),
  );
  if (capParsed.ok === false) {
    return { kind: 'not-admitted', outcome: { kind: 'invalid', reason: `max_concurrency refused: ${capParsed.code}: ${capParsed.detail}` } };
  }
  const capResolution = resolveEffectiveCap({
    maxConcurrency: capParsed.defaulted ? undefined : capParsed.value,
  });
  if (capResolution.ok === false) { // unreachable after parseMaxConcurrency; kept fail-closed
    return { kind: 'not-admitted', outcome: { kind: 'invalid', reason: `max_concurrency refused: ${capResolution.code}: ${capResolution.detail}` } };
  }
  const admissionRequested = capResolution.requested;
  const admissionEffective = capResolution.effective;
  const admissionSource = capResolution.source;

  let record: TaskRecord;
  try {
    record = makeTaskRecord({
      task_id: taskId,
      run_id: runId,
      session_id: runId, // shard session id = this launch's session
      agent_id: taskId,
      parent_session_id: req.parentSession,
      provider: task.provider,
      model: task.model,
      thinking,
      // Ruling 7: TaskRecord.brief_path is historical-only — new records
      // never populate it. The task-card identity is carried by
      // systemPromptPath/taskCardHash (below) and by `owned_paths`
      // (ruling 1A), never by this field.
      created_at: now().toISOString(),
    });
  } catch (e) {
    return { kind: 'not-admitted', outcome: { kind: 'invalid', reason: `invalid record input: ${e instanceof Error ? e.message : String(e)}` } };
  }

  const ledger = new RunLedger();
  const recorder = await ledger.open(
    record.session_id,
    () => now().toISOString(),
    {
      agent_id: 'harness-cli',
      host_id: 'localhost',
      productId: req.productId,
      run_id: record.run_id,
      correlation: {
        parent_session_id: record.parent_session_id,
        child_session_id: record.session_id,
        run_id: record.run_id,
        task_id: record.task_id,
      },
    },
  );
  const storeWriteFailures: StoreWriteFailureCounter = { count: 0 };
  const reportStoreWriteFailure = (operation: string, error: unknown): void => {
    storeWriteFailures.count += 1;
    ctx.report(operation, error);
  };

  try {
  // --- THE launch-only admission gate — ONE shared admission path ------
    // (`harness/app/admission.ts` — this census/lock/reserve block calls the
    // SAME injected function the scheduler loop is expected to adopt in the
    // Epic 10 code-move; see the B5 AMENDMENT note there and
    // harness/scheduler/loop.ts:1427-1593 for the deliberately duplicated
    // scheduler-side block.)
    const listPanes = ctx.listPanes();
    let admission: Awaited<ReturnType<typeof admitOnce>>['decision'];
    let admissionOccupancy: OccupancyEvidence | null = null;
    let runtimeUnreadable = false;
    try {
      const outcome = await admitOnce(
        {
          dbEnv: ctx.deps.dbEnv,
          listPanes,
          readEvents: async () => await readStoreEventsForAdmission(ctx.deps.evidenceReaderPort),
          nowMs,
        },
        {
          provider: task.provider,
          // Ruling 1A: declared ownership ONLY — task.ownedPaths (from
          // --owned-path or a taskmgr node), never the brief/task-card path.
          // Absent/[] claims nothing (no implicit fallback to taskCardPath).
          ownedPaths: task.ownedPaths !== undefined ? [...task.ownedPaths] : [],
          requested: admissionRequested,
          effective: admissionEffective,
          source: admissionSource as 'explicit' | 'default' | 'legacy',
          ...(req.parentRunId === undefined ? {} : { parentRunId: req.parentRunId }),
        },
        async ({ occupancy, concurrency }) => {
          // RESERVED: registration (advisory) + the admission record, written
          // BEFORE the lock is released.
          try {
            await recorder.record({
              event_type: 'agent_registered',
              payload: {
                role: 'leaf',
                responsibility: `task ${taskId}`,
                capabilities: ['cli-launched'],
                ...(hierarchy?.agentId !== undefined ? { hierarchy_agent_id: hierarchy.agentId } : {}),
                ...(hierarchy?.snapshotId !== undefined ? { hierarchy_snapshot_id: hierarchy.snapshotId } : {}),
                ...(hierarchy?.snapshotHash !== undefined ? {
                  hierarchy_snapshot_hash: hierarchy.snapshotHash,
                  ...(chunkSha256Hex(hierarchy.snapshotHash) === null ? {} : {
                    hierarchy_snapshot_hash_chunks: chunkSha256Hex(hierarchy.snapshotHash),
                  }),
                } : {}),
              },
              task_id: taskId,
              correlation: { run_id: record.run_id, child_session_id: record.session_id, task_id: taskId },
            });
          } catch (error) {
            reportStoreWriteFailure('agent_registered', error);
          }
          // A lineage edge is evidence only when the caller supplied the
          // parent's run identity. Never derive one from parent_session_id.
          if (req.parentRunId !== undefined) {
            try {
              await recorder.record({
                event_type: 'lineage_link',
                payload: {
                  parent_run_id: req.parentRunId,
                  child_run_id: record.run_id,
                  child_task_id: record.task_id,
                },
                correlation: { run_id: record.run_id, child_session_id: record.session_id, task_id: record.task_id },
              });
            } catch (error) {
              reportStoreWriteFailure('lineage_link', error);
            }
          }
          const ownedPathsForReservation = task.ownedPaths !== undefined ? [...task.ownedPaths] : [];
          await recorder.childAdmitted(record.task_id, {
            record: { ...record, owned_paths: ownedPathsForReservation, updated_at: now().toISOString() },
            // Ruling 1A/3: owned_paths (possibly []) replaces brief_path on
            // new events; brief_path/brief_pointer are historical-only and
            // never written here.
            owned_paths: ownedPathsForReservation,
            ...(task.ownerException === undefined ? {} : {
              owner_exception: { message_id: task.ownerException.messageId, task_id: task.ownerException.taskId },
            }),
            // ADDITIVE spawn-v2 admission evidence (owner-authorized, this
            // checkpoint): sha256(S)/sha256(U) and the resolved agent name.
            // Present iff this admission used the spawn-v2 path
            // (task.systemPromptPath defined); absent/undefined — and thus
            // never serialized — for every legacy `--brief` admission, so
            // no existing field's meaning or presence changes. Recorded as
            // 4x16-hex CHUNKS, same precedent as hierarchy_snapshot_hash
            // (redaction.ts's hex_b64_run pattern redacts any bare
            // >=32-char hex run — including a raw sha256 hex string — as a
            // secret-shaped value; chunking below the 32-char threshold is
            // what lets a full, byte-exact hash reach the Store at all).
            ...(task.systemPromptPath === undefined ? {} : {
              ...(chunkSha256Hex(task.systemPromptHash) === null ? {} : {
                system_sha256_chunks: chunkSha256Hex(task.systemPromptHash),
              }),
              ...(chunkSha256Hex(task.taskCardHash) === null ? {} : {
                task_sha256_chunks: chunkSha256Hex(task.taskCardHash),
              }),
              ...(task.agentName === undefined ? {} : { agent_name: task.agentName }),
            }),
            ...(task.spawnEvidence === undefined ? {} : { spawn_evidence: spawnEvidencePayload(task.spawnEvidence) }),
            route: {
              provider: task.provider, model: task.model,
              thinking, is_default_leaf: task.isDefaultLeaf ?? false,
            },
            // requested-vs-effective admission evidence on the Store payload —
            // the reservation that makes this launch occupy a slot.
            concurrency,
            // the stale/unbacked classification stays visible on every
            // admission — a stale record is classified, never dropped.
            // RECORDED-EVIDENCE BOUNDARY: the payload must serialize with the
            // ORIGINAL snake_case keys (live_runtime_panes), byte-identical
            // to the pre-seam corpus; the internal DTO stays camelCase.
            occupancy: occupancy === undefined
              ? undefined
              : {
                  backed: occupancy.backed,
                  stale: occupancy.stale,
                  unbacked: occupancy.unbacked,
                  live_runtime_panes: occupancy.liveRuntimePanes,
                },
          });
        },
      );
      admission = outcome.decision;
      admissionOccupancy = outcome.occupancy;
      runtimeUnreadable = outcome.runtimeUnreadable;
    } catch (e) {
      // Lock contention is operational, not a dead child: fail-closed with
      // a named reason, nothing recorded, the operator retries.
      if (e instanceof AdmissionLockTimeoutError) {
        return {
          kind: 'not-admitted',
          outcome: {
            kind: 'failed', runId, tasks: [],
            failure: { reason: 'admission_lock_timeout', detail: e.message },
          },
        };
      }
      throw e;
    }
    if (admission.admitted === false) {
      // The refusal is a NAMED policy decision persisted to the Store —
      // requested-vs-effective-vs-occupied evidence included — never a
      // silent exit and never a fabricated child lifecycle event.
      const evidenceLine = refusalEvidenceLine(admission, admissionOccupancy, runtimeUnreadable);
      try {
        await recorder.record({
          event_type: 'decision_recorded',
          payload: {
            decision_id: `dec-${record.run_id}-admission`,
            decision_type: 'policy',
            // The evidence string is the occupancy truth surface; the
            // decision_recorded payload schema is a closed field set, so no
            // sibling keys may be added here.
            summary: boundedOneLine(`admission refused: ${admission.code} (${evidenceLine})`),
            chosen: 'REFUSE admission',
            options_considered: ['admit', 'refuse'],
            rationale: boundedOneLine(admission.detail),
            expected_action: 'retry when a slot frees or provider capacity recovers',
          },
          task_id: record.task_id,
          correlation: { run_id: record.run_id, child_session_id: record.session_id, task_id: record.task_id },
        });
      } catch (error) {
        reportStoreWriteFailure('decision_recorded', error);
      }
      const evidence: RefusalEvidence = {
        code: admission.code,
        detail: boundedOneLine(admission.detail),
        evidenceLine,
        concurrency: { ...admission.concurrency },
        occupancy: admissionOccupancy,
        decisionRecorded: true,
      };
      return { kind: 'not-admitted', outcome: { kind: 'refused', reason: admission.code as RefusalCode, evidence } };
    }
    // Past this point the admission is already recorded (inside the lock).
    return {
      kind: 'admitted', runId, taskId, thinking: thinking as 'low' | 'medium' | 'high',
      record, ledger, recorder, storeWriteFailures, admission, admissionOccupancy,
    };
  } catch (e) {
    await ledger.close();
    throw e;
  }
}

// --- materialisation (protocol dir, pane, pinned run, launch failure) -------

export type MaterialisedLaunch =
  | { readonly kind: 'materialised'; readonly record: TaskRecord; readonly tab: CreatedTab; readonly argv: string[] }
  | { readonly kind: 'failed'; readonly outcome: RunOutcome };

export async function materialiseLaunch(
  ctx: LaunchOnlyContext,
  admitted: Extract<AdmittedLaunch, { kind: 'admitted' }>,
  req: RunRequest,
  task: TaskRequest,
): Promise<MaterialisedLaunch> {
  const now = ctx.now;
  const { record: initialRecord, recorder, storeWriteFailures, runId, taskId } = admitted;
  let record = initialRecord;
  const reportStoreWriteFailure = (operation: string, error: unknown): void => {
    storeWriteFailures.count += 1;
    ctx.report(operation, error);
  };
  const taskCardPath = task.taskCardPath;
  const workspace = req.workspace;
  const recordLeafLaunchFailed = async (detail: string): Promise<void> => {
    try {
      await recorder.record({
        event_type: 'integrity_condition',
        task_id: taskId,
        correlation: { run_id: record.run_id, child_session_id: record.session_id, task_id: taskId },
        payload: { condition: 'leaf_launch_failed', detail },
      });
    } catch { /* preserve the primary failure */ }
  };

  // Scoped so the failure path knows whether a pane exists to release
  // (a pane assigned but never run must NOT become a stranded claim, :134).
  let tab: CreatedTab | null = null;
  let argv: string[];
  try {
    // pi-hooks identity delivery for launch-only (mirrors the scheduler's
    // src/orchestration/dispatch/attempt/launch.ts): when the caller
    // supplied --protocol-dir, give this launch-only child the SAME
    // per-task append-only protocol file and `-e` extension flag a
    // scheduled spawn gets, so the extension's HOOK_ADMISSION/progress/
    // terminal lines land somewhere. Nothing here reads that file or
    // waits on it — launch-only stays fire-and-forget; only a later
    // `lifecycle complete`/`admin verify` reads it back.
    let protocolOutputPath: string | undefined;
    if (req.protocolDir !== undefined) {
      const fileName = `${encodeURIComponent(record.task_id)}.${encodeURIComponent(record.run_id)}.ndjson`;
      protocolOutputPath = join(req.protocolDir, fileName);
      await mkdir(req.protocolDir, { recursive: true });
      await writeFile(protocolOutputPath, '', { flag: 'wx' });
    }
    const extensionPath = env.hook.extensionPath;
    const gateway = ctx.launchGateway();
    const storeEnv = resolvedStoreEnv();
    const handle = await gateway.prepareAgent({
      workspace,
      cwd: ctx.deps.cwd,
      label: makeTabLabel(record.task_id, task.provider, task.model),
      ...(storeEnv === undefined ? {} : { storeEnv }),
    });
    tab = paneLifecycleIds(handle);
    record = { ...record, tab_id: tab.tab_id, pane_id: tab.pane_id };

    // Pane lifecycle is evidence, not launch control: a telemetry write
    // failure must never prevent the already-created child from starting.
    const recordPaneEvent = async (transitionName: 'tab_created' | 'pane_assigned', payload: {
      role?: string;
      tab_id: string;
      pane_id?: string;
      label?: string;
      workspace?: string;
      cwd?: string;
    }): Promise<void> => {
      const result = await safeRecordPaneTransition(recorder, {
        task_id: record.task_id,
        run_id: record.run_id,
        session_id: record.session_id,
      }, { transition: transitionName, ...payload });
      if (result.ok === false) reportStoreWriteFailure(`pane_lifecycle:${transitionName}`, result.error);
    };
    await recordPaneEvent('tab_created', {
      role: 'leaf',
      tab_id: tab.tab_id,
      pane_id: tab.pane_id,
      label: makeTabLabel(record.task_id, task.provider, task.model),
      workspace,
      cwd: ctx.deps.cwd,
    });
    await recordPaneEvent('pane_assigned', { role: 'leaf', tab_id: tab.tab_id, pane_id: tab.pane_id });

    const { argv: pinnedArgv } = await gateway.startAgent(tab.pane_id, {
      cwd: ctx.deps.cwd,
      provider: task.provider,
      model: task.model,
      thinking: admitted.thinking,
      promptPath: taskCardPath,
      identity: {
        run_id: record.run_id,
        role: 'leaf',
        agentId: tab.pane_id,
        task_id: record.task_id,
        ...(protocolOutputPath === undefined ? {} : { protocolOutputPath }),
      },
      ...(extensionPath === undefined ? {} : { extensionPath }),
      ...(task.systemPromptPath === undefined ? {} : { systemPromptPath: task.systemPromptPath }),
    });

    argv = [...pinnedArgv];
  } catch (e) {
    const detail = boundedOneLine(e instanceof Error ? e.message : String(e));
    await recordLeafLaunchFailed(detail);
    // US014-T48: the attempt is TERMINAL for this run — persist a
    // `child_failed` with the named generic cause and the STAGE of death
    // so the occupancy claim frees in every later census.
    try {
      const failed = transition(record, 'failed', { at: now().toISOString() });
      const failedRecord = failed.ok ? failed.record : record;
      await recorder.childFailed(record.task_id, {
        reason: 'launch_failed', code: 'LAUNCH_FAILED',
        cause: 'early_exit',
        provider: task.provider,
        provider_code: null,
        stage: tab === null ? 'pane_create' : 'pinned_run',
        exit_code: null,
        agent_status: null,
        zero_output: true,
        detail,
        evidence_source: 'parent_relay',
        scope: 'unverified', unverified_reason: 'verifier_not_run',
        record: { ...failedRecord, updated_at: now().toISOString() },
      });
    } catch (error) {
      reportStoreWriteFailure('child_failed', error);
    }
    if (tab !== null) {
      // A pane that was assigned but whose pinned command never ran holds
      // no agent: releasing it is safe and keeps it from stranding.
      try {
        await closeRecordedTab(recorder, {
          task_id: record.task_id,
          run_id: record.run_id,
          session_id: record.session_id,
        }, tab.tab_id, [], { runtime: ctx.launchGateway() });
      } catch (reclaimError) {
        await recorder.integrityCondition({
          scope: 'pane_reclaim_error', task_id: record.task_id,
          detail: reclaimError instanceof Error ? reclaimError.message : String(reclaimError),
        });
      }
    }
    return { kind: 'failed', outcome: {
      kind: 'failed', runId,
      tasks: [{
        taskId, runId, sessionId: record.session_id,
        ...(tab !== null ? { tabId: tab.tab_id, paneId: tab.pane_id } : {}),
        failure: {
          reason: 'launch_failed', detail,
          cause: 'early_exit', providerCode: null,
          stage: tab === null ? 'pane_create' : 'pinned_run',
          exitCode: null, agentStatus: null, zeroOutput: true,
        } satisfies FailureEvidence,
      }],
      failure: { reason: 'launch_failed', detail },
    } };
  }
  return { kind: 'materialised', record, tab: tab!, argv };
}

// --- reporting (liveness observation + every terminal outcome shape) --------

// Z2 spawn evidence as Store payload (snake_case). The definition hash is chunked (never a raw
// 64-hex run — see chunkSha256Hex); absent fields stay absent rather than guessed.
const spawnEvidencePayload = (e: SpawnEvidence): Record<string, unknown> => {
  const chunks = e.definitionHash === undefined ? null : chunkSha256Hex(e.definitionHash);
  return {
    ...(e.module === undefined ? {} : { module: e.module }),
    ...(e.cwdRealpath === undefined ? {} : { cwd_realpath: e.cwdRealpath }),
    ...(e.agentSourcePath === undefined ? {} : { agent_source_path: e.agentSourcePath }),
    ...(e.agentId === undefined ? {} : { agent_id: e.agentId }),
    ...(chunks === null ? {} : { definition_hash_chunks: chunks }),
    ...(e.parentRun === undefined ? {} : { parent_run: e.parentRun }),
  };
};

const livenessViewOf = (
  lv: LaunchLivenessOutcome | { kind: 'unobserved' },
  exitStatus?: { exit_code: number | null; agent_status: string | null },
): LivenessView => {
  if (lv.kind === 'protocol') {
    return {
      kind: 'protocol', message_kind: lv.message_kind, task_id: lv.task_id,
      line: lv.line, observed_output_bytes: lv.observed_output_bytes,
    };
  }
  if (lv.kind === 'unobserved') return { kind: 'unobserved' };
  if (lv.kind === 'provider_failure') {
    return {
      kind: 'provider_failure',
      failure: {
        cause: lv.failure.cause,
        provider_code: lv.failure.provider_code,
        line: lv.failure.line,
      },
      observed_output_bytes: lv.observed_output_bytes,
      exit_code: exitStatus?.exit_code ?? null,
      agent_status: exitStatus?.agent_status ?? null,
    };
  }
  if (lv.kind === 'pane_gone') {
    return { kind: 'pane_gone', observed_output_bytes: lv.observed_output_bytes };
  }
  return {
    kind: 'unresolved',
    zero_output: lv.zero_output,
    observed_output_bytes: lv.observed_output_bytes,
    suspected_provider_failure: lv.suspected_provider_failure === null ? null : {
      cause: lv.suspected_provider_failure.cause,
      provider_code: lv.suspected_provider_failure.provider_code,
      line: boundedOneLine(lv.suspected_provider_failure.line),
    },
  };
};

export async function reportLaunchOutcome(
  ctx: LaunchOnlyContext,
  admitted: Extract<AdmittedLaunch, { kind: 'admitted' }>,
  req: RunRequest,
  task: TaskRequest,
  initialRecord: TaskRecord,
  tab: CreatedTab,
  argv: string[],
): Promise<RunOutcome> {
  const now = ctx.now;
  const livenessWindowMs = req.livenessWindowMs;
  const { recorder, storeWriteFailures, runId, taskId, admission, admissionOccupancy } = admitted;
  let record = initialRecord;
  const reportStoreWriteFailure = (operation: string, error: unknown): void => {
    storeWriteFailures.count += 1;
    ctx.report(operation, error);
  };
  const recordLeafLaunchFailed = async (detail: string): Promise<void> => {
    try {
      await recorder.record({
        event_type: 'integrity_condition',
        task_id: taskId,
        correlation: { run_id: record.run_id, child_session_id: record.session_id, task_id: taskId },
        payload: { condition: 'leaf_launch_failed', detail },
      });
    } catch { /* preserve the primary failure */ }
  };

  // --- US014-T48: the admission -> pane -> process handshake -------------
  const readPane = ctx.readPane();
  const activePaneId = tab.pane_id;
  const paneIdOf = (p: Record<string, unknown>): string | null =>
    typeof p['pane_id'] === 'string' && p['pane_id'].length > 0
      ? p['pane_id']
      : typeof p['id'] === 'string' && p['id'].length > 0 ? p['id'] : null;
  const listPanesForLiveness = ctx.listPanes();
  const paneAlive = async (): Promise<boolean> => {
    try {
      const panes = await listPanesForLiveness();
      return panes.some((p) => paneIdOf(p as Record<string, unknown>) === activePaneId);
    } catch {
      return true; // an unreadable runtime is never evidence of death
    }
  };
  // Exit status is recorded ONLY when the runtime exposes it; absence
  // stays null (an invented exit code would be a fabricated fact).
  const readPaneExitStatus = async (): Promise<{ exit_code: number | null; agent_status: string | null }> => {
    try {
      const panes = await listPanesForLiveness();
      const pane = panes.find((p) => paneIdOf(p as Record<string, unknown>) === activePaneId) as Record<string, unknown> | undefined;
      if (pane === undefined) return { exit_code: null, agent_status: null };
      return {
        exit_code: typeof pane['exit_code'] === 'number' && Number.isInteger(pane['exit_code'])
          ? pane['exit_code'] as number
          : null,
        agent_status: typeof pane['agent_status'] === 'string' ? pane['agent_status'] as string : null,
      };
    } catch {
      return { exit_code: null, agent_status: null };
    }
  };
  const liveness: LaunchLivenessOutcome | { kind: 'unobserved' } = readPane === undefined
    ? { kind: 'unobserved' }
    : await observeLaunchLiveness(activePaneId, {
        ...(livenessWindowMs === undefined ? {} : { windowMs: livenessWindowMs }),
        readPane,
        paneAlive,
        expectTaskId: taskId,
      });

  const transitionRefused = async (code: string, error: string): Promise<RunOutcome> => {
    await recordLeafLaunchFailed(`transition to started refused: ${code}: ${error}`);
    return {
      kind: 'failed', runId,
      tasks: [{ taskId, runId, sessionId: record.session_id, tabId: tab!.tab_id, paneId: tab!.pane_id }],
      failure: { reason: 'transition_refused', detail: `transition to started refused: ${code}: ${error}` },
    };
  };

  if (liveness.kind === 'protocol') {
    // The child confirmed it is alive: recording `started` is now a FACT.
    const started = transition(record, 'started', { at: now().toISOString() });
    if (started.ok === false) return await transitionRefused(started.code, started.error);
    record = started.record;
    await recorder.childStarted(record.task_id, {
      record: { ...record, updated_at: now().toISOString() },
      argv,
      liveness: {
        confirmed: true,
        confirmed_by: liveness.message_kind,
        observed_output_bytes: liveness.observed_output_bytes,
        ...(livenessWindowMs === undefined ? {} : { window_ms: livenessWindowMs }),
      },
    });
    return {
      kind: 'completed', runId,
      tasks: [{
        taskId, runId, sessionId: record.session_id,
        tabId: tab.tab_id, paneId: tab.pane_id, argv,
        concurrency: { ...admission.concurrency },
        occupancy: admissionOccupancy,
        liveness: livenessViewOf(liveness),
        storeWriteFailures: storeWriteFailures.count,
      }],
    };
  }
  if (liveness.kind === 'unobserved') {
    // A launch-only caller has no intercom transport, so pane materialisation
    // is the strongest fact available here. Do NOT record child_started:
    // `started` means the child was observed speaking, not merely launched.
    try {
      await recorder.record({
        event_type: 'integrity_condition',
        task_id: record.task_id,
        correlation: { run_id: record.run_id, child_session_id: record.session_id, task_id: record.task_id },
        payload: {
          condition: 'child_start_unobserved',
          classification: 'MATERIALISED_WITHOUT_OBSERVED_START',
          pane_id: tab.pane_id,
          tab_id: tab.tab_id,
          argv,
          reason: 'pane_reader_unavailable',
        },
      });
    } catch (error) {
      reportStoreWriteFailure('child_start_unobserved', error);
    }
    return {
      kind: 'completed', runId,
      tasks: [{
        taskId, runId, sessionId: record.session_id,
        tabId: tab.tab_id, paneId: tab.pane_id, argv,
        concurrency: { ...admission.concurrency },
        occupancy: admissionOccupancy,
        liveness: { kind: 'unobserved' },
        storeWriteFailures: storeWriteFailures.count,
      }],
    };
  }
  if (liveness.kind === 'provider_failure') {
    // THE incident class (:140/:142 429 burst; :110 GLM / :147 codex auth):
    // a terminal Store event with the named cause, provider code, stage,
    // and whatever exit status the runtime exposes — and NO `started`.
    const failed = transition(record, 'failed', { at: now().toISOString() });
    const failedRecord = failed.ok ? failed.record : record;
    const exitStatus = await readPaneExitStatus();
    try {
      await recorder.childFailed(record.task_id, {
        reason: 'launch_failed', code: 'LAUNCH_FAILED',
        cause: liveness.failure.cause,
        provider: task.provider,
        provider_code: liveness.failure.provider_code,
        stage: 'await_liveness',
        exit_code: exitStatus.exit_code,
        agent_status: exitStatus.agent_status,
        zero_output: liveness.observed_output_bytes === 0,
        detail: boundedOneLine(liveness.failure.line),
        evidence_source: 'pane_output',
        scope: 'unverified', unverified_reason: 'verifier_not_run',
        ...(livenessWindowMs === undefined ? {} : { liveness_window_ms: livenessWindowMs }),
        record: { ...failedRecord, updated_at: now().toISOString() },
      });
    } catch (error) {
      reportStoreWriteFailure('child_failed', error);
    }
    // No dead panes left behind: release the pane (a confirmed-dead child
    // holds nothing), recording pane_reclaimed / pane_close_refused.
    try {
      await closeRecordedTab(recorder, {
        task_id: record.task_id,
        run_id: record.run_id,
        session_id: record.session_id,
      }, tab.tab_id, [], { runtime: ctx.launchGateway() });
    } catch (reclaimError) {
        await recorder.integrityCondition({
        scope: 'pane_reclaim_error', task_id: record.task_id,
        detail: reclaimError instanceof Error ? reclaimError.message : String(reclaimError),
      });
    }
    return {
      kind: 'failed', runId,
      tasks: [{
        taskId, runId, sessionId: record.session_id,
        tabId: tab.tab_id, paneId: tab.pane_id,
        liveness: livenessViewOf(liveness, exitStatus),
        failure: {
          reason: 'provider_failure',
          cause: liveness.failure.cause,
          providerCode: liveness.failure.provider_code,
          stage: 'await_liveness',
          detail: boundedOneLine(liveness.failure.line),
          exitCode: exitStatus.exit_code,
          agentStatus: exitStatus.agent_status,
          zeroOutput: liveness.observed_output_bytes === 0,
        } satisfies FailureEvidence,
      }],
      failure: { reason: 'provider_failure', detail: boundedOneLine(liveness.failure.line) },
    };
  }
  if (liveness.kind === 'pane_gone') {
    // The pane vanished before any protocol message: the child can never
    // speak. Terminal, generic cause, pane already absent.
    const failed = transition(record, 'failed', { at: now().toISOString() });
    const failedRecord = failed.ok ? failed.record : record;
    const detail = boundedOneLine(`pane ${tab.pane_id} absent from the runtime pane list before any protocol message (observed_output_bytes=${liveness.observed_output_bytes})`);
    try {
      await recorder.childFailed(record.task_id, {
        reason: 'launch_failed', code: 'LAUNCH_FAILED',
        cause: 'early_exit',
        provider: task.provider,
        provider_code: null,
        stage: 'await_liveness',
        exit_code: null,
        agent_status: null,
        zero_output: liveness.observed_output_bytes === 0,
        detail,
        evidence_source: 'pane_output',
        scope: 'unverified', unverified_reason: 'verifier_not_run',
        ...(livenessWindowMs === undefined ? {} : { liveness_window_ms: livenessWindowMs }),
        record: { ...failedRecord, updated_at: now().toISOString() },
      });
    } catch (error) {
      reportStoreWriteFailure('child_failed', error);
    }
    return {
      kind: 'failed', runId,
      tasks: [{
        taskId, runId, sessionId: record.session_id,
        tabId: tab.tab_id, paneId: tab.pane_id,
        liveness: livenessViewOf(liveness),
        failure: {
          reason: 'pane_gone', cause: 'early_exit', stage: 'await_liveness',
          detail, exitCode: null, agentStatus: null,
          zeroOutput: liveness.observed_output_bytes === 0,
        } satisfies FailureEvidence,
      }],
      failure: { reason: 'pane_gone', detail },
    };
  }
  // liveness.kind === 'unresolved': no confirmation, no death evidence.
  // The pane is deliberately left live (it may still be booting); the
  // observation is permanent Store evidence — a CLASSIFIED pane, not a
  // stranded claim.
  try {
    await recorder.record({
      event_type: 'integrity_condition',
      task_id: record.task_id,
      correlation: { run_id: record.run_id, child_session_id: record.session_id, task_id: record.task_id },
      payload: {
        condition: 'launch_liveness_unresolved',
        stage: 'await_liveness',
        zero_output: liveness.zero_output,
        observed_output_bytes: liveness.observed_output_bytes,
        pane_id: tab.pane_id,
        pane_left_live: true,
        classification: liveness.zero_output
          ? 'no output observed; the child may still be booting or may have died silently — not started, not failed'
          : 'output without any protocol message; the child produced bytes but never confirmed liveness — not started, not failed',
        ...(liveness.suspected_provider_failure === null ? {} : {
          suspected_provider_failure: {
            cause: liveness.suspected_provider_failure.cause,
            provider_code: liveness.suspected_provider_failure.provider_code,
            line: boundedOneLine(liveness.suspected_provider_failure.line),
          },
        }),
        ...(livenessWindowMs === undefined ? {} : { window_ms: livenessWindowMs }),
      },
    });
  } catch (error) {
    reportStoreWriteFailure('launch_liveness_unresolved', error);
  }
  return {
    kind: 'failed', runId,
    tasks: [{
      taskId, runId, sessionId: record.session_id,
      tabId: tab.tab_id, paneId: tab.pane_id,
      liveness: livenessViewOf(liveness),
      failure: {
        reason: 'liveness_unresolved',
        detail: `no protocol message within ${livenessWindowMs ?? LAUNCH_LIVENESS_WINDOW_MS}ms`
          + ` (zero_output=${liveness.zero_output}, observed_output_bytes=${liveness.observed_output_bytes})`
          + `${liveness.suspected_provider_failure === null ? '' : `; suspected ${liveness.suspected_provider_failure.cause}: ${boundedOneLine(liveness.suspected_provider_failure.line)}`}`
          + `; pane ${tab.pane_id} left live; task remains admitted (NOT started)`,
        stage: 'await_liveness',
        zeroOutput: liveness.zero_output,
      } satisfies FailureEvidence,
    }],
    failure: { reason: 'liveness_unresolved', detail: 'launch liveness unresolved' },
  };
}

// --- the orchestrating launch-only entry (facade delegation target) ---------

export async function runLaunchOnly(ctx: LaunchOnlyContext, req: RunRequest, task: TaskRequest): Promise<RunOutcome> {
  const admitted = await admitLaunchOnly(ctx, req, task);
  if (admitted.kind === 'not-admitted') return admitted.outcome;
  try {
    const materialised = await materialiseLaunch(ctx, admitted, req, task);
    if (materialised.kind === 'failed') return materialised.outcome;
    return await reportLaunchOutcome(ctx, admitted, req, task, materialised.record, materialised.tab, materialised.argv);
  } finally {
    await admitted.ledger.close();
  }
}
