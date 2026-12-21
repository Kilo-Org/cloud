import pg from 'pg';
import { isLoopbackHost } from '../../scripts/connection';

/**
 * Connection settings for the local identity-store Postgres (`scripts/local-db.sh up`). This
 * module imports nothing from vitest, so the global setup can use it.
 *
 * The global setup changes cluster-wide roles and drops databases, so it runs only against a
 * loopback host. The UTS logins get a random password per run, never one stored in the repo.
 */

export const LOGIN_ROLES = [
  'uts_app_a',
  'uts_app_b',
  'uts_import',
  'uts_kid_revoker_a',
  'uts_kid_revoker_b',
  'uts_pat_a',
  'uts_pat_b',
  'uts_reader_a',
  'uts_reader_b',
] as const;
export type LoginRole = (typeof LOGIN_ROLES)[number];

/** A UTS login and this run's password for it. */
export type Login = { role: LoginRole; password: string };

const LOCAL_ADMIN_URL = 'postgres://uts_admin:uts-local-admin@127.0.0.1:55432/uts';

export class NonLocalDatabaseError extends Error {
  override name = 'NonLocalDatabaseError';
}

/**
 * The local admin URL, or `UTS_TEST_ADMIN_URL` when it names a loopback host and has no query
 * parameters (`pg` lets a `host=` parameter override the host name).
 */
export function adminUrl(): string {
  const url = new URL(process.env.UTS_TEST_ADMIN_URL ?? LOCAL_ADMIN_URL);
  if (!isLoopbackHost(url)) {
    throw new NonLocalDatabaseError(
      `UTS_TEST_ADMIN_URL must name 127.0.0.1, localhost or ::1, not ${url.hostname}`
    );
  }
  if (url.search !== '') {
    throw new NonLocalDatabaseError('UTS_TEST_ADMIN_URL must not carry query parameters');
  }
  return url.toString();
}

export function databaseUrl(database: string, login?: Login): string {
  const url = new URL(adminUrl());
  url.pathname = `/${database}`;
  if (login !== undefined) {
    url.username = login.role;
    url.password = login.password;
  }
  return url.toString();
}

/** Runs `work` on an admin connection to `database`, or to the admin URL's own database. */
export async function withAdmin<Result>(
  database: string | undefined,
  work: (client: pg.Client) => Promise<Result>
): Promise<Result> {
  const client = new pg.Client({
    connectionString: database === undefined ? adminUrl() : databaseUrl(database),
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** How many times a drop retries after a backend appears once the wait saw none. */
const DROP_ATTEMPTS = 3;

/**
 * Drops `database`, waiting again for backends before each retry. `waitForNoBackends` can pass
 * just before a late connection attaches, and a failed `DROP ... WITH (FORCE)` leaves the
 * database in place, so a retry is safe.
 */
export async function dropDatabase(database: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await withAdmin(undefined, client =>
        client.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(database)} WITH (FORCE)`)
      );
      return;
    } catch (error) {
      const racedBackend = error instanceof pg.DatabaseError && error.code === '42501';
      if (attempt >= DROP_ATTEMPTS || !racedBackend) throw error;
      await waitForNoBackends(database);
    }
  }
}

/** How long a drop waits for backends whose sockets have closed to leave the server. */
const BACKEND_EXIT_TIMEOUT_MS = 5_000;
const BACKEND_EXIT_POLL_MS = 10;

type DatabaseBackend = {
  pid: number;
  usename: string | null;
  state: string | null;
  backend_type: string;
};

function describeBackends(backends: readonly DatabaseBackend[]): string {
  return backends
    .map(
      backend =>
        `pid=${backend.pid} type=${backend.backend_type} role=${backend.usename ?? 'unknown'} state=${backend.state ?? 'unknown'}`
    )
    .join(', ');
}

/**
 * Waits, within a bound, until the server has retired every backend of `database`. A
 * `pg.Client.end()` resolves when the socket closes, which can precede the server backend's exit;
 * `DROP DATABASE ... WITH (FORCE)` in that window fails with SQLSTATE 42501 because the test admin
 * role cannot terminate another login's backend. `pg_stat_activity` names every session's role and
 * database to any user, so the wait sees the same backends that the drop would try to terminate.
 */
export async function waitForNoBackends(database: string): Promise<void> {
  const deadline = Date.now() + BACKEND_EXIT_TIMEOUT_MS;
  await withAdmin(undefined, async client => {
    for (;;) {
      const result = await client.query<DatabaseBackend>(
        `SELECT pid, usename, state, backend_type FROM pg_stat_activity WHERE datname = $1`,
        [database]
      );
      if (result.rows.length === 0) return;
      if (Date.now() >= deadline) {
        throw new Error(
          `database ${database} still has backends after ${BACKEND_EXIT_TIMEOUT_MS} ms: ${describeBackends(result.rows)}`
        );
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, BACKEND_EXIT_POLL_MS);
      await promise;
    }
  });
}
