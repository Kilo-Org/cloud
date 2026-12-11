import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import {
  readServerSecret,
  serverSecretReadInstalled,
} from '@kilocode/web-shared/lib/server-secret';
import { getDatabaseClientConfig } from '@kilocode/db';
import { databaseTypeParsers, pg } from '@kilocode/db/client';
import { drizzle } from 'drizzle-orm/node-postgres';
import { attachDatabasePool } from '@vercel/functions';
import { z } from 'zod';

/**
 * Client for the data export database: a separate, read-only Postgres instance
 * loaded out of band to back the user data export feature.
 *
 * Three things make this deliberately different from `@kilocode/web-shared/lib/drizzle`:
 *
 * 1. It is lazy. The primary pool is created at import time because the app
 *    cannot serve a single request without it. This database is optional, so
 *    nothing connects until an export query actually runs. `DATA_EXPORT_POSTGRES_URL`
 *    has no tracked dotenv default, so external contributors run without it.
 *    Under a deployed runtime the URL is a runtime secret: it is read on first
 *    use and never from the environment.
 *
 * 2. Pool errors log and continue. `drizzle.ts` calls `process.exit(-1)` on an
 *    idle client error, which is right for the primary and wrong here: the local
 *    development value may point at a database that has not been loaded yet, and
 *    an unreachable export database must never take down the web server.
 *
 * 3. The schema is owned and loaded out of band by a separate process. No table
 *    definitions live in `packages/db/src/schema.ts`, so drizzle-kit can never
 *    generate a migration against a database this repository does not own.
 */

/**
 * Export reads are bulk, keyset-paginated scans rather than interactive queries,
 * so this pool sets its own timeout and does not share a timeout with the
 * interactive pools in `drizzle.ts`.
 *
 * Enforced client side because Supavisor rejects `statement_timeout` in the
 * startup packet — the same constraint documented in lib/replication-health.ts.
 * Note that pg destroys the connection on timeout, so a value too low burns one
 * of the few pooled connections on every slow query.
 */
export const QUERY_TIMEOUT_MS = 60_000;

/**
 * Export reads are few and slow rather than many and fast, so this pool stays
 * small. The primary already contends for Supabase's connection limit across
 * ~2,200 concurrent Vercel instances; this must not add to it.
 */
export const MAX_POOL_CONNECTIONS = 3;

const IDLE_TIMEOUT_MS = 5_000;

const connectionUrlSchema = z
  .string()
  .min(1)
  .refine(
    value => {
      try {
        const url = new URL(value);
        return (
          (url.protocol === 'postgres:' || url.protocol === 'postgresql:') &&
          !!url.hostname &&
          Number.isInteger(Number(url.port)) &&
          Number(url.port) > 0
        );
      } catch {
        return false;
      }
    },
    { message: 'must be a postgres:// URL with a host and port' }
  );

export type DataExportUrlResult =
  | { ok: true; url: string }
  | { ok: false; reason: 'unset' | 'invalid' };

/**
 * Validates the connection string shape before a pool is built, so a typo disables the
 * feature loudly rather than throwing from deep inside the first query.
 */
export function parseDataExportDatabaseUrl(raw: string | undefined): DataExportUrlResult {
  if (!raw) return { ok: false, reason: 'unset' };
  return connectionUrlSchema.safeParse(raw).success
    ? { ok: true, url: raw }
    : { ok: false, reason: 'invalid' };
}

let invalidReported = false;

function reportInvalidUrl(): void {
  // Say so once, whether the malformed value came from the load-time check or the first read.
  if (invalidReported) return;
  invalidReported = true;
  console.error(
    'DATA_EXPORT_POSTGRES_URL is set but is not a valid postgres:// URL. Data export reads are disabled.'
  );
}

const deployedRuntime =
  process.env.VERCEL === '1' && process.env.NEXT_PHASE !== 'phase-production-build';
let urlResult =
  !deployedRuntime || process.env.IS_SCRIPT === 'true'
    ? parseDataExportDatabaseUrl(getEnvVariable('DATA_EXPORT_POSTGRES_URL'))
    : null;
if (urlResult && !urlResult.ok && urlResult.reason === 'invalid') reportInvalidUrl();

/**
 * The URL once read, from the source of this process: the environment outside a deployed
 * runtime, or the runtime secret read in a deployment, which never falls back to the
 * environment. An unset or malformed value is remembered, like the environment value it
 * replaces; a failed read is not, so a later use retries it.
 */
let urlRead: Promise<DataExportUrlResult> | null = null;

function loadDataExportUrl(): Promise<DataExportUrlResult> {
  if (urlResult !== null) return Promise.resolve(urlResult);
  if (!serverSecretReadInstalled()) {
    return Promise.reject(new Error('The server secret read is not installed'));
  }

  // Assigned before the await so concurrent first uses share one read.
  urlRead ??= readServerSecret('DATA_EXPORT_POSTGRES_URL').then(
    raw => {
      const result = parseDataExportDatabaseUrl(raw);
      // State settles before the log, so a throwing logger cannot poison the shared read.
      urlResult = result;
      urlRead = null;
      if (!result.ok && result.reason === 'invalid') reportInvalidUrl();
      return result;
    },
    (error: unknown) => {
      urlRead = null;
      throw error;
    }
  );
  return urlRead;
}

// WHATWG URL keeps the brackets on an IPv6 literal, so `new URL(...).hostname`
// yields '[::1]'. The bare form is kept for callers passing a hostname directly.
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * The export database is a different host from the primary, so it does not
 * inherit the primary's `ssl: false` fallback. Anything non-local gets TLS: these
 * tables carry user-identifiable data, and a missing `DATABASE_CA` must surface
 * as a connection error rather than a silent plaintext connection.
 */
export function resolveSslConfig(hostname: string): pg.ConnectionConfig['ssl'] {
  if (LOCAL_HOSTNAMES.has(hostname)) return false;

  const ca = process.env.DATA_EXPORT_DATABASE_CA || process.env.DATABASE_CA;
  if (!ca) return { rejectUnauthorized: true };

  return {
    ca: ca.replace(/\\n/g, '\n'),
    rejectUnauthorized: true,
    servername: hostname,
  };
}

export type DataExportDb = ReturnType<typeof drizzle>;

type DataExportClient = { db: DataExportDb; pool: pg.Pool };

let cached: DataExportClient | null = null;
let creating: Promise<DataExportClient> | null = null;

/**
 * Whether the export database is configured and usable in this process. The URL is read on the
 * first call (from STS under `sts`), so call it inside a request, never at module load. An unset or
 * malformed URL resolves false; a failed read rejects rather than looking like an opted-out
 * deployment.
 */
export async function isDataExportDbConfigured(): Promise<boolean> {
  return (await loadDataExportUrl()).ok;
}

/**
 * Returns the export database client, creating the pool on first use. The first use also reads the
 * URL from its source: the runtime secret read in a deployed function, the environment at build
 * and outside Vercel; concurrent first calls share one read and one pool.
 *
 * Rejects when the URL is unset or malformed. Callers that can degrade gracefully should gate on
 * `isDataExportDbConfigured()` first.
 */
export async function getDataExportDb(): Promise<DataExportDb> {
  return (await getDataExportClient()).db;
}

function getDataExportClient(): Promise<DataExportClient> {
  if (cached !== null) return Promise.resolve(cached);

  // Assigned before the first await so concurrent first uses share one read and one pool. A
  // failed read or build is forgotten, so the next use retries it.
  creating ??= createDataExportClient().then(
    client => {
      cached = client;
      creating = null;
      return client;
    },
    (error: unknown) => {
      creating = null;
      throw error;
    }
  );
  return creating;
}

async function createDataExportClient(): Promise<DataExportClient> {
  const result = await loadDataExportUrl();
  if (!result.ok) {
    throw new Error(
      result.reason === 'unset'
        ? 'DATA_EXPORT_POSTGRES_URL not configured. Gate export reads on isDataExportDbConfigured().'
        : 'DATA_EXPORT_POSTGRES_URL is set but is not a valid postgres:// URL.'
    );
  }

  let baseConfig: pg.PoolConfig;
  try {
    baseConfig = getDatabaseClientConfig(result.url);
  } catch {
    // The parse error can carry the URL, which holds the password, so only this is thrown.
    throw new Error(
      'DATA_EXPORT_POSTGRES_URL is set but could not be used as a connection string.'
    );
  }

  const pool = new pg.Pool({
    ...baseConfig,
    types: databaseTypeParsers,
    ssl: resolveSslConfig(new URL(result.url).hostname),
    max: MAX_POOL_CONNECTIONS,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: Number.parseInt(process.env.POSTGRES_CONNECT_TIMEOUT || '30000'),
    query_timeout: QUERY_TIMEOUT_MS,
    application_name: 'kilocode-web-data-export',
  });

  // Log and continue: an unreachable export database degrades one feature, unlike
  // the primary, where a dead pool means the process cannot serve traffic.
  pool.on('error', (err: Error) => {
    console.error('Unexpected error on idle client (data export)', err);
  });

  // Close idle connections before the function suspends. Skipped in tests, where
  // it interferes with Jest cleanup (same carve-out as lib/drizzle.ts).
  if (process.env.NODE_ENV !== 'test') {
    attachDatabasePool(pool);
  }

  return { db: drizzle(pool), pool };
}

/** Closes the export database pool. For test teardown and script shutdown. */
export async function closeDataExportDbConnection(): Promise<void> {
  // A first use can still be reading the connection URL. Close the pool it creates, if any.
  if (creating) await creating.catch(() => null);
  if (!cached) return;
  const { pool } = cached;
  cached = null;
  await pool.end();
}
