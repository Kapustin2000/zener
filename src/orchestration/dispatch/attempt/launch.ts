// Admission + pinned-argv launch seam for the scheduler.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { env, inheritedEnv, resolvedStoreEnv } from '#src/config/env.ts';
import { chunkSha256Hex } from '#src/store/guard/schema.ts';
import { makeTaskRecord } from '#src/orchestration/core/task.ts';
import type { TaskRecord } from '#src/orchestration/core/types.ts';
import type { RuntimeGateway } from '#src/runtime/ports/runtime-gateway.ts';
import { HerdrRuntimeGateway } from '#src/runtime/herdr/herdr-gateway.ts';
import { createRecordedTab } from '#src/runtime/telemetry/pane-events.ts';
import { childCorrelation } from './correlation.ts';
import { validateDispatchContract } from '../token-bank/dispatch-contract.ts';
import type { ConcurrencyEvidence } from '#src/orchestration/schedule/types.ts';
import { boundedOneLine } from '#src/orchestration/schedule/text.ts';
import { writeSpawnArtifacts } from '#src/gateway/spawn/spawn-artifacts.ts';
import { composeSystemPart, HARNESS_SPAWN_V2_PREAMBLE } from '#src/gateway/spawn/spawn-argv.ts';
import { finalizeLeafSystemPart, harnessCliAbsolutePath } from '#src/gateway/spawn/leaf-report-footer.ts';
import { requireAgentFile } from '#src/gateway/spawn/agent-file.ts';
export type { IntercomSource, LaunchDeferral, LaunchDependencies } from './types.ts';
import type { IntercomSource, LaunchDependencies } from './types.ts';
import { powerGuardBlock } from '#src/runtime/power/power-guard.ts';

function runtimeFor(d: LaunchDependencies): RuntimeGateway {
  return d.runtime ?? new HerdrRuntimeGateway({ executor: d.executor as never, protectedTabIds: d.protectedTabs });
}

export async function launchOne(d: LaunchDependencies): Promise<'launched' | 'deferred'> {
  const { id, node } = d;
  const runtime = runtimeFor(d);
  let record: TaskRecord | null = null;
  const nextAttempt = async (): Promise<number> => {
    const events = await d.readStoreEventsForAdmission() as readonly Record<string, unknown>[];
    let latest = 0;
    for (const event of events) {
      if ((event.event_type !== 'child_admitted' && event.event_type !== 'child_failed') || event.task_id !== id) continue;
      const payload = event.payload;
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) continue;
      const admittedRecord = (payload as Record<string, unknown>).record;
      const attempt = admittedRecord !== null && typeof admittedRecord === 'object' && !Array.isArray(admittedRecord)
        ? (admittedRecord as Record<string, unknown>).attempt
        : (payload as Record<string, unknown>).attempt;
      if (typeof attempt === 'number' && Number.isInteger(attempt) && attempt > latest) latest = attempt;
    }
    return latest + 1;
  };
  const admit = async (): Promise<'launched' | 'deferred'> => {
    try {
      const storeEnv = resolvedStoreEnv();
      // Validate the route at the final scheduler boundary before pane allocation
      // or any other launch side effect. Missing settings are a refusal, never
      // values to inherit from the parent process.
      const dispatch = validateDispatchContract({
        provider: node.required_provider,
        model: node.required_model,
        reasoning: node.required_thinking,
      });
      if (!dispatch.valid) {
        const detail = `invalid child dispatch contract: ${dispatch.issues
          .map((issue) => `${issue.code} at ${issue.path}`).join(', ')}`;
        await d.failTask(id, undefined, { code: 'LAUNCH_FAILED', detail, failureClass: 'crash' });
        return 'launched';
      }
      // item A2 (composition-v2 Phase 2, scheduled path): resolve the leaf
      // agent BEFORE any pane allocation, mirroring local-harness.ts's
      // launchOnly(). `d.precomposed` wins when the CLI already resolved and
      // wrote this task's S/U (run.ts's single-task `--agent` path, both
      // `--launch-only` and scheduled) — used as-is, no second resolution or
      // artifact write. Otherwise, when `resolveLeafAgent` is supplied (the
      // taskmgr/wave path, which carries no pre-composed S/U), read the
      // task's agent definition file now (its own, else the wave default);
      // no file at all is a refusal (AGENT_FILE_INVALID). A thrown resolution
      // failure here reaches the SAME generic catch(e) at the bottom of this
      // function every other pre-launch failure already goes through, so it
      // is recorded as a named LAUNCH_FAILED (detail carries the
      // AGENT_FILE_INVALID code) via the existing named-failure-recording
      // path — never an uncaught crash.
      const agentDef = d.precomposed !== undefined || d.resolveLeafAgent === undefined
        ? undefined
        : await d.resolveLeafAgent(requireAgentFile(id, d.taskAgentFile ?? null));
      let livePaneIds: ReadonlySet<string>;
      try {
        livePaneIds = await d.readLivePaneIds(runtime);
      } catch (e) {
        d.lockDeferrals.push({ id, code: 'PANE_UNAVAILABLE', detail: boundedOneLine(
          `admission gate: runtime pane list unreadable (fail-closed, not launched): ${e instanceof Error ? e.message : String(e)}`, 512) });
        return 'deferred';
      }
      // W42 power guard (scheduler launch path): Mac on battery < 30% => defer with the typed code.
      const powerBlock = powerGuardBlock(Date.now());
      if (powerBlock !== null) {
        d.lockDeferrals.push({ id, code: 'POWER_GUARD_ON_BATTERY_LOW', detail: boundedOneLine(
          `admission gate: POWER_GUARD_ON_BATTERY_LOW: ${powerBlock.detail}`, 512) });
        return 'deferred';
      }
      const external = d.occupiedLaunchSlots(
        await d.readStoreEventsForAdmission(),
        { excludeTaskIds: [...d.running.keys()], livePaneIds },
      );
      if (d.running.size + external.count >= d.effectiveCap) {
        d.lockDeferrals.push({ id, code: 'CONSERVATIVE_DEFAULT', detail:
          `admission gate: cap reached: effective max_concurrency=${d.effectiveCap} (running=${d.running.size} external_occupied=${external.count} stale=${external.stale_count} unbacked=${external.unbacked_count})` });
        return 'deferred';
      }
      const gateConcurrency: ConcurrencyEvidence = {
        requested: d.capResolution.requested, effective: d.effectiveCap,
        occupied: d.running.size + external.count,
        free: Math.max(0, d.effectiveCap - d.running.size - external.count),
        source: d.capResolution.source,
      };
      // Each admitted execution gets its own identity, including retries of
      // the same task. The scheduler's Recorder maintains agent_id 'scheduler',
      // while each execution record receives a unique agent_id via randomUUID().
      const agent_id = `agent-${randomUUID()}`;
      const attempt = await nextAttempt();
      record = makeTaskRecord({ task_id: id, run_id: `sched-${id}`, session_id: `sess-${id.toLowerCase()}`,
        agent_id, parent_session_id: d.recorder.session_id,
        provider: node.required_provider, model: node.required_model, thinking: node.required_thinking,
        // item A3: usage binding goes through the identity-preamble run_id
        // token (usage-wiring.ts bindSessionFiles step 2), not brief_path
        // matching — brief_path is no longer written on new records.
        // Readers keep accepting it on historical events.
        tab_id: null, pane_id: null, attempt, created_at: d.nowIso() });
      const { tab_id, pane_id } = await createRecordedTab(d.recorder, {
        task_id: id, run_id: `sched-${id}`, session_id: `sess-${id.toLowerCase()}`,
      }, {
        workspace: d.workspace, cwd: d.cwd,
        label: `${id} · ${node.required_provider} · ${node.required_model}`,
        ...(storeEnv === undefined ? {} : { storeEnv }),
      }, { runtime });
      const promptPath = d.promptPath(id);
      const run_id = `sched-${id}`;
      // item A2: two ways to arrive at spawn-v2 evidence for this attempt —
      // `d.precomposed` (the CLI already resolved+wrote S/U) is used as-is;
      // otherwise, when the leaf agent resolved above, compose S (the SAME
      // preamble composer launchOnly()'s CLI caller uses,
      // composeSystemPart/HARNESS_SPAWN_V2_PREAMBLE — spawn-argv.ts) and
      // write both spawn-v2 parts for THIS attempt's run_id here. U (the task
      // card) is read from the exact same file `promptPath` already points
      // at — whatever the scheduler already uses as the task card/brief for
      // this task today; only the DELIVERY changes (file reference, not
      // inline pointer prose), never the content. Neither path applies
      // (spawnV2 stays undefined) => the legacy "Read <brief> in full"
      // launch, byte-identical to before this option existed.
      const spawnV2: {
        systemPath: string; taskPath: string; systemHash: string; taskHash: string;
        agentName: string; definitionHash?: string;
      } | undefined = d.precomposed !== undefined
        ? {
            systemPath: d.precomposed.systemPromptPath, taskPath: d.precomposed.taskCardPath,
            systemHash: d.precomposed.systemPromptHash, taskHash: d.precomposed.taskCardHash,
            agentName: d.precomposed.agentName,
          }
        : agentDef === undefined
          ? undefined
          : {
              ...(await writeSpawnArtifacts(
                run_id,
                finalizeLeafSystemPart({
                  system: composeSystemPart(HARNESS_SPAWN_V2_PREAMBLE, agentDef.body),
                  runId: run_id, taskId: id, cliPath: harnessCliAbsolutePath(),
                }),
                // `promptPath` is the exact same value the legacy "Read
                // <promptPath> in full" pointer already used as the task
                // card/brief today — read AS-IS when it is a real file. A
                // taskmgr-originated task's own `promptPath` today is
                // actually its WORKSPACE (cli/bridges/taskmgr-wave-graph.ts:
                // "the taskmgr reader currently does not expose brief
                // paths"), never a file — falling back to the legacy pointer
                // SENTENCE as the task card's own content is therefore the
                // faithful "same content, new delivery" migration for that
                // caller, not a guess: it is byte-identical to what the
                // child would have read as its first message before.
                await readFile(promptPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
                  if (error.code === 'EISDIR' || error.code === 'ENOENT') {
                    return `Read ${promptPath} in full and follow it exactly.`;
                  }
                  throw error;
                }),
              )),
              agentName: agentDef.name, definitionHash: agentDef.definitionHash,
            };
      let protocolOutputPath: string | undefined;
      if (d.protocolDir !== undefined) {
        // Encode both identity components so arbitrary task ids cannot escape
        // the caller's directory or collide with another task/run pair.
        const fileName = `${encodeURIComponent(id)}.${encodeURIComponent(run_id)}.ndjson`;
        protocolOutputPath = join(d.protocolDir, fileName);
        await mkdir(d.protocolDir, { recursive: true });
        await writeFile(protocolOutputPath, '', { flag: 'wx' });
      }
      record = makeTaskRecord({ task_id: id, run_id, session_id: `sess-${id.toLowerCase()}`,
        agent_id, parent_session_id: d.recorder.session_id,
        provider: node.required_provider, model: node.required_model, thinking: node.required_thinking,
        // See the item A3 note on the record above — same reason.
        tab_id, pane_id, attempt, created_at: d.nowIso() });
      try {
        const hierarchy = d.hierarchy;
        const hierarchyHashChunks = hierarchy?.hierarchy_snapshot_hash === undefined ? undefined : chunkSha256Hex(hierarchy.hierarchy_snapshot_hash);
        await d.recorder.record({ event_type: 'agent_registered', payload: {
          role: 'leaf', responsibility: `task ${id}`, capabilities: ['scheduler-launched'],
          ...(hierarchy?.hierarchy_agent_id === undefined ? {} : { hierarchy_agent_id: hierarchy.hierarchy_agent_id }),
          ...(hierarchy?.hierarchy_snapshot_id === undefined ? {} : { hierarchy_snapshot_id: hierarchy.hierarchy_snapshot_id }),
          ...(hierarchy?.hierarchy_snapshot_hash === undefined ? {} : { hierarchy_snapshot_hash: hierarchy.hierarchy_snapshot_hash,
            ...(hierarchyHashChunks === null || hierarchyHashChunks === undefined ? {} : { hierarchy_snapshot_hash_chunks: hierarchyHashChunks }) }),
        }, task_id: id, correlation: childCorrelation(record) });
      } catch (error) { d.reportStoreWriteFailure('agent_registered', error); }
      // pi-hooks extension (Lane 2): scoped to THIS
      // launch path only — harness-launched leaf children. Orchestrators
      // (orchestrator-admission.ts) and direct `pi` runs never read
      // env.hook.extensionPath here, so they never get `-e`. Unset (the
      // default) leaves this launch byte-identical to before the option
      // existed.
      const extensionPath = env.hook.extensionPath;
      const started = await runtime.startAgent(pane_id, {
        provider: node.required_provider, model: node.required_model,
        thinking: node.required_thinking,
        // item A2: spawn-v2 hands `pi` the task card as `@<task.md>` (U) and
        // the composed agent definition via `--append-system-prompt` (S).
        // Legacy (no resolved agent) stays the "Read <brief> in full"
        // pointer, byte-identical to before this option existed.
        promptPath: spawnV2 === undefined ? promptPath : spawnV2.taskPath,
        identity: { run_id, role: 'leaf', agentId: pane_id, identityId: agent_id, task_id: id,
          ...(protocolOutputPath === undefined ? {} : { protocolOutputPath }) },
        ...(extensionPath === undefined ? {} : { extensionPath }),
        ...(spawnV2 === undefined ? {} : { systemPromptPath: spawnV2.systemPath }),
      });
      const argv = [...started.argv];
      for (const flag of ['--provider', '--model', '--thinking']) {
        if (!argv.includes(flag)) throw new Error(`argv missing explicit ${flag} for ${id}`);
      }
      // Same argv-evidence presence check as --provider/--model/--thinking,
      // scoped to only fire when this attempt actually asked for the
      // extension (ZENER_PI_HOOKS_EXTENSION configured).
      if (extensionPath !== undefined && !argv.includes('-e')) {
        throw new Error(`argv missing explicit -e for ${id} (ZENER_PI_HOOKS_EXTENSION configured)`);
      }
      const admission = await d.recorder.childAdmitted(id, {
        tab_id, pane_id, argv, record: { ...record }, concurrency: { ...gateConcurrency },
        // item A2: ADDITIVE spawn-v2 admission evidence — present iff this
        // attempt resolved and launched via spawn-v2 (agentDef/spawnV2
        // defined), same precedent as local-harness.ts's launchOnly()
        // admission (system_sha256_chunks/task_sha256_chunks/agent_name) plus
        // definition_hash_chunks for the resolved agent definition body's own
        // hash. Chunked (never raw 64-hex) — src/store/guard/redaction.ts's
        // hex_b64_run pattern would otherwise redact a bare sha256 hex run as
        // a secret-shaped value.
        ...(spawnV2 === undefined ? {} : {
          agent_name: spawnV2.agentName,
          ...(chunkSha256Hex(spawnV2.systemHash) === null ? {} : { system_sha256_chunks: chunkSha256Hex(spawnV2.systemHash) }),
          ...(chunkSha256Hex(spawnV2.taskHash) === null ? {} : { task_sha256_chunks: chunkSha256Hex(spawnV2.taskHash) }),
          ...(spawnV2.definitionHash === undefined || chunkSha256Hex(spawnV2.definitionHash) === null ? {} : { definition_hash_chunks: chunkSha256Hex(spawnV2.definitionHash) }),
        }),
      }, childCorrelation(record));
      node.status = 'running'; node.run_id = record.run_id; node.session_id = record.session_id;
      d.running.set(id, { record, tab_id, pane_id, evidenceSource: 'parent_relay', bootedAt: d.clock() });
      if (d.paneOutputSource !== undefined) {
        const pane = d.paneOutputSource(pane_id);
        if (!pane || typeof pane.next !== 'function') throw new Error(`pane output source missing for ${id}`);
        const binding = d.recordedSource(pane, 'pane_output', id);
        d.bindings.push(binding); d.paneBindings.set(id, binding);
      }
      d.onLaunch(admission);
      return 'launched';
    } catch (e) {
      await d.failTask(id, undefined, { code: 'LAUNCH_FAILED', detail: e instanceof Error ? e.message : String(e), failureClass: 'crash' }, record);
      return 'launched';
    }
  };
  try {
    return await d.withAdmissionLock(d.dbEnv ?? inheritedEnv(), admit);
  } catch (e) {
    if (d.isAdmissionLockTimeout(e)) {
      d.lockDeferrals.push({ id, code: 'CONSERVATIVE_DEFAULT', detail: `admission lock timeout: ${e instanceof Error ? e.message : String(e)}` });
      return 'deferred';
    }
    throw e;
  }
  return 'launched';
}
