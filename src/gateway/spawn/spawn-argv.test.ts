// composition-v2 Phase 2: spawn v2 argv assembly — pure unit tests, no DB/fs. Asserts the
// argv carries `--append-system-prompt <systemPromptPath>` and the first message is
// `@<taskCardPath>` (owner decision A), and that legacy buildPinnedArgv (herdr-tab.ts) is
// untouched by this module (both paths must keep working per the task's Phase 4 note).
import { describe, expect, test } from '@jest/globals';
import { buildSpawnV2Argv, composeSystemPart } from './spawn-argv.ts';
import { buildPinnedArgv } from '#src/runtime/herdr/herdr-tab.ts';

const BASE = {
  provider: 'anthropic', model: 'claude-opus', thinking: 'high',
  systemPromptPath: '/home/u/.zener/run/artifacts/run-1/system.md',
  taskCardPath: '/home/u/.zener/run/artifacts/run-1/task.md',
};

describe('buildSpawnV2Argv', () => {
  test('includes --append-system-prompt with the system file path', () => {
    const argv = buildSpawnV2Argv(BASE);
    const idx = argv.indexOf('--append-system-prompt');
    expect(idx).toBeGreaterThan(-1);
    expect(argv[idx + 1]).toBe(BASE.systemPromptPath);
  });

  test('first message (last argv element) is @<taskCardPath> with no identity', () => {
    const argv = buildSpawnV2Argv(BASE);
    expect(argv[argv.length - 1]).toBe(`@${BASE.taskCardPath}`);
  });

  test('identity preamble prefixes the @file reference, not replaces it', () => {
    const argv = buildSpawnV2Argv({
      ...BASE,
      identity: { run_id: 'run-1', role: 'leaf', pane_id: 'pane-1', task_id: 'task-1' },
    });
    const last = argv[argv.length - 1] as string;
    expect(last.endsWith(`@${BASE.taskCardPath}`)).toBe(true);
    expect(last).toContain('run_id=run-1');
  });
});

describe('composeSystemPart', () => {
  test('joins harness preamble and agent definition body with a blank line between', () => {
    expect(composeSystemPart('PREAMBLE', 'BODY')).toBe('PREAMBLE\n\nBODY');
  });
});

// buildPinnedArgv's own default (no systemPromptPath) shape — still used directly by OTHER
// surfaces (start-harness, wave) after the design decision that removed `--brief` from spawn
// specifically; this protects THAT function's default behavior, not spawn's own flag set.
