export function assertTestDatabaseIsNotLive(env = process.env) {
  if (env.HARNESS_TEST_ALLOW_LIVE === '1') return;
  for (const name of ['ZENER_DATABASE_URL', 'DATABASE_URL']) {
    const value = env[name];
    if (!value) continue;
    let url;
    try {
      url = new URL(value);
    } catch {
      continue; // Existing connection parsing reports malformed URLs with useful context.
    }
    const port = url.port || (url.protocol === 'postgres:' || url.protocol === 'postgresql:' ? '5432' : '');
    const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (port === '15432' && database === 'zener') refuse(name);
  }

  // Zener's resolver defaults to the live Store when no explicit target is set.
  // Test startup must fail closed rather than inheriting that fallback silently.
  if (!env.ZENER_DATABASE_URL) {
    const configuredPort = Number(env.ZENER_PG_PORT);
    const port = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535
      ? String(configuredPort)
      : '15432';
    const database = env.ZENER_PG_DATABASE || 'zener';
    if (port === '15432' && database === 'zener') refuse('default Zener PostgreSQL target');
  }
}

function refuse(target) {
  throw new Error(`Refusing harness tests against the live Store (${target} resolves to port 15432/database zener). Use npm run test:db, or set HARNESS_TEST_ALLOW_LIVE=1 only for an explicitly approved live test.`);
}
