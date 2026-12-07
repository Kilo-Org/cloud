import { randomBytes, randomUUID } from 'node:crypto';
import { type AuditEvent, OCSF_API_ACTIVITY, OCSF_CLASS } from '@kilocode/sts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import pg from 'pg';
import { expect, inject, vi } from 'vitest';
import { IdentityStore, identityStoreTypes } from '../../src/db/client';
import { renewReadiness } from '../../src/subjects/readiness-store';
import { type LoginRole, databaseUrl, withAdmin } from './connection';

/**
 * Test databases on the local identity-store Postgres. The global setup migrates one template
 * database; each test file clones it, or starts from an empty database, and drops its clone at
 * the end.
 */

export class TestDatabase {
  readonly name: string;
  readonly #clients: pg.Client[] = [];

  private constructor(name: string) {
    this.name = name;
  }

  static async create(source: 'template' | 'empty' = 'template'): Promise<TestDatabase> {
    const name = `uts_t_${randomBytes(6).toString('hex')}`;
    const template = source === 'template' ? ` TEMPLATE ${inject('templateDatabase')}` : '';
    await withAdmin(undefined, client => client.query(`CREATE DATABASE ${name}${template}`));
    return new TestDatabase(name);
  }

  url(login?: LoginRole): string {
    return databaseUrl(
      this.name,
      login === undefined ? undefined : { role: login, password: loginPassword() }
    );
  }

  /** A connection as one login, or as the admin login when `login` is omitted. */
  async connect(login?: LoginRole): Promise<pg.Client> {
    const client = new pg.Client({ connectionString: this.url(login), types: identityStoreTypes });
    await client.connect();
    this.#clients.push(client);
    return client;
  }

  /** An admin connection acting as `uts_owner`, which owns every identity-store object. */
  async connectAsOwner(): Promise<pg.Client> {
    const client = await this.connect();
    await client.query('SET ROLE uts_owner');
    return client;
  }

  /**
   * Ends every connection opened so far. A file that opens connections in most of its tests calls
   * it after each one, so it stays under the server's connection limit.
   */
  async endConnections(): Promise<void> {
    const clients = this.#clients.splice(0);
    await Promise.allSettled(clients.map(client => client.end()));
  }

  async drop(): Promise<void> {
    await this.endConnections();
    await waitForNoBackends(this.name);
    await dropDatabase(this.name);
  }
}

export async function waitForLockWaiters(observer: pg.Client, blockerPid: number, count: number) {
  await vi.waitFor(async () => {
    const { rows } = await observer.query<{ count: number }>(
      `WITH RECURSIVE waiters(pid) AS (
         SELECT $1::int
         UNION
         SELECT backend.pid FROM pg_stat_activity AS backend JOIN waiters
           ON waiters.pid = ANY(pg_blocking_pids(backend.pid))
         WHERE backend.datname = current_database() AND backend.wait_event_type = 'Lock'
       ) SELECT (count(*) - 1)::int AS count FROM waiters`,
      [blockerPid]
    );
    expect(rows[0].count).toBe(count);
  });
}

/** How many times a drop retries after a backend appears once the wait saw none. */
const DROP_ATTEMPTS = 3;

/**
 * Drops `database`, waiting again for backends before each retry. `waitForNoBackends` can pass
 * just before a late connection attaches, and a failed `DROP ... WITH (FORCE)` leaves the
 * database in place, so a retry is safe.
 */
async function dropDatabase(database: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await withAdmin(undefined, client =>
        client.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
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

type DatabaseBackend = { pid: number; usename: string | null; state: string | null };

function describeBackends(backends: readonly DatabaseBackend[]): string {
  return backends
    .map(
      backend =>
        `pid=${backend.pid} role=${backend.usename ?? 'unknown'} state=${backend.state ?? 'unknown'}`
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
async function waitForNoBackends(database: string): Promise<void> {
  const deadline = Date.now() + BACKEND_EXIT_TIMEOUT_MS;
  await withAdmin(undefined, async client => {
    for (;;) {
      const result = await client.query<DatabaseBackend>(
        `SELECT pid, usename, state FROM pg_stat_activity WHERE datname = $1`,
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

/** This run's password of every UTS login (see `global-setup.ts`). */
export function loginPassword(): string {
  return inject('loginPassword');
}

export async function renewWebReadiness(client: pg.Client, environment: string): Promise<void> {
  const { rows } = await client.query<{ accept_by: string; generation: string }>(
    `SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + 12000 AS accept_by,
            txid_current()::text AS generation`
  );
  const acceptBy = Number(rows[0]?.accept_by);
  const generation = Number(rows[0]?.generation);
  if (
    !(await renewReadiness(new IdentityStore(client), environment as UtsEnvironment, {
      accept_by: acceptBy,
      generation,
    }))
  )
    throw new Error('The fixture could not renew Web authority readiness');
}

/**
 * The relay's own read for one shard (`src/audit/outbox.ts`), so the plan and volume tests check
 * the statement the relay sends. Parameters: `$1` the shard, `$2` the batch size.
 */
export { RELAY_READ } from '../../src/audit/outbox';

/** Runs `work` and returns the SQLSTATE it fails with. */
export async function sqlStateOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    if (error instanceof pg.DatabaseError && error.code !== undefined) return error.code;
    throw error;
  }
  throw new Error('expected the statement to fail');
}

export function randomHash(): Buffer {
  return randomBytes(32);
}

/** A valid UTS audit event; `overrides` replace top-level envelope fields. */
export function auditEvent(
  eventId: string = randomUUID(),
  overrides: Partial<AuditEvent> = {}
): AuditEvent {
  return {
    specversion: '1.0',
    id: eventId,
    source: 'kilo:uts:development',
    type: 'ai.kilo.uts.token.minted',
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.create,
      outcome: 'success',
      actor: { kind: 'user', id: 'oauth/test' },
      attributes: { requestingService: 'kilo-cli', tokenRef: 'jti-test' },
    },
    ...overrides,
  };
}

/** Inserts one audit row as `client`'s role and returns its id, transaction id and shard. */
export async function insertAudit(client: pg.Client, event: AuditEvent = auditEvent()) {
  const result = await client.query<{ id: bigint; txid: bigint; shard: number }>(
    `INSERT INTO uts.audit_events (event_id, event_type, event) VALUES ($1, $2, $3)
     RETURNING id, txid, shard`,
    [event.id, event.type, event]
  );
  return result.rows[0];
}

export async function insertAccount(client: pg.Client): Promise<string> {
  const id = `oauth/test-${randomUUID()}`;
  await client.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    id,
    `${randomBytes(4).toString('hex')}@example.com`,
  ]);
  return id;
}

export async function insertBrowserSession(client: pg.Client, accountId: string): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
     VALUES ($1, $2, now(), '{oauth}', now() + interval '14 days', now() + interval '30 days')
     RETURNING id`,
    [accountId, randomHash()]
  );
  return result.rows[0].id;
}

export async function insertDeviceSession(
  client: pg.Client,
  accountId: string,
  clientClass: 'desktop' | 'mobile' = 'desktop'
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
     VALUES ($1, $2, 'test device', 'linux', now(), '{passkey}')
     RETURNING id`,
    [accountId, clientClass]
  );
  return result.rows[0].id;
}

/**
 * An open gate pass of a new browser session of `accountId`, as the gate slice opens one: tier A
 * for `passkey_add` and `method_add` (a recent sign-in and an email code), tier B otherwise.
 * `sessionId` puts the pass on an existing session instead. `client` must act as `uts_owner`: no
 * login role can write a pass or a browser session. Tests use it to build rows in a chosen state;
 * UTS itself writes a tier B pass only consumed, in the statement of the gated row
 * (`uts.write_gated_pat`, `uts.write_gated_bot_key`).
 */
export async function insertGatePass(
  client: pg.Client,
  accountId: string,
  action:
    | 'pat_create'
    | 'bot_key_create'
    | 'device_approve'
    | 'third_party_approve'
    | 'ci_policy_create'
    | 'passkey_add'
    | 'method_add',
  sessionId?: string
): Promise<string> {
  const browserSessionId = sessionId ?? (await insertBrowserSession(client, accountId));
  const tierA = action === 'passkey_add' || action === 'method_add';
  const result = await client.query<{ id: string }>(
    `INSERT INTO uts.gate_passes (account_id, browser_session_id, tier, action, satisfied_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + interval '10 minutes')
     RETURNING id`,
    [
      accountId,
      browserSessionId,
      tierA ? 'a' : 'b',
      action,
      tierA ? '{recent_sign_in,email_code}' : '{recent_sign_in}',
    ]
  );
  return result.rows[0].id;
}

declare module 'vitest' {
  export interface ProvidedContext {
    templateDatabase: string;
    loginPassword: string;
  }
}
