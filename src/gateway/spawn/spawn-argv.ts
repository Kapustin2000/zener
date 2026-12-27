// composition-v2 Phase 2 spawn v2 argv assembly — owner decision A. Replaces the single
// `--brief <path>` file-pointer message (herdr-tab.ts buildPinnedArgv) for the agent-file
// spawn path: S (harness preamble + agent definition body, resolveAgentDefinition().body) is
// handed to `pi` via `--append-system-prompt <file>`; U (the task card) is handed as `@<file>`
// in the first positional message, per `pi --help`'s documented `[@files...] [messages...]`
// argv shape (composition-v2-preflight.md §4 — `pi` has no stdin-first-message flag; this is a
// FILE-based delivery, not a stdin pipe, despite the owner's original "stdin" phrasing there).
// Option C (pi rpc mode) is rejected per owner decision A and MUST NOT be implemented here.
//
// The legacy `--brief` path (buildPinnedArgv, herdr-tab.ts) is UNCHANGED and stays live until
// Phase 4 dissolves briefs. `buildPinnedArgv` itself now natively supports the spawn-v2 shape
// (its optional `systemPromptPath` field, added alongside this module): this function is a
// thin, spawn-v2-only-named wrapper over it — kept so callers and tests can spell out the
// spawn-v2 contract explicitly without reaching for the more general legacy-or-v2 function, with
// zero risk of the two argv-building code paths drifting apart.
import { buildPinnedArgv } from '#src/runtime/herdr/herdr-tab.ts';
import type { LaunchIdentity } from '#src/runtime/herdr/types.ts';

/**
 * The one harness preamble string prepended to every spawn-v2 system part
 * (composeSystemPart's first argument). A single exported constant so every
 * spawn-v2 composition site — the single-task CLI (`cli/commands/lifecycle/
 * run.ts`) and the scheduler's per-attempt composition (`src/orchestration/
 * dispatch/attempt/launch.ts`, item A2) — reuses the SAME text instead of
 * each hand-copying it (item A2 owner instruction: reuse, do not duplicate).
 */
export const HARNESS_SPAWN_V2_PREAMBLE = 'You are launched by the harness under composition v2 spawn-v2 '
  + '(--append-system-prompt + @task-card). Follow the agent definition body below, then '
  + 'the task card handed to you as your first message.';

export type SpawnV2ArgvInput = {
  provider: string;
  model: string;
  thinking: string;
  extensionPath?: string;
  systemPromptPath: string;
  taskCardPath: string;
  identity?: LaunchIdentity;
};

/**
 * Build the pinned `pi` argv for spawn v2: `--append-system-prompt <systemPromptPath>`
 * plus a first message of `@<taskCardPath>` (optionally identity-prefixed). Delegates to
 * `buildPinnedArgv` (herdr-tab.ts) — the same function the real Herdr gateway calls — so this
 * module can never diverge from production argv assembly.
 */
export function buildSpawnV2Argv(input: SpawnV2ArgvInput): string[] {
  return buildPinnedArgv({
    provider: input.provider,
    model: input.model,
    thinking: input.thinking,
    promptPath: input.taskCardPath,
    systemPromptPath: input.systemPromptPath,
    ...(input.extensionPath === undefined ? {} : { extensionPath: input.extensionPath }),
    ...(input.identity === undefined ? {} : { identity: input.identity }),
  });
}

/**
 * Compose S (the system part) from the harness preamble plus the resolved agent definition
 * body. Kept as a pure string-join here; the harness preamble text itself is owned by whichever
 * caller already has the identity/run context (kept out of this module so it has no DB/harness
 * dependency beyond string composition).
 */
export function composeSystemPart(harnessPreamble: string, agentDefinitionBody: string): string {
  return `${harnessPreamble}\n\n${agentDefinitionBody}`;
}
