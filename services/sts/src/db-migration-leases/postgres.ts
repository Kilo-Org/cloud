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
  | { status: 'auth_failed'; detail: string }
  | { status: 'refused'; detail: string }
  | { status: 'unavailable'; detail: string };

export type DropLeaseOutcome =
  | { status: 'dropped' }
  | { status: 'gone' }
  | { status: 'kept'; detail: string }
  | { status: 'auth_failed'; detail: string }
  | { status: 'unavailable'; detail: string };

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

function classifyError(error: unknown): {
  status: 'auth_failed' | 'refused' | 'unavailable';
  detail: string;
} {
  if (error instanceof NotScramError) {
    return { status: 'refused', detail: 'server did not request SCRAM-SHA-256' };
  }
  const state = sqlState(error);
  if (state !== null && AUTH_SQLSTATE.test(state)) {
    return { status: 'auth_failed', detail: `SQLSTATE ${state}` };
  }
  if (state === null || TRANSIENT_SQLSTATE.test(state)) {
    return {
      status: 'unavailable',
      detail:
        state !== null ? `SQLSTATE ${state}` : error instanceof Error ? error.name : 'unknown',
    };
  }
  return { status: 'refused', detail: `SQLSTATE ${state}` };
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
      return classifyError(error);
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
      const classified = classifyError(error);
      if (classified.status === 'auth_failed') {
        return { status: 'auth_failed', detail: classified.detail };
      }
      return { status: 'unavailable', detail: classified.detail };
    } finally {
      await client?.end().catch(() => undefined);
    }
  }
}
