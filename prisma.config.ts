import 'dotenv/config';
import { defineConfig } from 'prisma/config';

const env = process.env;
const sslCa = env['PG_SSL_CA'];

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url:
      'postgres://' +
      encodeURIComponent(env['PG_USER'] || 'postgres') +
      ':' +
      encodeURIComponent(env['PG_PASSWORD'] || 'admin') +
      '@' +
      (env['PG_HOST'] || 'postgres') +
      ':' +
      (env['PG_PORT'] || 5433) +
      '/' +
      (env['PG_DATABASE'] || 'fluxbuy') +
      (sslCa
        ? `?sslmode=verify-full&sslrootcert=${encodeURIComponent(sslCa)}`
        : ''),
  },
});
