import { expect, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentFileError, readAgentFile } from './agent-file.ts';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-file-'));

test('reads an AGENT.md, names it from frontmatter canonical_name, and pins sha256 of the bytes', async () => {
  const dir = path.join(tmp(), 'frontend-engineer');
  fs.mkdirSync(dir);
  const body = '---\nagent_id: X\ncanonical_name: frontend-engineer-zener\n---\n# Frontend\n';
  fs.writeFileSync(path.join(dir, 'AGENT.md'), body);
  const def = await readAgentFile(path.join(dir, 'AGENT.md'));
  expect(def.name).toBe('frontend-engineer-zener');
  expect(def.agentId).toBe('X');
  expect(def.body).toBe(body);
  expect(def.definitionHash).toBe(createHash('sha256').update(body).digest('hex'));
  expect(def.sourcePath).toBe(fs.realpathSync(path.join(dir, 'AGENT.md')));
});

test('without frontmatter: AGENT.md is named after its directory, other files after their stem', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'reviewer'));
  fs.writeFileSync(path.join(root, 'reviewer', 'AGENT.md'), '# Reviewer\n');
  fs.writeFileSync(path.join(root, 'leaf.md'), '# Leaf\n');
  expect((await readAgentFile('reviewer/AGENT.md', root)).name).toBe('reviewer');
  expect((await readAgentFile('leaf.md', root)).name).toBe('leaf');
  expect((await readAgentFile('leaf.md', root)).agentId).toBeUndefined();
});

test('refuses a missing, directory, or empty file with AGENT_FILE_INVALID', async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'empty.md'), '  \n');
  await expect(readAgentFile(path.join(root, 'nope.md'))).rejects.toThrow(AgentFileError);
  await expect(readAgentFile(root)).rejects.toThrow(/is not a file/);
  await expect(readAgentFile(path.join(root, 'empty.md'))).rejects.toThrow(/is empty/);
});
