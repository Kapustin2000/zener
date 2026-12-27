// Prisma 7 configuration file.
// Connection URL for migrate/introspect commands only.
// `prisma generate` does not connect; this file is not on the runtime path.
// The URL follows the same unified resolution as src/store/adapters/postgres-connection.ts:
//   ZENER_DATABASE_URL takes precedence; fallback to local-dev defaults.
import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'src/prisma/schema.prisma',
  datasource: {
    url:
      process.env['ZENER_DATABASE_URL'] ??
      'postgresql://zener:zener_local_dev@127.0.0.1:15432/zener',
  },
});
