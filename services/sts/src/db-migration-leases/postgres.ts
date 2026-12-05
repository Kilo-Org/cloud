import type pg from 'pg';
import { z } from 'zod';
import { DB_MIGRATION_LEASE_STEP_TIMEOUT_MS } from '../constants';
import { SCRAM_VERIFIER_PATTERN } from './scram';

export type DbMigrationSslMode = 'verify-full' | 'require' | 'disable';

/**
 * How STS connects to one target database as `kilo_lease_issuer` and how it builds the
 * client-facing connection URL returned to the GitHub Actions migration job.
 *
 * - `hyperdrive`: connects via a caching-disabled Hyperdrive binding (recommended for Supabase,
 *   whose direct and session-pooler certificates chain to the Supabase Root 2021 CA that workerd's
 *   `cloudflare:sockets` cannot pin).
 * - `direct`: connects directly via `pg.Client` over `cloudflare:sockets` with a password read from
 *   Infisical `/ci/minting` (used for public-CA Postgres endpoints and loopback integration tests).
 */
export type DbMigrationTargetConfig =
  | {
      mode: 'hyperdrive';
      binding: string;
      clientHost: string;
      clientPort: number;
      clientDatabase: string;
      sslMode: DbMigrationSslMode;
    }
  | {
      mode: 'direct';
      host: string;
      port: number;
      database: string;
      user: string;
      passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD' | 'DB_MIGRATION_ISSUER_UTS_PASSWORD';
      clientHost?: string;
      clientPort?: number;
      sslMode: DbMigrationSslMode;
    };

/** Resolved connection details handed to `DbMigrationPostgresClient` (memory only). */
export type DbMigrationIssuerConnection =
  | { mode: 'hyperdrive'; connectionString: string }
  | {
      mode: 'direct';
      host: string;
      port: number;
      database: string;
      user: string;
      password: string;
    };

export type CreateLeaseOutcome =
  | { status: 'ok' }
  | {
      status: 'auth_failed';
      detail: string;
      errorClass?: string;
      sqlState?: string;
      errno?: string;
    }
  | { status: 'refused'; detail: string; errorClass?: string; sqlState?: string; errno?: string }
  | {
      status: 'unavailable';
      detail: string;
      errorClass?: string;
      sqlState?: string;
      errno?: string;
    };

export type DropLeaseOutcome =
  | { status: 'dropped' }
  | { status: 'gone' }
  | { status: 'kept'; detail: string }
  | {
      status: 'auth_failed';
      detail: string;
      errorClass?: string;
      sqlState?: string;
      errno?: string;
    }
  | {
      status: 'unavailable';
      detail: string;
      errorClass?: string;
      sqlState?: string;
      errno?: string;
    };
export interface DbMigrationPostgresClient {
  /**
   * `timeoutMs` bounds the connect and each query; the implementation never exceeds its step
   * timeout.
   */
  createLease(
    connection: DbMigrationIssuerConnection,
    params: { roleName: string; passwordVerifier: string; validUntil: Date },
    timeoutMs?: number
  ): Promise<CreateLeaseOutcome>;
  dropLease(
    connection: DbMigrationIssuerConnection,
    roleName: string,
    timeoutMs?: number
  ): Promise<DropLeaseOutcome>;
}

const AUTH_SQLSTATE = /^(28P01|28000)$/;
const TRANSIENT_SQLSTATE = /^(08|53|57)/;
const ERROR_CLASS_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const ERRNO_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const DropRowSchema = z.object({ outcome: z.enum(['dropped', 'gone', 'kept']) });

/**
 * Allowlist of known safe diagnostic phrases matched against `error.message` and emitted only as
 * these fixed strings (never as substrings of raw error text).
 */
const SAFE_DIAGNOSTIC_PHRASES: readonly (readonly [RegExp, string])[] = [
  [/password authentication failed/i, 'password authentication failed'],
  [/connection terminated/i, 'Connection terminated'],
  [/connection failure/i, 'connection failure'],
  [/connection refused|econnrefused/i, 'ECONNREFUSED'],
  [/connection reset|econnreset/i, 'ECONNRESET'],
  [/timed out|timeout|etimedout/i, 'timeout'],
  [/too many connections|too many clients/i, 'too many connections'],
  [/ssl|tls|certificate/i, 'TLS error'],
  [/permission denied/i, 'permission denied'],
  [/tenant or user not found/i, 'tenant or user not found'],
  [/server closed the connection/i, 'server closed the connection'],
  [/socket closed|broken pipe|epipe/i, 'socket closed'],
  [/getaddrinfo|enotfound/i, 'DNS lookup failed'],
  [/network is unreachable|ehostunreach|enetunreach/i, 'network unreachable'],
];

class NotScramError extends Error {
  override readonly name = 'NotScramError';
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function sqlState(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' && SQLSTATE_PATTERN.test(error.code) ? error.code : null;
}

function errnoCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' && ERRNO_PATTERN.test(error.code) ? error.code : null;
}

function errorClassOf(error: unknown): string {
  if (error instanceof Error) {
    return ERROR_CLASS_PATTERN.test(error.name) ? error.name : 'Error';
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'constructor' in error &&
    typeof error.constructor === 'function'
  ) {
    return ERROR_CLASS_PATTERN.test(error.constructor.name) ? error.constructor.name : 'Object';
  }
  return 'Unknown';
}

function matchedSafePhrases(error: unknown, errno: string | null): string[] {
  if (!(error instanceof Error) || error.message.length === 0) return [];
  const phrases: string[] = [];
  for (const [pattern, label] of SAFE_DIAGNOSTIC_PHRASES) {
    if (label !== errno && pattern.test(error.message) && !phrases.includes(label)) {
      phrases.push(label);
    }
  }
  return phrases;
}

/** Formats only the cause's class, SQLSTATE, and errno — never `cause.message`. */
function causeSuffix(error: unknown): string {
  if (!(error instanceof Error) || !('cause' in error)) return '';
  const cause = error.cause;
  if (cause === undefined || cause === null) return '';
  const causeClass = errorClassOf(cause);
  const causeState = sqlState(cause);
  const causeErrno = causeState === null ? errnoCode(cause) : null;
  const summary =
    causeState !== null
      ? `${causeClass} SQLSTATE ${causeState}`
      : causeErrno !== null
        ? `${causeClass} ${causeErrno}`
        : causeClass;
  return ` (cause: ${summary})`;
}

/**
 * Builds the client-facing `postgresql://` connection URL returned once to the CI job.
 * Targets must point at the direct database host (not a Supabase pooler).
 */
export function buildMigrationConnectionUrl(
  target: DbMigrationTargetConfig,
  roleName: string,
  password: string
): string {
  const host =
    target.mode === 'hyperdrive' ? target.clientHost : (target.clientHost ?? target.host);
  const port =
    target.mode === 'hyperdrive' ? target.clientPort : (target.clientPort ?? target.port);
  const database = target.mode === 'hyperdrive' ? target.clientDatabase : target.database;
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `postgresql://${encodeURIComponent(roleName)}:${encodeURIComponent(password)}@${formattedHost}:${port}/${encodeURIComponent(database)}?sslmode=${target.sslMode}`;
}

/**
 * `timeoutMs` lowers the connect and query timeouts for one call (a retry near its deadline); it
 * never raises them past `DB_MIGRATION_LEASE_STEP_TIMEOUT_MS`.
 */
async function openClient(
  connection: DbMigrationIssuerConnection,
  timeoutMs?: number
): Promise<pg.Client> {
  // Dynamic import keeps `pg` off cold-start isolate paths that do not issue DB migration leases
  // (same pattern as src/leases/replica-sweep.ts).
  const { default: pgModule } = await import('pg');
  const timeout = Math.min(
    Math.max(1, timeoutMs ?? DB_MIGRATION_LEASE_STEP_TIMEOUT_MS),
    DB_MIGRATION_LEASE_STEP_TIMEOUT_MS
  );
  let notScram = false;
  let client: pg.Client;
  if (connection.mode === 'hyperdrive') {
    client = new pgModule.Client({
      connectionString: connection.connectionString,
      connectionTimeoutMillis: timeout,
      query_timeout: timeout,
    });
  } else {
    const loopback = isLoopbackHost(connection.host);
    client = new pgModule.Client({
      host: connection.host,
      port: connection.port,
      database: connection.database,
      user: connection.user,
      password: async () => {
        if (notScram) throw new NotScramError('server did not ask for SCRAM-SHA-256');
        return connection.password;
      },
      ssl: loopback ? false : { rejectUnauthorized: true },
      connectionTimeoutMillis: timeout,
      query_timeout: timeout,
      application_name: 'sts-db-migration-lease',
    });
    if (!loopback) {
      const refuse = () => {
        notScram = true;
      };
      client.connection.once('authenticationCleartextPassword', refuse);
      client.connection.once('authenticationMD5Password', refuse);
    }
  }
  await client.connect();
  return client;
}

export function classifyDbError(error: unknown): {
  status: 'auth_failed' | 'refused' | 'unavailable';
  detail: string;
  errorClass: string;
  sqlState?: string;
  errno?: string;
} {
  const errorClass = errorClassOf(error);
  if (error instanceof NotScramError) {
    return {
      status: 'refused',
      errorClass: 'NotScramError',
      detail: 'NotScramError: server did not request SCRAM-SHA-256',
    };
  }
  const state = sqlState(error);
  const errno = state === null ? errnoCode(error) : null;
  const phrases = matchedSafePhrases(error, errno);
  const header =
    state !== null
      ? `${errorClass} SQLSTATE ${state}`
      : errno !== null
        ? `${errorClass} ${errno}`
        : errorClass;
  const detail =
    `${header}${phrases.length > 0 ? `: ${phrases.join(', ')}` : ''}${causeSuffix(error)}`.slice(
      0,
      256
    );

  if (state !== null && AUTH_SQLSTATE.test(state)) {
    return { status: 'auth_failed', errorClass, sqlState: state, detail };
  }
  if (state === null || TRANSIENT_SQLSTATE.test(state)) {
    return {
      status: 'unavailable',
      errorClass,
      ...(state === null ? {} : { sqlState: state }),
      ...(errno === null ? {} : { errno }),
      detail,
    };
  }
  return { status: 'refused', errorClass, sqlState: state, detail };
}

/** Default Postgres client using `pg` over Hyperdrive or direct `cloudflare:sockets`. */
export class PgDbMigrationClient implements DbMigrationPostgresClient {
  async createLease(
    connection: DbMigrationIssuerConnection,
    params: { roleName: string; passwordVerifier: string; validUntil: Date },
    timeoutMs?: number
  ): Promise<CreateLeaseOutcome> {
    if (!SCRAM_VERIFIER_PATTERN.test(params.passwordVerifier)) {
      return { status: 'refused', detail: 'invalid SCRAM verifier format' };
    }
    let client: pg.Client | null = null;
    try {
      client = await openClient(connection, timeoutMs);
      await client.query('SELECT kilo_mig_lease.create_lease($1, $2, $3::timestamptz)', [
        params.roleName,
        params.passwordVerifier,
        params.validUntil.toISOString(),
      ]);
      return { status: 'ok' };
    } catch (error) {
      return classifyDbError(error);
    } finally {
      await client?.end().catch(() => undefined);
    }
  }

  /**
   * Two-transaction safe revocation matching `services/sts/sql/leases/setup.sql`:
   * 1. Commit `block_lease` (`NOLOGIN`, `VALID UNTIL '-infinity'`, terminate current sessions).
   * 2. Run `drop_lease` in a fresh transaction (re-terminate any in-flight login, reassign owned
   *    objects to the migration owner role, revoke direct grants, drop the role).
   */
  async dropLease(
    connection: DbMigrationIssuerConnection,
    roleName: string,
    timeoutMs?: number
  ): Promise<DropLeaseOutcome> {
    let client: pg.Client | null = null;
    try {
      client = await openClient(connection, timeoutMs);
      await client.query('BEGIN');
      try {
        await client.query('SELECT kilo_mig_lease.block_lease($1)', [roleName]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }

      await client.query('BEGIN');
      try {
        const result = await client.query('SELECT kilo_mig_lease.drop_lease($1) AS outcome', [
          roleName,
        ]);
        await client.query('COMMIT');
        const { outcome } = DropRowSchema.parse(result.rows[0]);
        if (outcome === 'dropped') return { status: 'dropped' };
        if (outcome === 'gone') return { status: 'gone' };
        return { status: 'kept', detail: 'role kept without login; drop failed in database' };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    } catch (error) {
      const classified = classifyDbError(error);
      if (classified.status === 'auth_failed') {
        return {
          status: 'auth_failed',
          errorClass: classified.errorClass,
          ...(classified.sqlState === undefined ? {} : { sqlState: classified.sqlState }),
          ...(classified.errno === undefined ? {} : { errno: classified.errno }),
          detail: classified.detail,
        };
      }
      return {
        status: 'unavailable',
        errorClass: classified.errorClass,
        ...(classified.sqlState === undefined ? {} : { sqlState: classified.sqlState }),
        ...(classified.errno === undefined ? {} : { errno: classified.errno }),
        detail: classified.detail,
      };
    } finally {
      await client?.end().catch(() => undefined);
    }
  }
}
