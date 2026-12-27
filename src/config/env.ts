// src/config/env.ts — the one place a `.env` file is loaded, and typed,
// lazy accessors for the environment variables this codebase reads.
//
// FOUNDATION ONLY (ENV-CONFIG-PLAN, owner request 2026-09-23). This file does
// not yet replace the 33 production call sites that read `process.env`
// directly — for the migration order and
// which files are currently owned by other lanes. One demonstration file
// (harness/application/taskmgr/repository.ts) has been migrated end to end
// so the pattern is proven; everything else still reads `process.env` and is
// covered by the ratchet in src/config/env-boundary.test.ts.
//
// DESIGN
// 1. Load explicitly, never on import. `loadEnv()` must be called once, at
//    process start, by a real entrypoint (see the list in the plan doc).
//    Importing this module performs no I/O and has no side effects — a test
//    file can import `env` freely without ever touching a `.env` file.
// 2. Real environment variables always win. dotenv is called with
//    `override: false`, so a variable already set in `process.env` (by the
//    shell, CI, launchd, or a test) is never replaced by `.env`.
// 3. `env.*` getters read `process.env` at ACCESS time, not at `loadEnv()`
//    time and not at module-load time. This is required, not a nicety:
//      - Jest sandboxes `process` per test file (`process.env` is a COPY —
//        node_modules/jest-util/build/index.js:161,244), so a value snapshotted
//        at import time in one file cannot observe a later test's mutation
//        in the SAME file, but a snapshot taken before jest even forks the
//        sandbox would be stale for every file.
//      - Existing tests already do `process.env.X = ...` / `delete
//        process.env.X` inside a test body and expect the next read to see
//        it.
//      - The 2 permanent node:test exception files
//        (cli/commands/logs.test.ts)
//        depend on real process-global env behaviour and would break under
//        a snapshot.
// 4. Child-process env inheritance is explicit, not folded into these
//    getters — see `inheritedEnv()` below and the security finding in
//    ENV-CONFIG-PLAN.md.

import { config as dotenvConfig } from 'dotenv';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import type { StoreEnv } from '../runtime/ports/types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..', '..');

export interface LoadEnvOptions {
  /** Override the `.env` path (tests that want an isolated fixture file). */
  path?: string;
}

let loaded = false;

/**
 * Load an env file into `process.env`, once. Safe to call more than once
 * (subsequent calls are a no-op) so a command that can also be invoked as a
 * library doesn't double-load. Real environment variables always win —
 * dotenv is called with `override: false`.
 *
 * Path resolution: `options.path`, else `ZENER_ENV_FILE` (a real environment
 * variable — never itself read from `.env`, since that would be circular),
 * else `<repoRoot>/.env`. `ZENER_ENV_FILE` exists so an operator can keep
 * `.env` OUTSIDE the repo working tree — see the security finding in
 * ENV-CONFIG-PLAN.md: any leaf coding agent with filesystem access to the
 * repo (which is how they edit code) can simply read a `.env` sitting at
 * `<repoRoot>/.env`, independent of anything to do with process env
 * inheritance. Pointing `ZENER_ENV_FILE` somewhere a leaf agent's filesystem
 * access does not reach is the mitigation; see that doc for what must never
 * go in `.env` regardless of where it lives.
 *
 * NEVER call this from a test file or from `src/config/*`. A developer's
 * `.env` must not change test behaviour (proven by
 * src/config/env-boundary.test.ts's "tests never load .env" case).
 */
export function loadEnv(options: LoadEnvOptions = {}): void {
  if (loaded && options.path === undefined) return;
  loaded = true;
  const resolvedPath = options.path ?? process.env.ZENER_ENV_FILE ?? path.join(REPO_ROOT, '.env');
  dotenvConfig({
    path: resolvedPath,
    override: false,
    quiet: true,
  });
}

// ---------------------------------------------------------------------------
// Typed parsing helpers — named errors so a bad value fails loudly with the
// variable name attached, instead of silently becoming NaN/false/undefined.
// ---------------------------------------------------------------------------

export class EnvParseError extends Error {
  constructor(name: string, kind: string, rawValue: string) {
    super(`${name}: expected ${kind}, got ${JSON.stringify(rawValue)}`);
    this.name = 'EnvParseError';
  }
}

function raw(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

function str(name: string): string | undefined {
  return raw(name);
}

function strWithDefault(name: string, fallback: string): string {
  return raw(name) ?? fallback;
}

function int(name: string): number | undefined {
  const value = raw(name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new EnvParseError(name, 'an integer', value);
  return parsed;
}


const TRUTHY = new Set(['1', 'true', 'on', 'yes']);
const FALSY = new Set(['0', 'false', 'off', 'no']);

/** Strict boolean: undefined (unset) is its own state, distinct from false. */
function bool(name: string): boolean | undefined {
  const value = raw(name);
  if (value === undefined) return undefined;
  const lower = value.toLowerCase();
  if (TRUTHY.has(lower)) return true;
  if (FALSY.has(lower)) return false;
  throw new EnvParseError(name, 'a boolean (1/0/true/false/on/off/yes/no)', value);
}

function boolWithDefault(name: string, fallback: boolean): boolean {
  return bool(name) ?? fallback;
}

function url(name: string): string | undefined {
  const value = raw(name);
  if (value === undefined) return undefined;
  try {
    // eslint-disable-next-line no-new -- validation only, we return the raw string
    new URL(value);
  } catch {
    throw new EnvParseError(name, 'a URL', value);
  }
  return value;
}

// ---------------------------------------------------------------------------
// env — lazy, typed, grouped accessors. Each getter documents its CURRENT
// reader(s) (file:line) as of this file's authorship; readers that migrate to
// env.ts should update the doc comment they move code out of, not this one.
// ---------------------------------------------------------------------------

export const env = {
  /** Routing policy config. Reader: src/orchestration/dispatch/routing/provider-denylist.ts. */
  providerPolicy: {
    get denylistConfig(): string | undefined { return str('ZENER_PROVIDER_DENYLIST_CONFIG'); },
    /** Seconds (2–5 minutes only). Reader: provider-limit.ts. */
    get rateLimitCooldownSeconds(): number | undefined { return int('ZENER_RATE_LIMIT_COOLDOWN_SECONDS'); },
  },
  /** Postgres connection + schema settings. */
  db: {
    /**
     * Full connection URL; takes precedence over the ZENER_PG_* parts.
     * Reader: src/store/adapters/postgres-connection.ts:202 (via
     * injected `Env`), prisma.config.ts:12.
     */
    get databaseUrl(): string | undefined {
      return url('ZENER_DATABASE_URL');
    },
    /** Reader: src/store/adapters/postgres-connection.ts:208. */
    get pgHost(): string | undefined {
      return str('ZENER_PG_HOST');
    },
    /** Reader: src/store/adapters/postgres-connection.ts:215. */
    get pgPort(): number | undefined {
      return int('ZENER_PG_PORT');
    },
    /** Reader: src/store/adapters/postgres-connection.ts:209. */
    get pgUser(): string | undefined {
      return str('ZENER_PG_USER');
    },
    /** Reader: src/store/adapters/postgres-connection.ts:210. */
    get pgPassword(): string | undefined {
      return str('ZENER_PG_PASSWORD');
    },
    /** Reader: src/store/adapters/postgres-connection.ts:211. */
    get pgDatabase(): string | undefined {
      return str('ZENER_PG_DATABASE');
    },
    /** MILLISECONDS. Reader: src/store/adapters/postgres-connection.ts:252. */
    get pgConnectTimeoutMs(): number | undefined {
      return int('ZENER_PG_CONNECT_TIMEOUT_MS');
    },
    /** MILLISECONDS. Reader: src/store/adapters/postgres-connection.ts:253. */
    get pgStatementTimeoutMs(): number | undefined {
      return int('ZENER_PG_STATEMENT_TIMEOUT_MS');
    },
    /**
     * Not a real Postgres setting — baked into a synthesized Env to pin a
     * schema for a scoped DbPool. Reader:
     * src/store/adapters/postgres-connection.ts:254.
     */
    get pgSearchPath(): string | undefined {
      return str('ZENER_PG_SEARCH_PATH');
    },
    /** Reader: src/store/repositories/taskmgr/schema.ts. */
    get taskmgrSchema(): string {
      return strWithDefault('ZENER_TASKMGR_SCHEMA', 'public');
    },
    /**
     * The single event-store authority switch (N7, gate G4; renamed from
     * ZENER_POSTGRES_READ_AUTHORITY). Returns the RAW mode string, or undefined
     * when unset; parsing and validation (postgres is the only mode — jsonl and
     * dual are explicitly removed, unknown values refused) belong to
     * composeEvidenceStore() in src/store/store-authority.ts, so this getter
     * never guesses a default. Reader: src/store/store-authority.ts.
     */
    get storeAuthority(): string | undefined {
      return str('ZENER_STORE_AUTHORITY');
    },
    /**
     * Evidence schema the store composition writes and reads (default public when
     * unset — the same default evidenceSchema() has always applied). The sole
     * isolation identity since store-root removal:
     * tests point postgres mode at a disposable schema through this same var.
     * Reader: packages/cli/harness.ts composition.
     */
    get storeSchema(): string {
      return strWithDefault('ZENER_STORE_SCHEMA', 'public');
    },
  },

  /** Scheduled-job (sched tick) launch context. */
  scheduler: {
    /** Product and parent identity are explicit; scheduler never guesses a launch scope. */
    get productId(): string | undefined { return str('ZENER_SCHEDULER_PRODUCT_ID'); },
    get parentSession(): string | undefined { return str('ZENER_SCHEDULER_PARENT_SESSION'); },
  },

  /** COMMS C1 sender provenance (src/communication/identity/). */
  comms: {
    /** PATH of the run's 0600 identity file, injected into an orchestrator pane at launch (never the token). */
    get runIdentityFile(): string | undefined {
      return str('ZENER_RUN_IDENTITY_FILE');
    },
    /** Pane the process runs in; recorded as sender.pane_match only, never trusted. */
    get herdrPaneId(): string | undefined {
      return str('HERDR_PANE_ID');
    },
    /** Home directory for ~/.zener credential files. Read live (not os.homedir()) so a test's env copy can redirect it. */
    get home(): string | undefined {
      return str('HOME');
    },
    /** Set by the jest parent (production-schema-guard marker); keeps un-injected admission off the real ~/.zener. */
    get testRun(): boolean {
      return str('ZENER_TEST_RUN') === '1';
    },
  },

  /** composition-v2 Phase 2 spawn-v2 artifact delivery (S/U files handed to `pi`). */
  spawnArtifacts: {
    /** Overrides the spawn-v2 artifact root (default ~/.zener/run/artifacts); tests only. Reader: src/gateway/spawn/spawn-artifacts.ts. */
    get root(): string | undefined {
      return str('ZENER_RUN_ARTIFACTS_ROOT');
    },
  },

  /** Product-registry settings. */
  registry: {
    /** Reader: src/store/repositories/registry-sql.ts:9. */
    get schema(): string | undefined {
      return str('ZENER_REGISTRY_SCHEMA');
    },
  },

  /** zener-board's nuxt app observability-panel proxy settings. */
  proxy: {
    /** Reader: zener-board nuxt.config.ts, shared/view/harness-server.ts, server/routes/api/harness/view.get.ts. */
    get harnessBaseUrl(): string | undefined {
      return url('ZENER_HARNESS_BASE_URL');
    },
    /** Reader: zener-board nuxt.config.ts, shared/view/harness-server.ts, server/routes/api/harness/view.get.ts. */
    get agentId(): string | undefined {
      return str('ZENER_PROXY_AGENT_ID');
    },
    /** Comma-separated. Reader: zener-board nuxt.config.ts, shared/view/harness-server.ts, server/routes/api/harness/view.get.ts. */
    get grantedSessions(): string | undefined {
      return str('ZENER_PROXY_GRANTED_SESSIONS');
    },
  },

  /** Herdr (terminal multiplexer) coordinates. Owned by Herdr, not us — read-only passthroughs. */
  herdr: {
    /** Reader: cli/commands/start-harness.ts:157. */
    get workspaceId(): string | undefined {
      return str('HERDR_WORKSPACE_ID');
    },
    /** Reader: src/runtime/security/env-allowlist.ts (allowlisted passthrough only; no direct reader yet). */
    get paneId(): string | undefined {
      return str('HERDR_PANE_ID');
    },
  },

  /**
   * pi-hooks identity delivery. `taskId`/`runId`/`protocolOutputPath` are the
   * FINAL contract (Lane 2, formalizing Lane 1's proposal unchanged): env
   * vars, not prompt text (owner decision 2), set on a harness-launched
   * CHILD's process environment by
   * src/orchestration/dispatch/attempt/launch.ts via
   * src/runtime/herdr/herdr-tab.ts's `runPinned`. Readers:
   * src/runtime/pi-hooks/harness-report.ts (the extension that consumes
   * them) and src/orchestration/dispatch/attempt/launch.ts (the writer, via
   * the identity it hands to `runtime.startAgent`).
   */
  hook: {
    get taskId(): string | undefined {
      return str('ZENER_HOOK_TASK_ID');
    },
    get runId(): string | undefined {
      return str('ZENER_HOOK_RUN_ID');
    },
    get protocolOutputPath(): string | undefined {
      return str('ZENER_HOOK_PROTOCOL_OUTPUT_PATH');
    },
    /**
     * Absolute path to a pi extension file, loaded with `-e <path>` for
     * harness-launched leaf CHILDREN only
     * (src/orchestration/dispatch/attempt/launch.ts). Orchestrators
     * (src/gateway/admission/orchestrator-admission.ts) and direct `pi`
     * runs never read this and never receive the flag. Unset (the default)
     * => a launched child's argv and shell command are byte-identical to
     * before this option existed: no `-e`, no `ZENER_HOOK_*` vars on the
     * child's environment. Reader: src/orchestration/dispatch/attempt/launch.ts.
     *
     * Value (pi-hooks Lane 3 decision): the ABSOLUTE path of the repo file
     * src/runtime/pi-hooks/harness-report.ts in the checkout the
     * scheduler runs from. The extension stays a repo file loaded by explicit
     * `-e` (owner decision 1b); it is deliberately not installed into
     * `.pi/extensions/` or `~/.pi/agent/extensions/`, which pi would
     * auto-load for every session. The repo never sets this in .env or
     * launchd config; an operator opts in explicitly.
     */
    get extensionPath(): string | undefined {
      return str('ZENER_PI_HOOKS_EXTENSION');
    },
  },

  /** pi-coding-agent coordinates. Owned by pi, not us — read-only passthroughs. */
  pi: {
    /** Reader: cli/commands/start-harness.ts:212. */
    get sessionId(): string | undefined {
      return str('PI_SESSION_ID');
    },
    /** Reader: src/communication/broker/broker-sender.ts:32, src/store/guard/usage-wiring.ts:195. */
    get codingAgentDir(): string | undefined {
      return str('PI_CODING_AGENT_DIR');
    },
    /** Reader: src/gateway/metrics/orchestrator-usage.ts:60. */
    get orchestratorSessionFile(): string | undefined {
      return str('PI_ORCHESTRATOR_SESSION_FILE');
    },
    /** No production reader as of the watchdog retirement (2026-09-25): the only reader, src/orchestration/self-watchdog.ts, was deleted. Left defined — not scoped for removal by that retirement. */
    get subagentParentSession(): string | undefined {
      return str('PI_SUBAGENT_PARENT_SESSION');
    },
    /** No production reader as of the watchdog retirement (2026-09-25): the only reader, src/orchestration/self-watchdog.ts, was deleted. Left defined — not scoped for removal by that retirement. */
    get sessionFile(): string | undefined {
      return str('PI_SESSION_FILE');
    },
  },

  /** Test-only overrides. Never read outside a test or a test-support file. */
  test: {
    /** Reader: cli/commands/leaf-report.ts:58 (indirection: `process.env[HERDR_BIN_OVERRIDE]`). */
    get herdrBinOverride(): string | undefined {
      return str('HARNESS_TEST_HERDR_BIN');
    },
    /**
     * Marker scripts/test/scrub-store-env.mjs sets ('1') in the jest PARENT process before
     * workers fork, so every worker and every child a test spawns inherits it. Reader:
     * src/store/production-schema-guard.ts's `isTestRun()` — the single gate that fails a WRITE
     * closed when it targets a production schema ().
     */
    get testRun(): boolean {
      return boolWithDefault('ZENER_TEST_RUN', false);
    },
  },

  /** Terminal color capability — the pages-TUI's 4-tier degradation inputs (NO_COLOR →
   * none, COLORTERM truecolor → truecolor, TERM 256color → 256, else 16). Readers:
   * packages/tui/dashboard/interactive.ts via pages/theme.ts's detectColorTier. Read at
   * ACCESS time like every env.* getter. */
  color: {
    get noColor(): string | undefined {
      return str('NO_COLOR');
    },
    get colorTerm(): string | undefined {
      return str('COLORTERM');
    },
    get term(): string | undefined {
      return str('TERM');
    },
  },

  /** Harness store/HTTP runtime settings that don't fit the groups above. */
  runtime: {
    /** Operator-selected env file path. Reader: cli/commands/config.ts. */
    get envFile(): string | undefined {
      return str('ZENER_ENV_FILE');
    },
    /** Reader: zener-board http/server.ts. */
    get corpusDir(): string | undefined {
      return str('ZENER_CORPUS_DIR');
    },
    /** Reader: zener-board http/server.ts. playground/scenarios/live-wave.ts also read this before playground/ was deleted 2026-09-24. */
    get httpPort(): number | undefined {
      return int('ZENER_HTTP_PORT');
    },
    /** Reader: src/runtime/power/power-guard.ts. */
    get powerGuardStatePath(): string | undefined {
      return str('ZENER_POWER_GUARD_STATE');
    },
  },
  dashboard: {
    /** `ZENER_MOCK_DETAILS=1` — gates whether the v2 Explorer's entity/task-card
     * builders fill sections lacking real backend data with plausible fake values
     * (every mock value tagged "(mock)" by the renderer — never indistinguishable
     * from real evidence). Reader: packages/tui/dashboard/entity-detail.ts. */
    get mockDetails(): boolean {
      return boolWithDefault('ZENER_MOCK_DETAILS', false);
    },
  },
};

/**
 * The ONLY sanctioned way to hand a child process the whole ambient
 * environment (`...process.env` / `env: process.env`). About 16 call sites
 * do this today (registry-bootstrap.ts,
 * zener-board's nuxt launch-*.ts scripts, scripts/commit-guard.ts, and others —
 *). This helper exists so those sites are
 * grep-able and reviewable as a group, NOT to be turned into more getters:
 * whole-env inheritance is a distinct, security-relevant decision from
 * reading one named variable.
 *
 * SECURITY FINDING (constraint 3): see ENV-CONFIG-PLAN.md "Security finding".
 * In short — `loadEnv()` merges `.env` into `process.env` itself (dotenv has
 * no other injection point), so every one of those ~16 whole-env passes
 * inherits `.env` secrets automatically, and only the callers that route
 * through src/runtime/security/env-wrapper.ts's `filterEnvironment()`
 * (an explicit allowlist) filter them back out. The rest pass `.env` through
 * unfiltered to the child.
 */
/** Validate at both composition and the shell boundary; never echo rejected values. */
export function validateStoreEnv(selection: StoreEnv): void {
  const schemas = ['ZENER_STORE_SCHEMA', 'ZENER_TASKMGR_SCHEMA', 'ZENER_REGISTRY_SCHEMA'];
  for (const [name, value] of Object.entries(selection)) {
    if (schemas.includes(name)) {
      if (typeof value !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(value)) {
        throw new Error(`STORE_ENV_INVALID: ${name} must be a PostgreSQL identifier (1..63 lowercase characters)`);
      }
    } else if (name === 'ZENER_STORE_AUTHORITY') {
      if (value !== 'postgres') throw new Error('STORE_ENV_INVALID: ZENER_STORE_AUTHORITY must be postgres');
    } else if (name === 'ZENER_ENV_FILE') {
      if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00\r\n]/.test(value)) {
        throw new Error('STORE_ENV_INVALID: ZENER_ENV_FILE must be an absolute path');
      }
    } else if (name === 'PI_CODING_AGENT_DIR') {
      const laneRoot = path.join(os.homedir(), '.zener/run/lanes') + path.sep;
      const resolved = typeof value === 'string' ? path.resolve(value) : '';
      if (typeof value !== 'string' || !path.isAbsolute(value) || !resolved.startsWith(laneRoot) || /[\x00\r\n]/.test(value)) {
        throw new Error('STORE_ENV_INVALID: PI_CODING_AGENT_DIR must be an absolute lane path');
      }
    } else {
      throw new Error('STORE_ENV_INVALID: unsupported environment name');
    }
  }
}

/** Resolved Store selection, explicitly pinned when any namespace/file is non-default. */
export function resolvedStoreEnv(): StoreEnv | undefined {
  // Validate raw presence too: an explicitly empty/invalid setting must not silently default.
  const names = ['ZENER_STORE_AUTHORITY', 'ZENER_STORE_SCHEMA', 'ZENER_TASKMGR_SCHEMA', 'ZENER_REGISTRY_SCHEMA', 'ZENER_ENV_FILE'] as const;
  const selected = Object.fromEntries(names.flatMap((name) => {
    const value = process.env[name];
    return value === undefined ? [] : [[name, name === 'ZENER_STORE_AUTHORITY' ? value.trim().toLowerCase() : value]];
  })) as StoreEnv;
  validateStoreEnv(selected);
  const resolved: StoreEnv = {
    ZENER_STORE_AUTHORITY: 'postgres',
    ZENER_STORE_SCHEMA: env.db.storeSchema,
    ZENER_TASKMGR_SCHEMA: env.db.taskmgrSchema,
    ZENER_REGISTRY_SCHEMA: env.registry.schema ?? 'public',
    ...(env.runtime.envFile === undefined ? {} : { ZENER_ENV_FILE: env.runtime.envFile }),
  };
  validateStoreEnv(resolved);
  return resolved.ZENER_STORE_SCHEMA === 'public' && resolved.ZENER_TASKMGR_SCHEMA === 'public'
    && resolved.ZENER_REGISTRY_SCHEMA === 'public' && resolved.ZENER_ENV_FILE === undefined ? undefined : resolved;
}

export function inheritedEnv(): NodeJS.ProcessEnv {
  return process.env;
}
