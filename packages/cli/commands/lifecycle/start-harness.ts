// Start the in-loop orchestrator through the harness control plane.
// This is deliberately separate from `spawn`: leaf routing policy must not
// accidentally authorize an orchestrator, and admission is persisted first.
//
// E9-T9 / composition-v2 Phase 4 (ruling 6): this CLI file parses flags,
// resolves the `orchestrator` agent definition, composes S (harness preamble
// + definition body) and writes the spawn-v2 artifacts (S via
// --append-system-prompt, U — the run DIRECTIVE, what
// cli/briefs/orchestrator-brief.md used to carry — via @task-card), and maps
// the seam's plain outcome to an exit code. Recorder ownership, the
// singleton guard, the S/U snapshot hashes, and the tab/pane launch live in
// `src/gateway/admission/orchestrator-admission.ts` — the same boundary
// `src/gateway/maintenance/maintenance.ts` / `src/gateway/reads/queries.ts` established.
// There is no --brief: cli/briefs/, .zener/scripts/compose-brief.sh, and
// composeOrchestratorBrief are gone. The restart guarantee comes from
// protocol events (as before), not from a brief file.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_HIERARCHY_REFERENCE_STRING_BYTES } from '../../../../src/store/guard/schema.ts';
import { admitOrchestrator, resolveWorkspaceId, ORCHESTRATOR_PIN, PI_BIN, PI_VERSION_ARGV } from '../../../../src/gateway/admission/orchestrator-admission.ts';
import { recordAdmissionBinding } from '../../../../src/gateway/admission/admission-binding.ts';
import { AgentFileError, readAgentFile } from '../../../../src/gateway/spawn/agent-file.ts';
import { writeSpawnArtifacts, SpawnArtifactTooLargeError } from '../../../../src/gateway/spawn/spawn-artifacts.ts';
import { composeSystemPart } from '../../../../src/gateway/spawn/spawn-argv.ts';
import { makeRunId } from '../../../../src/gateway/composition/local-harness.ts';
import type { Command } from '#cli/context.ts';
import { parseFlags } from '#cli/harness.ts';
import type { EngineProbeResult, ProbeEngine } from './types.ts';
export type { EngineProbeResult, ProbeEngine } from './types.ts';

// The orchestrator pin lives in src/runtime/herdr/pi.ts (ORCHESTRATOR_PIN): a single
// exact provider/model/thinking, no flag bypasses it.
const ENGINE_PROBE_TIMEOUT_MS = 5000;
const ENGINE_VERSION_MAX_BYTES = 128;

// E4: `pi --version` with a bounded timeout. Argument array, no shell.
const defaultProbeEngine: ProbeEngine = () => new Promise((resolve) => {
  execFile(PI_BIN, [...PI_VERSION_ARGV], { encoding: 'utf8', timeout: ENGINE_PROBE_TIMEOUT_MS }, (err, stdout) => {
    if (err !== null) { resolve({ ok: false, reason: err.message.split('\n')[0] ?? 'probe failed' }); return; }
    resolve({ ok: true, version: stdout });
  });
});

// First line, trimmed, <=128 bytes. Empty => absent (the caller records a reason), never ''.
function versionLine(raw: string | undefined): string | undefined {
  const line = (raw ?? '').split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0);
  if (line === undefined) return undefined;
  return Buffer.from(line, 'utf8').subarray(0, ENGINE_VERSION_MAX_BYTES).toString('utf8').replace(/\uFFFD+$/, '');
}
// Product is the whole deliverable, and the project being worked is the same
// deliverable. These explicit identities are forwarded only for NEW events;
// lower-level callers may omit them and Recorder will preserve that UNKNOWN.
const PRODUCT_ID_DEFAULT = 'harness';
export const VALUE_FLAGS = ['task-id', 'agent-file', 'task-card', 'provider', 'model', 'thinking', 'workspace', 'requirement-ref', 'product-scope', 'lane-cap', 'product-id'] as const;

// IA-001: there is NO bypass flag. `--supersede` was REMOVED: with a live
// admitted orchestrator it admitted a SECOND one on operator assertion, while
// the only "evidence" was a freshly written `orchestrator_superseded` event —
// a claim, not a termination. Terminal/reclaim proof and the guard's own
// release conditions are the same Store evidence (a recorded `pane_reclaimed`
// or a terminal run event), so a proof-demanding flag could never fire on a
// live conflict: it would be dead code preserving the illusion of a bypass.
// The only way past a live orchestrator is evidence that its claim was
// released — end the run or reclaim the pane in the Store.
export const BOOL_FLAGS = ['json'] as const;

export const startHarness: Command = async (ctx) => {
  const parsed = parseFlags(ctx.argv, { value: VALUE_FLAGS, boolean: BOOL_FLAGS });
  if ('error' in parsed) { ctx.stderr(`harness start-harness: ${parsed.error}`); return { exitCode: 2 }; }
  const get = (name: string): string => {
    const v = parsed.parsed.flags.get(name);
    return typeof v === 'string' ? v : '';
  };
  const taskId = get('task-id') || 'US014-INLOOP-ORCHESTRATOR';
  // --product-id selects which product's orchestrator definition is launched.
  // Default is the harness product, so existing callers are unchanged.
  const PRODUCT_ID = get('product-id') || PRODUCT_ID_DEFAULT;
  const PROJECT_ID = PRODUCT_ID;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(PRODUCT_ID)) {
    ctx.stderr(`harness start-harness: PRODUCT_ID_INVALID: ${PRODUCT_ID}`);
    return { exitCode: 2 };
  }
  const pin = ORCHESTRATOR_PIN;
  const scopeFlag = get('product-scope');
  const requestedScope = scopeFlag === '' ? ['*'] : [...new Set(scopeFlag.split(',').map((id) => id.trim()).filter(Boolean))].sort();
  const registry = (ctx as typeof ctx & { productRegistry?: { getProduct(id: string): unknown } }).productRegistry;
  if (PRODUCT_ID !== PRODUCT_ID_DEFAULT && (registry === undefined || registry.getProduct(PRODUCT_ID) === undefined)) {
    ctx.stderr(`harness start-harness: PRODUCT_NOT_FOUND: no product registered with id "${PRODUCT_ID}" (use --registry <path>)`);
    return { exitCode: 2 };
  }
  if (requestedScope.length === 0 || (scopeFlag !== '' && registry === undefined) || requestedScope.some((id) => id !== '*' && registry?.getProduct(id) === undefined)) {
    // D3: a scoped run needs a product registry — it is only loaded for --product or --registry.
    ctx.stderr(`harness start-harness: PRODUCT_NOT_FOUND: invalid or unregistered product in --product-scope${scopeFlag !== '' && registry === undefined ? ' (scoped runs require --registry <path>)' : ''}`);
    return { exitCode: 2 };
  }
  const laneCap = get('lane-cap');
  if (laneCap !== '' && (!/^[0-9]+$/.test(laneCap) || Number(laneCap) < 1 || Number(laneCap) > 18)) {
    ctx.stderr('harness start-harness: --lane-cap must be an integer from 1 to 18');
    return { exitCode: 2 };
  }
  // Ruling 6: no default task card any more — cli/briefs/orchestrator-brief.md
  // (the old fixed default) is deleted along with the rest of cli/briefs/.
  // --task-card is required, exactly like `harness run`'s spawn-v2 surface.
  const taskCard = get('task-card');
  if (taskCard === '') {
    ctx.stderr('harness start-harness: missing required flag: --task-card');
    return { exitCode: 2 };
  }
  // The orchestrator's own definition is a file the operator picks (typically an
  // AGENT.md file); the engine keeps no agent catalog.
  const agentFile = get('agent-file');
  if (agentFile === '') {
    ctx.stderr('harness start-harness: missing required flag: --agent-file');
    return { exitCode: 2 };
  }
  // US014-T4 (D-SUPERVISOR-010): admission provenance. The requirement
  // reference is EXPLICIT and optional — never inferred from the brief, the
  // cwd, or the environment. An unsupplied reference records NO key at all
  // (conditional spread, mirroring the recorder.ts hierarchy handling), so a
  // reader resolves it to UNKNOWN — never to an empty or defaulted success.
  const requirementRefFlag = get('requirement-ref');
  const requirementRef = requirementRefFlag.length > 0 ? requirementRefFlag : undefined;
  if (requirementRef !== undefined) {
    // Untrusted provenance metadata: bounded and one-line, consistent with the
    // existing reference validation; rejected before anything is recorded.
    if (/[\r\n]/.test(requirementRef)) {
      ctx.stderr('harness start-harness: --requirement-ref must be a single line');
      return { exitCode: 2 };
    }
    if (Buffer.byteLength(requirementRef, 'utf8') > MAX_HIERARCHY_REFERENCE_STRING_BYTES) {
      ctx.stderr(`harness start-harness: --requirement-ref exceeds max ${MAX_HIERARCHY_REFERENCE_STRING_BYTES} bytes`);
      return { exitCode: 2 };
    }
  }
  const provider = get('provider') || pin.provider;
  const model = get('model') || pin.model;
  const thinking = get('thinking') || pin.thinking;
  if (provider !== pin.provider || model !== pin.model || thinking !== pin.thinking) {
    ctx.stderr(`harness start-harness: REFUSED — the orchestrator is pinned to ${pin.provider}/${pin.model}/${pin.thinking}`);
    return { exitCode: 3 };
  }
  const taskCardPath = path.resolve(ctx.cwd, taskCard);
  if (!fs.existsSync(taskCardPath) || !fs.statSync(taskCardPath).isFile()) {
    ctx.stderr(`harness start-harness: --task-card does not exist: ${taskCard}`);
    return { exitCode: 2 };
  }
  // E4: pi probe — before the lock and before any Store byte. No ghost claim on failure.
  const probe = await (((ctx as typeof ctx & { probeEngine?: ProbeEngine }).probeEngine) ?? defaultProbeEngine)();
  if (!probe.ok) {
    ctx.stderr(`harness start-harness: ENGINE_UNAVAILABLE: pi: ${probe.reason}`);
    return { exitCode: 3 };
  }
  const engineVersion = versionLine(probe.version);
  // Ruling 6: S is the harness preamble + the orchestrator's agent definition
  // file (--agent-file), read the same way spawn-v2 reads leaf definitions (run.ts).
  let definition: { body: string };
  try {
    definition = ctx.resolveAgentDefinition !== undefined
      ? await ctx.resolveAgentDefinition(agentFile)
      : await readAgentFile(agentFile, ctx.cwd);
  } catch (error) {
    if (error instanceof AgentFileError) {
      ctx.stderr(`harness start-harness: agent refused: ${error.message}`);
      return { exitCode: 3 };
    }
    ctx.stderr(`harness start-harness: agent resolution failed: ${error instanceof Error ? error.message : String(error)}`);
    return { exitCode: 1 };
  }
  const harnessPreamble = 'You are the in-loop orchestrator, launched by the harness under composition v2 '
    + 'spawn-v2 (--append-system-prompt + @task-card). Follow the agent definition body below, then this '
    + "run's directive, handed to you as your first message.";
  const systemContent = composeSystemPart(harnessPreamble, definition.body);
  const taskContent = fs.readFileSync(taskCardPath, 'utf8');
  const spawnRunId = makeRunId(ctx.now !== undefined ? ctx.now() : new Date());
  let written: Awaited<ReturnType<typeof writeSpawnArtifacts>>;
  try {
    written = await writeSpawnArtifacts(spawnRunId, systemContent, taskContent);
  } catch (error) {
    if (error instanceof SpawnArtifactTooLargeError) {
      ctx.stderr(`harness start-harness: spawn refused: ${error.message}`);
      return { exitCode: 2 };
    }
    throw error;
  }
  const workspaceFlag = get('workspace') || process.env.HERDR_WORKSPACE_ID || undefined;
  const workspace = workspaceFlag ?? 'w7';

  // D2: the admitting process's session (NOT the launched orchestrator's own).
  const callerSession = process.env.PI_SESSION_ID;
  const admittedBy = callerSession !== undefined && callerSession.length > 0 && callerSession.length <= 256 && !/\s/.test(callerSession)
    ? callerSession : undefined;
  const outcome = await admitOrchestrator(
    { cwd: ctx.cwd, executor: ctx.executor, listPanes: ctx.listPanes, now: ctx.now,
      withAdmissionLock: (ctx as typeof ctx & { withAdmissionLock?: <T>(fn: () => Promise<T>) => Promise<T> }).withAdmissionLock },
    {
      taskId, taskCardPath: written.taskPath, systemPromptPath: written.systemPath, requirementRef,
      productId: requestedScope[0] === '*' ? PRODUCT_ID : requestedScope[0], projectId: PROJECT_ID,
      productScope: requestedScope, laneCap: laneCap === '' ? undefined : Number(laneCap), provider, model, thinking, workspace,
      ...(engineVersion === undefined ? { engineVersionReason: 'probe_output_empty' } : { engineVersion }),
      ...(admittedBy === undefined ? {} : { admittedBySessionId: admittedBy }),
    },
  );

  switch (outcome.kind) {
    case 'hash_unchunkable':
      // Unreachable over sha256 output; fail closed rather than admit hashless.
      ctx.stderr('harness start-harness: internal error: S/U hash is not chunkable');
      return { exitCode: 1 };
    case 'runtime_unreadable':
      ctx.stderr(`harness start-harness: REFUSED — cannot read live panes, so orchestrator uniqueness is UNKNOWN: ${outcome.detail}`);
      return { exitCode: 3 };
    case 'refused_live':
      ctx.stderr('harness start-harness: REFUSED — a live in-loop orchestrator is already admitted; exactly one may run');
      for (const conflict of outcome.conflicts) ctx.stderr(`  ${conflict}`);
      ctx.stderr('  If you were launched by start-harness, you ARE the orchestrator — do not admit another.');
      ctx.stderr('  There is no bypass flag: end the run or reclaim its pane in the Store, and admission then proceeds on evidence.');
      return { exitCode: 3 };
    case 'pane_not_materialized':
      ctx.stderr(`harness start-harness: admission is UNBACKED — pane ${outcome.paneId} did not materialize`);
      return { exitCode: 1 };
    case 'pane_unverified':
      ctx.stderr(`harness start-harness: admission NOT confirmed for pane ${outcome.paneId}`);
      return { exitCode: 1 };
    case 'launch_failed': {
      ctx.stderr(`harness start-harness: launch failed: ${outcome.detail}`);
      // Diagnostic-only hint (never an automatic retry: admission bytes for
      // this failed attempt are already persisted as an unbacked ghost — see
      // orchestrator-admission.ts; a same-tick retry risks a run_id/shard
      // collision on an unchanged clock). The historical hardcoded `w7`
      // default is a documented scope leak
      //.
      if (workspaceFlag === undefined && outcome.detail.includes('workspace_not_found')) {
        const resolved = await resolveWorkspaceId(ctx.executor);
        if (resolved !== workspace) {
          ctx.stderr(`harness start-harness: hint: the live Herdr workspace is '${resolved}', not '${workspace}'. Re-run with --workspace ${resolved}`);
        }
      }
      return { exitCode: 1 };
    }
    case 'admitted': {
      // Bind the admitted run to the exact Pi session at admission time. The
      // existing child_pi_session_binding vocabulary is used; absence is
      // recorded explicitly rather than guessed or backfilled.
      await recordAdmissionBinding({
        taskId: outcome.taskId, runId: outcome.runId,
        productId: PRODUCT_ID, projectId: PROJECT_ID,
        piSessionId: process.env.PI_SESSION_ID,
      });
      const result = {
        task_id: outcome.taskId, run_id: outcome.runId, session_id: outcome.runId,
        provider: outcome.provider, model: outcome.model, thinking: outcome.thinking,
        engine: 'pi',
        ...(outcome.engineVersion === undefined ? {} : { engine_version: outcome.engineVersion }),
        tab_id: outcome.tabId, pane_id: outcome.paneId, argv: outcome.argv,
      };
      ctx.stdout(parsed.parsed.flags.has('json') ? JSON.stringify(result) : `orchestrator admitted: ${outcome.runId} tab=${outcome.tabId} pane=${outcome.paneId}`);
      return { exitCode: 0 };
    }
  }
};
