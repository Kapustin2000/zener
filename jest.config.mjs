// Jest is the only test runner. Run with NODE_OPTIONS=--experimental-vm-modules.
import { readFileSync } from 'node:fs';
import { scrubStoreEnv } from './scripts/test/scrub-store-env.mjs';
import { assertTestDatabaseIsNotLive } from './scripts/test/guard-live-test-db.mjs';

// Runs in the jest PARENT before workers fork, so workers and every child they spawn
// inherit a scrubbed env (N7 writer design R4).
assertTestDatabaseIsNotLive();
scrubStoreEnv();
// Existing integration fixtures exercise routing mechanics with GLM. Policy-specific tests
// load the shipped default config explicitly; keep these broad behavior tests isolated.
process.env.ZENER_PROVIDER_DENYLIST_CONFIG = new URL('./tests/fixtures/provider-denylist-empty.json', import.meta.url).pathname;

const root = import.meta.dirname;

// Import aliases: package.json "imports" is the single source of truth. Jest
// resolves it natively for files in the root package scope. This mapper
// mirrors the root map exactly, derived from it rather than copied, so every
// file sees the same aliases.
const rootImports = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).imports;
const moduleNameMapper = Object.fromEntries(
  Object.entries(rootImports).map(([key, target]) => [
    `^${key.replace(/\/\*$/, '')}/(.*)$`,
    `<rootDir>/${target.replace(/^\.\//, '').replace(/\*$/, '$1')}`,
  ]),
);

export default {
  rootDir: root,
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  moduleFileExtensions: ['ts', 'js', 'mjs', 'json'],
  moduleNameMapper,
  transform: { '^.+\\.ts$': '<rootDir>/scripts/test/jest-strip-transform.mjs' },
  // Same roots and exclusions as scripts/test/test-files.mjs's allTestFiles().
  testMatch: ['<rootDir>/{src,packages,tests}/**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', '/\\.output/', '/\\.nuxt/'],
  // node:test has no default per-test timeout; jest's is 5s. Keep node's
  // effective behaviour (system tests run >10s) with a generous ceiling.
  testTimeout: 600_000,
};
