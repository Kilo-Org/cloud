import { randomBytes, randomUUID } from 'node:crypto';
import { type AuditEvent, OCSF_API_ACTIVITY, OCSF_CLASS } from '@kilocode/sts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import pg from 'pg';
import { expect, inject, vi } from 'vitest';
import { IdentityStore, identityStoreTypes } from '../../src/db/client';
import type { DpopProof } from '../../src/oauth/dpop';
import { renewReadiness } from '../../src/subjects/readiness-store';
import {
  type LoginRole,
  databaseUrl,
  dropDatabase,
  waitForNoBackends,
  withAdmin,
} from './connection';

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

/**
 * Runs the SQLSTATE of a statement that may fail inside an open transaction, rolling back a
 * savepoint so the transaction can continue.
 */
export async function sqlStateInSavepoint(
  client: pg.Client,
  work: () => Promise<unknown>
): Promise<string> {
  await client.query('SAVEPOINT test_statement');
  try {
    await work();
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT test_statement');
    await client.query('RELEASE SAVEPOINT test_statement');
    if (error instanceof pg.DatabaseError && error.code !== undefined) return error.code;
    throw error;
  }
  await client.query('RELEASE SAVEPOINT test_statement');
  throw new Error('expected the statement to fail');
}

/** Asserts migration 0002 seeded the UTC days of its own instant and the next seven. */
export async function assertMigrationSeededAuditRunway(ledger: pg.Client): Promise<void> {
  const expected = await ledger.query<{ partition: string }>(
    `SELECT 'audit_events_' ||
            to_char((applied_at AT TIME ZONE 'UTC')::date + ahead, 'YYYYMMDD') AS partition
     FROM uts_migrations.applied, generate_series(0, 7) AS ahead
     WHERE name = '0002_audit_outbox.sql'
     ORDER BY ahead`
  );
  expect(expected.rows).toHaveLength(8);
  const actual = await ledger.query<{ relname: string }>(
    `SELECT child.relname FROM pg_inherits
     JOIN pg_class AS child ON child.oid = pg_inherits.inhrelid
     JOIN pg_class AS parent ON parent.oid = pg_inherits.inhparent
     JOIN pg_namespace AS namespace ON namespace.oid = parent.relnamespace
     WHERE namespace.nspname = 'uts' AND parent.relname = 'audit_events'
     ORDER BY child.relname`
  );
  const names = actual.rows.map(row => row.relname);
  for (const { partition } of expected.rows) expect(names).toContain(partition);
}

const NESTED_TRANSACTION_CONTROL =
  /^\s*(?:begin|start\s+transaction|commit|end|abort|prepare\s+transaction|rollback(?!(?:\s+(?:work|transaction))?\s+to\b))\b/i;

function statementText(query: unknown): string | undefined {
  if (typeof query === 'string') return query;
  if (query !== null && typeof query === 'object' && 'text' in query) {
    return typeof query.text === 'string' ? query.text : undefined;
  }
  return undefined;
}

async function withDayTransaction<Result>(
  client: pg.Client,
  timeZone: string,
  work: (day: string) => Promise<Result>
): Promise<Result> {
  await client.query(`BEGIN; SET LOCAL transaction_timeout = 0`);
  try {
    const { rows } = await client.query<{ day: string }>(
      `SELECT (now() AT TIME ZONE $1::text)::date::text AS day`,
      [timeZone]
    );
    const day = rows[0]?.day;
    if (day === undefined) throw new Error(`expected the ${timeZone} day`);
    const originalQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
    const guardedQuery = (...args: unknown[]) => {
      const text = statementText(args[0]);
      if (text !== undefined && NESTED_TRANSACTION_CONTROL.test(text)) {
        return Promise.reject(new Error('withDayTransaction forbids nested transaction control'));
      }
      return originalQuery(...args);
    };
    client.query = guardedQuery as typeof client.query;
    let result: Result;
    try {
      result = await work(day);
    } finally {
      client.query = originalQuery as unknown as typeof client.query;
    }
    const committed = await client.query('COMMIT');
    if (committed.command !== 'COMMIT') throw new Error(`COMMIT answered ${committed.command}`);
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/**
 * Runs `work` in a transaction whose PostgreSQL `now()` is one instant, passing the Pacific day
 * of that instant. A statement that starts with BEGIN, START TRANSACTION, COMMIT, END, ABORT,
 * PREPARE TRANSACTION, or ROLLBACK without TO from `work` throws; SAVEPOINT, RELEASE and
 * ROLLBACK [WORK|TRANSACTION] TO are allowed.
 * Only the leading keyword is checked, so these are not caught:
 * `/* x *\/ COMMIT`, `-- x\nCOMMIT`, `SELECT 1; COMMIT`.
 */
export function withPacificDayTransaction<Result>(
  client: pg.Client,
  work: (day: string) => Promise<Result>
): Promise<Result> {
  return withDayTransaction(client, 'America/Los_Angeles', work);
}

/**
 * Runs `work` in a transaction whose PostgreSQL `now()` is one instant, passing its UTC day.
 * A statement that starts with BEGIN, START TRANSACTION, COMMIT, END, ABORT,
 * PREPARE TRANSACTION, or ROLLBACK without TO from `work` throws; SAVEPOINT, RELEASE and
 * ROLLBACK [WORK|TRANSACTION] TO are allowed.
 * Only the leading keyword is checked, so these are not caught:
 * `/* x *\/ COMMIT`, `-- x\nCOMMIT`, `SELECT 1; COMMIT`.
 */
export function withUtcDayTransaction<Result>(
  client: pg.Client,
  work: (day: string) => Promise<Result>
): Promise<Result> {
  return withDayTransaction(client, 'UTC', work);
}

/** Creates `day` and the next `daysAhead` audit partitions through the explicit-day function. */
export async function fillAuditPartitions(
  client: pg.Client,
  day: string,
  daysAhead: number
): Promise<void> {
  for (;;) {
    const step = await client.query(
      `SELECT 1 FROM uts.audit_partition_maintenance_at(
         ($1::date + time '12:00') AT TIME ZONE 'UTC', $2)
       WHERE action = 'created'`,
      [day, daysAhead]
    );
    if (step.rowCount !== 1) return;
  }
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

export function proofOf(jkt: Uint8Array, jti: string = randomUUID()): DpopProof {
  return { jkt, jti, iat: Math.floor(Date.now() / 1000) };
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
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at,
       expires_at, proven_auth_time)
     VALUES ($1, $2, now(), '{oauth}', now() + interval '14 days', now() + interval '30 days', now())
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
    `INSERT INTO uts.device_sessions
       (account_id, client_class, device_label, platform, auth_time, amr, proven_auth_time)
     VALUES ($1, $2, 'test device', 'linux', now(), '{passkey}', now())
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
    | 'oidc_policy_create'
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

export async function insertBotKey(client: pg.Client, accountId: string, sessionId?: string) {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO uts.org_bot_keys (org_id, created_by, name, token_hash, last_four, audience,
       scope, gate_pass_id, expires_at)
     VALUES ($1, $2, 'bot', $3, 'wxyz', 'uts', 'uts:probe.read', $4, now() + interval '30 days')
     RETURNING id`,
    [
      randomUUID(),
      accountId,
      randomHash(),
      await insertGatePass(client, accountId, 'bot_key_create', sessionId),
    ]
  );
  return rows[0].id;
}

declare module 'vitest' {
  export interface ProvidedContext {
    templateDatabase: string;
    loginPassword: string;
  }
}
