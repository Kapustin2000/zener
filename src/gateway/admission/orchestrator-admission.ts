// harness/app/orchestrator-admission.ts — the Epic 9 seam for `harness
// start-harness`: THE single in-loop orchestrator admission path.
//
// E9-T9: `start-harness` admits the single in-loop orchestrator. This module
// OWNS the Recorder lifecycle, the singleton-guard evaluation, the S/U
// snapshot hashes, and the tab/pane launch; it takes plain inputs and
// returns plain data (`OrchestratorAdmissionOutcome`). The CLI parses flags,
// resolves the `orchestrator` agent definition and composes/writes the
// spawn-v2 artifacts (S = preamble + definition, U = the run directive task
// card), renders operator-facing text, and maps the outcome to an exit code
// — exit codes never enter this module (same boundary as
// `harness/app/maintenance.ts` / `harness/app/queries.ts`). Ruling 6: there
// is no --brief and no brief composition here any more.
//
// SAFETY PROPERTY, NOT A CONVENIENCE: exactly one live orchestrator may ever
// be admitted. `evaluateOrchestratorSingleton` decides this from Store bytes
// reconciled against the live runtime, BEFORE any admission byte is written.
// Admission (agent_registered + run_start) is persisted BEFORE the tab is
// created, and the tab/pane is confirmed materialized in the runtime AFTER
// launch (US014-T23 P0-1/P0-2/P1-5). There is NO bypass flag: `--supersede`
// was REMOVED (IA-001, see cli/commands/start-harness.ts) because a written
// `orchestrator_superseded` event was an operator CLAIM, not proof of
// termination. The only way past a live orchestrator is termination evidence
// already in the Store (a `run_end` or a `pane_reclaimed`) — this module has
// no code path that reads an operator assertion as a release. A `run_end`
// alone is a LOGICAL record, though: `evaluateOrchestratorSingleton` (2026-
// 09-25 fix) only treats a run as having released its pane when the runtime
// ALSO no longer reports that pane live — a `run_end` can never override the
// live pane set (see that module's own comment for the incident this closes).
//
// BEHAVIOUR PARITY: every recorded payload below is key-for-key identical to
// the pre-seam CLI code this module was extracted from. The command was
// moved, not redesigned.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Recorder } from '#src/orchestration/core/recorder.ts';
import { mintCredential, runCredentialPath, writeCredentialFile } from '#src/communication/identity/credential.ts';
import { chunkSha256Hex } from '#src/store/guard/schema.ts';
import type { SnapshotHashChunks } from '#src/store/guard/types.ts';
import { makeTabLabel } from '#src/runtime/herdr/herdr-tab.ts';
import { ORCHESTRATOR_PIN, PI_BIN, PI_HERDR_KIND, PI_VERSION_ARGV } from '#src/runtime/herdr/pi.ts';
// The CLI layer may not import src/runtime/** (source-boundary pin); it reaches the pi constants through this seam.
export { ORCHESTRATOR_PIN, PI_BIN, PI_VERSION_ARGV } from '#src/runtime/herdr/pi.ts';
import {
  evaluateScopedAdmission, describeConflict, livePaneIdsFromRecords, orchestratorPaneRecords,
} from '#src/runtime/lifecycle/orchestrator-singleton.ts';
import { withAdmissionLock as postgresAdmissionLock } from '#src/orchestration/schedule/admission/lock.ts';
import { env, inheritedEnv, resolvedStoreEnv } from '#src/config/env.ts';
// S-SDK-RUNTIME-GATEWAY:
// createTab/runPinned -> runAgent (the prepareAgent+startAgent helper — this
// caller has no need for the local-harness.ts gap; see runtime-gateway.ts's
// own comment). The legacy `executor` OrchestratorAdmissionDeps seam is
// UNCHANGED and still wins when passed (removed in step 3).
//
// The singleton guard needs command identity evidence. The port exposes that
// as the approved neutral `AgentInfo.command` field; raw pane records remain
// accepted only through the legacy `listPanes` test seam.
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import { runAgent } from '#src/runtime/ports/run-agent.ts';
import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';
import { listHerdrWorkspaces, type HerdrExecutor } from '#src/runtime/herdr/herdr-gateway.ts';
import { randomUUID } from 'node:crypto';
import type { IdGenerator } from '../contract.ts';
import type { OrchestratorAdmissionOutcome } from './types.ts';
import { readStoreEvents } from '../reads/queries.ts';

export type { OrchestratorAdmissionOutcome } from './types.ts';

export interface OrchestratorAdmissionDeps {
  readonly cwd: string;
  /** Legacy seam (tests); wins over `runtime` when passed. Removed in step 3. Defaults to the real adapter. */
  readonly executor?: HerdrExecutor;
  /** Legacy raw-shaped test seam for singleton-guard reads. */
  readonly listPanes?: () => Promise<readonly unknown[]>;
  /** Injectable RuntimeGateway used for launch and singleton census. */
  readonly runtime?: RuntimeGateway;
  readonly idGenerator?: IdGenerator;
  readonly now?: () => Date;
  readonly withAdmissionLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** COMMS C1: home dir under which `.zener/run/credentials/<run_id>.id` is written. Tests inject a temp dir; default os.homedir(). */
  readonly credentialHomeDir?: string;
}

export interface OrchestratorAdmissionRequest {
  readonly taskId: string;
  /**
   * The run task card (U) — resolved, absolute path, already confirmed to
   * exist by the CLI. Ruling 6: this is the run DIRECTIVE (what
   * cli/briefs/orchestrator-brief.md used to carry), handed to the process
   * as `@<taskCardPath>`, never read-in-full-pointer prose.
   */
  readonly taskCardPath: string;
  /**
   * S (system part) — already composed by the CLI (harness preamble +
   * the `orchestrator` agent definition body) and written to a file.
   * Ruling 6: replaces the old brief-composition-in-this-module behavior.
   */
  readonly systemPromptPath: string;
  /** Already validated one-line / byte-bounded by the CLI, or absent. */
  readonly requirementRef?: string;
  /** Product attribution for new events; omitted when not supplied. */
  readonly productId?: string;
  /** Project identity for new events; omitted when not supplied. */
  readonly projectId?: string;
  readonly provider: string;
  readonly model: string;
  readonly thinking: string;
  readonly workspace: string;
  readonly productScope?: readonly string[];
  readonly laneCap?: number;
  /** `pi --version` probe result (EXACT) — one line, <=128 bytes; absent together with `engineVersionReason`. */
  readonly engineVersion?: string;
  readonly engineVersionReason?: string;
  /**
   * D2 / comms ruling Q7: the session of the process that RAN start-harness
   * (admitted-by). The run's own session is never known at admission and is
   * recorded as absent with a reason. Absent here => recorded absent with a reason.
   */
  readonly admittedBySessionId?: string;
}

/** `nextEventId` is unused here (Recorder owns event ids); it exists only to satisfy the port shape. */
export const defaultOrchestratorIdGenerator: IdGenerator = {
  nextRunId: (now: Date): string => `ORCH-${now.toISOString().replace(/[-:.]/g, '')}`,
  nextEventId: (): string => randomUUID(),
};

/**
 * Resolve the live Herdr workspace id, for a caller (start-harness) that did
 * not receive an explicit `--workspace`/`HERDR_WORKSPACE_ID`. The historical
 * hardcoded fallback (`w7`) is a documented scope leak
 * that
 * silently fails when the real live workspace has a different id (observed
 * live: `wA`, not `w7`, 2026-09-19). Falls back to `w7` on ANY failure (empty
 * list, malformed envelope, executor throws): this is a best-effort
 * diagnostic aid, never a new failure mode over the old blind default. Lives
 * here (harness/app/**) rather than in cli/commands/start-harness.ts because
 * the CLI layer is a thin adapter that must never import harness/runtimes/
 * directly (harness/app/seam-boundary.test.ts and this module's own
 * source-boundary pin in orchestrator-admission.test.ts enforce this).
 */
export async function resolveWorkspaceId(executor: HerdrExecutor | undefined): Promise<string> {
  const FALLBACK = 'w7';
  try {
    const workspaces = await listHerdrWorkspaces(executor);
    if (!Array.isArray(workspaces) || workspaces.length === 0) return FALLBACK;
    // Real herdr shape observed live: {workspace_id, focused, ...} — prefer the
    // focused one, else the first; accept a `.id` field too in case of a
    // future/older herdr version, but never guess when neither is a string.
    const focused = workspaces.find((w) => (w as Record<string, unknown>)?.focused === true) ?? workspaces[0];
    const rec = focused as Record<string, unknown>;
    const id = rec.workspace_id ?? rec.id;
    return typeof id === 'string' && id.length > 0 ? id : FALLBACK;
  } catch {
    return FALLBACK; // fail-closed to the historical default, never crash admission over this
  }
}

/**
 * Admit the single in-loop orchestrator, or refuse. Precondition: the caller
 * has already validated `req.taskCardPath` exists and `req.requirementRef` (when
 * supplied) is a bounded single line — this module trusts those inputs and
 * owns only the admission/launch sequence and its Store evidence.
 */
export async function admitOrchestrator(
  deps: OrchestratorAdmissionDeps,
  req: OrchestratorAdmissionRequest,
): Promise<OrchestratorAdmissionOutcome> {
  return admitOrchestratorLocked(deps, req);
}

async function admitOrchestratorLocked(
  deps: OrchestratorAdmissionDeps,
  req: OrchestratorAdmissionRequest,
): Promise<OrchestratorAdmissionOutcome> {
  const storeEnv = resolvedStoreEnv(); // Refuse invalid selection before any admission/launch side effect.
  const now = deps.now ?? (() => new Date());
  const gateway: RuntimeGateway = deps.executor !== undefined
    ? new HerdrRuntimeGateway({ executor: deps.executor })
    : (deps.runtime ?? new HerdrRuntimeGateway());
  const listRuntimeRecords = async (): Promise<readonly unknown[]> => deps.listPanes !== undefined
    ? deps.listPanes()
    : gateway.listAgents();

  // Ruling 2: the tamper-evidence subject is the S/U hashes (system prompt +
  // task card), not a single brief_sha256_chunks. Computed here at admission
  // time (node:crypto — no new crypto), stored as schema-validated 16-hex
  // chunks via chunkSha256Hex — the same redaction contract as
  // hierarchy_snapshot_hash_chunks, so the 64-hex run never exists as one
  // value on disk — and a later edit to either file is detectable by
  // reassembling and comparing.
  const systemSha256Chunks: SnapshotHashChunks | null = chunkSha256Hex(
    createHash('sha256').update(fs.readFileSync(req.systemPromptPath)).digest('hex'));
  const taskSha256Chunks: SnapshotHashChunks | null = chunkSha256Hex(
    createHash('sha256').update(fs.readFileSync(req.taskCardPath)).digest('hex'));
  if (systemSha256Chunks === null || taskSha256Chunks === null) {
    return { kind: 'hash_unchunkable' };
  }

  const lock = deps.withAdmissionLock ?? ((fn) => postgresAdmissionLock(inheritedEnv(), fn));
  // US014-T23 P0-1: guard and durable scope reservation are serialized; pane
  // creation happens only after this critical section has released the mutex.
  //
  // A runtime read failure is fail-closed: it must never be degraded into an
  // empty live-pane set, because that silently turns the guard into
  // always-admit — precisely the always-admit behaviour that produced six
  // orchestrator admissions for one task.
  const prepared = await lock(async () => {
  let livePaneIds: Set<string>;
  try {
    const panes = await listRuntimeRecords();
    // IA-004: strict normalization shared with the census contract. An
    // unusable record THROWS (fail-closed here) — it is never silently
    // dropped, because dropping every record would make a live orchestrator
    // read as absent and degrade the guard into always-admit.
    // Herdr's argv metadata contains the authoritative identity preamble
    // injected by runPinned; ignore ordinary leaf panes, then normalize
    // strictly so malformed runtime evidence still fails closed.
    const storeEvents = await readStoreEvents();
    // Validate every runtime record before any role filtering. IA-004 requires
    // malformed evidence to throw even when it would otherwise be excluded as
    // a non-orchestrator record; filtering first would silently erase the
    // evidence and weaken the guard.
    livePaneIdsFromRecords(panes);
    // Legacy recorded admissions identify their pane structurally; for a
    // fresh store, require Herdr's injected identity metadata instead.
    const candidates = storeEvents.length === 0 ? orchestratorPaneRecords(panes) : panes;
    livePaneIds = livePaneIdsFromRecords(candidates);
  } catch (error) {
    return { kind: 'runtime_unreadable' as const, detail: error instanceof Error ? error.message : String(error) };
  }
  const storeEvents = await readStoreEvents();
  const verdict = evaluateScopedAdmission(storeEvents, livePaneIds, req.productScope ?? ['*']);
  if (!verdict.admit) {
    return { kind: 'refused_live' as const, conflicts: verdict.overlapping.map((conflict) => `${describeConflict(conflict)} scope=${conflict.scope.join(',')}`) };
  }

  const idGenerator = deps.idGenerator ?? defaultOrchestratorIdGenerator;
  const runId = idGenerator.nextRunId(now());
  const recorder = await Recorder.open(runId, {
    agent_id: 'harness-control-plane', host_id: 'localhost', run_id: runId,
    correlation: { run_id: runId, task_id: req.taskId },
    ...(req.productId === undefined ? {} : { productId: req.productId }),
    ...(req.projectId === undefined ? {} : { projectId: req.projectId }),
    now: () => now().toISOString(),
  });
  try {
    // Admission is durable and precedes any pane creation or process launch.
    // Ghost admissions from earlier runs are named, not silently inherited.
    for (const ghost of verdict.unbacked) {
      await recorder.record({ event_type: 'integrity_condition', task_id: req.taskId,
        correlation: { run_id: runId, task_id: req.taskId },
        payload: { condition: 'unbacked_orchestrator_admission', classification: 'OUT_OF_BAND',
          detail: describeConflict(ghost) } });
    }
    await recorder.agentRegistered('orchestrator', `in-loop orchestrator for ${req.taskId}`,
      ['harness-spawn-only', 'self-hosted', 'decision-trace'], req.taskId);
    const productScope = [...new Set(req.productScope ?? ['*'])].sort();
    await recorder.record({ event_type: 'orchestrator_scope_claimed', task_id: req.taskId,
      correlation: { run_id: runId, task_id: req.taskId },
      payload: { product_scope: productScope, engine: 'pi', ...(req.laneCap === undefined ? {} : { lane_cap: req.laneCap }), claim_id: randomUUID(), admitted_by: 'owner' } });
    // COMMS C1 (CROSS-RUN-COMMS.md 1.3): mint the run credential inside the lock, right after the claim.
    // Only the sha256 verifier chunks reach the Store; the token goes to a 0600 file whose PATH is the
    // sole thing handed to the launched process. FAIL-SOFT (CAC4/N4): a credential that cannot be
    // issued is named as an integrity condition and the run launches without an identity file.
    let identityFile: string | undefined;
    try {
      const minted = mintCredential();
      // Hermeticity (same marker precedent as production-schema-guard.ts): under the jest runner (ZENER_TEST_RUN=1, set in
      // the PARENT) an un-injected admission must never write into the developer's real ~/.zener; fixed fake run ids would also collide.
      const homeDir = deps.credentialHomeDir ?? (env.comms.testRun ? fs.mkdtempSync(path.join(os.tmpdir(), 'zener-test-cred-')) : undefined);
      const file = runCredentialPath(runId, homeDir === undefined ? {} : { homeDir });
      writeCredentialFile(file, minted.token);
      try {
        await recorder.shard.append({ event_type: 'run_credential_issued', agent_id: 'harness-control-plane', host_id: 'localhost', run_id: runId, task_id: req.taskId,
          ...(req.productId === undefined ? {} : { product_id: req.productId }), ...(req.projectId === undefined ? {} : { project_id: req.projectId }),
          correlation: { run_id: runId, task_id: req.taskId }, delivery: { capability: 'queued', exactly_once: false, source_event_id: null },
          payload: { principal: `run:${runId}`, credential_id: minted.credentialId, verifier_sha256_chunks: [...minted.verifierChunks],
            admitted_by: 'owner',
            // Q7: record BOTH the admitting session and the run's own session; the latter is unknowable at admission.
            ...(req.admittedBySessionId === undefined ? { admitted_by_session_reason: 'caller_session_unavailable' } : { admitted_by_session_id: req.admittedBySessionId }),
            run_session_reason: 'unknown_at_admission' } });
      } catch (error) { fs.rmSync(file, { force: true }); throw error; }
      identityFile = file;
    } catch (error) {
      await recorder.record({ event_type: 'integrity_condition', task_id: req.taskId, correlation: { run_id: runId, task_id: req.taskId },
        payload: { condition: 'run_credential_unavailable', classification: 'UNKNOWN', detail: `no run credential issued; run launches unauthenticated: ${error instanceof Error ? error.message : String(error)}` } });
    }
    return { kind: 'prepared' as const, recorder, runId, productScope, idGenerator, ...(identityFile === undefined ? {} : { identityFile }) };
  } catch (error) {
    await recorder.close();
    throw error;
  }
  });
  if (prepared.kind !== 'prepared') return prepared;
  const { recorder, runId, productScope } = prepared;
  const identityFile = 'identityFile' in prepared ? prepared.identityFile : undefined;
  try {
    await recorder.runStart({ role: 'orchestrator', task_id: req.taskId, run_id: runId,
      provider: req.provider, model: req.model, thinking: req.thinking, admission: 'durable', product_scope: productScope,
      // pi version is EXACT or absent WITH a reason, never an empty string.
      engine: 'pi',
      ...(req.admittedBySessionId === undefined
        ? { admitted_by_session_reason: 'caller_session_unavailable' }
        : { admitted_by_session_id: req.admittedBySessionId }),
      run_session_reason: 'unknown_at_admission',
      ...(req.engineVersion === undefined
        ? { engine_version_reason: req.engineVersionReason ?? 'not_probed' }
        : { engine_version: req.engineVersion }),
      // Ruling 2/6: the S/U hashes replace brief_sha256_chunks; brief_path
      // is never written on a new run_start.
      system_sha256_chunks: systemSha256Chunks,
      task_sha256_chunks: taskSha256Chunks,
      ...(req.requirementRef === undefined ? {} : { requirement_ref: req.requirementRef }) });
    const spec = { workspace: req.workspace, cwd: deps.cwd, label: makeTabLabel(req.taskId, req.provider, req.model),
      ...(storeEnv === undefined ? {} : { storeEnv }) };
    // US014-T23 P0-2: IDENTITY INJECTION. The launched process is told which
    // run and pane it IS, so it can never infer its role from brief prose. A
    // reader that knows its own run_id cannot mistake itself for the
    // out-of-loop supervisor and admit a second orchestrator. `runAgent`
    // fills in `identity.agentId` from the handle `prepareAgent` returns —
    // this caller never needs to know the agentId in advance.
    //
    // Ruling 6: S goes via --append-system-prompt (systemPromptPath); U (the
    // task card / run directive) is the first-message `@<file>` reference
    // (promptPath) — the same spawn-v2 shape run.ts uses, never the legacy
    // "Read in full" pointer.
    const { handle, started } = await runAgent(gateway, spec, {
      cwd: deps.cwd, provider: req.provider, model: req.model, thinking: req.thinking,
      promptPath: req.taskCardPath, systemPromptPath: req.systemPromptPath,
      identity: { run_id: runId, role: 'orchestrator', task_id: req.taskId, ...(identityFile === undefined ? {} : { identityFile }) },
    });
    const tab = { tab_id: handle.runtimeRef ?? handle.agentId, pane_id: handle.agentId };
    const launched = { argv: started.argv };
    await recorder.record({ event_type: 'pane_lifecycle', task_id: req.taskId,
      correlation: { run_id: runId, task_id: req.taskId },
      payload: { transition: 'tab_created', tab_id: tab.tab_id, pane_id: tab.pane_id, role: 'orchestrator', workspace: req.workspace } });
    await recorder.record({ event_type: 'pane_lifecycle', task_id: req.taskId,
      correlation: { run_id: runId, task_id: req.taskId },
      payload: { transition: 'pane_assigned', tab_id: tab.tab_id, pane_id: tab.pane_id, role: 'orchestrator', workspace: req.workspace } });
    // US014-T23 P1-5: FAIL-CLOSED ADMISSION. prepareAgent/startAgent returning
    // ids is not proof the agent exists; four prior ORCH admissions are
    // `admitted_pane_missing` for exactly this reason. Confirm against the
    // runtime and, when absent, record the condition rather than leaving a
    // silent ghost that later reads as valid admission evidence.
    try {
      const after = await listRuntimeRecords();
      // IA-004: the same strict normalization as the guard. An unusable record
      // makes materialization UNVERIFIABLE, so it throws into the catch below
      // (admitted_pane_unverified) instead of degrading the check.
      const materialized = livePaneIdsFromRecords(after).has(tab.pane_id);
      if (!materialized) {
        await recorder.record({ event_type: 'integrity_condition', task_id: req.taskId,
          correlation: { run_id: runId, task_id: req.taskId },
          payload: { condition: 'admitted_pane_not_materialized', classification: 'OUT_OF_BAND',
            detail: `pane ${tab.pane_id} (tab ${tab.tab_id}) is absent from the runtime immediately after launch; this admission is unbacked and must not close a gate` } });
        await recorder.runEnd({ reason: 'orchestrator-pane-not-materialized' });
        return { kind: 'pane_not_materialized', runId, paneId: tab.pane_id, tabId: tab.tab_id };
      }
      const pane = after.find((record) => (record as Record<string, unknown>).pane_id === tab.pane_id || (record as Record<string, unknown>).id === tab.pane_id) as Record<string, unknown> | undefined;
      const observed = pane?.agent
      if (typeof observed === 'string' && observed.length > 0 && observed !== PI_HERDR_KIND) {
        await recorder.record({ event_type: 'integrity_condition', task_id: req.taskId, correlation: { run_id: runId, task_id: req.taskId },
          payload: { condition: 'engine_mismatch', classification: 'OUT_OF_BAND', detail: `expected=${PI_HERDR_KIND} observed=${observed}` } });
        await recorder.runEnd({ reason: 'orchestrator-engine-mismatch' });
        return { kind: 'pane_unverified', runId, paneId: tab.pane_id, detail: `engine_mismatch expected=${PI_HERDR_KIND} observed=${observed}` };
      }
      if (typeof observed !== 'string' || observed.length === 0) {
        await recorder.record({ event_type: 'integrity_condition', task_id: req.taskId, correlation: { run_id: runId, task_id: req.taskId },
          payload: { condition: 'engine_undetected', classification: 'UNKNOWN', detail: `pane=${tab.pane_id}` } });
      }
    } catch (error) {
      await recorder.record({ event_type: 'integrity_condition', task_id: req.taskId,
        correlation: { run_id: runId, task_id: req.taskId },
        payload: { condition: 'admitted_pane_unverified', classification: 'UNKNOWN',
          detail: `pane ${tab.pane_id} could not be confirmed: ${error instanceof Error ? error.message : String(error)}` } });
      await recorder.runEnd({ reason: 'orchestrator-pane-unverified' });
      return { kind: 'pane_unverified', runId, paneId: tab.pane_id, detail: error instanceof Error ? error.message : String(error) };
    }
    return {
      kind: 'admitted', taskId: req.taskId, runId,
      provider: req.provider, model: req.model, thinking: req.thinking,
      ...(req.engineVersion === undefined ? {} : { engineVersion: req.engineVersion }),
      tabId: tab.tab_id, paneId: tab.pane_id, argv: launched.argv,
    };
  } catch (error) {
    try {
      await recorder.record({ event_type: 'integrity_condition', task_id: req.taskId,
        payload: { condition: 'orchestrator_launch_failed', detail: `${error instanceof Error ? error.message : String(error)}` } });
    } catch { /* preserve primary failure */ }
    try { await recorder.runEnd({ reason: 'orchestrator-admission-failed' }); } catch { /* preserve primary failure */ }
    return { kind: 'launch_failed', runId, detail: error instanceof Error ? error.message : String(error) };
  } finally { await recorder.close(); }
}
