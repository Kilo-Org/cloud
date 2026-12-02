import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { logger } from '@anaconda/playwright-utils';
import { Pool, type QueryResultRow } from 'pg';

const repoRoot = resolve(__dirname, '../../../..');

/**
 * `POSTGRES_URL` (set in CI), else the files `pnpm test:db` / `pnpm dev:start` write for this worktree:
 * the root `.env.local` the app reads under `dev:start`, then `apps/web/.env.test.local`, the last file
 * `ci/start-web.mjs` loads. No guessed default: seeding a database the app does not read must fail loudly.
 */
function databaseUrl(): string {
  if (process.env.POSTGRES_URL) {
    return process.env.POSTGRES_URL;
  }
  const envFiles = ['.env.local', 'apps/web/.env.test.local'].map(file => resolve(repoRoot, file));
  for (const envFile of envFiles) {
    const fromEnvFile = existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')).POSTGRES_URL : undefined;
    if (fromEnvFile) {
      return fromEnvFile;
    }
  }
  throw new Error(`POSTGRES_URL is not set and not found in ${envFiles.join(' or ')}`);
}

let pool: Pool | undefined;

/**
 * Created on the first query, not on import: the fixture imports this module for every spec, including
 * ones that never touch the database (and may run against a remote `URL` with no database at hand).
 */
function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: databaseUrl(),
      max: 2,
      connectionTimeoutMillis: Number(process.env.POSTGRES_CONNECT_TIMEOUT ?? 30_000),
      allowExitOnIdle: true,
    });
    // Without a listener, an error on an idle client crashes the worker instead of failing a query.
    pool.on('error', error => logger.error(`Unexpected error on an idle E2E database client: ${error.message}`));
  }
  return pool;
}

/**
 * Direct access to the E2E database for seeding. Plain SQL keeps this package
 * independent of the monorepo's Drizzle schema; column names mirror packages/db/src/schema.ts.
 */
export async function query<row extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<row[]> {
  const result = await getPool().query<row>(sql, params);
  return result.rows;
}
