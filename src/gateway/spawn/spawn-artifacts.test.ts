// composition-v2 Phase 2: artifact writing/cleanup/size-limit/hash unit tests. Pure filesystem,
// no DB — isolated under a per-test ZENER_RUN_ARTIFACTS_ROOT tmp dir so nothing touches the real
// `~/.zener/run/artifacts` tree.
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  writeSpawnArtifacts, closeSpawnArtifacts, spawnArtifactPaths, readSpawnArtifactPart,
  SpawnArtifactTooLargeError, SPAWN_ARTIFACT_MAX_BYTES,
} from './spawn-artifacts.ts';

let root: string;
let prevRoot: string | undefined;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'spawn-artifacts-test-'));
  prevRoot = process.env.ZENER_RUN_ARTIFACTS_ROOT;
  process.env.ZENER_RUN_ARTIFACTS_ROOT = root;
});

afterEach(async () => {
  if (prevRoot === undefined) delete process.env.ZENER_RUN_ARTIFACTS_ROOT;
  else process.env.ZENER_RUN_ARTIFACTS_ROOT = prevRoot;
  await fs.rm(root, { recursive: true, force: true });
});

const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

describe('writeSpawnArtifacts', () => {
  test('writes system.md and task.md under <root>/<run_id>/ with correct content', async () => {
    const written = await writeSpawnArtifacts('run-123', 'SYSTEM PART', 'TASK PART');
    expect(written.systemPath).toBe(path.join(root, 'run-123', 'system.md'));
    expect(written.taskPath).toBe(path.join(root, 'run-123', 'task.md'));
    await expect(readSpawnArtifactPart(written.systemPath)).resolves.toBe('SYSTEM PART');
    await expect(readSpawnArtifactPart(written.taskPath)).resolves.toBe('TASK PART');
  });

  test('returns sha256 hashes of each part', async () => {
    const written = await writeSpawnArtifacts('run-hash', 'S-content', 'U-content');
    expect(written.systemHash).toBe(sha256Hex('S-content'));
    expect(written.taskHash).toBe(sha256Hex('U-content'));
    // sanity: distinct content must not collide
    expect(written.systemHash).not.toBe(written.taskHash);
  });

  test('refuses (named error) when the system part exceeds the 512 KB limit, without writing either file', async () => {
    const oversized = 'x'.repeat(SPAWN_ARTIFACT_MAX_BYTES + 1);
    await expect(writeSpawnArtifacts('run-big-system', oversized, 'small')).rejects.toMatchObject({
      code: 'SPAWN_ARTIFACT_TOO_LARGE', part: 'system',
    });
    await expect(fs.access(spawnArtifactPaths('run-big-system').runDir)).rejects.toThrow();
  });
});
