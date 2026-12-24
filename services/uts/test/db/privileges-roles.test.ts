import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { LOGIN_ROLES } from './connection';
import {
  RELAY_READ,
  insertAccount,
  insertAudit,
  insertGatePass,
  randomHash,
  sqlStateOf,
} from './harness';
import { INSUFFICIENT_PRIVILEGE, db, usePrivilegesDatabase } from './privileges-helpers';

usePrivilegesDatabase();

describe('role attributes', () => {
  it('give no role superuser, role creation, database creation, replication or RLS bypass', async () => {
    const admin = await db.connect();
    const roles = await admin.query<{ rolname: string; rolcanlogin: boolean; elevated: boolean }>(
      `SELECT rolname, rolcanlogin,
              rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls AS elevated
       FROM pg_roles WHERE rolname LIKE 'uts\\_%' AND rolname <> 'uts_admin'
       ORDER BY rolname`
    );
    expect(roles.rows).toEqual(
      [
        ...['uts_app', 'uts_kid_revoker', 'uts_owner', 'uts_pat', 'uts_reader'].map(rolname => ({
          rolname,
          rolcanlogin: false,
          elevated: false,
        })),
        ...LOGIN_ROLES.map(rolname => ({ rolname, rolcanlogin: true, elevated: false })),
      ].sort((a, b) => a.rolname.localeCompare(b.rolname))
    );
  });

  it.each(LOGIN_ROLES)('set a 10-second idle-in-transaction limit for %s', async login => {
    const client = await db.connect(login);
    const result = await client.query<{ idle_in_transaction_session_timeout: string }>(
      'SHOW idle_in_transaction_session_timeout'
    );
    expect(result.rows[0].idle_in_transaction_session_timeout).toBe('10s');
  });

  it.each(LOGIN_ROLES)('set a 5-second statement limit for %s', async login => {
    const client = await db.connect(login);
    const result = await client.query<{ statement_timeout: string }>('SHOW statement_timeout');
    expect(result.rows[0].statement_timeout).toBe('5s');
  });

  it.each(LOGIN_ROLES)('set a 10-second transaction limit for %s', async login => {
    const client = await db.connect(login);
    const result = await client.query<{ transaction_timeout: string }>('SHOW transaction_timeout');
    expect(result.rows[0].transaction_timeout).toBe('10s');
  });

  it('end a UTS session that lifted its own limits once its transaction passes the limit', async () => {
    const stuck = await db.connect('uts_app_b');
    const { promise: terminated, resolve } = Promise.withResolvers<unknown>();
    stuck.on('error', resolve);
    await stuck.query(
      `SET statement_timeout = 0; SET idle_in_transaction_session_timeout = 0;
       SET transaction_timeout = 0`
    );
    await stuck.query('BEGIN');
    const row = await insertAudit(stuck);
    const pid = await stuck.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');

    const relay = await db.connect('uts_app_a');
    const snapshot = await relay.query<{ xmin: bigint }>(
      'SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xmin'
    );
    expect(snapshot.rows[0].xmin).toBeLessThanOrEqual(row.txid);
    // The app role's entry point keeps its fixed 30-second limit, so this young session stays.
    expect((await relay.query('SELECT * FROM uts.end_long_transactions()')).rows).toEqual([]);

    // Every other UTS session ends its transaction within 10 seconds, so a limit just above that
    // can end only a session that lifted its own limits. The limit is measured on the server's
    // clock, so the wait is real time.
    await sleep(11_500);
    const owner = await db.connectAsOwner();
    const ended = await owner.query<{ pid: number; login: string }>(
      `SELECT pid, login FROM uts.end_long_transactions_after(interval '11 seconds')`
    );
    expect(ended.rows).toEqual([{ pid: pid.rows[0].pid, login: 'uts_app_b' }]);
    const error = await terminated;
    expect(error instanceof pg.DatabaseError ? error.code : undefined).toBe('57P01');

    // Other test databases share xmin; this transaction must stop holding it back regardless.
    await vi.waitFor(
      async () => {
        const { rows } = await relay.query<{ status: string }>(
          'SELECT pg_xact_status($1::xid8) AS status',
          [row.txid.toString()]
        );
        expect(rows).toEqual([{ status: 'aborted' }]);
      },
      { timeout: 5_000, interval: 100 }
    );
    // The rolled-back row never reaches the relay.
    const read = await relay.query<{ id: bigint }>(RELAY_READ, [row.shard, 500]);
    expect(read.rows.map(item => item.id)).not.toContain(row.id);
  }, 25_000);

  it.each(['uts_import', 'uts_kid_revoker_a'] as const)(
    'end a long %s transaction',
    async login => {
      // These logins joined after 0000: the import login in 0032 and the operator pair in 0048.
      // Each is granted to `uts_owner` like the original six, so the bound must cover them too;
      // before 0059 a stuck transaction of theirs held the relay's horizon until it timed out.
      const stuck = await db.connect(login);
      const { promise: terminated, resolve } = Promise.withResolvers<unknown>();
      stuck.on('error', resolve);
      await stuck.query(
        `SET statement_timeout = 0; SET idle_in_transaction_session_timeout = 0;
         SET transaction_timeout = 0`
      );
      await stuck.query('BEGIN');
      await stuck.query('SELECT 1');
      const { rows } = await stuck.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const pid = rows[0]?.pid;
      // The limit is measured on the server's clock, so the wait is real time.
      await sleep(11_500);
      const owner = await db.connectAsOwner();
      const ended = await owner.query<{ pid: number; login: string }>(
        `SELECT pid, login FROM uts.end_long_transactions_after(interval '11 seconds')`
      );
      expect(ended.rows).toContainEqual({ pid, login });
      const error = await terminated;
      expect(error instanceof pg.DatabaseError ? error.code : undefined).toBe('57P01');
    },
    25_000
  );

  it.each(['uts_reader_a', 'uts_reader_b'] as const)(
    'start %s in read-only transactions',
    async login => {
      const client = await db.connect(login);
      const result = await client.query<{ default_transaction_read_only: string }>(
        'SHOW default_transaction_read_only'
      );
      expect(result.rows[0].default_transaction_read_only).toBe('on');
    }
  );
});

describe.each(['uts_pat_a', 'uts_pat_b'] as const)('PAT login %s', login => {
  it('finds an active PAT and an active bot key by hash', async () => {
    const owner = await db.connectAsOwner();
    const accountId = await insertAccount(owner);
    const patHash = randomHash();
    await owner.query(
      `INSERT INTO uts.personal_access_tokens
         (account_id, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at)
       VALUES ($1, 'ci', $2, 'abcd', 'gateway', 'gateway:models.read', $3, now() + interval '90 days')`,
      [accountId, patHash, await insertGatePass(owner, accountId, 'pat_create')]
    );
    const botHash = randomHash();
    await owner.query(
      `INSERT INTO uts.org_bot_keys
         (org_id, created_by, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at)
       VALUES (gen_random_uuid(), $1, 'bot', $2, 'wxyz', 'gateway', 'gateway:models.read', $3,
               now() + interval '90 days')`,
      [accountId, botHash, await insertGatePass(owner, accountId, 'bot_key_create')]
    );

    const pat = await db.connect(login);
    const patRows = await pat.query('SELECT account_id FROM uts.lookup_pat_v2($1)', [patHash]);
    expect(patRows.rows).toEqual([{ account_id: accountId }]);
    const botRows = await pat.query('SELECT audience FROM uts.lookup_bot_key($1)', [botHash]);
    expect(botRows.rows).toEqual([{ audience: 'gateway' }]);
  });

  it.each([
    'uts.refresh_grants',
    'uts.browser_sessions',
    'uts.device_sessions',
    'uts.personal_access_tokens',
    'uts.org_bot_keys',
    'uts.authorization_codes',
    'uts.accounts',
    'uts.audit_events',
    'uts_read.accounts',
  ])('cannot read %s', async table => {
    const pat = await db.connect(login);
    expect(await sqlStateOf(() => pat.query(`SELECT * FROM ${table}`))).toBe(
      INSUFFICIENT_PRIVILEGE
    );
  });

  it.each([
    ['revoke a PAT', `UPDATE uts.personal_access_tokens SET status = 'revoked'`],
    ['run partition maintenance', 'SELECT * FROM uts.maintain_audit_partitions()'],
    ['create a table', 'CREATE TABLE uts.intruder (id int)'],
    ['create a table in the public schema', 'CREATE TABLE public.intruder (id int)'],
    ['check an audit event', `SELECT uts.is_audit_event('{}')`],
  ])('cannot %s', async (_name, statement) => {
    const pat = await db.connect(login);
    expect(await sqlStateOf(() => pat.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
  });
});

describe('reader views', () => {
  it('expose no hash, DPoP key, public key or client address', async () => {
    const admin = await db.connect();
    const result = await admin.query<{ column: string }>(
      `SELECT table_name || '.' || column_name AS column FROM information_schema.columns
       WHERE table_schema = 'uts_read'
         AND (column_name LIKE '%hash%' OR column_name IN ('dpop_jkt', 'public_key', 'credential_id',
              'client_ip', 'last_used_ip', 'provider_subject', 'document'))`
    );
    expect(result.rows).toEqual([]);
  });
});

describe('schemas', () => {
  it('grant USAGE only to the group roles that need it, and nothing to PUBLIC', async () => {
    const admin = await db.connect();
    const result = await admin.query<{ schema: string; grantee: string; privilege: string }>(
      `SELECT nspname::text AS schema, coalesce(grantee.rolname::text, 'PUBLIC') AS grantee,
              acl.privilege_type AS privilege
       FROM pg_namespace
       CROSS JOIN LATERAL aclexplode(coalesce(nspacl, acldefault('n', nspowner))) AS acl
       LEFT JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
       WHERE nspname IN ('uts', 'uts_read', 'uts_migrations') AND acl.grantee <> nspowner
       ORDER BY 1, 2, 3`
    );
    expect(result.rows).toEqual([
      { schema: 'uts', grantee: 'uts_app', privilege: 'USAGE' },
      { schema: 'uts', grantee: 'uts_import', privilege: 'USAGE' },
      { schema: 'uts', grantee: 'uts_kid_revoker', privilege: 'USAGE' },
      { schema: 'uts', grantee: 'uts_pat', privilege: 'USAGE' },
      { schema: 'uts_read', grantee: 'uts_reader', privilege: 'USAGE' },
    ]);
  });
});
