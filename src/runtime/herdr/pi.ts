// pi is the only agent runtime the engine launches. Everything pi-specific lives here:
// the command word, the Herdr agent kind, the orchestrator pin, and the argv builder.
// Pure, no I/O.
import type { RunPinnedInput } from './types.ts';
import { identityPreamble } from './identity-preamble.ts';

export const PI_BIN = 'pi';
/** Expected Herdr `agent` value for a pane running pi. */
export const PI_HERDR_KIND = 'pi';
export const PI_VERSION_ARGV: readonly string[] = ['--version'];
/** Tokens renderPaneCommand leaves bare (command word + literal short flags). */
export const PI_BARE_TOKENS: ReadonlySet<string> = new Set(['pi', '-e']);

// OWNER DECISION (2026-10-01): the orchestrator runs anthropic/claude-opus-5-5 with
// thinking 'medium'; a single exact value, no flag bypasses it.
export const ORCHESTRATOR_PIN = { provider: 'anthropic', model: 'claude-opus-5-5', thinking: 'medium' } as const;

// spawn-v2: `systemPromptPath` present => the task card is a file reference
// (`@<promptPath>`) and the agent definition is appended to pi's system prompt;
// absent => the legacy "Read the one file in full" pointer prose.
export function buildPiArgv(input: RunPinnedInput): string[] {
  const message = input.systemPromptPath === undefined
    ? `Read ${input.promptPath} in full and follow it exactly.`
    : `@${input.promptPath}`;
  return [
    PI_BIN,
    ...(input.extensionPath === undefined ? [] : ['-e', input.extensionPath]),
    '--provider', input.provider,
    '--model', input.model,
    '--thinking', input.thinking,
    ...(input.systemPromptPath === undefined ? [] : ['--append-system-prompt', input.systemPromptPath]),
    input.identity === undefined ? message : `${identityPreamble(input.identity)} ${message}`,
  ];
}
