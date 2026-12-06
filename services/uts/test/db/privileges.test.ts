import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LOGIN_ROLES } from './connection';
import {
  RELAY_READ,
  TestDatabase,
  insertAccount,
  insertAudit,
  insertGatePass,
  loginPassword,
  randomHash,
  sqlStateOf,
} from './harness';

const INSUFFICIENT_PRIVILEGE = '42501';

const SIGN_IN_RETENTION_TABLES = [
  'email_codes',
  'email_code_limits',
  'account_user_code_failures',
  'network_user_code_failures',
  'network_email_code_failures',
  'webauthn_challenges',
  'step_ups',
  'device_codes',
  'sign_in_pending_signups',
];

/** Tables with baseline app SELECT; narrower writes are listed separately. */
const APP_SELECT_TABLES = [
  'authorization_codes',
  'refresh_grants',
  'device_sessions',
  'third_party_grant_families',
  'third_party_refresh_tokens',
  'third_party_rotated_tokens',
  'revocations',
  'dpop_proofs',
  'personal_access_tokens',
  'org_bot_keys',
  'gate_passes',
  'passkey_credentials',
  'browser_sessions',
  'step_ups',
  'device_codes',
  'tickets',
  'webauthn_challenges',
  'workflow_grants',
  'session_ingest_runtime_parents',
  'work_sources',
  'sign_in_methods',
  'sign_in_pending_signups',
  'email_codes',
  'email_code_limits',
  'account_user_code_failures',
  'network_user_code_failures',
  'network_email_code_failures',
  'notice_attempts',
  'known_devices',
  'known_networks',
  'sign_ins',
  'third_party_clients',
  'third_party_consents',
  'notices',
  'accounts',
  'sso_connections',
  'sso_domains',
  'org_sso_policies',
  'org_memberships',
];

const CLIENT_METADATA_COLUMNS = [
  'client_name',
  'redirect_uris',
  'document',
  'etag',
  'fetched_at',
  'cache_expires_at',
];

const OAUTH_COLUMN_GRANTS: Record<string, { INSERT?: string[]; UPDATE?: string[] }> = {
  authorization_codes: {
    INSERT: [
      'code_hash',
      'client_id',
      'client_kind',
      'account_id',
      'browser_session_id',
      'redirect_uri',
      'resources',
      'scopes',
      'org_id',
      'code_challenge',
      'dpop_jkt',
      'auth_time',
      'amr',
      'expires_at',
      'consent_id',
      'selected_sso_connection',
      'selected_sso_organization',
      'selected_sso_activation',
    ],
    UPDATE: ['status', 'consumed_at', 'grant_id'],
  },
  device_sessions: {
    INSERT: [
      'account_id',
      'client_class',
      'device_label',
      'platform',
      'auth_time',
      'amr',
      'client_ip',
      'asn',
      'country',
      'city',
    ],
    UPDATE: ['last_seen_at'],
  },
  refresh_grants: {
    INSERT: [
      'id',
      'account_id',
      'device_session_id',
      'client_id',
      'client_class',
      'token_hash',
      'dpop_jkt',
      'allowed_scopes',
      'org_id',
      'idle_expires_at',
      'expires_at',
      'parent_grant_id',
      'audit_environment',
      'selected_sso_connection',
      'selected_sso_organization',
      'selected_sso_activation',
    ],
    UPDATE: [
      'last_used_at',
      'idle_expires_at',
      'status',
      'revoked_at',
      'revoke_reason',
      'denied_audited_at',
      'token_hash',
    ],
  },
  third_party_clients: {
    INSERT: ['client_id', ...CLIENT_METADATA_COLUMNS],
    UPDATE: CLIENT_METADATA_COLUMNS,
  },
  third_party_consents: {
    INSERT: [
      'id',
      'account_id',
      'client_id',
      'org_id',
      'scopes',
      'gate_pass_id',
      'selected_sso_activation',
    ],
    UPDATE: ['status', 'revoked_at'],
  },
  third_party_grant_families: {
    INSERT: [
      'id',
      'account_id',
      'client_id',
      'consent_id',
      'scopes',
      'org_id',
      'auth_time',
      'amr',
      'expires_at',
      'selected_sso_browser_session_id',
      'selected_sso_connection',
      'selected_sso_organization',
    ],
    UPDATE: ['status', 'revoked_at', 'revoke_reason', 'denied_audited_at'],
  },
  third_party_refresh_tokens: {
    INSERT: ['family_id', 'token_hash', 'idle_expires_at'],
    UPDATE: ['token_hash', 'issued_at', 'idle_expires_at'],
  },
  third_party_rotated_tokens: { INSERT: ['token_key', 'family_id', 'family_expires_at'] },
};

const OAUTH_GUARDED_DELETES = [
  'authorization_codes',
  'third_party_clients',
  'third_party_refresh_tokens',
  'third_party_rotated_tokens',
  'dpop_proofs',
];

const READER_VIEWS = [
  'accounts',
  'browser_sessions',
  'ci_trust_policies',
  'device_sessions',
  'notice_attempts',
  'notices',
  'org_bot_keys',
  'org_memberships',
  'org_sso_policies',
  'passkeys',
  'personal_access_tokens',
  'refresh_grants',
  'sign_in_methods',
  'sign_ins',
  'sso_connections',
  'sso_domains',
  'third_party_consents',
  'third_party_grants',
];

/** A column each table has, for the refused UPDATE; `status` unless named here. */
const UPDATE_COLUMN: Partial<Record<string, string>> = {
  third_party_refresh_tokens: 'token_hash',
  third_party_rotated_tokens: 'family_id',
  revocations: 'kind',
  dpop_proofs: 'jti',
  gate_passes: 'account_id',
  personal_access_tokens: 'account_id',
  device_codes: 'device_code_hash',
  refresh_grants: 'id',
  device_sessions: 'platform',
  browser_sessions: 'expires_at',
  tickets: 'expires_at',
  authorization_codes: 'account_id',
  third_party_grant_families: 'account_id',
  webauthn_challenges: 'challenge_hash',
  passkey_credentials: 'name',
  guided_provider_attempts: 'expires_at',
  guided_signin_continuations: 'expires_at',
  guided_resume_grants: 'resume_hash',
  step_ups: 'purpose',
  sign_in_methods: 'provider',
  sign_in_pending_signups: 'email',
  email_codes: 'email_hash',
  email_code_limits: 'email_hash',
  account_user_code_failures: 'account_id',
  network_user_code_failures: 'client_network',
  network_email_code_failures: 'client_network',
  notice_attempts: 'outcome',
  known_devices: 'device_key',
  known_networks: 'network_key',
  sign_ins: 'new_device',
  notices: 'created_at',
  org_sso_policies: 'enforcement',
  web_authority_readiness: 'fresh_until',
  session_ingest_runtime_parents: 'expires_at',
  retired_sandbox_sessions: 'retired_at',
  work_sources: 'target',
  workflow_grants: 'purpose',
};

const RETENTION_TABLES = ['known_devices', 'known_networks', 'notices', 'revocations', 'sign_ins'];
const AUTHORITY_CREDENTIAL_DELETES = ['sign_in_methods', 'passkey_credentials'];

const AUTHORITY_COLUMN_GRANTS = {
  accounts: {
    SELECT: ['credential_import_version', 'credential_recovery_required', 'imported_at'],
    INSERT: [
      'id',
      'primary_email',
      'status',
      'blocked_at',
      'status_version',
      'email_version',
      'imported_at',
      'revoked_before',
      'credential_import_version',
    ],
    UPDATE: [
      'id',
      'status',
      'blocked_at',
      'status_version',
      'updated_at',
      'revoked_before',
      'primary_email',
      'email_version',
      'credential_recovery_required',
    ],
  },
  sso_connections: {
    INSERT: ['org_id', 'workos_connection_id', 'workos_organization_id'],
    UPDATE: ['org_id', 'workos_organization_id', 'status', 'updated_at'],
  },
  sso_domains: { INSERT: ['org_id', 'domain', 'status', 'verified_at'] },
  org_sso_policies: {
    INSERT: ['org_id', 'enforcement', 'event_version', 'updated_at'],
    UPDATE: ['enforcement', 'event_version', 'updated_at'],
  },
  org_memberships: {
    INSERT: ['org_id', 'account_id', 'role', 'status', 'removed_at', 'event_version'],
    UPDATE: ['account_id', 'role', 'status', 'removed_at', 'event_version', 'updated_at'],
  },
  org_bot_keys: { UPDATE: ['flagged_at'] },
  subject_tombstones: {
    SELECT: ['id', 'subject', 'operation', 'reason', 'source_version', 'created_at'],
    INSERT: ['subject', 'operation', 'reason', 'source_version', 'operation_id'],
  },
  absent_membership_receipts: {
    SELECT: ['operation_id', 'subject', 'effect_digest'],
    INSERT: ['operation_id', 'subject', 'effect_digest'],
  },
  authority_holds: {
    SELECT: ['predecessor_version', 'last_version', 'saved_status', 'saved_blocked_at'],
    INSERT: [
      'intent_id',
      'subject',
      'predecessor_version',
      'last_version',
      'batch_digest',
      'state',
    ],
    UPDATE: ['state', 'resolved_at', 'applied_count', 'saved_status', 'saved_blocked_at'],
  },
  authority_hold_effects: {
    SELECT: [
      'operation_id',
      'intent_id',
      'position',
      'effect_kind',
      'effect_digest',
      'settled_result',
    ],
    INSERT: ['operation_id', 'intent_id', 'position', 'effect_kind', 'effect_digest'],
    UPDATE: ['settled_result'],
  },
  credential_removal_fences: {
    SELECT: ['subject', 'target_ref', 'effective_ref', 'source_version', 'legacy_class'],
    INSERT: ['subject', 'target_ref', 'effective_ref', 'source_version', 'legacy_class'],
    UPDATE: ['effective_ref', 'source_version', 'legacy_class'],
  },
  pending_mailbox_moves: {
    SELECT: ['subject', 'primary_email', 'source_version'],
    INSERT: ['subject', 'primary_email', 'source_version'],
    UPDATE: ['primary_email', 'source_version'],
  },
  guided_mailbox_import_proofs: {
    SELECT: ['account_id', 'mailbox_fingerprint', 'email_version'],
    INSERT: ['account_id', 'mailbox_fingerprint', 'email_version'],
  },
  unconfirmed_mailbox_receipts: {
    SELECT: ['operation_id', 'subject', 'effect_digest', 'outcome', 'mailbox_action', 'expires_at'],
    INSERT: ['operation_id', 'subject', 'effect_digest', 'outcome', 'mailbox_action', 'expires_at'],
  },
  web_organization_authority_holds: { UPDATE: ['state', 'effect'] },
};

let db: TestDatabase;
let todayPartition: string;

beforeAll(async () => {
  db = await TestDatabase.create();
  todayPartition = `audit_events_${new Date().toISOString().slice(0, 10).replaceAll('-', '')}`;
});
afterEach(() => db.endConnections());
afterAll(() => db.drop());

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
        ...['uts_app', 'uts_owner', 'uts_pat', 'uts_reader'].map(rolname => ({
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

  it('cancel a statement that runs for 5 seconds', async () => {
    const client = await db.connect('uts_pat_a');
    const started = Date.now();
    expect(await sqlStateOf(() => client.query('SELECT pg_sleep(6)'))).toBe('57014');
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
    expect(Date.now() - started).toBeLessThan(6_000);
  }, 10_000);

  it('terminate a session whose transaction stays idle for 10 seconds', async () => {
    const client = await db.connect('uts_app_a');
    const { promise: terminated, resolve } = Promise.withResolvers<unknown>();
    // The server's error arrives first; the closed socket then reports a second one.
    client.on('error', resolve);
    // The transaction limit would end the session at the same time; this test shows the idle one.
    await client.query('SET transaction_timeout = 0');
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM uts.accounts LIMIT 1');
    const started = Date.now();
    const error = await terminated;
    expect(Date.now() - started).toBeGreaterThanOrEqual(9_500);
    expect(error).toBeInstanceOf(pg.DatabaseError);
    expect(error instanceof pg.DatabaseError ? error.code : undefined).toBe('25P03');
  }, 20_000);

  it('terminate a session whose transaction lasts 10 seconds, even when it is never idle long', async () => {
    const client = await db.connect('uts_app_a');
    const { promise: terminated, resolve } = Promise.withResolvers<unknown>();
    client.on('error', resolve);
    await client.query('BEGIN');
    const started = Date.now();
    let ended: unknown;
    void terminated.then(error => {
      ended = error;
    });
    // The server's own clock drives the transaction limit, so the pauses are real time. Short
    // statements with short pauses keep the statement and idle limits from firing.
    while (ended === undefined && Date.now() - started < 15_000) {
      await client.query('SELECT 1').catch((error: unknown) => {
        ended = error;
      });
      await sleep(1_000);
    }
    expect(Date.now() - started).toBeGreaterThanOrEqual(9_500);
    expect(Date.now() - started).toBeLessThan(13_000);
    const error = await terminated;
    expect(error instanceof pg.DatabaseError ? error.code : undefined).toBe('25P04');
  }, 20_000);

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

describe.each(['uts_app_a', 'uts_app_b'] as const)('app login %s', login => {
  it('can read a PAT, requires audit effects to revoke it, and cannot reopen it', async () => {
    const owner = await db.connectAsOwner();
    const accountId = await insertAccount(owner);
    const pat = await owner.query<{ id: string }>(
      `INSERT INTO uts.personal_access_tokens
         (account_id, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at)
       VALUES ($1, 'ci', $2, 'abcd', 'gateway', 'gateway:models.read', $3, now() + interval '90 days')
       RETURNING id`,
      [accountId, randomHash(), await insertGatePass(owner, accountId, 'pat_create')]
    );
    const app = await db.connect(login);
    const read = await app.query('SELECT id FROM uts.personal_access_tokens WHERE id = $1', [
      pat.rows[0].id,
    ]);
    expect(read.rowCount).toBe(1);
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.personal_access_tokens
           SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke'
           WHERE id = $1`,
          [pat.rows[0].id]
        )
      )
    ).toBe('23514');
    await owner.query(
      `UPDATE uts.personal_access_tokens
       SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke'
       WHERE id = $1`,
      [pat.rows[0].id]
    );
    expect(
      await sqlStateOf(() =>
        owner.query(
          `UPDATE uts.personal_access_tokens
           SET status = 'active', revoked_at = NULL, revoke_reason = NULL
           WHERE id = $1`,
          [pat.rows[0].id]
        )
      )
    ).toBe('23514');
  });

  it('inserts audit rows and runs partition maintenance', async () => {
    const app = await db.connect(login);
    await insertAudit(app);
    const maintenance = await app.query('SELECT * FROM uts.maintain_audit_partitions()');
    expect(maintenance.rows).toEqual([]);
  });

  it.each([
    ['create a role', 'CREATE ROLE uts_intruder'],
    [
      'change the other app login',
      `ALTER ROLE ${login === 'uts_app_a' ? 'uts_app_b' : 'uts_app_a'} PASSWORD 'other'`,
    ],
    ['change a PAT login', `ALTER ROLE uts_pat_a PASSWORD 'other'`],
    ['grant itself role creation', 'ALTER ROLE CURRENT_USER CREATEROLE'],
    ['grant itself the owner role', 'GRANT uts_owner TO CURRENT_USER'],
    ['grant itself the PAT role', 'GRANT uts_pat TO CURRENT_USER'],
    ['create a table', 'CREATE TABLE uts.intruder (id int)'],
    ['drop a table', 'DROP TABLE uts.accounts'],
    ['alter a table', 'ALTER TABLE uts.accounts ADD COLUMN note text'],
    ['truncate a table', 'TRUNCATE uts.revocations'],
    ['update an audit row', `UPDATE uts.audit_events SET event_type = 'ai.kilo.uts.changed'`],
    ['delete an audit row', 'DELETE FROM uts.audit_events'],
    [
      'set the transaction id of an audit row',
      `INSERT INTO uts.audit_events (txid, event_id, event_type, event)
       VALUES ('1', gen_random_uuid(), 'ai.kilo.uts.test', '{}')`,
    ],
    [
      'backdate an audit row',
      `INSERT INTO uts.audit_events (created_at, event_id, event_type, event)
       VALUES (now() - interval '8 days', gen_random_uuid(), 'ai.kilo.uts.test', '{}')`,
    ],
    ['insert a watermark row', 'INSERT INTO uts.audit_relay_watermarks (shard) VALUES (0)'],
    ['delete a watermark row', 'DELETE FROM uts.audit_relay_watermarks'],
    ['overwrite the watermark time', 'UPDATE uts.audit_relay_watermarks SET updated_at = now()'],
    [
      'call partition maintenance with a chosen time',
      `SELECT uts.audit_partition_maintenance_at(now() + interval '30 days', 7)`,
    ],
    [
      'end transactions with a chosen limit',
      `SELECT * FROM uts.end_long_transactions_after(interval '1 second')`,
    ],
    ['call the PAT lookup', `SELECT * FROM uts.lookup_pat('\\x00')`],
    ['read the migration record', 'SELECT * FROM uts_migrations.applied'],
    ['supply a gate pass creation time', 'INSERT INTO uts.gate_passes (passed_at) VALUES (now())'],
    ['delete a gate pass', 'DELETE FROM uts.gate_passes'],
    [
      'insert a PAT with a caller-chosen id',
      'INSERT INTO uts.personal_access_tokens (id) VALUES (gen_random_uuid())',
    ],
    [
      'insert a bot key with a caller-chosen id',
      'INSERT INTO uts.org_bot_keys (id) VALUES (gen_random_uuid())',
    ],
    ['delete a PAT', 'DELETE FROM uts.personal_access_tokens'],
    ['delete a bot key', 'DELETE FROM uts.org_bot_keys'],
    ['insert a CI trust policy', `INSERT INTO uts.ci_trust_policies (repository_id) VALUES (1)`],
    [
      'insert a pre-revoked third-party consent',
      "INSERT INTO uts.third_party_consents (status) VALUES ('revoked')",
    ],
    [
      'insert an approved device code',
      `INSERT INTO uts.device_codes (status, approved_at) VALUES ('approved', now())`,
    ],
    ['replace the user-code hash', 'UPDATE uts.device_codes SET user_code_hash = user_code_hash'],
    ['detach a bot key from its pass', 'UPDATE uts.org_bot_keys SET gate_pass_id = NULL'],
    ['give a PAT another hash', `UPDATE uts.personal_access_tokens SET token_hash = token_hash`],
    ['extend a PAT', `UPDATE uts.personal_access_tokens SET expires_at = expires_at`],
    ['widen a CI trust policy', `UPDATE uts.ci_trust_policies SET ref_pattern = NULL`],
    ['widen a consent', `UPDATE uts.third_party_consents SET scopes = scopes`],
  ])('cannot %s', async (_name, statement) => {
    const app = await db.connect(login);
    expect(await sqlStateOf(() => app.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('cannot reopen a consumed gate pass', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect(login);
    const account = await insertAccount(owner);
    const pass = await insertGatePass(owner, account, 'passkey_add');
    await owner.query(
      "UPDATE uts.gate_passes SET status = 'consumed', consumed_at = now() WHERE id = $1",
      [pass]
    );
    expect(
      await sqlStateOf(() =>
        app.query("UPDATE uts.gate_passes SET status = 'open', consumed_at = NULL WHERE id = $1", [
          pass,
        ])
      )
    ).toBe('23514');
  });

  it('cannot read an audit partition directly', async () => {
    const app = await db.connect(login);
    expect(await sqlStateOf(() => app.query(`SELECT * FROM uts.${todayPartition}`))).toBe(
      INSUFFICIENT_PRIVILEGE
    );
  });

  it.each(
    APP_SELECT_TABLES.filter(
      table =>
        !(table in OAUTH_COLUMN_GRANTS) &&
        !(table in AUTHORITY_COLUMN_GRANTS) &&
        !OAUTH_GUARDED_DELETES.includes(table)
    )
  )('cannot update the protected column or delete uts.%s directly', async table => {
    const app = await db.connect(login);
    // Closed here: this file opens a connection per test, and these cases alone are dozens.
    try {
      await app.query(`SELECT 1 FROM uts.${table} LIMIT 1`);
      const column = UPDATE_COLUMN[table] ?? 'status';
      const statements = [`UPDATE uts.${table} SET ${column} = ${column} WHERE false`];
      if (
        !SIGN_IN_RETENTION_TABLES.includes(table) &&
        !AUTHORITY_CREDENTIAL_DELETES.includes(table) &&
        !RETENTION_TABLES.includes(table) &&
        table !== 'tickets' &&
        table !== 'browser_sessions'
      ) {
        statements.push(`DELETE FROM uts.${table} WHERE false`);
      }
      for (const statement of statements) {
        expect(await sqlStateOf(() => app.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
      }
    } finally {
      await app.end();
    }
  });

  it('cannot create blocked clients, change status, or change a client identity directly', async () => {
    const app = await db.connect(login);
    for (const statement of [
      `INSERT INTO uts.third_party_clients (status) VALUES ('blocked')`,
      `UPDATE uts.third_party_clients SET status = 'active' WHERE false`,
      `UPDATE uts.third_party_clients SET client_id = client_id WHERE false`,
    ]) {
      expect(await sqlStateOf(() => app.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('erases only fences for the exact deleted subject', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect(login);
    const erased = await insertAccount(owner);
    const unrelated = await insertAccount(owner);
    const hash = randomHash();
    await owner.query(
      `INSERT INTO uts.credential_removal_fences (subject, target_ref, source_version)
       VALUES ($1, $3, 1), ($2, $3, 1)`,
      [erased, unrelated, hash]
    );
    await owner.query(
      `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
       VALUES ($1, 'revoke', 'account_deleted', 1, gen_random_uuid())`,
      [erased]
    );
    const removeFence = (subject: string) =>
      app.query('DELETE FROM uts.credential_removal_fences WHERE subject = $1', [subject]);
    expect(await sqlStateOf(() => removeFence(erased))).toBe('23514');
    await owner.query('DELETE FROM uts.accounts WHERE id = $1', [erased]);
    expect(await sqlStateOf(() => removeFence(unrelated))).toBe('23514');
    expect((await removeFence(erased)).rowCount).toBe(1);
    expect(
      (
        await owner.query(
          'SELECT subject FROM uts.credential_removal_fences WHERE target_ref = $1',
          [hash]
        )
      ).rows
    ).toEqual([{ subject: unrelated }]);
  });

  it.each([
    [
      'advance the runtime delegation pepper',
      `SELECT uts.advance_runtime_delegation_pepper('development', 1)`,
    ],
  ])('cannot %s', async (_name, statement) => {
    const app = await db.connect(login);
    expect(await sqlStateOf(() => app.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('changes its own password, which the rotation job needs', async () => {
    const app = await db.connect(login);
    await app.query(`ALTER ROLE CURRENT_USER PASSWORD ${pg.escapeLiteral(loginPassword())}`);
  });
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
    const patRows = await pat.query('SELECT account_id FROM uts.lookup_pat($1)', [patHash]);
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

describe.each(['uts_reader_a', 'uts_reader_b'] as const)('reader login %s', login => {
  it('reads the account views', async () => {
    const accountId = await insertAccount(await db.connectAsOwner());
    const reader = await db.connect(login);
    const result = await reader.query('SELECT id, status FROM uts_read.accounts WHERE id = $1', [
      accountId,
    ]);
    expect(result.rows).toEqual([{ id: accountId, status: 'active' }]);
  });

  it.each(['uts.accounts', 'uts.refresh_grants', 'uts.personal_access_tokens', 'uts.audit_events'])(
    'cannot read %s',
    async table => {
      const reader = await db.connect(login);
      expect(await sqlStateOf(() => reader.query(`SELECT * FROM ${table}`))).toBe(
        INSUFFICIENT_PRIVILEGE
      );
    }
  );

  it('cannot write through a view, even in a read-write transaction', async () => {
    const reader = await db.connect(login);
    await reader.query('BEGIN READ WRITE');
    try {
      expect(
        await sqlStateOf(() => reader.query(`UPDATE uts_read.accounts SET status = 'blocked'`))
      ).toBe(INSUFFICIENT_PRIVILEGE);
    } finally {
      await reader.query('ROLLBACK');
    }
  });

  it('cannot call the PAT lookup', async () => {
    const reader = await db.connect(login);
    expect(await sqlStateOf(() => reader.query(`SELECT * FROM uts.lookup_pat('\\x00')`))).toBe(
      INSUFFICIENT_PRIVILEGE
    );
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
      { schema: 'uts', grantee: 'uts_pat', privilege: 'USAGE' },
      { schema: 'uts_read', grantee: 'uts_reader', privilege: 'USAGE' },
    ]);
  });
});

describe('relation privileges', () => {
  it('matches the grants for the app, PAT lookup and replica roles', async () => {
    const admin = await db.connect();
    const result = await admin.query<{
      grantee: string;
      relation: string;
      privilege: string;
      grantable: boolean;
    }>(
      `SELECT grantee, relation, privilege, grantable FROM (
         SELECT coalesce(grantee.rolname::text, 'PUBLIC') AS grantee,
                namespace.nspname || '.' || class.relname AS relation,
                acl.privilege_type AS privilege, acl.is_grantable AS grantable
         FROM pg_class AS class
         JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
         CROSS JOIN LATERAL aclexplode(coalesce(class.relacl, acldefault(
           (CASE WHEN class.relkind = 'S' THEN 's' ELSE 'r' END)::"char", class.relowner
         ))) AS acl
         LEFT JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
         WHERE namespace.nspname IN ('uts', 'uts_read') AND class.relkind IN ('r', 'p', 'v', 'S')
           AND acl.grantee <> class.relowner
         UNION ALL
         SELECT coalesce(grantee.rolname::text, 'PUBLIC'),
                namespace.nspname || '.' || class.relname || '(' || attribute.attname || ')',
                acl.privilege_type, acl.is_grantable
         FROM pg_attribute AS attribute
         JOIN pg_class AS class ON class.oid = attribute.attrelid
         JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
         CROSS JOIN LATERAL aclexplode(attribute.attacl) AS acl
         LEFT JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
         WHERE namespace.nspname IN ('uts', 'uts_read') AND attribute.attacl IS NOT NULL
       ) AS grants`
    );

    // 0003_access.sql gives CI policy maintenance only the lifecycle columns.
    const ciPolicyUpdates = ['revoked_at', 'status', 'updated_at'];
    const app = (relation: string, privilege: string) => ({
      grantee: 'uts_app',
      relation,
      privilege,
    });
    const expected = [
      ...APP_SELECT_TABLES.map(table => app(`uts.${table}`, 'SELECT')),
      app('uts.refresh_grants_widget_revision_seq', 'USAGE'),
      app('uts.ci_trust_policies', 'DELETE'),
      app('uts.ci_trust_policies', 'SELECT'),
      ...ciPolicyUpdates.map(column => app(`uts.ci_trust_policies(${column})`, 'UPDATE')),
      ...Object.entries({
        personal_access_tokens: [
          'account_id',
          'name',
          'token_hash',
          'last_four',
          'audience',
          'scope',
          'org_id',
          'gate_pass_id',
          'expires_at',
        ],
        org_bot_keys: [
          'org_id',
          'created_by',
          'name',
          'token_hash',
          'last_four',
          'audience',
          'scope',
          'gate_pass_id',
          'expires_at',
        ],
      }).flatMap(([table, columns]) =>
        columns.map(column => app(`uts.${table}(${column})`, 'INSERT'))
      ),
      ...Object.entries({
        accounts: ['sign_in_denied_audited_at'],
        account_user_code_failures: ['failures', 'window_started_at'],
        network_user_code_failures: ['failures', 'window_started_at'],
        network_email_code_failures: ['failures', 'window_started_at'],
        email_code_limits: [
          'hour_started_at',
          'sent_in_hour',
          'links_in_hour',
          'day_started_at',
          'failures_in_day',
          'status',
          'stopped_until',
        ],
        email_codes: ['status', 'attempts', 'consumed_at'],
        sign_in_methods: ['last_used_at'],
        webauthn_challenges: ['status', 'consumed_at'],
        gate_passes: ['status', 'consumed_at'],
        passkey_credentials: [
          'sign_count',
          'backed_up',
          'last_challenge_hash',
          'denied_audited_at',
        ],
        app_attest_keys: ['sign_count', 'last_code_hash'],
        code_attestations: [
          'attestation_type',
          'key_id',
          'claim_id',
          'claimed_at',
          'state',
          'settled_at',
        ],
        sign_in_flows: ['status', 'consumed_at', 'method_proof_hash'],
        sign_in_pending_signups: ['consumed_at'],
        device_codes: [
          'status',
          'account_id',
          'gate_pass_id',
          'approved_at',
          'approval_source',
          'denied_at',
          'auth_time',
          'amr',
          'consumed_at',
          'grant_id',
          'dpop_jkt',
          'last_polled_at',
          'poll_interval_seconds',
        ],
      }).flatMap(([table, columns]) =>
        columns.map(column => app(`uts.${table}(${column})`, 'UPDATE'))
      ),
      ...Object.entries({
        account_user_code_failures: ['account_id', 'failures', 'window_started_at'],
        network_user_code_failures: ['client_network', 'failures', 'window_started_at'],
        network_email_code_failures: ['client_network', 'failures', 'window_started_at'],
        email_code_limits: ['purpose', 'email_hash', 'hour_started_at', 'day_started_at'],
        email_codes: [
          'purpose',
          'email_hash',
          'email',
          'link_hash',
          'code_hash',
          'binder_hash',
          'return_to',
          'expires_at',
        ],
        sign_in_methods: [
          'account_id',
          'provider',
          'provider_subject',
          'verified_email',
          'sso_connection_id',
          'gate_pass_id',
          'last_used_at',
          'added_at',
          'provider_flow_hash',
          'email_code_id',
        ],
        webauthn_challenges: [
          'challenge_hash',
          'ceremony',
          'rp_id',
          'account_id',
          'browser_session_id',
          'user_handle',
          'expires_at',
        ],
        gate_passes: [
          'account_id',
          'browser_session_id',
          'device_session_id',
          'tier',
          'action',
          'satisfied_by',
          'expires_at',
          'status',
          'email_proof_id',
          'consumed_at',
        ],
        step_ups: [
          'account_id',
          'browser_session_id',
          'purpose',
          'passkey_credential_id',
          'challenge_hash',
          'expires_at',
        ],
        passkey_credentials: [
          'account_id',
          'credential_id',
          'public_key',
          'sign_count',
          'aaguid',
          'transports',
          'backup_eligible',
          'backed_up',
          'rp_id',
          'name',
          'user_handle',
          'gate_pass_id',
          'registration_challenge_hash',
          'added_at',
        ],
        app_attest_keys: ['key_id', 'public_key', 'sign_count', 'last_code_hash'],
        code_attestations: ['code_hash', 'attestation_type', 'key_id', 'claim_id'],
        sign_in_flows: [
          'state_hash',
          'provider',
          'binder_hash',
          'intent',
          'link_session_id',
          'gate_pass_id',
          'sso_connection_id',
          'return_to',
          'expires_at',
        ],
        sign_in_pending_signups: [
          'id',
          'admission_id',
          'provider',
          'subject',
          'email',
          'email_proven',
          'method',
          'turnstile_passed',
          'client_id',
          'hosted_domain',
          'name',
          'image_url',
          'return_to',
          'cookie_hash',
          'expires_at',
        ],
        device_codes: [
          'device_code_hash',
          'user_code_hash',
          'client_id',
          'scopes',
          'expires_at',
          'user_agent',
          'client_ip',
          'asn',
          'country',
          'city',
        ],
      }).flatMap(([table, columns]) =>
        columns.map(column => app(`uts.${table}(${column})`, 'INSERT'))
      ),
      ...['app_attest_keys', 'code_attestations', 'sign_in_flows'].flatMap(table => [
        app(`uts.${table}`, 'SELECT'),
        app(`uts.${table}`, 'DELETE'),
      ]),
      ...SIGN_IN_RETENTION_TABLES.map(table => app(`uts.${table}`, 'DELETE')),
      ...AUTHORITY_CREDENTIAL_DELETES.map(table => app(`uts.${table}`, 'DELETE')),
      app('uts.sign_in_methods(legacy_credential_ref)', 'SELECT'),
      app('uts.passkey_credentials(imported_at)', 'SELECT'),
      ...Object.entries({
        personal_access_tokens: ['last_used_at', 'status', 'revoked_at', 'revoke_reason'],
        org_bot_keys: ['last_used_at', 'status', 'revoked_at', 'revoked_by', 'kept_at', 'kept_by'],
      }).flatMap(([table, columns]) =>
        columns.map(column => app(`uts.${table}(${column})`, 'UPDATE'))
      ),
      ...Object.entries(OAUTH_COLUMN_GRANTS).flatMap(([table, grants]) =>
        Object.entries(grants).flatMap(([privilege, columns]) =>
          columns.map(column => app(`uts.${table}(${column})`, privilege))
        )
      ),
      ...OAUTH_GUARDED_DELETES.map(table => app(`uts.${table}`, 'DELETE')),
      ...['status', 'consumed_at', 'denied_audited_at'].map(column =>
        app(`uts.tickets(${column})`, 'UPDATE')
      ),
      ...[
        'ticket_hash',
        'purpose',
        'audience',
        'account_id',
        'resource',
        'expires_at',
        'client_id',
        'org_id',
        'web_session_id',
        'grant_id',
      ].map(column => app(`uts.tickets(${column})`, 'INSERT')),
      app('uts.tickets', 'DELETE'),
      app('uts.browser_sessions', 'DELETE'),
      ...[
        'last_seen_at',
        'idle_expires_at',
        'denied_audited_at',
        'handle_hash',
        'handle_issued_at',
        'handle_auth_time',
        'handle_amr',
        'status',
        'revoked_at',
        'revoke_reason',
        'sso_connection_id',
        'sso_organization_id',
        'selected_sso_activation',
        'cleanup_kept_at',
      ].map(column => app(`uts.browser_sessions(${column})`, 'UPDATE')),
      ...[
        'account_id',
        'token_hash',
        'auth_time',
        'amr',
        'idle_expires_at',
        'expires_at',
        'user_agent',
        'client_ip',
        'asn',
        'country',
        'city',
        'handle_hash',
        'handle_issued_at',
        'handle_auth_time',
        'handle_amr',
        'sso_connection_id',
        'sso_organization_id',
      ].map(column => app(`uts.browser_sessions(${column})`, 'INSERT')),
      ...['jkt', 'jti', 'expires_at'].map(column => app(`uts.dpop_proofs(${column})`, 'INSERT')),
      ...['status', 'revoked_at', 'revoke_reason'].map(column =>
        app(`uts.device_sessions(${column})`, 'UPDATE')
      ),
      ...['runtime_handles', 'preview_sessions'].flatMap(table =>
        ['SELECT', 'INSERT'].map(privilege => app(`uts.${table}`, privilege))
      ),
      ...['credential_hash', 'binding', 'expires_at'].map(column =>
        app(`uts.runtime_handles(${column})`, 'UPDATE')
      ),
      ...['SELECT', 'INSERT'].map(privilege => app('uts.discord_run_streams', privilege)),
      ...['SELECT', 'DELETE'].map(privilege => app('uts.discord_run_stream_tickets', privilege)),
      ...['ticket_hash', 'run_id', 'expires_at'].map(column =>
        app(`uts.discord_run_stream_tickets(${column})`, 'INSERT')
      ),
      ...['consumed_at', 'superseded_at'].map(column =>
        app(`uts.discord_run_stream_tickets(${column})`, 'UPDATE')
      ),
      app('uts.audit_events', 'SELECT'),
      ...['account_id', 'event', 'event_id', 'event_type'].map(column =>
        app(`uts.audit_events(${column})`, 'INSERT')
      ),
      app('uts.audit_relay_watermarks', 'SELECT'),
      ...['last_id', 'last_seq', 'last_txid'].map(column =>
        app(`uts.audit_relay_watermarks(${column})`, 'UPDATE')
      ),
      ...[
        'delivery',
        'claim_id',
        'claimed_at',
        'rounds',
        'delivered_at',
        'failed_at',
        'recipient_email',
        'old_email',
        'next_attempt_at',
      ].map(column => app(`uts.notices(${column})`, 'UPDATE')),
      ...['notice_id', 'round', 'position', 'channel', 'outcome', 'attempted_at'].map(column =>
        app(`uts.notice_attempts(${column})`, 'INSERT')
      ),
      ...['account_id', 'kind', 'details', 'audit_event_id'].map(column =>
        app(`uts.notices(${column})`, 'INSERT')
      ),
      ...['kind', 'subject_id', 'revoked_before', 'feed_expires_at'].map(column =>
        app(`uts.revocations(${column})`, 'INSERT')
      ),
      ...['revoked_before', 'feed_expires_at'].map(column =>
        app(`uts.revocations(${column})`, 'UPDATE')
      ),
      ...RETENTION_TABLES.map(table => app(`uts.${table}`, 'DELETE')),
      ...[
        ['known_devices', 'device_key'],
        ['known_networks', 'network_key'],
      ].flatMap(([table, keyColumn]) => [
        ...['account_id', keyColumn, 'first_seen_at', 'last_seen_at'].map(column =>
          app(`uts.${table}(${column})`, 'INSERT')
        ),
        ...['first_seen_at', 'last_seen_at'].map(column =>
          app(`uts.${table}(${column})`, 'UPDATE')
        ),
      ]),
      ...[
        'account_id',
        'session_kind',
        'browser_session_id',
        'device_session_id',
        'amr',
        'device_label',
        'platform',
        'client_ip',
        'asn',
        'country',
        'city',
        'new_device',
        'new_network',
        'notice_id',
      ].map(column => app(`uts.sign_ins(${column})`, 'INSERT')),
      ...[
        'id',
        'account_id',
        'purpose',
        'requesting_workload',
        'client_id',
        'allowed_scopes',
        'org_id',
        'source_bound',
      ].map(column => app(`uts.workflow_grants(${column})`, 'INSERT')),
      ...[
        'grant_id',
        'environment',
        'kind',
        'audience',
        'target',
        'principal',
        'sso_connection_id',
        'sso_organization_id',
        'parent_grant_id',
        'derivation_scope',
      ].map(column => app(`uts.work_sources(${column})`, 'INSERT')),
      ...Object.entries(AUTHORITY_COLUMN_GRANTS).flatMap(([table, grants]) =>
        Object.entries(grants).flatMap(([privilege, columns]) =>
          columns.map(column => app(`uts.${table}(${column})`, privilege))
        )
      ),
      app('uts.sso_domains', 'DELETE'),
      ...['SELECT', 'INSERT'].map(privilege =>
        app('uts.web_organization_authority_holds', privilege)
      ),
      ...['SELECT', 'INSERT', 'DELETE'].map(privilege =>
        app('uts.web_organization_authority_domains', privilege)
      ),
      ...[
        'environment',
        'intent_id',
        'provider',
        'registration',
        'launch_hash',
        'workos_connection_id',
        'workos_organization_id',
        'app_organization_id',
        'state_hash',
        'flow_id',
        'binder_hash',
        'expires_at',
        'callback_started_at',
        'settled_at',
        'completion_hash',
        'subject',
        'issuer',
        'verified_email',
        'sso_verified_domain',
        'claimed_at',
        'import_account_id',
        'import_web_flow_id',
        'import_legacy_provider_subject',
      ].map(column => app(`uts.guided_provider_attempts(${column})`, 'SELECT')),
      ...[
        'environment',
        'intent_id',
        'provider',
        'registration',
        'launch_hash',
        'expires_at',
        'app_organization_id',
        'workos_organization_id',
        'workos_connection_id',
        'flow_id',
        'import_account_id',
        'import_web_flow_id',
        'import_legacy_provider_subject',
      ].map(column => app(`uts.guided_provider_attempts(${column})`, 'INSERT')),
      ...[
        'state_hash',
        'binder_hash',
        'callback_started_at',
        'settled_at',
        'completion_hash',
        'subject',
        'issuer',
        'verified_email',
        'sso_verified_domain',
        'claimed_at',
      ].map(column => app(`uts.guided_provider_attempts(${column})`, 'UPDATE')),
      ...['environment', 'flow_id', 'binder_hash', 'expires_at', 'return_to'].map(column =>
        app(`uts.guided_signin_continuations(${column})`, 'SELECT')
      ),
      ...['environment', 'flow_id', 'binder_hash', 'expires_at', 'return_to'].map(column =>
        app(`uts.guided_signin_continuations(${column})`, 'INSERT')
      ),
      app('uts.guided_signin_continuations(expires_at)', 'UPDATE'),
      ...['environment', 'intent_id', 'flow_id', 'account_id', 'resume_hash'].flatMap(column => [
        app(`uts.guided_resume_grants(${column})`, 'SELECT'),
        app(`uts.guided_resume_grants(${column})`, 'INSERT'),
      ]),
      app('uts.guided_resume_grants(resume_hash)', 'UPDATE'),
      ...['guided_provider_attempts', 'guided_signin_continuations'].map(table =>
        app(`uts.${table}`, 'DELETE')
      ),
      app('uts.subject_operations', 'DELETE'),
      app('uts.web_invalidation_floors', 'SELECT'),
      app('uts.web_invalidation_floors', 'INSERT'),
      app('uts.web_invalidation_floors(source_version)', 'UPDATE'),
      app('uts.web_invalidation_floors(operation_id)', 'UPDATE'),
      app('uts.revocations(revoked_at)', 'UPDATE'),
      app('uts.unconfirmed_mailbox_receipts', 'DELETE'),
      app('uts.app_account_events', 'DELETE'),
      ...[
        'operation_id',
        'operation',
        'target',
        'feed_entries',
        'expires_at',
        'source_version',
        'credential_target_ref',
        'credential_recovery_required',
      ].map(column => app(`uts.subject_operations(${column})`, 'SELECT')),
      ...[
        'operation_id',
        'operation',
        'target',
        'source_version',
        'feed_entries',
        'expires_at',
        'credential_target_ref',
        'credential_recovery_required',
      ].map(column => app(`uts.subject_operations(${column})`, 'INSERT')),
      ...['intent_id', 'subject', 'state', 'batch_digest', 'applied_count'].map(column =>
        app(`uts.authority_holds(${column})`, 'SELECT')
      ),
      app('uts.subject_tombstones', 'DELETE'),
      app('uts.pending_mailbox_moves', 'DELETE'),
      app('uts.accounts', 'DELETE'),
      app('uts.credential_removal_fences', 'DELETE'),
      ...['environment', 'fresh_until', 'generation'].map(column =>
        app(`uts.web_authority_readiness(${column})`, 'SELECT')
      ),
      ...['environment', 'fresh_until'].map(column =>
        app(`uts.web_authority_readiness(${column})`, 'INSERT')
      ),
      ...['fresh_until', 'generation'].map(column =>
        app(`uts.web_authority_readiness(${column})`, 'UPDATE')
      ),
      ...['event_id', 'account_id', 'primary_email', 'occurred_at'].map(column =>
        app(`uts.app_account_events(${column})`, 'SELECT')
      ),
      app('uts.workflow_grants(status)', 'UPDATE'),
      app('uts.workflow_grants(revoked_at)', 'UPDATE'),
      app('uts.session_ingest_runtime_parents(id)', 'UPDATE'),
      app('uts.retired_sandbox_sessions', 'SELECT'),
      app('uts.sandbox_grants', 'SELECT'),
      app('uts.sandbox_grants', 'INSERT'),
      ...['status', 'ended_at'].map(col => app(`uts.sandbox_grants(${col})`, 'UPDATE')),
      ...['sandbox_session_id', 'authorization_id', 'allocation_id'].map(col =>
        app(`uts.retired_sandbox_sessions(${col})`, 'INSERT')
      ),
      ...['SELECT', 'INSERT', 'DELETE'].map(privilege => app('uts.runtime_delegations', privilege)),
      ...['SELECT', 'INSERT', 'DELETE'].map(privilege => app('uts.bot_runtime_stops', privilege)),
      ...[
        'id',
        'environment',
        'work_grant_id',
        'launch_scope',
        'launch_issued_at',
        'launch_kid',
        'deadline',
        'pepper_generation',
        'pepper_tag',
        'automation_source',
      ].map(col => app(`uts.bot_runtime_delegations(${col})`, 'INSERT')),
      app('uts.bot_runtime_delegations(pepper_tag)', 'SELECT'),
      app('uts.bot_runtime_delegations(revoked_at)', 'UPDATE'),
      app('uts.runtime_delegations(id)', 'UPDATE'),
      app('uts.bot_runtime_delegations', 'DELETE'),
      app('uts.bot_runtime_delegations(id)', 'UPDATE'),
      ...[
        'id',
        'environment',
        'work_grant_id',
        'launch_scope',
        'launch_issued_at',
        'launch_kid',
        'deadline',
        'pepper_generation',
        'revoked_at',
        'automation_source',
      ].map(col => app(`uts.bot_runtime_delegations(${col})`, 'SELECT')),
      app('uts.bot_runtime_stops(id)', 'UPDATE'),
      app('uts.runtime_delegation_pepper_generations(generation)', 'UPDATE'),
      ...['environment', 'generation'].map(col =>
        app(`uts.runtime_delegation_pepper_generations(${col})`, 'SELECT')
      ),
      app('uts.runtime_delegation_revoked_keys(kid)', 'SELECT'),
      app('uts.worktree_runtime_grants', 'SELECT'),
      app('uts.worktree_runtime_grants', 'INSERT'),
      app('uts.worktree_runtime_grants(id)', 'UPDATE'),
      app('uts.worktree_runtime_grant_revocations(id)', 'SELECT'),
      app('uts.worktree_runtime_grant_revocations', 'INSERT'),
      app('uts.workspace_sidebar_grants', 'SELECT'),
      app('uts.workspace_sidebar_grants', 'INSERT'),
      ...['browser_session_id', 'subject_issued_at', 'subject_kid', 'expires_at', 'ended_at'].map(
        col => app(`uts.workspace_sidebar_grants(${col})`, 'UPDATE')
      ),
      ...READER_VIEWS.map(view => ({
        grantee: 'uts_reader',
        relation: `uts_read.${view}`,
        privilege: 'SELECT',
      })),
    ];
    const key = (grant: {
      grantee: string;
      relation: string;
      privilege: string;
      grantable?: boolean;
    }) =>
      `${grant.grantee} ${grant.relation} ${grant.privilege}${grant.grantable ? ' WITH GRANT OPTION' : ''}`;
    expect(
      result.rows
        .filter(grant => grant.grantee !== 'uts_import')
        .map(key)
        .sort()
    ).toEqual(expected.map(key).sort());
  });
});

describe('functions', () => {
  it('grant EXECUTE to no role except the ones each migration names', async () => {
    const admin = await db.connect();
    const result = await admin.query<{ routine: string; grantee: string }>(
      `WITH routines AS (
         SELECT p.*, count(*) OVER (PARTITION BY p.proname) AS overloads
         FROM pg_proc p WHERE p.pronamespace = 'uts'::regnamespace
       )
       SELECT CASE WHEN p.overloads = 1 THEN p.proname::text
                   ELSE p.oid::regprocedure::text END AS routine,
              coalesce(grantee.rolname::text, 'PUBLIC') ||
                CASE WHEN acl.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END AS grantee
       FROM routines AS p
       CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) AS acl
       LEFT JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
       WHERE acl.privilege_type = 'EXECUTE' AND acl.grantee <> p.proowner
       ORDER BY 1, 2`
    );
    expect(result.rows).toEqual([
      { routine: 'anonymous_writer', grantee: 'uts_app' },
      { routine: 'apply_subject_operation', grantee: 'uts_app' },
      { routine: 'begin_bound_guided_provider_attempt', grantee: 'uts_app' },
      { routine: 'begin_guided_provider_attempt', grantee: 'uts_app' },
      { routine: 'bulk_import_ready', grantee: 'uts_app' },
      { routine: 'claim_guided_provider_attempt', grantee: 'uts_app' },
      { routine: 'end_long_transactions', grantee: 'uts_app' },
      { routine: 'exchange_ci_token', grantee: 'uts_app' },
      { routine: 'exempt_code_attestation', grantee: 'uts_app' },
      { routine: 'feed_entries_of_statement', grantee: 'uts_app' },
      { routine: 'is_audit_event', grantee: 'uts_app' },
      { routine: 'is_audit_event', grantee: 'uts_import' },
      { routine: 'is_current_web_invalidation_receipt', grantee: 'uts_app' },
      { routine: 'is_scope', grantee: 'uts_app' },
      { routine: 'is_scope_set', grantee: 'uts_app' },
      { routine: 'launch_guided_provider_attempt', grantee: 'uts_app' },
      { routine: 'lookup_bot_key', grantee: 'uts_pat' },
      { routine: 'lookup_pat', grantee: 'uts_pat' },
      { routine: 'maintain_audit_partitions', grantee: 'uts_app' },
      { routine: 'organization_authority_hold', grantee: 'uts_app' },
      { routine: 'prepare_authority_hold', grantee: 'uts_app' },
      { routine: 'prepare_fresh_authority_hold', grantee: 'uts_app' },
      { routine: 'prepare_guided_signin_resume', grantee: 'uts_app' },
      { routine: 'read_guided_signin_return', grantee: 'uts_app' },
      { routine: 'remove_org_member', grantee: 'uts_app' },
      { routine: 'renew_web_authority_readiness', grantee: 'uts_app' },
      { routine: 'resolve_authority_hold', grantee: 'uts_app' },
      { routine: 'save_guided_signin_continuation', grantee: 'uts_app' },
      { routine: 'settle_guided_provider_callback', grantee: 'uts_app' },
      { routine: 'sync_credential_removal', grantee: 'uts_app' },
      { routine: 'sync_org_membership', grantee: 'uts_app' },
      { routine: 'sync_primary_email', grantee: 'uts_app' },
      { routine: 'sync_sso_organization', grantee: 'uts_app' },
      { routine: 'sync_unconfirmed_mailbox_move', grantee: 'uts_app' },
      { routine: 'take_guided_provider_callback', grantee: 'uts_app' },
      { routine: 'take_guided_signin_continuation', grantee: 'uts_app' },
      { routine: 'web_authority_readiness_state', grantee: 'uts_app' },
    ]);
  });

  it('keeps only the retained SQL routines', async () => {
    const admin = await db.connect();
    const result = await admin.query<{ routine: string }>(
      `SELECT p.oid::regprocedure::text AS routine
       FROM pg_proc p
       WHERE p.pronamespace = 'uts'::regnamespace
       ORDER BY 1`
    );
    expect(result.rows.map(row => row.routine)).toEqual([
      'uts.account_of_email(text)',
      'uts.advance_runtime_delegation_pepper(text,integer)',
      'uts.anonymous_writer(inet)',
      'uts.apply_authority_hold_effect(text,text,text,jsonb,boolean)',
      'uts.apply_subject_operation_rows(text,uuid,uts.subject_operation,text,text,text,text,bigint)',
      'uts.apply_subject_operation(text,uuid,uts.subject_operation,text,text,text,text,bigint)',
      'uts.apply_subject_operation_unheld(text,uuid,uts.subject_operation,text,text,text,text,bigint)',
      'uts.audit_client_id(text)',
      'uts.audit_partition_maintenance_at(timestamp with time zone,integer)',
      'uts.audit_partition_unrelayed_query(text)',
      'uts.authority_effect_digest(text,jsonb)',
      'uts.base64url_decode(text)',
      'uts.begin_bound_guided_provider_attempt(text,uuid,uts.sign_in_provider,text,bytea,timestamp with time zone,uuid,text,uuid,uts.account_id,uuid,text)',
      'uts.begin_guided_provider_attempt(text,uuid,uts.sign_in_provider,text,bytea,timestamp with time zone,uuid,text,uuid)',
      'uts.block_in_feed(text,interval)',
      'uts.bulk_import_ready(text,boolean)',
      'uts.check_credential_lifecycle_evidence()',
      'uts.check_sandbox_end_transition()',
      'uts.check_sandbox_issue_not_retired()',
      'uts.check_sandbox_retirement_binding()',
      'uts.check_sandbox_retirement_ended()',
      'uts.check_sign_in_method_proof()',
      'uts.check_workflow_creation_audited()',
      'uts.check_workflow_grant_revocation_audited()',
      'uts.check_workflow_grant_revocation_feed()',
      'uts.check_workflow_source_binding()',
      'uts.check_worktree_issue_not_retired()',
      'uts.check_worktree_retirement_binding()',
      'uts.claim_guided_provider_attempt(text,uuid,bytea)',
      'uts.clear_deleted_absent_membership_receipts()',
      'uts.clear_deleted_pending_mailbox_move()',
      'uts.clear_guided_import_mailbox_proof()',
      'uts.contain_credential_recovery(text)',
      'uts.credential_reference(bytea)',
      'uts.delete_account(text,text,uuid,bigint)',
      'uts.deny_bot_runtime_reopening()',
      'uts.deny_live_bot_runtime_delete()',
      'uts.deny_runtime_lock_column_update()',
      'uts.end_browser_sessions_of(text,uts.revoke_reason)',
      'uts.end_device_grants_of(text,uts.revoke_reason)',
      'uts.end_grant(uts.client_kind,uuid,uts.revoke_reason)',
      'uts.end_long_transactions()',
      'uts.end_long_transactions_after(interval)',
      'uts.end_removed_member_sandbox_grants()',
      'uts.end_removed_member_workflow_grants()',
      'uts.end_subject_workflow_grants()',
      'uts.end_workflow_grants_of(text,uuid)',
      'uts.exchange_ci_token(text,text,text,text,integer,text,text,text,text,text,text,text,text,text,text)',
      'uts.exempt_code_attestation(text,bytea)',
      'uts.feed_browser_session_end()',
      'uts.feed_ended_sandbox_grant()',
      'uts.feed_entries_of_statement()',
      'uts.feed_retired_bot_runtime_lease()',
      'uts.fence_workos_callback_during_organization_hold()',
      'uts.fill_notice_recipient()',
      'uts.flag_bot_keys_of_deleted_account()',
      'uts.flag_bot_keys_of(text,text,text)',
      'uts.guard_account_erasure()',
      'uts.guard_account_mailbox_update()',
      'uts.guard_account_recovery_stop()',
      'uts.guard_account_revocation_progress()',
      'uts.guard_account_status_operation()',
      'uts.guard_active_sso_connection_owner()',
      'uts.guard_app_account_event_ack_batch()',
      'uts.guard_attestation_claim()',
      'uts.guard_audit_watermark()',
      'uts.guard_authority_credential_delete()',
      'uts.guard_authorization_code_delete()',
      'uts.guard_bot_key_keep_deadline()',
      'uts.guard_browser_insert_sso_proof()',
      'uts.guard_browser_selected_sso_proof()',
      'uts.guard_browser_session_retention()',
      'uts.guard_browser_session_retention_clock()',
      'uts.guard_consumed_proof()',
      'uts.guard_consumed_ticket()',
      'uts.guard_credential_removal_fence_delete()',
      'uts.guard_credential_removal_fence_progress()',
      'uts.guard_deleted_account_insert()',
      'uts.guard_device_approval_source()',
      'uts.guard_device_code_progress()',
      'uts.guard_discord_stream_ticket_delete()',
      'uts.guard_discord_stream_ticket_transition()',
      'uts.guard_email_code_progress()',
      'uts.guard_expiring_sign_in_row()',
      'uts.guard_guided_attempt_callback_progress()',
      'uts.guard_guided_resume_hash()',
      'uts.guard_hold_progress()',
      'uts.guard_known_sign_in_clock()',
      'uts.guard_mailbox_code_stop()',
      'uts.guard_mailbox_code_windows()',
      'uts.guard_mailbox_reservation_result()',
      'uts.guard_membership_evidence()',
      'uts.guard_membership_version()',
      'uts.guard_notice_transition()',
      'uts.guard_operator_key_revocation()',
      'uts.guard_organization_domain_release()',
      'uts.guard_organization_hold_lifecycle()',
      'uts.guard_passkey_counter_use()',
      'uts.guard_pending_mailbox_version()',
      'uts.guard_preview_ticket_redemption()',
      'uts.guard_provider_sign_in_retention()',
      'uts.guard_revocation_progress()',
      'uts.guard_revoked_at()',
      'uts.guard_runtime_attestation()',
      'uts.guard_runtime_handle_expiry()',
      'uts.guard_runtime_handle_rebinding()',
      'uts.guard_sidebar_end()',
      'uts.guard_sign_in_failure_window()',
      'uts.guard_sign_in_flow_method_proof()',
      'uts.guard_sign_in_pending_signups_consume()',
      'uts.guard_sign_in_retention()',
      'uts.guard_sso_domain_withdrawal()',
      'uts.guard_sso_policy_version()',
      'uts.guard_third_party_consent_withdrawal()',
      'uts.guard_ticket_retention()',
      'uts.guard_user_code_failure_retention()',
      'uts.guard_web_authority_readiness_progress()',
      'uts.guard_web_invalidation_floor()',
      'uts.guard_web_mirror_version()',
      'uts.guard_workflow_grant_revocation()',
      'uts.guard_worktree_retirement_feed()',
      'uts.guided_sso_connection(uuid,text,text)',
      'uts.has_qualifying_sso_method(uuid,text)',
      'uts.has_usable_sign_in_method(text,text)',
      'uts.identity_credential_ref(uts.sign_in_provider,text)',
      'uts.is_audit_event(jsonb)',
      'uts.is_current_web_invalidation_receipt(uuid,text,bigint)',
      'uts.is_scope_set(text[])',
      'uts.is_scope(text)',
      'uts.launch_guided_provider_attempt(text,bytea,bytea,bytea,uuid,bytea)',
      'uts.lock_organization_authority_domains(uuid,text[])',
      'uts.lock_sandbox_session(text)',
      'uts.lock_subject(text)',
      'uts.lookup_bot_key(bytea)',
      'uts.lookup_pat(bytea)',
      'uts.maintain_audit_partitions()',
      'uts.mask_held_account(text,uuid)',
      'uts.operation_without_account(text,uuid,uts.subject_operation,text,text,text,text,bigint)',
      'uts.organization_authority_hold(text,text,jsonb)',
      'uts.organization_authority_unheld(uuid)',
      'uts.passkey_credential_ref(bytea)',
      'uts.pin_selected_sso_activation()',
      'uts.prepare_authority_hold(text,text,uuid,text,bigint,text,jsonb)',
      'uts.prepare_fresh_authority_hold(text,text,uuid,text,bigint,text,jsonb)',
      'uts.prepare_guided_signin_resume(text,uuid,uuid,text,bytea,text)',
      'uts.protect_blocked_client_metadata()',
      'uts.protect_consumed_authorization_code()',
      'uts.protect_live_oauth_row()',
      'uts.read_guided_signin_return(text,uuid)',
      'uts.record_operation(uuid,uts.subject_operation,text,bigint,jsonb)',
      'uts.refuse_early_retention()',
      'uts.refuse_reopening()',
      'uts.refuse_unblock_with_active_families()',
      'uts.reject_identity_row_reassignment()',
      'uts.remember_runtime_delegation_revoked_key()',
      'uts.remove_org_member(text,uuid,text,bigint)',
      'uts.renew_web_authority_readiness(text,bigint,bigint)',
      'uts.repeated_operation(uuid,uts.subject_operation,text)',
      'uts.require_bot_key_gate_pass()',
      'uts.require_code_attestation()',
      'uts.require_consent_families_revoked()',
      'uts.require_fresh_credential_gate()',
      'uts.require_inputs(text,boolean)',
      'uts.require_live_device_code_for_token_rotation()',
      'uts.require_refresh_rotation_tombstone()',
      'uts.resolve_authority_hold(text,text,text,uuid,text,text)',
      'uts.restore_held_account(text,uuid)',
      'uts.revoke_everything_of(text,uts.revoke_reason,interval)',
      'uts.revoke_pats_of(text,uts.revoke_reason)',
      'uts.rotate_selected_sso_activation()',
      'uts.save_guided_signin_continuation(text,uuid,bytea,text)',
      'uts.scope_audiences(text[])',
      'uts.settle_guided_provider_callback(text,uuid,text,text,text,text,text,bytea)',
      'uts.sso_domain_lock_key(text)',
      'uts.sso_required_for(text)',
      'uts.stamp_attestation_counter()',
      'uts.stamp_revocation()',
      'uts.subject_reason_allowed(uts.subject_operation,text)',
      'uts.sync_credential_removal(text,uuid,text,jsonb,text,text,bigint)',
      'uts.sync_credential_removal_unheld(text,uuid,text,jsonb,text,text,bigint)',
      'uts.sync_org_membership_before_absence_receipt(text,uuid,text,uuid,uts.org_role,text,text,bigint)',
      'uts.sync_org_membership(text,uuid,text,uuid,uts.org_role,text,text,bigint)',
      'uts.sync_org_membership_unheld(text,uuid,text,uuid,uts.org_role,text,text,bigint)',
      'uts.sync_primary_email_rows(text,uuid,text,text,text,text,bigint)',
      'uts.sync_primary_email(text,uuid,text,text,text,text,bigint,boolean)',
      'uts.sync_primary_email_unheld(text,uuid,text,text,text,text,bigint,boolean)',
      'uts.sync_sso_organization_rows(text,uuid,uuid,text,text[],text[],uts.sso_enforcement,text,text,bigint)',
      'uts.sync_sso_organization(text,uuid,uuid,text,text[],text[],uts.sso_enforcement,text,text,bigint)',
      'uts.sync_unconfirmed_mailbox_move(text,uuid,text,text,text,text,bigint,boolean)',
      'uts.sync_unconfirmed_mailbox_move_unheld(text,uuid,text,text,text,text,bigint,boolean)',
      'uts.take_guided_provider_callback(text,uts.sign_in_provider,text,bytea,bytea)',
      'uts.take_guided_signin_continuation(text,uuid,uuid,bytea,bytea)',
      'uts.tier_b_checks(text,uuid,uuid)',
      'uts.web_authority_readiness_state(text,bigint)',
      'uts.write_audit_event(text,text,integer,integer,text,text,text,jsonb)',
      'uts.write_system_audit_event(text,text,integer,integer,text,jsonb)',
      'uts.write_user_created_event()',
      'uts.write_workload_audit_event(text,text,integer,integer,text,text,jsonb)',
    ]);
  });
});
