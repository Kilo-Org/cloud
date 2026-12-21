import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LOGIN_ROLES } from './connection';
import {
  RELAY_READ,
  TestDatabase,
  auditEvent,
  insertAccount,
  insertAudit,
  insertBrowserSession,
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
  'network_email_sign_in_starts',
  'network_email_start_attestations',
  'email_start_play_decode_budget',
  'play_decode_budget',
  'webauthn_challenges',
  'step_ups',
  'secret_crud_confirmations',
  'device_codes',
  'sign_in_pending_signups',
  'sign_in_signup_ja4',
];

/** Tables with baseline app SELECT (JA4 has column grants); narrower writes are listed separately. */
const APP_SELECT_TABLES = [
  'authorization_codes',
  'refresh_grants',
  'device_sessions',
  'third_party_grant_families',
  'third_party_refresh_tokens',
  'third_party_rotated_tokens',
  'revocations',
  'revocation_feed_meta',
  'dpop_proofs',
  'backchannel_logout_tokens',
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
  'retired_workflow_migrations',
  'session_ingest_runtime_parents',
  'work_sources',
  'sign_in_methods',
  'sign_in_pending_signups',
  'sign_in_signup_ja4',
  'email_codes',
  'email_code_limits',
  'account_user_code_failures',
  'network_user_code_failures',
  'network_email_code_failures',
  'network_email_sign_in_starts',
  'network_email_start_attestations',
  'email_start_play_decode_budget',
  'play_decode_budget',
  'notice_attempts',
  'known_devices',
  'known_networks',
  'sign_ins',
  'third_party_clients',
  'third_party_consents',
  'notices',
  'accounts',
  'secret_crud_confirmations',
];

const CLIENT_METADATA_COLUMNS = [
  'client_name',
  'redirect_uris',
  'document',
  'etag',
  'fetched_at',
  'cache_expires_at',
  'cache_seconds',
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
      'service_account_id',
      'nonce',
      'authorization_details',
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
      'sso_organization_id',
      'provider_issuer',
      'provider_client_id',
      'provider_sid',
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
      'service_account_id',
      'resources',
      'requires_review',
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
      'sso_organization_id',
      'service_account_id',
      'authorization_details',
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
  'backchannel_logout_tokens',
];

const READER_VIEWS = [
  'accounts',
  'browser_sessions',
  'ci_trust_policies',
  'device_sessions',
  'notice_attempts',
  'notices',
  'passkeys',
  'personal_access_tokens',
  'refresh_grants',
  'sign_in_methods',
  'sign_ins',
  'third_party_consents',
];

/** A column each table has, for the refused UPDATE; `status` unless named here. */
const UPDATE_COLUMN: Partial<Record<string, string>> = {
  third_party_refresh_tokens: 'token_hash',
  third_party_rotated_tokens: 'family_id',
  revocations: 'kind',
  revocation_feed_meta: 'rev',
  dpop_proofs: 'jti',
  backchannel_logout_tokens: 'jti',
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
  step_ups: 'purpose',
  secret_crud_confirmations: 'nonce',
  sign_in_methods: 'provider',
  sign_in_pending_signups: 'email',
  sign_in_signup_ja4: 'ja4',
  email_codes: 'email_hash',
  email_code_limits: 'email_hash',
  account_user_code_failures: 'account_id',
  network_user_code_failures: 'client_network',
  network_email_code_failures: 'client_network',
  network_email_sign_in_starts: 'client_network',
  network_email_start_attestations: 'client_network',
  email_start_play_decode_budget: 'budget_day',
  play_decode_budget: 'day',
  notice_attempts: 'outcome',
  known_devices: 'device_key',
  known_networks: 'network_key',
  sign_ins: 'new_device',
  notices: 'created_at',
  web_authority_readiness: 'fresh_until',
  session_ingest_runtime_parents: 'expires_at',
  retired_sandbox_sessions: 'retired_at',
  retired_workflow_migrations: 'retired_at',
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
  org_bot_keys: { UPDATE: ['flagged_at'] },
  subject_tombstones: {
    SELECT: ['id', 'subject', 'operation', 'reason', 'source_version', 'created_at'],
    INSERT: ['subject', 'operation', 'reason', 'source_version', 'operation_id'],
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
  unconfirmed_mailbox_receipts: {
    SELECT: ['operation_id', 'subject', 'effect_digest', 'outcome', 'mailbox_action', 'expires_at'],
    INSERT: ['operation_id', 'subject', 'effect_digest', 'outcome', 'mailbox_action', 'expires_at'],
  },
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
    ['call the PAT lookup', `SELECT * FROM uts.lookup_pat_v2('\\x00')`],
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
    expect(await sqlStateOf(() => reader.query(`SELECT * FROM uts.lookup_pat_v2('\\x00')`))).toBe(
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
      { schema: 'uts', grantee: 'uts_kid_revoker', privilege: 'USAGE' },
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
      ...APP_SELECT_TABLES.filter(table => table !== 'sign_in_signup_ja4').map(table =>
        app(`uts.${table}`, 'SELECT')
      ),
      ...['tx_hash', 'ja4', 'binder_hash', 'created_at', 'expires_at', 'consumed_at'].map(column =>
        app(`uts.sign_in_signup_ja4(${column})`, 'SELECT')
      ),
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
          'scopes',
          'org_id',
          'sso_organization_id',
          'sso_connection_id',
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
          'bot_user_id',
        ],
        oidc_trust_policies: [
          'org_id',
          'bot_user_id',
          'name',
          'issuer',
          'audience',
          'subject_pattern',
          'extra_claims',
          'max_ttl_seconds',
          'created_by',
          'gate_pass_id',
        ],
      }).flatMap(([table, columns]) =>
        columns.map(column => app(`uts.${table}(${column})`, 'INSERT'))
      ),
      ...Object.entries({
        accounts: ['sign_in_denied_audited_at'],
        account_user_code_failures: ['failures', 'window_started_at'],
        network_user_code_failures: ['failures', 'window_started_at'],
        network_email_code_failures: ['failures', 'window_started_at'],
        network_email_sign_in_starts: ['starts', 'window_started_at'],
        network_email_start_attestations: [
          'attempts',
          'window_started_at',
          'day_started_at',
          'day_attempts',
        ],
        email_start_play_decode_budget: ['decodes'],
        play_decode_budget: ['decodes'],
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
        sign_in_methods: ['last_used_at', 'workos_connection_id'],
        webauthn_challenges: ['status', 'consumed_at'],
        secret_crud_confirmations: ['status', 'confirmation_code_hash', 'consumed_at'],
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
        sign_in_flows: ['status', 'consumed_at', 'method_proof_hash', 'exchange_attempts'],
        sign_in_pending_signups: ['consumed_at'],
        sign_in_signup_ja4: ['binder_hash', 'bound_at', 'consumed_at'],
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
          'selected_sso_connection',
          'selected_sso_organization',
          'selected_sso_activation',
        ],
      }).flatMap(([table, columns]) =>
        columns.map(column => app(`uts.${table}(${column})`, 'UPDATE'))
      ),
      ...Object.entries({
        account_user_code_failures: ['account_id', 'failures', 'window_started_at'],
        network_user_code_failures: ['client_network', 'failures', 'window_started_at'],
        network_email_code_failures: ['client_network', 'failures', 'window_started_at'],
        network_email_sign_in_starts: ['client_network', 'starts', 'window_started_at'],
        network_email_start_attestations: [
          'client_network',
          'attempts',
          'window_started_at',
          'day_started_at',
          'day_attempts',
        ],
        email_start_play_decode_budget: ['budget_day', 'decodes'],
        play_decode_budget: ['scope', 'key', 'day', 'decodes'],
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
          'turnstile_passed',
          'mailbox_recovery',
        ],
        sign_in_methods: [
          'account_id',
          'provider',
          'provider_subject',
          'verified_email',
          'gate_pass_id',
          'last_used_at',
          'added_at',
          'provider_flow_hash',
          'email_code_id',
          'workos_connection_id',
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
        secret_crud_confirmations: [
          'account_id',
          'browser_session_id',
          'action',
          'request_id',
          'nonce',
          'target',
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
          'return_to',
          'expires_at',
          'workos_connection_id',
          'workos_organization_id',
          'app_organization_id',
          'selected_sso_activation',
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
          'vercel_ja4',
          'provider_issuer',
          'provider_sid',
        ],
        sign_in_signup_ja4: ['tx_hash', 'ja4', 'expires_at'],
        device_codes: [
          'device_code_hash',
          'user_code_hash',
          'client_id',
          'scopes',
          'org_id',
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
      app('uts.oidc_trust_policies', 'SELECT'),
      ...Object.entries({
        personal_access_tokens: ['last_used_at', 'status', 'revoked_at', 'revoke_reason'],
        org_bot_keys: ['last_used_at', 'status', 'revoked_at', 'revoked_by', 'kept_at', 'kept_by'],
        oidc_trust_policies: ['last_used_at', 'status', 'revoked_at', 'revoked_by'],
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
        'handle_step_up_purpose',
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
        'provider_issuer',
        'provider_client_id',
        'provider_sid',
      ].map(column => app(`uts.browser_sessions(${column})`, 'INSERT')),
      ...['jkt', 'jti', 'expires_at'].map(column => app(`uts.dpop_proofs(${column})`, 'INSERT')),
      ...['issuer', 'client_id', 'jti', 'expires_at', 'feed_entries'].map(column =>
        app(`uts.backchannel_logout_tokens(${column})`, 'INSERT')
      ),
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
        'server_migration',
        'factory_binding',
        'sso_connection_id',
        'sso_organization_id',
      ].map(column => app(`uts.workflow_grants(${column})`, 'INSERT')),
      app('uts.retired_workflow_migrations(grant_id)', 'INSERT'),
      app('uts.retired_workflow_migrations(account_id)', 'INSERT'),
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
      app('uts.subject_operations', 'DELETE'),
      app('uts.web_invalidation_floors', 'SELECT'),
      app('uts.web_invalidation_floors', 'INSERT'),
      app('uts.web_invalidation_floors(source_version)', 'UPDATE'),
      app('uts.web_invalidation_floors(operation_id)', 'UPDATE'),
      app('uts.revocations(revoked_at)', 'UPDATE'),
      app('uts.unconfirmed_mailbox_receipts', 'DELETE'),
      ...[
        'operation_id',
        'operation',
        'target',
        'feed_entries',
        'expires_at',
        'source_version',
        'credential_target_ref',
        'credential_recovery_required',
        'request_digest',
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
        'request_digest',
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
      app('uts.workflow_grants(status)', 'UPDATE'),
      app('uts.workflow_grants(revoked_at)', 'UPDATE'),
      app('uts.session_ingest_runtime_parents(id)', 'UPDATE'),
      app('uts.session_ingest_runtime_parents(ended_at)', 'UPDATE'),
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
      app('uts.runtime_delegation_revoked_keys', 'SELECT'),
      app('uts.runtime_delegation_revoked_keys(kid)', 'SELECT'),
      app('uts.worktree_runtime_grants', 'SELECT'),
      app('uts.worktree_runtime_grants', 'INSERT'),
      app('uts.worktree_runtime_grants(id)', 'UPDATE'),
      app('uts.worktree_runtime_grant_revocations(id)', 'SELECT'),
      app('uts.worktree_runtime_grant_revocations', 'INSERT'),
      app('uts.workspace_sidebar_grant_revocations(id)', 'SELECT'),
      app('uts.workspace_sidebar_grant_revocations(id)', 'INSERT'),
      app('uts.workspace_sidebar_grant_revocations(parent_binding)', 'INSERT'),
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

  it('lets the import role clear a device organization proof', async () => {
    const admin = await db.connect();
    const result = await admin.query<{ grantee: string; column_name: string }>(
      `SELECT grantee.rolname::text AS grantee, attribute.attname::text AS column_name
       FROM pg_attribute AS attribute
       JOIN pg_class AS class ON class.oid = attribute.attrelid
       JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
       CROSS JOIN LATERAL aclexplode(attribute.attacl) AS acl
       JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
       WHERE namespace.nspname = 'uts'
         AND class.relname = 'device_codes'
         AND attribute.attname IN (
           'selected_sso_connection',
           'selected_sso_organization',
           'selected_sso_activation'
         )
         AND acl.privilege_type = 'UPDATE'
         AND grantee.rolname IN ('uts_import', 'uts_app')
       ORDER BY grantee, column_name`
    );
    expect(result.rows).toEqual([
      { grantee: 'uts_app', column_name: 'selected_sso_activation' },
      { grantee: 'uts_app', column_name: 'selected_sso_connection' },
      { grantee: 'uts_app', column_name: 'selected_sso_organization' },
      { grantee: 'uts_import', column_name: 'selected_sso_activation' },
      { grantee: 'uts_import', column_name: 'selected_sso_connection' },
      { grantee: 'uts_import', column_name: 'selected_sso_organization' },
    ]);
  });

  it('lets the import role consume sign-in email codes on mirror revocation', async () => {
    const admin = await db.connect();
    const result = await admin.query<{ column_name: string; privilege: string }>(
      `SELECT attribute.attname::text AS column_name, acl.privilege_type::text AS privilege
       FROM pg_attribute AS attribute
       JOIN pg_class AS class ON class.oid = attribute.attrelid
       JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
       CROSS JOIN LATERAL aclexplode(attribute.attacl) AS acl
       JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
       WHERE namespace.nspname = 'uts'
         AND class.relname = 'email_codes'
         AND grantee.rolname = 'uts_import'
       ORDER BY privilege, column_name`
    );
    expect(result.rows).toEqual([
      { column_name: 'email', privilege: 'SELECT' },
      { column_name: 'id', privilege: 'SELECT' },
      { column_name: 'purpose', privilege: 'SELECT' },
      { column_name: 'status', privilege: 'SELECT' },
      { column_name: 'consumed_at', privilege: 'UPDATE' },
      { column_name: 'status', privilege: 'UPDATE' },
    ]);
  });

  it('grants SELECT on the revocation feed meta table to the app role only, and keeps no feed sequence', async () => {
    const admin = await db.connect();
    const result = await admin.query<{ grantee: string; privilege: string }>(
      `SELECT grantee.rolname::text AS grantee, acl.privilege_type::text AS privilege
       FROM pg_class AS class
       JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
       CROSS JOIN LATERAL aclexplode(coalesce(class.relacl, acldefault('r', class.relowner))) AS acl
       JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
       WHERE namespace.nspname = 'uts'
         AND class.relname = 'revocation_feed_meta'
         AND acl.grantee <> class.relowner
       ORDER BY grantee, privilege`
    );
    expect(result.rows).toEqual([{ grantee: 'uts_app', privilege: 'SELECT' }]);
    const sequences = await admin.query(
      `SELECT 1 FROM pg_class AS class
       JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
       WHERE namespace.nspname = 'uts' AND class.relname = 'revocation_feed_seq'`
    );
    expect(sequences.rows).toEqual([]);
    const definer = await admin.query<{ prosecdef: boolean }>(
      `SELECT p.prosecdef AS prosecdef
       FROM pg_proc AS p
       WHERE p.pronamespace = 'uts'::regnamespace AND p.proname = 'stamp_revocation_feed_seq'`
    );
    expect(definer.rows).toEqual([{ prosecdef: true }]);
  });

  it('lets the app and import roles read the feed meta counter but never write it', async () => {
    for (const login of ['uts_app_a', 'uts_import'] as const) {
      const client = await db.connect(login);
      const locked = await sqlStateOf(() =>
        client.query('UPDATE uts.revocation_feed_meta SET rev = rev + 1 WHERE id = 1')
      );
      expect(locked).toBe(INSUFFICIENT_PRIVILEGE);
      for (const statement of [
        'INSERT INTO uts.revocation_feed_meta (id, rev) VALUES (1, 0)',
        'DELETE FROM uts.revocation_feed_meta WHERE id = 1',
      ]) {
        expect(await sqlStateOf(() => client.query(statement))).toBe(INSUFFICIENT_PRIVILEGE);
      }
    }
    const app = await db.connect('uts_app_a');
    const read = await app.query<{ rev: string }>(
      'SELECT rev::text AS rev FROM uts.revocation_feed_meta WHERE id = 1'
    );
    expect(Number(read.rows[0]?.rev)).toBeGreaterThanOrEqual(0);
  });

  it('lets the import role insert a revocation stamped by the definer trigger', async () => {
    const owner = await db.connectAsOwner();
    const before = Number(
      (
        await owner.query<{ rev: string }>(
          'SELECT rev::text AS rev FROM uts.revocation_feed_meta WHERE id = 1'
        )
      ).rows[0]?.rev
    );
    const id = randomUUID();
    const importer = await db.connect('uts_import');
    await importer.query(
      `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
       VALUES ('grant', $1, now() + interval '20 minutes')`,
      [id]
    );
    const after = Number(
      (
        await owner.query<{ rev: string }>(
          'SELECT rev::text AS rev FROM uts.revocation_feed_meta WHERE id = 1'
        )
      ).rows[0]?.rev
    );
    expect(after).toBe(before + 1);
    const stamped = await owner.query<{ feed_seq: string }>(
      'SELECT feed_seq::text AS feed_seq FROM uts.revocations WHERE subject_id = $1',
      [id]
    );
    expect(Number(stamped.rows[0]?.feed_seq)).toBe(before + 1);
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
      { routine: 'bind_org_bot_keys_service_account', grantee: 'uts_app' },
      { routine: 'clear_credential_recovery', grantee: 'uts_kid_revoker' },
      { routine: 'email_start_play_budget_day_valid', grantee: 'uts_app' },
      { routine: 'end_long_transactions', grantee: 'uts_app' },
      { routine: 'exempt_code_attestation', grantee: 'uts_app' },
      { routine: 'feed_entries_of_statement', grantee: 'uts_app' },
      { routine: 'is_audit_event', grantee: 'uts_app' },
      { routine: 'is_audit_event', grantee: 'uts_import' },
      { routine: 'is_current_credential_reset', grantee: 'uts_app' },
      { routine: 'is_current_web_invalidation_receipt', grantee: 'uts_app' },
      { routine: 'is_current_workos_relink', grantee: 'uts_app' },
      { routine: 'is_resource_set', grantee: 'uts_app' },
      { routine: 'is_resource_set', grantee: 'uts_import' },
      { routine: 'is_scope', grantee: 'uts_app' },
      { routine: 'is_scope_set', grantee: 'uts_app' },
      { routine: 'list_unbound_org_bot_key_orgs', grantee: 'uts_app' },
      { routine: 'lookup_bot_key', grantee: 'uts_pat' },
      { routine: 'lookup_bot_key_v2', grantee: 'uts_pat' },
      { routine: 'lookup_pat_v2', grantee: 'uts_pat' },
      { routine: 'lookup_pat_v3', grantee: 'uts_pat' },
      { routine: 'maintain_audit_partitions', grantee: 'uts_app' },
      { routine: 'revoke_signing_key', grantee: 'uts_kid_revoker' },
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
      'uts.audit_client_id(text)',
      'uts.audit_partition_maintenance_at(timestamp with time zone,integer)',
      'uts.audit_partition_unrelayed_query(text)',
      'uts.authority_effect_digest(text,jsonb)',
      'uts.bind_org_bot_keys_service_account(uuid,text)',
      'uts.check_credential_lifecycle_evidence()',
      'uts.check_sandbox_end_transition()',
      'uts.check_sandbox_issue_not_retired()',
      'uts.check_sandbox_retirement_binding()',
      'uts.check_sandbox_retirement_ended()',
      'uts.check_sidebar_issue_not_retired()',
      'uts.check_sidebar_retirement_binding()',
      'uts.check_sign_in_method_proof()',
      'uts.check_workflow_creation_audited()',
      'uts.check_workflow_grant_revocation_audited()',
      'uts.check_workflow_grant_revocation_feed()',
      'uts.check_workflow_source_binding()',
      'uts.check_worktree_issue_not_retired()',
      'uts.check_worktree_retirement_binding()',
      'uts.clear_credential_recovery(text,text,uuid,bigint,text,text)',
      'uts.clear_deleted_pending_mailbox_move()',
      'uts.deny_bot_runtime_reopening()',
      'uts.deny_live_bot_runtime_delete()',
      'uts.deny_runtime_lock_column_update()',
      'uts.email_start_play_budget_day_valid(date,timestamp with time zone)',
      'uts.end_long_transactions()',
      'uts.end_long_transactions_after(interval)',
      'uts.end_subject_workflow_grants()',
      'uts.end_workflow_grants_of(text,uuid)',
      'uts.exempt_code_attestation(text,bytea)',
      'uts.feed_browser_session_end()',
      'uts.feed_ended_sandbox_grant()',
      'uts.feed_entries_of_statement()',
      'uts.feed_retired_bot_runtime_lease()',
      'uts.fill_notice_recipient()',
      'uts.flag_bot_keys_of_deleted_account()',
      'uts.guard_account_erasure()',
      'uts.guard_account_mailbox_update()',
      'uts.guard_account_recovery_stop()',
      'uts.guard_account_revocation_progress()',
      'uts.guard_account_status_operation()',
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
      'uts.guard_device_selected_sso()',
      'uts.guard_discord_stream_ticket_delete()',
      'uts.guard_discord_stream_ticket_transition()',
      'uts.guard_email_code_progress()',
      'uts.guard_email_start_attestation_window()',
      'uts.guard_email_start_play_budget()',
      'uts.guard_expiring_sign_in_row()',
      'uts.guard_hold_progress()',
      'uts.guard_known_sign_in_clock()',
      'uts.guard_mailbox_code_stop()',
      'uts.guard_mailbox_code_windows()',
      'uts.guard_mailbox_reservation_result()',
      'uts.guard_notice_transition()',
      'uts.guard_oidc_trust_policy_revocation()',
      'uts.guard_operator_audit_event()',
      'uts.guard_operator_key_revocation()',
      'uts.guard_passkey_counter_use()',
      'uts.guard_pat_sso_provenance()',
      'uts.guard_pending_mailbox_version()',
      'uts.guard_play_decode_budget()',
      'uts.guard_preview_ticket_redemption()',
      'uts.guard_provider_sign_in_retention()',
      'uts.guard_revocation_progress()',
      'uts.guard_revoked_at()',
      'uts.guard_runtime_attestation()',
      'uts.guard_runtime_handle_expiry()',
      'uts.guard_runtime_handle_rebinding()',
      'uts.guard_secret_crud_confirmation()',
      'uts.guard_session_ingest_parent_end()',
      'uts.guard_sidebar_end()',
      'uts.guard_sign_in_failure_window()',
      'uts.guard_sign_in_flow_exchange_attempts()',
      'uts.guard_sign_in_flow_method_proof()',
      'uts.guard_sign_in_pending_signups_consume()',
      'uts.guard_sign_in_retention()',
      'uts.guard_sign_in_signup_ja4_bind()',
      'uts.guard_sign_in_start_window()',
      'uts.guard_third_party_consent_withdrawal()',
      'uts.guard_ticket_retention()',
      'uts.guard_user_code_failure_retention()',
      'uts.guard_web_authority_readiness_progress()',
      'uts.guard_web_invalidation_floor()',
      'uts.guard_web_mirror_version()',
      'uts.guard_workflow_grant_revocation()',
      'uts.guard_worktree_retirement_feed()',
      'uts.is_audit_event(jsonb)',
      'uts.is_current_credential_reset(text,text)',
      'uts.is_current_web_invalidation_receipt(uuid,text,bigint)',
      'uts.is_current_workos_relink(text,text)',
      'uts.is_resource_set(text[])',
      'uts.is_scope_set(text[])',
      'uts.is_scope(text)',
      'uts.list_unbound_org_bot_key_orgs(uuid,integer)',
      'uts.lock_sandbox_session(text)',
      'uts.lock_subject(text)',
      'uts.lookup_bot_key(bytea)',
      'uts.lookup_bot_key_v2(bytea)',
      'uts.lookup_pat_v2(bytea)',
      'uts.lookup_pat_v3(bytea)',
      'uts.maintain_audit_partitions()',
      'uts.protect_blocked_client_metadata()',
      'uts.protect_consumed_authorization_code()',
      'uts.protect_live_oauth_row()',
      'uts.refuse_early_retention()',
      'uts.refuse_reopening()',
      'uts.refuse_unblock_with_active_families()',
      'uts.reject_identity_row_reassignment()',
      'uts.remember_runtime_delegation_revoked_key()',
      'uts.require_bot_key_gate_pass()',
      'uts.require_code_attestation()',
      'uts.require_consent_families_revoked()',
      'uts.require_fresh_credential_gate()',
      'uts.require_inputs(text,boolean)',
      'uts.require_live_device_code_for_token_rotation()',
      'uts.require_refresh_rotation_tombstone()',
      'uts.revoke_signing_key(text,text,timestamp with time zone,text,integer,double precision,text)',
      'uts.stamp_attestation_counter()',
      'uts.stamp_revocation()',
      'uts.stamp_revocation_feed_seq()',
      'uts.tier_b_checks(text,uuid,uuid)',
    ]);
  });
});

const PACIFIC_DAY = `(now() AT TIME ZONE 'America/Los_Angeles')::date`;
const UTC_DAY = `(now() AT TIME ZONE 'UTC')::date`;

describe('Wave 2 schema', () => {
  it('adds only nullable or zero-default columns, which legacy writes leave empty', async () => {
    const owner = await db.connectAsOwner();
    const { rows } = await owner.query<{
      column: string;
      type: string;
      nullable: boolean;
      default: string | null;
    }>(
      `SELECT c.relname || '.' || a.attname AS column, format_type(a.atttypid, a.atttypmod) AS type,
              NOT a.attnotnull AS nullable, pg_get_expr(d.adbin, d.adrelid) AS default
       FROM pg_attribute AS a
       JOIN pg_class AS c ON c.oid = a.attrelid
       LEFT JOIN pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE c.relnamespace = 'uts'::regnamespace AND (c.relname::text, a.attname::text) IN (
         ('browser_sessions', 'handle_step_up_purpose'),
         ('network_email_start_attestations', 'day_started_at'),
         ('network_email_start_attestations', 'day_attempts'),
         ('sign_in_flows', 'exchange_attempts'),
         ('sign_in_signup_ja4', 'consumed_at'),
         ('third_party_grant_families', 'sso_organization_id'),
         ('workflow_grants', 'sso_connection_id'),
        ('workflow_grants', 'sso_organization_id'))
      ORDER BY (c.relname || '.' || a.attname) COLLATE "C"`
    );
    const text = { type: 'text', nullable: true, default: null };
    const instant = { type: 'timestamp with time zone', nullable: true, default: null };
    const counter = { type: 'smallint', nullable: false, default: '0' };
    expect(rows).toEqual([
      { column: 'browser_sessions.handle_step_up_purpose', ...text },
      { column: 'network_email_start_attestations.day_attempts', ...counter },
      { column: 'network_email_start_attestations.day_started_at', ...instant },
      { column: 'sign_in_flows.exchange_attempts', ...counter },
      { column: 'sign_in_signup_ja4.consumed_at', ...instant },
      { column: 'third_party_grant_families.sso_organization_id', ...text },
      { column: 'workflow_grants.sso_connection_id', ...text },
      { column: 'workflow_grants.sso_organization_id', ...text },
    ]);
  });

  it('starts a Play decode budget at one on the Pacific day, raises it by one, and keeps it a week', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
    const account = `oauth/test-${randomUUID()}`;
    const insert = (scope: string, key: string, day: string, decodes: number) =>
      app.query(
        `INSERT INTO uts.play_decode_budget (scope, key, day, decodes) VALUES ($1, $2, ${day}, $3)`,
        [scope, key, decodes]
      );
    await insert('account', account, PACIFIC_DAY, 1);
    await insert('project', 'exchange', PACIFIC_DAY, 1);
    for (const [scope, key, day, decodes] of [
      ['project', 'other', PACIFIC_DAY, 1],
      ['account', '', PACIFIC_DAY, 1],
      ['account', 'x'.repeat(256), PACIFIC_DAY, 1],
      ['device', randomUUID(), PACIFIC_DAY, 1],
      ['account', randomUUID(), PACIFIC_DAY, 2],
      ['account', randomUUID(), `${PACIFIC_DAY} - 1`, 1],
      ['account', randomUUID(), `${PACIFIC_DAY} + 1`, 1],
    ] as const) {
      expect(await sqlStateOf(() => insert(scope, key, day, decodes))).toBe('23514');
    }

    const raise = (by: number) =>
      app.query(
        `UPDATE uts.play_decode_budget SET decodes = decodes + $2
         WHERE scope = 'account' AND key = $1`,
        [account, by]
      );
    expect((await raise(1)).rowCount).toBe(1);
    for (const by of [0, 2, -1]) expect(await sqlStateOf(() => raise(by))).toBe('23514');
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.play_decode_budget SET key = key WHERE key = $1', [account])
      )
    ).toBe(INSUFFICIENT_PRIVILEGE);

    await owner.query(
      `INSERT INTO uts.play_decode_budget (scope, key, day, decodes)
       VALUES ('account', $1, ${PACIFIC_DAY} - 7, 5), ('account', $1, ${PACIFIC_DAY} - 8, 5)`,
      [account]
    );
    const remove = (day: string) =>
      app.query(`DELETE FROM uts.play_decode_budget WHERE key = $1 AND day = ${day}`, [account]);
    for (const day of [PACIFIC_DAY, `${PACIFIC_DAY} - 7`]) {
      expect(await sqlStateOf(() => remove(day))).toBe('23514');
    }
    expect((await remove(`${PACIFIC_DAY} - 8`)).rowCount).toBe(1);
    const left = await owner.query<{ age: number; decodes: number }>(
      `SELECT ${PACIFIC_DAY} - day AS age, decodes FROM uts.play_decode_budget
       WHERE key = $1 ORDER BY day DESC`,
      [account]
    );
    expect(left.rows).toEqual([
      { age: 0, decodes: 2 },
      { age: 7, decodes: 5 },
    ]);
  });

  it('keeps a sidebar grant tombstone insert-only, with its binding unreadable to the app', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_b');
    const id = randomUUID();
    const binding = { grantId: id, authorizationId: randomUUID(), ownerId: 'oauth/test-first' };
    const insert = (grantId: string, value: unknown) =>
      app.query(
        `INSERT INTO uts.workspace_sidebar_grant_revocations (id, parent_binding) VALUES ($1, $2)
         ON CONFLICT (id) DO NOTHING`,
        [grantId, JSON.stringify(value)]
      );
    expect((await insert(id, binding)).rowCount).toBe(1);
    expect((await insert(id, { ...binding, ownerId: 'oauth/test-second' })).rowCount).toBe(0);
    expect(
      (
        await owner.query(
          `SELECT parent_binding ->> 'ownerId' AS owner
           FROM uts.workspace_sidebar_grant_revocations WHERE id = $1`,
          [id]
        )
      ).rows
    ).toEqual([{ owner: 'oauth/test-first' }]);
    expect(
      (
        await app.query('SELECT id FROM uts.workspace_sidebar_grant_revocations WHERE id = $1', [
          id,
        ])
      ).rowCount
    ).toBe(1);
    expect(await sqlStateOf(() => insert(randomUUID(), [binding]))).toBe('23514');
    expect(await sqlStateOf(() => insert(randomUUID(), {}))).toBe('23514');
    expect(await sqlStateOf(() => insert(randomUUID(), binding))).toBe('23514');
    const liveAccount = await insertAccount(owner);
    const liveSession = await insertBrowserSession(owner, liveAccount);
    const liveGrantId = randomUUID();
    const liveAuthId = randomUUID();
    const liveBinding = {
      grantId: liveGrantId,
      authorizationId: liveAuthId,
      ownerId: liveAccount,
      organizationId: null,
    };
    await owner.query(
      `INSERT INTO uts.workspace_sidebar_grants
         (id, authorization_id, account_id, browser_session_id, subject_issued_at, subject_kid, parent_binding, expires_at)
       VALUES ($1, $2, $3, $4, now(), 'kid-1', $5::jsonb, now() + interval '1 hour')`,
      [liveGrantId, liveAuthId, liveAccount, liveSession, JSON.stringify(liveBinding)]
    );
    // A tombstone whose binding disagrees with the live sidebar grant is silently skipped.
    expect(
      (await insert(liveGrantId, { ...liveBinding, ownerId: 'oauth/wrong-owner' })).rowCount
    ).toBe(0);
    // A tombstone matching the live sidebar grant binding succeeds.
    expect((await insert(liveGrantId, liveBinding)).rowCount).toBe(1);
    // A pre-retired sidebar grant id can never be registered as a live grant.
    const retiredAuthId = randomUUID();
    const retiredBinding = {
      grantId: id,
      authorizationId: retiredAuthId,
      ownerId: liveAccount,
      organizationId: null,
    };
    expect(
      await sqlStateOf(() =>
        app.query(
          `INSERT INTO uts.workspace_sidebar_grants
             (id, authorization_id, account_id, browser_session_id, subject_issued_at, subject_kid, parent_binding, expires_at)
           VALUES ($1, $2, $3, $4, now(), 'kid-1', $5::jsonb, now() + interval '1 hour')`,
          [id, retiredAuthId, liveAccount, liveSession, JSON.stringify(retiredBinding)]
        )
      )
    ).toBe('23514');
    // Both sidebar grant and tombstone inserts fail closed under REPEATABLE READ so an older
    // transaction snapshot can never bypass the paired advisory-locked visibility checks.
    const rrApp = await db.connect('uts_app_a');
    await rrApp.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      const rrId = randomUUID();
      const rrAuth = randomUUID();
      const rrBinding = {
        grantId: rrId,
        authorizationId: rrAuth,
        ownerId: liveAccount,
        organizationId: null,
      };
      expect(
        await sqlStateOf(() =>
          rrApp.query(
            `INSERT INTO uts.workspace_sidebar_grants
               (id, authorization_id, account_id, browser_session_id, subject_issued_at, subject_kid, parent_binding, expires_at)
             VALUES ($1, $2, $3, $4, now(), 'kid-1', $5::jsonb, now() + interval '1 hour')`,
            [rrId, rrAuth, liveAccount, liveSession, JSON.stringify(rrBinding)]
          )
        )
      ).toBe('23514');
    } finally {
      await rrApp.query('ROLLBACK');
    }
    await rrApp.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
      const rrId = randomUUID();
      expect(
        await sqlStateOf(() =>
          rrApp.query(
            `INSERT INTO uts.workspace_sidebar_grant_revocations (id, parent_binding) VALUES ($1, $2)`,
            [
              rrId,
              JSON.stringify({
                grantId: rrId,
                authorizationId: randomUUID(),
                ownerId: liveAccount,
              }),
            ]
          )
        )
      ).toBe('23514');
    } finally {
      await rrApp.query('ROLLBACK');
    }
    for (const statement of [
      'SELECT parent_binding FROM uts.workspace_sidebar_grant_revocations WHERE id = $1',
      `UPDATE uts.workspace_sidebar_grant_revocations SET parent_binding = '{}' WHERE id = $1`,
      'DELETE FROM uts.workspace_sidebar_grant_revocations WHERE id = $1',
    ]) {
      expect(await sqlStateOf(() => app.query(statement, [id]))).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('validates the daily device-proof window beside the hourly one', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    const network = '192.0.2.0/24';
    await owner.query(
      'DELETE FROM uts.network_email_start_attestations WHERE client_network = $1::inet',
      [network]
    );
    // A Worker that predates the daily window inserts and raises the hour alone.
    await app.query(
      `INSERT INTO uts.network_email_start_attestations (client_network, attempts, window_started_at)
       VALUES ($1, 1, now())`,
      [network]
    );
    const read = async () =>
      (
        await owner.query<{ started: boolean; day_attempts: number }>(
          `SELECT day_started_at IS NOT NULL AS started, day_attempts::int AS day_attempts
           FROM uts.network_email_start_attestations WHERE client_network = $1::inet`,
          [network]
        )
      ).rows;
    const update = (set: string) =>
      app.query(
        `UPDATE uts.network_email_start_attestations SET ${set} WHERE client_network = $1::inet`,
        [network]
      );
    expect(await read()).toEqual([{ started: false, day_attempts: 0 }]);
    await update('attempts = attempts + 1');
    await update('day_started_at = now(), day_attempts = 1');
    await update('attempts = attempts + 1, day_attempts = day_attempts + 1');
    expect(await read()).toEqual([{ started: true, day_attempts: 2 }]);
    for (const set of [
      'day_attempts = day_attempts + 2',
      'day_attempts = day_attempts - 1',
      'day_started_at = now(), day_attempts = 1',
      'day_started_at = NULL, day_attempts = 0',
      `day_started_at = day_started_at - interval '1 hour', day_attempts = day_attempts + 1`,
    ]) {
      expect(await sqlStateOf(() => update(set))).toBe('23514');
    }

    await owner.query(
      `UPDATE uts.network_email_start_attestations SET day_started_at = now() - interval '25 hours'
       WHERE client_network = $1::inet`,
      [network]
    );
    expect(await sqlStateOf(() => update('day_attempts = day_attempts + 1'))).toBe('23514');
    await update('day_started_at = now(), day_attempts = 1');
    expect(await read()).toEqual([{ started: true, day_attempts: 1 }]);

    for (const [day, attempts] of [
      [`now() - interval '1 hour'`, 1],
      ['now()', 2],
      ['NULL', 1],
    ] as const) {
      expect(
        await sqlStateOf(() =>
          app.query(
            `INSERT INTO uts.network_email_start_attestations
               (client_network, attempts, window_started_at, day_started_at, day_attempts)
             VALUES ('198.18.0.0/24', 1, now(), ${day}, $1)`,
            [attempts]
          )
        )
      ).toBe('23514');
    }
  });

  it('skips a device-proof row whose hour ended while its day is live, and deletes the rest', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_b');
    const [live, expired, legacy, young] = [
      '198.18.1.0/24',
      '198.18.2.0/24',
      '198.18.3.0/24',
      '198.18.4.0/24',
    ];
    await owner.query(
      `INSERT INTO uts.network_email_start_attestations
         (client_network, attempts, window_started_at, day_started_at, day_attempts)
       VALUES ($1, 3, now() - interval '2 hours', now() - interval '2 hours', 3),
              ($2, 3, now() - interval '2 hours', now() - interval '25 hours', 9),
              ($3, 3, now() - interval '2 hours', NULL, 0),
              ($4, 3, now() - interval '10 minutes', NULL, 0)`,
      [live, expired, legacy, young]
    );
    // The batch a maintenance Worker built before the daily window sends: hourly age alone.
    const deleted = await app.query(
      `DELETE FROM uts.network_email_start_attestations
       WHERE window_started_at <= now() - interval '1 hour' AND client_network = ANY($1::inet[])`,
      [[live, expired, legacy]]
    );
    expect(deleted.rowCount).toBe(2);
    const left = await owner.query<{ network: string }>(
      `SELECT client_network::text AS network FROM uts.network_email_start_attestations
       WHERE client_network = ANY($1::inet[]) ORDER BY client_network::text COLLATE "C"`,
      [[live, expired, legacy, young]]
    );
    expect(left.rows).toEqual([{ network: live }, { network: young }]);
    expect(
      await sqlStateOf(() =>
        app.query('DELETE FROM uts.network_email_start_attestations WHERE client_network = $1', [
          young,
        ])
      )
    ).toBe('23514');
  });

  it('counts at most two exchange attempts on a live issued sign-in flow', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_b');
    const insertFlow = async (expired = false) => {
      const state = randomHash();
      await owner.query(
        `INSERT INTO uts.sign_in_flows
           (state_hash, provider, binder_hash, intent, return_to, created_at, expires_at)
         VALUES ($1, 'google', $2, 'sign_in', '/', now() - $3::interval,
                 now() - $3::interval + interval '9 minutes')`,
        [state, randomHash(), expired ? '20 minutes' : '0 seconds']
      );
      return state;
    };
    const set = (state: Buffer, assignments: string) =>
      app.query(`UPDATE uts.sign_in_flows SET ${assignments} WHERE state_hash = $1`, [state]);

    const live = await insertFlow();
    expect(await sqlStateOf(() => set(live, 'exchange_attempts = exchange_attempts + 2'))).toBe(
      '23514'
    );
    await set(live, 'exchange_attempts = exchange_attempts + 1');
    await set(live, 'exchange_attempts = exchange_attempts + 1');
    await set(live, 'exchange_attempts = exchange_attempts');
    for (const assignment of [
      'exchange_attempts = exchange_attempts + 1',
      'exchange_attempts = 0',
    ]) {
      expect(await sqlStateOf(() => set(live, assignment))).toBe('23514');
    }
    expect(
      (
        await owner.query(
          'SELECT exchange_attempts::int AS attempts FROM uts.sign_in_flows WHERE state_hash = $1',
          [live]
        )
      ).rows
    ).toEqual([{ attempts: 2 }]);

    // A count cannot ride along with consumption; a status-only consumption still commits.
    const consumed = await insertFlow();
    expect(
      await sqlStateOf(() =>
        set(consumed, `status = 'consumed', consumed_at = now(), exchange_attempts = 1`)
      )
    ).toBe('23514');
    await set(consumed, `status = 'consumed', consumed_at = now()`);
    expect(await sqlStateOf(() => set(consumed, 'exchange_attempts = 1'))).toBe('23514');

    const expired = await insertFlow(true);
    expect(await sqlStateOf(() => set(expired, 'exchange_attempts = 1'))).toBe('23514');
  });

  it('binds a sign-up JA4 row once and consumes it once after binding', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    const register = async () => {
      const tx = randomHash();
      await app.query(
        `INSERT INTO uts.sign_in_signup_ja4 (tx_hash, ja4, expires_at)
         VALUES ($1, 't13d1516h2_8daaf6152771_02713d6af862', now() + interval '10 minutes')`,
        [tx]
      );
      return tx;
    };
    const bind = (tx: Buffer, extra = '') =>
      app.query(
        `UPDATE uts.sign_in_signup_ja4 SET binder_hash = $2, bound_at = now()${extra}
         WHERE tx_hash = $1`,
        [tx, randomHash()]
      );
    const consume = (tx: Buffer, at = 'now()') =>
      app.query(`UPDATE uts.sign_in_signup_ja4 SET consumed_at = ${at} WHERE tx_hash = $1`, [tx]);
    const read = async (tx: Buffer) =>
      (
        await app.query<{ bound: boolean; consumed: boolean }>(
          `SELECT binder_hash IS NOT NULL AS bound, consumed_at IS NOT NULL AS consumed
           FROM uts.sign_in_signup_ja4 WHERE tx_hash = $1`,
          [tx]
        )
      ).rows;

    const row = await register();
    expect(await read(row)).toEqual([{ bound: false, consumed: false }]);
    expect(await sqlStateOf(() => consume(row))).toBe('23514');
    await bind(row);
    expect(await sqlStateOf(() => bind(row))).toBe('23514');
    expect(await sqlStateOf(() => consume(row, `now() - interval '1 second'`))).toBe('23514');
    expect(await sqlStateOf(() => consume(row, 'clock_timestamp()'))).toBe('23514');
    await consume(row);
    expect(await read(row)).toEqual([{ bound: true, consumed: true }]);
    for (const at of ['now()', 'NULL']) {
      expect(await sqlStateOf(() => consume(row, at))).toBe('23514');
    }

    const combined = await register();
    expect(await sqlStateOf(() => bind(combined, ', consumed_at = now()'))).toBe('23514');
    expect(await read(combined)).toEqual([{ bound: false, consumed: false }]);

    const expired = randomHash();
    await owner.query(
      `INSERT INTO uts.sign_in_signup_ja4 (tx_hash, ja4, binder_hash, created_at, expires_at, bound_at)
       VALUES ($1, 'expired', $2, now() - interval '11 minutes', now() - interval '1 minute',
               now() - interval '10 minutes')`,
      [expired, randomHash()]
    );
    expect(await sqlStateOf(() => consume(expired))).toBe('23514');
  });

  it('records a step-up purpose on a browser handle', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_b');
    const session = await insertBrowserSession(owner, await insertAccount(owner));
    await app.query(
      `UPDATE uts.browser_sessions SET handle_step_up_purpose = 'staff' WHERE id = $1`,
      [session]
    );
    expect(
      (
        await owner.query(
          'SELECT handle_step_up_purpose AS purpose FROM uts.browser_sessions WHERE id = $1',
          [session]
        )
      ).rows
    ).toEqual([{ purpose: 'staff' }]);
  });
});

describe('Wave 2 dual calendar', () => {
  it.each([
    [
      'a winter UTC morning, still the Pacific evening before',
      '2026-01-15T00:30:00Z',
      '2026-01-14',
    ],
    ['the last winter second of a Pacific day', '2026-01-15T07:59:59Z', '2026-01-14'],
    ['the first winter second of a Pacific day', '2026-01-15T08:00:01Z', '2026-01-15'],
    [
      'a summer UTC morning, still the Pacific evening before',
      '2026-07-15T00:30:00Z',
      '2026-07-14',
    ],
    ['the last summer second of a Pacific day', '2026-07-15T06:59:59Z', '2026-07-14'],
    ['the first summer second of a Pacific day', '2026-07-15T07:00:01Z', '2026-07-15'],
  ])('accepts the UTC or the Pacific day and no other at %s', async (_name, instant, pacific) => {
    const app = await db.connect('uts_app_a');
    const utc = instant.slice(0, 10);
    const { rows } = await app.query<{ day: string; valid: boolean }>(
      `SELECT day::text AS day, uts.email_start_play_budget_day_valid(day, $1::timestamptz) AS valid
       FROM unnest(ARRAY[$2::date - 2, $2::date - 1, $2::date, $2::date + 1]) AS day
       ORDER BY day`,
      [instant, utc]
    );
    expect(rows).toHaveLength(4);
    expect(rows.filter(row => row.valid).map(row => row.day)).toEqual(
      [...new Set([pacific, utc])].sort()
    );
  });

  it('starts a decode day on either calendar at one and keeps the increment rule', async () => {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_b');
    await owner.query('DELETE FROM uts.email_start_play_decode_budget');
    await app.query(
      `INSERT INTO uts.email_start_play_decode_budget (budget_day, decodes)
       SELECT DISTINCT day, 1 FROM unnest(ARRAY[${UTC_DAY}, ${PACIFIC_DAY}]) AS day`
    );
    const { rows } = await owner.query<{ missing: number }>(
      `SELECT count(*)::int AS missing FROM unnest(ARRAY[${UTC_DAY}, ${PACIFIC_DAY}]) AS day
       WHERE NOT EXISTS (SELECT 1 FROM uts.email_start_play_decode_budget WHERE budget_day = day)`
    );
    expect(rows).toEqual([{ missing: 0 }]);
    for (const statement of [
      `INSERT INTO uts.email_start_play_decode_budget (budget_day, decodes)
       VALUES (${PACIFIC_DAY} - 1, 1)`,
      `INSERT INTO uts.email_start_play_decode_budget (budget_day, decodes)
       VALUES (${UTC_DAY} + 1, 1)`,
      `UPDATE uts.email_start_play_decode_budget SET decodes = decodes + 2
       WHERE budget_day = ${PACIFIC_DAY}`,
      `UPDATE uts.email_start_play_decode_budget SET decodes = 1 WHERE budget_day = ${UTC_DAY}`,
    ]) {
      expect(await sqlStateOf(() => app.query(statement))).toBe('23514');
    }
    expect(
      (
        await app.query(
          `UPDATE uts.email_start_play_decode_budget SET decodes = decodes + 1
           WHERE budget_day = ${PACIFIC_DAY}`
        )
      ).rowCount
    ).toBe(1);
  });
});

describe('Wave 2 Apple code revocation', () => {
  const CODE_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  type Evidence = {
    subject: string;
    operation?: string;
    type?: string;
    reason?: string;
    mismatchedOperation?: boolean;
  };

  async function insertCode(
    owner: pg.Client,
    accountId: string,
    kind: 'native' | 'consumed' | 'expired' | 'web' | 'third_party'
  ): Promise<Buffer> {
    const code = randomHash();
    if (kind === 'web') {
      await owner.query(
        `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
           browser_session_id, redirect_uri, scopes, code_challenge, auth_time, amr, expires_at)
         VALUES ($1, 'kilo-web', 'first_party', $2, $3, 'https://app.kilo.ai/callback',
           '{gateway:models.read}', $4, now(), '{passkey}', now() + interval '1 minute')`,
        [code, accountId, await insertBrowserSession(owner, accountId), CODE_CHALLENGE]
      );
    } else if (kind === 'third_party') {
      const clientId = `https://client.example.com/${randomUUID()}`;
      await owner.query(
        `INSERT INTO uts.third_party_clients
           (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
         VALUES ($1, 'Example', '{https://client.example.com/callback}', '{}', now(),
           now() + interval '1 hour')`,
        [clientId]
      );
      const consent = await owner.query<{ id: string }>(
        `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
         VALUES ($1, $2, '{gateway:models.read}', $3) RETURNING id`,
        [accountId, clientId, await insertGatePass(owner, accountId, 'third_party_approve')]
      );
      await owner.query(
        `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
           redirect_uri, scopes, code_challenge, auth_time, amr, expires_at, consent_id)
         VALUES ($1, $2, 'third_party', $3, 'https://client.example.com/callback',
           '{gateway:models.read}', $4, now(), '{oauth}', now() + interval '1 minute', $5)`,
        [code, clientId, accountId, CODE_CHALLENGE, consent.rows[0].id]
      );
    } else {
      await owner.query(
        `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
           redirect_uri, scopes, code_challenge, dpop_jkt, auth_time, amr, created_at, expires_at,
           status, consumed_at, grant_id)
         VALUES ($1, 'kilo-cli', 'first_party', $2, 'http://127.0.0.1:4100/callback',
           '{gateway:models.read}', $3, $4, now(), '{passkey}', now() - $5::interval,
           now() - $5::interval + interval '1 minute', $6::uts.code_status,
           CASE WHEN $6 = 'consumed' THEN now() END, CASE WHEN $6 = 'consumed' THEN $7::uuid END)`,
        [
          code,
          accountId,
          CODE_CHALLENGE,
          randomHash(),
          kind === 'expired' ? '2 hours' : '0 seconds',
          kind === 'consumed' ? 'consumed' : 'issued',
          randomUUID(),
        ]
      );
    }
    return code;
  }

  /** The receipt and audit `end-device-sessions` writes, in `app`'s current transaction. */
  async function writeEvidence(app: pg.Client, evidence: Evidence) {
    const operationId = randomUUID();
    await app.query(
      `INSERT INTO uts.subject_operations (operation_id, operation, target, source_version, expires_at)
       VALUES ($1, $2, $3, 1, now() + interval '7 days')`,
      [operationId, evidence.operation ?? 'end_device_sessions', evidence.subject]
    );
    const base = auditEvent();
    const event = {
      ...base,
      type: evidence.type ?? 'ai.kilo.uts.device_sessions.ended',
      data: {
        ...base.data,
        attributes: {
          operationId: evidence.mismatchedOperation ? randomUUID() : operationId,
          reason: evidence.reason ?? 'apple_consent_revoked',
        },
      },
    };
    await app.query(
      `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
       VALUES ($1, $2, $3, $4)`,
      [event.id, event.type, evidence.subject, event]
    );
  }

  /** Deletes `code` as the app, with `evidence` in the same transaction, and commits. */
  async function deleteCode(code: Buffer, evidence?: Evidence) {
    const app = await db.connect('uts_app_a');
    await app.query('BEGIN');
    if (evidence) await writeEvidence(app, evidence);
    expect(
      (await app.query('DELETE FROM uts.authorization_codes WHERE code_hash = $1', [code])).rowCount
    ).toBe(1);
    await app.query('COMMIT');
  }

  async function codeExists(owner: pg.Client, code: Buffer) {
    return (
      (await owner.query('SELECT 1 FROM uts.authorization_codes WHERE code_hash = $1', [code]))
        .rowCount === 1
    );
  }

  type DelegatedCode = {
    code: Buffer;
    accountId: string;
    serviceAccountId: string;
    orgId: string;
  };

  async function insertDelegatedCode(
    owner: pg.Client,
    accountId: string,
    serviceAccountId: string
  ): Promise<DelegatedCode> {
    const code = randomHash();
    const orgId = randomUUID();
    const clientId = `https://client.example.test/${randomUUID()}`;
    await owner.query(
      `INSERT INTO uts.third_party_clients
         (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
       VALUES ($1, 'Example', '{https://client.example.test/callback}', '{}', now(),
         now() + interval '1 hour')`,
      [clientId]
    );
    const consent = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_consents
         (account_id, client_id, scopes, gate_pass_id, org_id, service_account_id)
       VALUES ($1, $2, '{gateway:models.read}', $3, $4, $5) RETURNING id`,
      [
        accountId,
        clientId,
        await insertGatePass(owner, accountId, 'third_party_approve'),
        orgId,
        serviceAccountId,
      ]
    );
    await owner.query(
      `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
         redirect_uri, scopes, org_id, code_challenge, auth_time, amr, expires_at, consent_id,
         service_account_id)
       VALUES ($1, $2, 'third_party', $3, 'https://client.example.test/callback',
         '{gateway:models.read}', $4, $5, now(), '{oauth}', now() + interval '1 minute', $6, $7)`,
      [code, clientId, accountId, orgId, CODE_CHALLENGE, consent.rows[0].id, serviceAccountId]
    );
    return { code, accountId, serviceAccountId, orgId };
  }

  async function writeOrgRemovedAudit(
    app: pg.Client,
    accountId: string,
    orgId: string,
    type = 'ai.kilo.uts.org_member.removed'
  ) {
    const eventId = randomUUID();
    const base = auditEvent(eventId);
    const event = {
      ...base,
      type,
      data: {
        ...base.data,
        classUid: 3001,
        activityId: 99,
        actor: { kind: 'system', id: 'uts' },
        attributes: { org: orgId },
      },
    };
    await app.query(
      `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
       VALUES ($1, $2, $3, $4)`,
      [event.id, event.type, accountId, event]
    );
  }

  async function writeSubjectRevocation(app: pg.Client, subjectId: string) {
    await app.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, now(), now() + interval '10 minutes')`,
      [subjectId]
    );
  }

  async function deleteDelegatedCode(code: Buffer, evidence?: (app: pg.Client) => Promise<void>) {
    const app = await db.connect('uts_app_a');
    await app.query('BEGIN');
    if (evidence) await evidence(app);
    expect(
      (await app.query('DELETE FROM uts.authorization_codes WHERE code_hash = $1', [code])).rowCount
    ).toBe(1);
    await app.query('COMMIT');
  }

  it('commits an issued native code deletion with its Apple device-session evidence', async () => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const code = await insertCode(owner, subject, 'native');
    await deleteCode(code, { subject });
    expect(await codeExists(owner, code)).toBe(false);
  });

  it('commits an issued native code deletion with its SSF signal device-session evidence', async () => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const code = await insertCode(owner, subject, 'native');
    await deleteCode(code, { subject, reason: 'ssf_signal' });
    expect(await codeExists(owner, code)).toBe(false);
  });

  it('still lets a code an hour past expiry go without evidence', async () => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const code = await insertCode(owner, subject, 'expired');
    await deleteCode(code);
    expect(await codeExists(owner, code)).toBe(false);
  });

  it.each<[string, (subject: string, other: string) => Evidence | undefined]>([
    ['no evidence', () => undefined],
    ['evidence of another subject', (_subject, other) => ({ subject: other })],
    ['another reason', subject => ({ subject, reason: 'staff_signout' })],
    ['another audit event', subject => ({ subject, type: 'ai.kilo.uts.browser_sessions.ended' })],
    ['another operation receipt', subject => ({ subject, operation: 'end_browser_sessions' })],
    ['an audit of another operation', subject => ({ subject, mismatchedOperation: true })],
  ])('refuses at commit an issued native code deletion with %s', async (_name, evidenceOf) => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const other = await insertAccount(owner);
    const code = await insertCode(owner, subject, 'native');
    expect(await sqlStateOf(() => deleteCode(code, evidenceOf(subject, other)))).toBe('23514');
    expect(await codeExists(owner, code)).toBe(true);
  });

  it('refuses at commit evidence written by an earlier transaction', async () => {
    const owner = await db.connectAsOwner();
    const subject = await insertAccount(owner);
    const code = await insertCode(owner, subject, 'native');
    await writeEvidence(await db.connect('uts_app_b'), { subject });
    expect(await sqlStateOf(() => deleteCode(code))).toBe('23514');
    expect(await codeExists(owner, code)).toBe(true);
  });

  it.each(['consumed', 'web', 'third_party'] as const)(
    'keeps a %s code despite Apple device-session evidence',
    async kind => {
      const owner = await db.connectAsOwner();
      const subject = await insertAccount(owner);
      const code = await insertCode(owner, subject, kind);
      expect(await sqlStateOf(() => deleteCode(code, { subject }))).toBe('23514');
      expect(await codeExists(owner, code)).toBe(true);
    }
  );

  it('commits a delegated code deletion with the service account organization removal audit', async () => {
    const owner = await db.connectAsOwner();
    const accountId = await insertAccount(owner);
    const serviceAccountId = `bot-sa-${randomUUID()}`;
    const row = await insertDelegatedCode(owner, accountId, serviceAccountId);
    await deleteDelegatedCode(row.code, app =>
      writeOrgRemovedAudit(app, serviceAccountId, row.orgId)
    );
    expect(await codeExists(owner, row.code)).toBe(false);
  });

  it('commits a delegated code deletion with the service account subject revocation row', async () => {
    const owner = await db.connectAsOwner();
    const accountId = await insertAccount(owner);
    const serviceAccountId = `bot-sa-${randomUUID()}`;
    const row = await insertDelegatedCode(owner, accountId, serviceAccountId);
    await deleteDelegatedCode(row.code, app => writeSubjectRevocation(app, serviceAccountId));
    expect(await codeExists(owner, row.code)).toBe(false);
  });

  it.each<[string, (app: pg.Client, row: DelegatedCode) => Promise<void>]>([
    ['no evidence', async () => {}],
    [
      'an organization removal audit for another service account',
      async (app, row) => writeOrgRemovedAudit(app, `bot-sa-${randomUUID()}`, row.orgId),
    ],
    [
      'an organization removal audit for another organization',
      async (app, row) => writeOrgRemovedAudit(app, row.serviceAccountId, randomUUID()),
    ],
    [
      'an audit of another type',
      async (app, row) =>
        writeOrgRemovedAudit(
          app,
          row.serviceAccountId,
          row.orgId,
          'ai.kilo.uts.browser_sessions.ended'
        ),
    ],
    [
      'a subject revocation for another subject',
      async (app, row) => writeSubjectRevocation(app, `bot-sa-${randomUUID()}`),
    ],
  ])('refuses a delegated code deletion at commit with %s', async (_name, evidenceOf) => {
    const owner = await db.connectAsOwner();
    const accountId = await insertAccount(owner);
    const serviceAccountId = `bot-sa-${randomUUID()}`;
    const row = await insertDelegatedCode(owner, accountId, serviceAccountId);
    expect(await sqlStateOf(() => deleteDelegatedCode(row.code, app => evidenceOf(app, row)))).toBe(
      '23514'
    );
    expect(await codeExists(owner, row.code)).toBe(true);
  });

  it('refuses a delegated code deletion with evidence from an earlier transaction', async () => {
    const owner = await db.connectAsOwner();
    const accountId = await insertAccount(owner);
    const serviceAccountId = `bot-sa-${randomUUID()}`;
    const row = await insertDelegatedCode(owner, accountId, serviceAccountId);
    await writeOrgRemovedAudit(await db.connect('uts_app_b'), serviceAccountId, row.orgId);
    expect(await sqlStateOf(() => deleteDelegatedCode(row.code))).toBe('23514');
    expect(await codeExists(owner, row.code)).toBe(true);
  });
});
