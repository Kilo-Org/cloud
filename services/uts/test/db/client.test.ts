import { setTimeout as sleep } from 'node:timers/promises';
import { createServer, type Socket } from 'node:net';
import { inspect } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import {
  KILO_API_AUDIENCE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_PAT_LOOKUP_PATH,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type IdentityStore,
  IdentityStoreError,
  TransactionStatementError,
  withIdentityStore,
} from '../../src/db/client';
import { lookupBotKey, lookupPat } from '../../src/db/lookups';
import { AuditEventRowSchema } from '../../src/audit/outbox';
import {
  accounts,
  auditEvents,
  auditRelayWatermarks,
  authorizationCodes,
  browserSessions,
  gatePasses,
} from '../../src/db/schema';
import { hexOfHash } from '../pat-format-support';
import { handlePatLookup } from '../../src/pat/http';
import { identityStorePatLookup, lookupPatHash } from '../../src/pat/lookup';
import type { LoginRole } from './connection';
import {
  TestDatabase,
  auditEvent,
  insertAccount,
  insertBrowserSession,
  insertGatePass,
  randomHash,
} from './harness';

let db: TestDatabase;

/**
 * The statements below need a table the app login writes directly. Since migration 0019 the app
 * login writes none of the account tables, so this file's database gets one probe table, shaped
 * like `uts.accounts` where the checks need it: a primary key, a status-shape CHECK that quotes the
 * row in its detail, and an int8 column.
 */
const PROBE_TABLE = `CREATE TABLE uts.client_probe (
  id text PRIMARY KEY,
  primary_email text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  blocked_at timestamptz,
  event_version bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT client_probe_status_shape CHECK ((status = 'blocked') = (blocked_at IS NOT NULL))
)`;

const ProbeRowSchema = z.object({ id: z.string(), status: z.string(), event_version: z.bigint() });

beforeAll(async () => {
  db = await TestDatabase.create();
  const owner = await db.connectAsOwner();
  await owner.query(PROBE_TABLE);
  await owner.query('GRANT SELECT, INSERT, UPDATE ON uts.client_probe TO uts_app');
});
afterAll(() => db.drop());

/** Runs `work` the way a Worker does: one client per call, closed through `waitUntil`. */
async function run<Result>(login: LoginRole, work: (store: IdentityStore) => Promise<Result>) {
  const pending: Promise<unknown>[] = [];
  try {
    return await withIdentityStore(db.url(login), { waitUntil: p => pending.push(p) }, work);
  } finally {
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
  }
}

async function failureOf(work: () => Promise<unknown>): Promise<IdentityStoreError> {
  try {
    await work();
  } catch (error) {
    if (error instanceof IdentityStoreError) return error;
    throw error;
  }
  throw new Error('expected an identity-store failure');
}

describe('identity-store client', () => {
  it('returns no row for an unknown key', async () => {
    const row = await run('uts_app_a', store =>
      store.maybeOne(
        { text: 'SELECT * FROM uts.client_probe WHERE id = $1', values: ['oauth/unknown'] },
        ProbeRowSchema
      )
    );
    expect(row).toBeNull();
  });

  it('returns validated rows', async () => {
    const account = await run('uts_app_a', store =>
      store.maybeOne(
        {
          text: `INSERT INTO uts.client_probe (id, primary_email) VALUES ($1, $2) RETURNING *`,
          values: ['oauth/client-test', 'client@example.com'],
        },
        ProbeRowSchema
      )
    );
    expect(account).toMatchObject({ id: 'oauth/client-test', status: 'active', event_version: 0n });
  });

  it('refuses transaction control before sending anything', async () => {
    for (const text of ['BEGIN', '  start transaction', 'COMMIT', 'rollback', 'SAVEPOINT a']) {
      await expect(
        run('uts_app_a', store => store.rows({ text, values: [] }, z.unknown()))
      ).rejects.toThrow(TransactionStatementError);
    }
  });

  it('refuses a second statement in one call', async () => {
    const failure = await failureOf(() =>
      run('uts_app_a', store => store.rows({ text: 'SELECT 1; SELECT 2', values: [] }, z.unknown()))
    );
    expect(failure.failure).toBe('permanent');
    expect(failure.sqlState).toBe('42601');
  });

  it('reports a constraint failure as permanent', async () => {
    const insert = (store: IdentityStore) =>
      store.rows(
        {
          text: 'INSERT INTO uts.client_probe (id, primary_email) VALUES ($1, $2)',
          values: ['oauth/duplicate', 'duplicate@example.com'],
        },
        z.unknown()
      );
    await run('uts_app_a', insert);
    const failure = await failureOf(() => run('uts_app_a', insert));
    expect(failure.failure).toBe('permanent');
    expect(failure.sqlState).toBe('23505');
    expect(failure.constraint).toBe('client_probe_pkey');
    expect(failure.table).toBe('client_probe');
  });

  it('keeps no row value of a refused statement in the error', async () => {
    const marker = 'failing-row-marker@example.com';
    // A blocked row without `blocked_at`: the server's detail quotes the whole row.
    const statement = {
      text: `INSERT INTO uts.client_probe (id, primary_email, status) VALUES ($1, $2, 'blocked')`,
      values: ['oauth/failing-row', marker],
    };
    const raw = await db.connect('uts_app_a');
    const serverError = await raw
      .query(statement.text, statement.values)
      .catch((error: unknown) => error);
    expect(serverError).toBeInstanceOf(pg.DatabaseError);
    expect(serverError instanceof pg.DatabaseError ? serverError.detail : '').toContain(marker);

    const failure = await failureOf(() =>
      run('uts_app_a', store => store.rows(statement, z.unknown()))
    );
    expect(failure).toMatchObject({
      failure: 'permanent',
      sqlState: '23514',
      constraint: 'client_probe_status_shape',
      table: 'client_probe',
    });
    expect(failure.cause).toBeUndefined();
    for (const text of [inspect(failure, { depth: 10 }), JSON.stringify(failure), failure.stack]) {
      expect(text).not.toContain(marker);
      expect(text).not.toContain('oauth/failing-row');
    }
  });

  it('reports a lock timeout as retryable', async () => {
    const holder = await db.connect('uts_app_b');
    const accountId = 'oauth/locked-row';
    await holder.query(
      `INSERT INTO uts.client_probe (id, primary_email) VALUES ($1, 'locked@example.com')`,
      [accountId]
    );
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM uts.client_probe WHERE id = $1 FOR UPDATE', [accountId]);
    try {
      const failure = await failureOf(() =>
        run('uts_app_a', async store => {
          await store.rows(
            { text: `SELECT set_config('lock_timeout', '200ms', false)`, values: [] },
            z.unknown()
          );
          return store.rows(
            {
              text: `UPDATE uts.client_probe SET updated_at = now() WHERE id = $1`,
              values: [accountId],
            },
            z.unknown()
          );
        })
      );
      expect(failure.failure).toBe('retryable');
      expect(failure.sqlState).toBe('55P03');
    } finally {
      await holder.query('ROLLBACK');
    }
  });

  it('reports a deadlock (40P01) as retryable, as an SSO sync that loses one answers 503', async () => {
    // The SQLSTATE the server sends for the aborted side of a deadlock, raised in one statement.
    const failure = await failureOf(() =>
      run('uts_app_a', store =>
        store.rows(
          {
            text: `DO $$ BEGIN RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01'; END $$`,
            values: [],
          },
          z.unknown()
        )
      )
    );
    expect(failure).toMatchObject({ failure: 'retryable', sqlState: '40P01' });
  });

  it('reports a Hyperdrive proxy failure (58000) as retryable', async () => {
    const failure = await failureOf(() =>
      run('uts_app_a', store =>
        store.rows(
          {
            text: `DO $$ BEGIN RAISE EXCEPTION 'proxy connection failure' USING ERRCODE = '58000'; END $$`,
            values: [],
          },
          z.unknown()
        )
      )
    );
    expect(failure).toMatchObject({ failure: 'retryable', sqlState: '58000' });
  });

  it('reports an unreachable database as retryable, with the system error code', async () => {
    const unreachable = new URL(db.url('uts_app_a'));
    unreachable.port = '55449';
    const failure = await failureOf(() =>
      withIdentityStore(unreachable.toString(), { waitUntil: () => undefined }, async () => null)
    );
    expect(failure).toMatchObject({
      failure: 'retryable',
      sqlState: undefined,
      systemCode: 'ECONNREFUSED',
      message: 'identity store retryable failure (ECONNREFUSED)',
    });
  });

  it('ends a connect that never completes at its deadline, as a retryable failure', async () => {
    // The listener accepts the socket and never answers the startup message, as a hung
    // Hyperdrive socket does; `pg` alone would wait forever.
    const sockets: Socket[] = [];
    const silent = createServer(socket => sockets.push(socket));
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve));
    const address = silent.address();
    if (address === null || typeof address === 'string') throw new Error('expected a TCP port');
    try {
      const started = Date.now();
      const failure = await failureOf(() =>
        withIdentityStore(
          `postgres://uts_app_a@127.0.0.1:${address.port}/uts`,
          { waitUntil: () => undefined },
          async () => null,
          { connectDeadlineMillis: 200 }
        )
      );
      expect(failure).toMatchObject({ failure: 'retryable', systemCode: 'ETIMEDOUT' });
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => silent.close(() => resolve()));
    }
  });

  it('pins the backend and scopes all four timeouts to the transaction', async () => {
    const insertId = 'oauth/drizzle-commit';
    await run('uts_app_a', async store => {
      await store.drizzle(db => db.execute(sql`SET lock_timeout = '2s'`));
      const { pid } = await store.transaction(async tx => {
        const start = await tx.execute(sql`
          SELECT pg_backend_pid() AS pid,
            current_setting('statement_timeout') AS statement,
            current_setting('lock_timeout') AS lock,
            current_setting('idle_in_transaction_session_timeout') AS idle,
            current_setting('transaction_timeout') AS transaction
        `);
        const value = z.object({ pid: z.number() }).parse(start.rows[0]);
        expect(start.rows[0]).toEqual({
          pid: value.pid,
          statement: '5s',
          lock: '1s',
          idle: '10s',
          transaction: '10s',
        });
        await tx.execute(sql`
          INSERT INTO uts.client_probe (id, primary_email) VALUES (${insertId}, 'tx@example.com')
        `);
        const end = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
        expect(end.rows).toEqual([value]);
        return value;
      });
      const result = await store.drizzle(db =>
        db.execute(sql`
        SELECT pg_backend_pid() AS pid, current_setting('lock_timeout') AS lock, id
        FROM uts.client_probe WHERE id = ${insertId}
      `)
      );
      expect(result.rows).toEqual([{ pid, lock: '2s', id: insertId }]);
    });
    const observer = await db.connect('uts_app_b');
    expect(
      (await observer.query('SELECT id FROM uts.client_probe WHERE id = $1', [insertId])).rows
    ).toEqual([{ id: insertId }]);
  });

  it('rolls back earlier writes and exposes only sanitized Drizzle SQLSTATE details', async () => {
    const id = 'oauth/drizzle-rollback';
    const marker = 'drizzle-rejected@example.com';
    const failure = await failureOf(() =>
      run('uts_app_a', store =>
        store.transaction(async tx => {
          await tx.execute(
            sql`INSERT INTO uts.client_probe (id, primary_email) VALUES (${id}, ${marker})`
          );
          await tx.execute(sql`UPDATE uts.client_probe SET status = 'blocked' WHERE id = ${id}`);
        })
      )
    );
    expect(failure).toMatchObject({
      failure: 'permanent',
      sqlState: '23514',
      constraint: 'client_probe_status_shape',
      table: 'client_probe',
    });
    expect(failure.cause).toBeUndefined();
    expect(inspect(failure, { depth: 10 })).not.toMatch(
      /drizzle-rejected@example\.com|drizzle-rollback|UPDATE uts\.client_probe/
    );
    const observer = await db.connect('uts_app_b');
    expect(
      (await observer.query('SELECT id FROM uts.client_probe WHERE id = $1', [id])).rows
    ).toEqual([]);
  });

  it('releases the transaction after a real competing lock times out', async () => {
    const holder = await db.connect('uts_app_b');
    const id = 'oauth/drizzle-lock';
    await holder.query(
      `INSERT INTO uts.client_probe (id, primary_email) VALUES ($1, 'holder@example.com')`,
      [id]
    );
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM uts.client_probe WHERE id = $1 FOR UPDATE', [id]);
    try {
      await run('uts_app_a', async store => {
        const update = sql`UPDATE uts.client_probe SET updated_at = now() WHERE id = ${id}`;
        const failure = await failureOf(() => store.transaction(tx => tx.execute(update)));
        expect(failure).toMatchObject({ failure: 'retryable', sqlState: '55P03' });
        await holder.query('ROLLBACK');
        expect((await store.transaction(tx => tx.execute(update))).rowCount).toBe(1);
      });
    } finally {
      await holder.query('ROLLBACK');
    }
  });

  it('does not enter the transaction body if the backend is lost before BEGIN', async () => {
    const owner = await db.connectAsOwner();
    await run('uts_app_a', async store => {
      const { rows } = await store.drizzle(db => db.execute(sql`SELECT pg_backend_pid() AS pid`));
      const { pid } = z.object({ pid: z.number() }).parse(rows[0]);
      const ended = await owner.query('SELECT pg_terminate_backend($1, 2000) AS ended', [pid]);
      expect(ended.rows).toEqual([{ ended: true }]);
      const failure = await failureOf(() =>
        store.transaction(async () => {
          throw new Error('transaction body ran after losing its backend');
        })
      );
      expect(failure.failure).toBe('retryable');
      expect(failure.cause).toBeUndefined();
    });
  });

  it('decodes domain arrays, enum arrays, bytea and 64-bit values without losing data', async () => {
    const owner = await db.connectAsOwner();
    const accountId = await insertAccount(owner);
    const sessionId = await insertBrowserSession(owner, accountId);
    await insertGatePass(owner, accountId, 'pat_create');
    await owner.query(
      `INSERT INTO uts.authorization_codes
         (code_hash, client_id, client_kind, account_id, browser_session_id, redirect_uri, resources,
          scopes, code_challenge, dpop_jkt, auth_time, amr, expires_at)
       VALUES ($1, 'kilo-cli', 'first_party', $2, $3, 'http://127.0.0.1:4100/callback',
               '{gateway,kilo-chat}', '{gateway:models.read}',
               'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', $4, now(), '{oauth,passkey}',
               now() + interval '60 seconds')`,
      [randomHash(), accountId, sessionId, randomHash()]
    );
    const event = auditEvent();
    await owner.query(
      `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
       VALUES ($1, $2, $3, $4)`,
      [event.id, event.type, accountId, event]
    );
    await owner.query(`UPDATE uts.accounts SET event_version = 9007199254740993 WHERE id = $1`, [
      accountId,
    ]);

    await run('uts_app_a', async store => {
      const [account] = await store.rows(
        {
          text: 'SELECT id, status, event_version FROM uts.accounts WHERE id = $1',
          values: [accountId],
        },
        ProbeRowSchema
      );
      expect(account).toEqual({
        id: accountId,
        status: 'active',
        event_version: 9007199254740993n,
      });
      const [audit] = await store.rows(
        { text: 'SELECT * FROM uts.audit_events WHERE account_id = $1', values: [accountId] },
        AuditEventRowSchema
      );
      expect(typeof audit.txid).toBe('bigint');
      expect(audit.shard).toBe(Number(audit.id % 8n));
      expect(audit.event).toEqual(event);

      const typedAccount = await store.drizzle(db =>
        db
          .select({ version: accounts.eventVersion })
          .from(accounts)
          .where(eq(accounts.id, accountId))
      );
      expect(typedAccount).toEqual([{ version: '9007199254740993' }]);
      const typedCode = await store.drizzle(db =>
        db
          .select({
            resources: authorizationCodes.resources,
            scopes: authorizationCodes.scopes,
            amr: authorizationCodes.amr,
            hash: authorizationCodes.codeHash,
          })
          .from(authorizationCodes)
          .where(eq(authorizationCodes.accountId, accountId))
      );
      expect(typedCode).toEqual([
        {
          resources: ['gateway', 'kilo-chat'],
          scopes: ['gateway:models.read'],
          amr: ['oauth', 'passkey'],
          hash: expect.any(Uint8Array),
        },
      ]);
      expect(typedCode[0].hash).toHaveLength(32);
      await expect(
        store.drizzle(db =>
          db
            .select({ amr: browserSessions.amr })
            .from(browserSessions)
            .where(eq(browserSessions.id, sessionId))
        )
      ).resolves.toEqual([{ amr: ['oauth'] }]);
      await expect(
        store.drizzle(db =>
          db
            .select({ satisfiedBy: gatePasses.satisfiedBy })
            .from(gatePasses)
            .where(eq(gatePasses.accountId, accountId))
        )
      ).resolves.toEqual([{ satisfiedBy: ['recent_sign_in'] }]);
      await expect(store.drizzle(db => db.$count(auditRelayWatermarks))).resolves.toBe(8);
      const typedAudit = await store.drizzle(db =>
        db
          .select({ id: auditEvents.id, xid: auditEvents.txid })
          .from(auditEvents)
          .where(eq(auditEvents.accountId, accountId))
      );
      expect(typedAudit).toEqual([{ id: audit.id.toString(), xid: audit.txid.toString() }]);
      const rawAudit = await store.drizzle(db =>
        db.execute(sql`SELECT id, txid FROM uts.audit_events WHERE account_id = ${accountId}`)
      );
      expect(rawAudit.rows).toEqual([{ id: audit.id.toString(), txid: audit.txid.toString() }]);
    });
  });
});

describe('PAT and bot key lookups', () => {
  it('find active credentials and skip revoked, expired, blocked or cut-off ones', async () => {
    // PATs and bot keys in chosen states (revoked, expired, flagged days ago) need direct inserts,
    // which only the owner may make.
    const fixtures = await db.connectAsOwner();
    const accountId = await insertAccount(fixtures);
    const blockedAccountId = await insertAccount(fixtures);
    await fixtures.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [blockedAccountId]
    );
    const gateway = { audience: KILO_GATEWAY_AUDIENCE, scope: KILO_GATEWAY_INFERENCE_SCOPE };
    const insertPat = async (
      status: 'active' | 'revoked',
      holder = accountId,
      createdDaysAgo = 0,
      target: { audience: string; scope: string } = gateway
    ) => {
      const tokenHash = randomHash();
      await fixtures.query(
        `INSERT INTO uts.personal_access_tokens
           (account_id, name, token_hash, last_four, audience, scope, gate_pass_id, created_at,
            expires_at, status, revoked_at, revoke_reason)
         VALUES ($1, 'ci', $2, 'abcd', $6, $7, $3,
                 now() - make_interval(days => $5),
                 now() - make_interval(days => $5) + interval '90 days',
                 $4::uts.credential_status, CASE WHEN $4::uts.credential_status = 'revoked' THEN now() END,
                 CASE WHEN $4::uts.credential_status = 'revoked' THEN 'user_revoke'::uts.revoke_reason END)`,
        [
          holder,
          tokenHash,
          await insertGatePass(fixtures, holder, 'pat_create'),
          status,
          createdDaysAgo,
          target.audience,
          target.scope,
        ]
      );
      return tokenHash;
    };
    const insertBotKey = async (status: string, flaggedDaysAgo: number | null, kept: boolean) => {
      const tokenHash = randomHash();
      await fixtures.query(
        `INSERT INTO uts.org_bot_keys
           (org_id, created_by, name, token_hash, last_four, audience, scope, gate_pass_id,
            created_at, expires_at, status, flagged_at, kept_by, kept_at)
         VALUES (gen_random_uuid(), $1::text, 'bot', $2, 'wxyz', 'gateway', 'gateway:models.read', $3,
                 now() - interval '20 days', now() + interval '60 days', $4::uts.bot_key_status,
                 now() - make_interval(days => $5), CASE WHEN $6 THEN $1::text END, CASE WHEN $6 THEN now() END)`,
        [
          accountId,
          tokenHash,
          await insertGatePass(fixtures, accountId, 'bot_key_create'),
          status,
          flaggedDaysAgo,
          kept,
        ]
      );
      return tokenHash;
    };

    const activePat = await insertPat('active');
    const revokedPat = await insertPat('revoked');
    const expiredPat = await insertPat('active', accountId, 91);
    const blockedPat = await insertPat('active', blockedAccountId);
    const otherAudience = await insertPat('active', accountId, 0, {
      audience: KILO_API_AUDIENCE,
      scope: KILO_API_PROFILE_READ_SCOPE,
    });
    const otherScope = await insertPat('active', accountId, 0, {
      ...gateway,
      scope: 'kilo-gateway:benchmark-catalog.read',
    });
    const misses = [
      { kind: 'unknown', hash: randomHash(), ms: [] as number[] },
      { kind: 'revoked', hash: revokedPat, ms: [] as number[] },
      { kind: 'expired', hash: expiredPat, ms: [] as number[] },
      { kind: 'blocked', hash: blockedPat, ms: [] as number[] },
      { kind: 'other-audience', hash: otherAudience, ms: [] as number[] },
      { kind: 'other-scope', hash: otherScope, ms: [] as number[] },
    ];
    const activeBot = await insertBotKey('active', null, false);
    const recentlyFlagged = await insertBotKey('flagged', 2, false);
    const cutOff = await insertBotKey('flagged', 8, false);
    const kept = await insertBotKey('kept', 8, true);

    await run('uts_pat_a', async store => {
      expect(await lookupPat(store, activePat)).toMatchObject({
        account_id: accountId,
        ...gateway,
        org_id: null,
      });
      for (const miss of misses) {
        expect(await lookupPat(store, miss.hash, gateway), miss.kind).toBeNull();
      }
      expect(await lookupPat(store, otherAudience)).not.toBeNull();
      expect(await lookupPat(store, otherScope)).not.toBeNull();

      expect(await lookupBotKey(store, activeBot)).toMatchObject({ status: 'active' });
      const flagged = await lookupBotKey(store, recentlyFlagged);
      expect(flagged?.status).toBe('flagged');
      expect(flagged?.valid_until.getTime()).toBeLessThan(Date.now() + 6 * 86_400_000);
      expect(await lookupBotKey(store, cutOff)).toBeNull();
      expect(await lookupBotKey(store, kept)).toMatchObject({ status: 'kept' });
    });

    const pending: Promise<unknown>[] = [];
    const find = async (hash: Uint8Array) => {
      const request = new Request(`https://uts.example.test${UTS_PAT_LOOKUP_PATH}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
        body: JSON.stringify({ hash: hexOfHash(hash) }),
      });
      const response = await handlePatLookup(request, {
        environment: 'production',
        callers: async () => ({ status: 'verified', workload: 'ai-gateway' }),
        lookup: (key, target) =>
          lookupPatHash(
            key,
            identityStorePatLookup(
              db.url('uts_pat_a'),
              { waitUntil: p => pending.push(p) },
              target
            ),
            3
          ),
      });
      return { status: response.status, body: await response.text() };
    };
    try {
      const active = await find(activePat);
      expect(active.status).toBe(200);
      expect(JSON.parse(active.body)).toMatchObject({
        status: 'found',
        record: { subject: accountId, ...gateway },
      });
      for (let sample = 0; sample < 9; sample += 1) {
        for (const miss of misses) {
          const start = performance.now();
          const response = await find(miss.hash);
          miss.ms.push(performance.now() - start);
          expect(response, miss.kind).toEqual({ status: 200, body: '{"status":"not_found"}' });
        }
      }
      console.info(
        'PAT HTTP miss median ms (9 samples):',
        Object.fromEntries(
          misses.map(({ kind, ms }) => [kind, ms.sort((a, b) => a - b)[4].toFixed(2)])
        )
      );
    } finally {
      await Promise.all(pending);
    }
  });

  it('refuse a credential that expires during a transaction that began before', async () => {
    const fixtures = await db.connectAsOwner();
    const accountId = await insertAccount(fixtures);
    const patHash = randomHash();
    await fixtures.query(
      `INSERT INTO uts.personal_access_tokens
         (account_id, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at)
       VALUES ($1, 'ci', $2, 'abcd', 'gateway', 'gateway:models.read', $3,
               now() + interval '2 seconds')`,
      [accountId, patHash, await insertGatePass(fixtures, accountId, 'pat_create')]
    );
    const botHash = randomHash();
    // Flagged so that its 168-hour cutoff falls 2 seconds from now.
    await fixtures.query(
      `INSERT INTO uts.org_bot_keys
         (org_id, created_by, name, token_hash, last_four, audience, scope, gate_pass_id,
          created_at, expires_at, status, flagged_at)
       VALUES (gen_random_uuid(), $1, 'bot', $2, 'wxyz', 'gateway', 'gateway:models.read', $3,
               now() - interval '10 days', now() + interval '60 days', 'flagged',
               now() - interval '168 hours' + interval '2 seconds')`,
      [accountId, botHash, await insertGatePass(fixtures, accountId, 'bot_key_create')]
    );

    const pat = await db.connect('uts_pat_a');
    const found = async () => [
      (await pat.query('SELECT 1 FROM uts.lookup_pat_v2($1)', [patHash])).rowCount,
      (await pat.query('SELECT 1 FROM uts.lookup_bot_key($1)', [botHash])).rowCount,
    ];
    await pat.query('BEGIN');
    try {
      expect(await found()).toEqual([1, 1]);
      // Expiry is compared with the server's clock, so the wait is real time.
      await sleep(2_500);
      expect(await found()).toEqual([0, 0]);
    } finally {
      await pat.query('ROLLBACK');
    }
  });

  it('rejects a hash that is not 32 bytes before querying', async () => {
    await expect(
      run('uts_pat_a', store => lookupPat(store, randomHash().subarray(0, 31)))
    ).rejects.toThrow(z.ZodError);
  });
});
