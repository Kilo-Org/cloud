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
      poolerProjectRef?: string;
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
      poolerProjectRef?: string;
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
  | { status: 'auth_failed'; detail: string; errorClass?: string; sqlState?: string }
  | { status: 'refused'; detail: string; errorClass?: string; sqlState?: string }
  | { status: 'unavailable'; detail: string; errorClass?: string; sqlState?: string };

export type DropLeaseOutcome =
  | { status: 'dropped' }
  | { status: 'gone' }
  | { status: 'kept'; detail: string }
  | { status: 'auth_failed'; detail: string; errorClass?: string; sqlState?: string }
  | { status: 'unavailable'; detail: string; errorClass?: string; sqlState?: string };
export interface DbMigrationPostgresClient {
  createLease(
    connection: DbMigrationIssuerConnection,
    params: { roleName: string; passwordVerifier: string; validUntil: Date }
  ): Promise<CreateLeaseOutcome>;
  dropLease(connection: DbMigrationIssuerConnection, roleName: string): Promise<DropLeaseOutcome>;
}

const AUTH_SQLSTATE = /^(28P01|28000)$/;
const TRANSIENT_SQLSTATE = /^(08|53|57)/;
const DropRowSchema = z.object({ outcome: z.enum(['dropped', 'gone', 'kept']) });

class NotScramError extends Error {
  override readonly name = 'NotScramError';
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function sqlState(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : null;
}

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null;
  return typeof error.code === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(error.code)
    ? error.code
    : null;
}

function errorClassOf(error: unknown): string {
  if (error instanceof Error && error.name.trim().length > 0) {
    return sanitizeDbErrorDetail(error.name, 64) || 'Error';
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'constructor' in error &&
    typeof error.constructor === 'function' &&
    error.constructor.name.trim().length > 0
  ) {
    return sanitizeDbErrorDetail(error.constructor.name, 64) || 'object';
  }
  return typeof error;
}

/**
 * Strips credentials (URL userinfo, SCRAM verifiers, SQL password literals, key=value secrets,
 * Bearer tokens) and control characters from a database/connection error message before logging
 * or auditing.
 */
export function sanitizeDbErrorDetail(raw: string, maxLength = 256): string {
  return raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1[redacted]@')
    .replace(/SCRAM-SHA-256\$\S+/gi, 'SCRAM-SHA-256$[redacted]')
    .replace(/\bPASSWORD\s+'(?:''|[^'])*'/gi, "PASSWORD '[redacted]'")
    .replace(
      /\b(password|passwd|pwd|pass|pgpassword|secret|token|verifier|authorization|api[_-]?key)\s*[:=]\s*('[^']*'|"[^"]*"|\S+)/gi,
      '$1=[redacted]'
    )
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function causeSuffix(error: unknown, baseMessage: string): string {
  if (!(error instanceof Error) || !('cause' in error) || error.cause === undefined) return '';
  const cause = error.cause;
  const causeState = sqlState(cause);
  const causeErrCode = causeState === null ? errorCode(cause) : null;
  const causeMsg = cause instanceof Error ? sanitizeDbErrorDetail(cause.message, 120) : '';
  const parts: string[] = [];
  if (causeState !== null) parts.push(`SQLSTATE ${causeState}`);
  else if (causeErrCode !== null) parts.push(causeErrCode);
  if (causeMsg.length > 0 && !baseMessage.includes(causeMsg)) parts.push(causeMsg);
  return parts.length > 0 ? ` (cause: ${parts.join(': ')})` : '';
}

/**
 * Builds the client-facing `postgresql://` connection URL returned once to the CI job.
 * When `poolerProjectRef` is set (Supabase session pooler), the login user is
 * `<roleName>.<projectRef>`.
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
  const user =
    target.poolerProjectRef === undefined ? roleName : `${roleName}.${target.poolerProjectRef}`;
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${formattedHost}:${port}/${encodeURIComponent(database)}?sslmode=${target.sslMode}`;
}

async function openClient(connection: DbMigrationIssuerConnection): Promise<pg.Client> {
  // Dynamic import keeps `pg` off cold-start isolate paths that do not issue DB migration leases
  // (same pattern as src/leases/replica-sweep.ts).
  const { default: pgModule } = await import('pg');
  let notScram = false;
  let client: pg.Client;
  if (connection.mode === 'hyperdrive') {
    client = new pgModule.Client({
      connectionString: connection.connectionString,
      connectionTimeoutMillis: DB_MIGRATION_LEASE_STEP_TIMEOUT_MS,
      query_timeout: DB_MIGRATION_LEASE_STEP_TIMEOUT_MS,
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
      connectionTimeoutMillis: DB_MIGRATION_LEASE_STEP_TIMEOUT_MS,
      query_timeout: DB_MIGRATION_LEASE_STEP_TIMEOUT_MS,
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
} {
  const errorClass = errorClassOf(error);
  if (error instanceof NotScramError) {
    return {
      status: 'refused',
      errorClass,
      detail: `${errorClass}: server did not request SCRAM-SHA-256`,
    };
  }
  const state = sqlState(error);
  const code = state === null ? errorCode(error) : null;
  const message = error instanceof Error ? sanitizeDbErrorDetail(error.message, 180) : '';
  const header =
    state !== null
      ? `${errorClass} SQLSTATE ${state}`
      : code !== null
        ? `${errorClass} ${code}`
        : errorClass;
  const detail = sanitizeDbErrorDetail(
    `${header}${message.length > 0 ? `: ${message}` : ''}${causeSuffix(error, message)}`,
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
      detail,
    };
  }
  return { status: 'refused', errorClass, sqlState: state, detail };
}

/** Default Postgres client using `pg` over Hyperdrive or direct `cloudflare:sockets`. */
export class PgDbMigrationClient implements DbMigrationPostgresClient {
  async createLease(
    connection: DbMigrationIssuerConnection,
    params: { roleName: string; passwordVerifier: string; validUntil: Date }
  ): Promise<CreateLeaseOutcome> {
    if (!SCRAM_VERIFIER_PATTERN.test(params.passwordVerifier)) {
      return { status: 'refused', detail: 'invalid SCRAM verifier format' };
    }
    let client: pg.Client | null = null;
    try {
      client = await openClient(connection);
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
    roleName: string
  ): Promise<DropLeaseOutcome> {
    let client: pg.Client | null = null;
    try {
      client = await openClient(connection);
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
          detail: classified.detail,
        };
      }
      return {
        status: 'unavailable',
        errorClass: classified.errorClass,
        ...(classified.sqlState === undefined ? {} : { sqlState: classified.sqlState }),
        detail: classified.detail,
      };
    } finally {
      await client?.end().catch(() => undefined);
    }
  }
}
