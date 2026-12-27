// N7 WRITER C8 (design R4): test runners must never inherit the production store
// switch. A developer or launchd shell with ZENER_STORE_AUTHORITY=dual would otherwise
// mirror every canonical-root CLI test into the shared store. The scrub runs in
// the PARENT runner process (jest.config.mjs, jest-parity.mjs), because
// jest gives each test file a copy of process.env, and children spawned from inside a
// test see the parent's real env, not that copy. A test that needs a mode passes it
// explicitly in a child env.
//
// C10b: the switch can also come from a FILE. Under the C10 ops plan the main
// checkout's gitignored .env sets ZENER_STORE_AUTHORITY=dual, and every `node
// packages/cli/harness.ts` child a test spawns calls loadEnv() and would read that .env from
// <repoRoot> (real env vars win, but a scrubbed var is simply absent). The runners
// therefore also pin ZENER_ENV_FILE to /dev/null, so no child a test spawns ever
// loads a .env. A test that needs dotenv behaviour sets its own ZENER_ENV_FILE or an
// explicit path (src/config/env.test.ts does).
//
// TEST_RUN_ENV_VAR (src/store/production-schema-guard.ts): the store-env
// scrub above stops a production event-store SWITCH from leaking in; it never stopped a
// write from landing on a production schema by DEFAULT (the registry resolves to
// `public.product_registry` when `ZENER_REGISTRY_SCHEMA` is unset — how a test's CLI `main()`
// call wrote 5 rows into production). ZENER_TEST_RUN=1 is set here, in the jest PARENT, for
// the same reason the store-env vars are scrubbed here rather than per-test: workers and
// every child a test spawns inherit the parent's real env. production-schema-guard.ts's
// `assertWritableSchema()` checks this marker at each write call site and fails closed on a
// production schema name; it never touches reads, so a test that deliberately reads real
// production state (e.g. registry-bootstrap.test.ts) is unaffected.
export const SCRUBBED_STORE_ENV = ['ZENER_STORE_AUTHORITY', 'ZENER_STORE_SCHEMA'];
export const NO_DOTENV_FILE = '/dev/null';
export const TEST_RUN_ENV_VAR = 'ZENER_TEST_RUN';
export function scrubStoreEnv(env = process.env) {
  for (const name of SCRUBBED_STORE_ENV) delete env[name];
  env.ZENER_ENV_FILE = NO_DOTENV_FILE;
  env[TEST_RUN_ENV_VAR] = '1';
  return env;
}
