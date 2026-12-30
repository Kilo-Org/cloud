import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { thirdPartyGrantFamilies } from '../../src/db/schema';
import { revokeThirdPartyFamilies } from '../../src/grants/end';
import {
  auditEvent,
  insertAccount,
  insertAudit,
  insertBotKey,
  insertGatePass,
  loginPassword,
  randomHash,
  sqlStateOf,
} from './harness';
import {
  APP_SELECT_TABLES,
  AUTHORITY_COLUMN_GRANTS,
  AUTHORITY_CREDENTIAL_DELETES,
  INSUFFICIENT_PRIVILEGE,
  OAUTH_COLUMN_GRANTS,
  OAUTH_GUARDED_DELETES,
  READER_VIEWS,
  RETENTION_TABLES,
  SIGN_IN_RETENTION_TABLES,
  db,
  usePrivilegesDatabase,
} from './privileges-helpers';

usePrivilegesDatabase();

describe('role attributes', () => {
  it('enforces the configured statement, idle-in-transaction and transaction limits', async () => {
    const statement = async () => {
      const client = await db.connect('uts_pat_a');
      const started = Date.now();
      expect(await sqlStateOf(() => client.query('SELECT pg_sleep(6)'))).toBe('57014');
      expect(Date.now() - started).toBeGreaterThanOrEqual(4_900);
      expect(Date.now() - started).toBeLessThan(6_000);
    };

    const idleInTransaction = async () => {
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
    };

    const transaction = async () => {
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
    };

    await Promise.all([statement(), idleInTransaction(), transaction()]);
  }, 30_000);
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

describe('app login uts_app_a', () => {
  const login = 'uts_app_a' as 'uts_app_a' | 'uts_app_b';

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

describe('app login uts_app_b', () => {
  const login = 'uts_app_b' as 'uts_app_a' | 'uts_app_b';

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

  it('changes its own password, which the rotation job needs', async () => {
    const app = await db.connect(login);
    await app.query(`ALTER ROLE CURRENT_USER PASSWORD ${pg.escapeLiteral(loginPassword())}`);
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
          'proven_auth_time',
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
          'proven_auth_time',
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
          'resources',
          'authorization_details',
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
        'replaced_by_session_id',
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
        'proven_auth_time',
      ].map(column => app(`uts.browser_sessions(${column})`, 'INSERT')),
      ...['jkt', 'jti', 'expires_at'].map(column => app(`uts.dpop_proofs(${column})`, 'INSERT')),
      ...['issuer', 'client_id', 'jti', 'expires_at', 'feed_entries'].map(column =>
        app(`uts.backchannel_logout_tokens(${column})`, 'INSERT')
      ),
      ...['client_id', 'subject_id', 'sid', 'logout_uri'].map(column =>
        app(`uts.backchannel_logout_outbox(${column})`, 'INSERT')
      ),
      ...[
        'status',
        'attempts',
        'next_attempt_at',
        'claimed_at',
        'claim_id',
        'completed_at',
        'last_error',
      ].map(column => app(`uts.backchannel_logout_outbox(${column})`, 'UPDATE')),
      ...['request_hash', 'client_id', 'params', 'expires_at'].map(column =>
        app(`uts.pushed_authorization_requests(${column})`, 'INSERT')
      ),
      app('uts.pushed_authorization_requests(consumed_at)', 'UPDATE'),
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
      app('uts.worktree_runtime_grants', 'DELETE'),
      app('uts.worktree_runtime_grants(id)', 'UPDATE'),
      app('uts.worktree_runtime_grant_revocations(id)', 'SELECT'),
      app('uts.worktree_runtime_grant_revocations', 'INSERT'),
      app('uts.workspace_sidebar_grant_revocations(id)', 'SELECT'),
      app('uts.workspace_sidebar_grant_revocations(id)', 'INSERT'),
      app('uts.workspace_sidebar_grant_revocations(parent_binding)', 'INSERT'),
      app('uts.workspace_sidebar_grants', 'SELECT'),
      app('uts.workspace_sidebar_grants', 'INSERT'),
      app('uts.workspace_sidebar_grants', 'DELETE'),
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

  it('grants uts_import only UPDATE on org_bot_keys status, flagged_at, and kept columns', async () => {
    const admin = await db.connect();
    const result = await admin.query<{ column_name: string; privilege: string }>(
      `SELECT attribute.attname::text AS column_name, acl.privilege_type::text AS privilege
       FROM pg_attribute AS attribute
       JOIN pg_class AS class ON class.oid = attribute.attrelid
       JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
       CROSS JOIN LATERAL aclexplode(attribute.attacl) AS acl
       JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
       WHERE namespace.nspname = 'uts'
         AND class.relname = 'org_bot_keys'
         AND grantee.rolname = 'uts_import'
         AND acl.privilege_type = 'UPDATE'
       ORDER BY column_name`
    );
    expect(result.rows).toEqual([
      { column_name: 'flagged_at', privilege: 'UPDATE' },
      { column_name: 'kept_at', privilege: 'UPDATE' },
      { column_name: 'kept_by', privilege: 'UPDATE' },
      { column_name: 'status', privilege: 'UPDATE' },
    ]);
  });

  it('refuses uts_import keeping a flagged org bot key even with a matching audit event', async () => {
    const owner = await db.connectAsOwner();
    const importer = await db.connect('uts_import');
    const creator = await insertAccount(owner);
    const keeper = await insertAccount(owner);
    const flaggedKey = async () => {
      const id = await insertBotKey(owner, creator);
      await owner.query(
        `UPDATE uts.org_bot_keys SET status = 'flagged', flagged_at = now() WHERE id = $1`,
        [id]
      );
      return id;
    };
    const forgeKeptAudit = async (botKeyId: string) => {
      const eventId = randomUUID();
      await importer.query(
        `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
         VALUES ($1, 'ai.kilo.uts.bot_key.kept', $2, $3)`,
        [
          eventId,
          keeper,
          auditEvent(eventId, {
            type: 'ai.kilo.uts.bot_key.kept',
            data: {
              classUid: 6003,
              activityId: 3,
              outcome: 'success',
              actor: { kind: 'system', id: 'uts' },
              attributes: { botKeyId },
            },
          }),
        ]
      );
    };

    for (const statement of [
      `UPDATE uts.org_bot_keys SET status = 'kept', kept_at = now(), kept_by = $2 WHERE id = $1`,
      `UPDATE uts.org_bot_keys SET status = 'kept' WHERE id = $1`,
    ]) {
      const key = await flaggedKey();
      await importer.query('BEGIN');
      try {
        await forgeKeptAudit(key);
        const state = await sqlStateOf(() =>
          importer.query(statement, statement.includes('$2') ? [key, keeper] : [key])
        );
        expect(state).toBe(INSUFFICIENT_PRIVILEGE);
      } finally {
        await importer.query('ROLLBACK');
      }
      const { rows } = await owner.query(
        `SELECT status::text AS status, kept_at, kept_by FROM uts.org_bot_keys WHERE id = $1`,
        [key]
      );
      expect(rows).toEqual([{ status: 'flagged', kept_at: null, kept_by: null }]);
    }

    const flagged = await flaggedKey();
    const before = (
      await owner.query<{ flagged_at: Date }>(
        `SELECT flagged_at FROM uts.org_bot_keys WHERE id = $1`,
        [flagged]
      )
    ).rows[0].flagged_at;
    expect(
      await sqlStateOf(() =>
        importer.query('UPDATE uts.org_bot_keys SET flagged_at = now() WHERE id = $1', [flagged])
      )
    ).toBe('23514');
    const after = (
      await owner.query<{ flagged_at: Date }>(
        `SELECT flagged_at FROM uts.org_bot_keys WHERE id = $1`,
        [flagged]
      )
    ).rows[0].flagged_at;
    expect(after).toEqual(before);
  });

  it('re-flags a kept bot key as uts_import and clears kept_at and kept_by', async () => {
    const owner = await db.connectAsOwner();
    const importer = await db.connect('uts_import');
    const creator = await insertAccount(owner);
    const keeper = await insertAccount(owner);
    const key = await insertBotKey(owner, creator);
    await owner.query(
      `UPDATE uts.org_bot_keys
       SET status = 'kept', flagged_at = now() - interval '2 days',
           kept_at = now() - interval '1 day', kept_by = $2
       WHERE id = $1`,
      [key, keeper]
    );
    const before = (
      await owner.query<{ flagged_at: Date }>(
        `SELECT flagged_at FROM uts.org_bot_keys WHERE id = $1`,
        [key]
      )
    ).rows[0].flagged_at;
    await importer.query('BEGIN');
    try {
      const eventId = randomUUID();
      await importer.query(
        `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
         VALUES ($1, 'ai.kilo.uts.bot_key.flagged', $2, $3)`,
        [
          eventId,
          creator,
          auditEvent(eventId, {
            type: 'ai.kilo.uts.bot_key.flagged',
            data: {
              classUid: 6003,
              activityId: 3,
              outcome: 'success',
              actor: { kind: 'system', id: 'uts' },
              attributes: { botKeyId: key },
            },
          }),
        ]
      );
      const updated = await importer.query(
        `UPDATE uts.org_bot_keys SET status = 'flagged', flagged_at = now() WHERE id = $1`,
        [key]
      );
      expect(updated.rowCount).toBe(1);
      await importer.query('COMMIT');
    } catch (error) {
      await importer.query('ROLLBACK');
      throw error;
    }
    const { rows } = await owner.query(
      `SELECT status::text AS status, kept_at, kept_by, flagged_at > $2::timestamptz AS fresh
       FROM uts.org_bot_keys WHERE id = $1`,
      [key, before]
    );
    expect(rows).toEqual([{ status: 'flagged', kept_at: null, kept_by: null, fresh: true }]);
  });

  it('re-flags a long-kept bot key as uts_import and clears kept_at and kept_by', async () => {
    const owner = await db.connectAsOwner();
    const importer = await db.connect('uts_import');
    const creator = await insertAccount(owner);
    const keeper = await insertAccount(owner);
    const key = await insertBotKey(owner, creator);
    await owner.query(
      `UPDATE uts.org_bot_keys
       SET status = 'kept', created_at = now() - interval '40 days',
           flagged_at = now() - interval '30 days',
           kept_at = now() - interval '29 days', kept_by = $2
       WHERE id = $1`,
      [key, keeper]
    );
    const before = (
      await owner.query<{ flagged_at: Date }>(
        `SELECT flagged_at FROM uts.org_bot_keys WHERE id = $1`,
        [key]
      )
    ).rows[0].flagged_at;
    await importer.query('BEGIN');
    try {
      const eventId = randomUUID();
      await importer.query(
        `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
         VALUES ($1, 'ai.kilo.uts.bot_key.flagged', $2, $3)`,
        [
          eventId,
          creator,
          auditEvent(eventId, {
            type: 'ai.kilo.uts.bot_key.flagged',
            data: {
              classUid: 6003,
              activityId: 3,
              outcome: 'success',
              actor: { kind: 'system', id: 'uts' },
              attributes: { botKeyId: key },
            },
          }),
        ]
      );
      const updated = await importer.query(
        `UPDATE uts.org_bot_keys SET status = 'flagged', flagged_at = now() WHERE id = $1`,
        [key]
      );
      expect(updated.rowCount).toBe(1);
      await importer.query('COMMIT');
    } catch (error) {
      await importer.query('ROLLBACK');
      throw error;
    }
    const { rows } = await owner.query(
      `SELECT status::text AS status, kept_at, kept_by,
              flagged_at > $2::timestamptz AS fresh,
              flagged_at > now() - interval '1 minute' AS recent
       FROM uts.org_bot_keys WHERE id = $1`,
      [key, before]
    );
    expect(rows).toEqual([
      { status: 'flagged', kept_at: null, kept_by: null, fresh: true, recent: true },
    ]);
  });

  it.each([
    ['an active bot key', 'active'],
    ['a kept bot key', 'kept'],
  ] as const)(
    're-flags %s with a SET list that clears kept columns as uts_import',
    async (_name, status) => {
      const owner = await db.connectAsOwner();
      const importer = await db.connect('uts_import');
      const creator = await insertAccount(owner);
      const key = await insertBotKey(owner, creator);
      if (status === 'kept') {
        const keeper = await insertAccount(owner);
        await owner.query(
          `UPDATE uts.org_bot_keys
           SET status = 'kept', flagged_at = now() - interval '2 days',
               kept_at = now() - interval '1 day', kept_by = $2
           WHERE id = $1`,
          [key, keeper]
        );
      }
      await importer.query('BEGIN');
      try {
        const eventId = randomUUID();
        await importer.query(
          `INSERT INTO uts.audit_events (event_id, event_type, account_id, event)
           VALUES ($1, 'ai.kilo.uts.bot_key.flagged', $2, $3)`,
          [
            eventId,
            creator,
            auditEvent(eventId, {
              type: 'ai.kilo.uts.bot_key.flagged',
              data: {
                classUid: 6003,
                activityId: 3,
                outcome: 'success',
                actor: { kind: 'system', id: 'uts' },
                attributes: { botKeyId: key },
              },
            }),
          ]
        );
        const updated = await importer.query(
          `UPDATE uts.org_bot_keys
           SET status = 'flagged', flagged_at = now(), kept_by = NULL, kept_at = NULL
           WHERE id = $1`,
          [key]
        );
        expect(updated.rowCount).toBe(1);
        await importer.query('COMMIT');
      } catch (error) {
        await importer.query('ROLLBACK');
        throw error;
      }
      const { rows } = await owner.query(
        `SELECT status::text AS status, kept_at, kept_by FROM uts.org_bot_keys WHERE id = $1`,
        [key]
      );
      expect(rows).toEqual([{ status: 'flagged', kept_at: null, kept_by: null }]);
    }
  );

  it('grants uts_import minimal column privileges to enqueue backchannel logouts on conservative revokes', async () => {
    const admin = await db.connect();
    const colGrants = async (table: string) =>
      (
        await admin.query<{ column_name: string; privilege: string }>(
          `SELECT attribute.attname::text AS column_name, acl.privilege_type::text AS privilege
           FROM pg_attribute AS attribute
           JOIN pg_class AS class ON class.oid = attribute.attrelid
           JOIN pg_namespace AS namespace ON namespace.oid = class.relnamespace
           CROSS JOIN LATERAL aclexplode(attribute.attacl) AS acl
           JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
           WHERE namespace.nspname = 'uts'
             AND class.relname = $1
             AND grantee.rolname = 'uts_import'
           ORDER BY privilege, column_name`,
          [table]
        )
      ).rows;

    expect(await colGrants('third_party_clients')).toEqual([
      { column_name: 'client_id', privilege: 'SELECT' },
      { column_name: 'document', privilege: 'SELECT' },
      { column_name: 'status', privilege: 'SELECT' },
    ]);
    expect(await colGrants('backchannel_logout_outbox')).toEqual([
      { column_name: 'client_id', privilege: 'INSERT' },
      { column_name: 'logout_uri', privilege: 'INSERT' },
      { column_name: 'sid', privilege: 'INSERT' },
      { column_name: 'subject_id', privilege: 'INSERT' },
      { column_name: 'client_id', privilege: 'SELECT' },
      { column_name: 'id', privilege: 'SELECT' },
      { column_name: 'sid', privilege: 'SELECT' },
    ]);
    expect(await colGrants('third_party_grant_families')).toEqual(
      expect.arrayContaining([
        { column_name: 'client_id', privilege: 'SELECT' },
        { column_name: 'scopes', privilege: 'SELECT' },
        { column_name: 'service_account_id', privilege: 'SELECT' },
      ])
    );

    const owner = await db.connectAsOwner();
    const accountId = await insertAccount(owner);
    const logoutUri = 'https://rp.example.com/oidc/backchannel-logout';
    const clientId = `https://rp-${randomUUID().slice(0, 8)}.example.com/client.json`;
    await owner.query(
      `INSERT INTO uts.third_party_clients
         (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at, cache_seconds, status)
       VALUES ($1, 'OIDC RP', ARRAY['https://rp.example.com/cb']::text[], $2::jsonb, now(), now() + interval '1 hour', 3600, 'active')`,
      [
        clientId,
        JSON.stringify({
          client_id: clientId,
          client_name: 'OIDC RP',
          redirect_uris: ['https://rp.example.com/cb'],
          backchannel_logout_uri: logoutUri,
          backchannel_logout_session_required: true,
        }),
      ]
    );
    const gatePassId = await insertGatePass(owner, accountId, 'third_party_approve');
    const {
      rows: [{ id: consentId }],
    } = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, ARRAY['uts:openid', 'uts:openid.email']::text[], $3)
       RETURNING id`,
      [accountId, clientId, gatePassId]
    );
    const {
      rows: [{ id: familyId }],
    } = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_grant_families
         (account_id, client_id, consent_id, scopes, auth_time, amr, expires_at)
       VALUES ($1, $2, $3, ARRAY['uts:openid', 'uts:openid.email']::text[], now(), ARRAY['passkey']::uts.auth_method[], now() + interval '30 days')
       RETURNING id`,
      [accountId, clientId, consentId]
    );

    const importer = await db.connect('uts_import');
    const importStore = new IdentityStore(importer);
    await importStore.transaction(tx =>
      revokeThirdPartyFamilies(
        tx,
        eq(thirdPartyGrantFamilies.id, familyId),
        'account_blocked',
        'conservative'
      )
    );

    const { rows: outbox } = await owner.query<{
      client_id: string;
      subject_id: string;
      sid: string;
      logout_uri: string;
    }>(
      `SELECT client_id, subject_id, sid, logout_uri FROM uts.backchannel_logout_outbox WHERE sid = $1`,
      [familyId]
    );
    expect(outbox).toEqual([
      { client_id: clientId, subject_id: accountId, sid: familyId, logout_uri: logoutUri },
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

  it('restricts import account updates and deletes to imported non-reserved rows', async () => {
    const owner = await db.connectAsOwner();
    const importer = await db.connect('uts_import');
    const email = () => `${randomUUID()}@example.test`;
    const insert = async (id: string, importedAt: Date | null) => {
      const address = email();
      await owner.query(
        'INSERT INTO uts.accounts (id, primary_email, imported_at) VALUES ($1, $2, $3)',
        [id, address, importedAt]
      );
      return address;
    };
    const policies = await owner.query<{
      policyname: string;
      qual: string;
      with_check: string | null;
    }>(
      `SELECT policyname, qual, with_check FROM pg_policies
       WHERE schemaname = 'uts' AND tablename = 'accounts'
         AND policyname IN ('accounts_import_update', 'accounts_import_delete')`
    );
    expect(policies.rows).toHaveLength(2);
    for (const policy of policies.rows) {
      expect(policy.qual).toContain('imported_at IS NOT NULL');
      expect(policy.qual).toContain("!~ '^(uts_|bot-(ci|internal)-)'");
    }
    const updatePolicy = policies.rows.find(row => row.policyname === 'accounts_import_update');
    expect(updatePolicy?.with_check).toContain('imported_at IS NOT NULL');
    expect(updatePolicy?.with_check).toContain("!~ '^(uts_|bot-(ci|internal)-)'");
    expect(
      policies.rows.find(row => row.policyname === 'accounts_import_delete')?.with_check
    ).toBeNull();
    const importedId = randomUUID();
    await insert(importedId, new Date());
    const protectedRows: { id: string; email: string }[] = [];
    for (const [id, importedAt] of [
      [`uts_${randomUUID()}`, new Date()],
      [`bot-ci-${randomUUID()}`, new Date()],
      [`bot-internal-${randomUUID()}`, new Date()],
      [randomUUID(), null],
    ] as const) {
      protectedRows.push({ id, email: await insert(id, importedAt) });
    }

    for (const row of protectedRows) {
      const updated = await importer.query(
        'UPDATE uts.accounts SET primary_email = $1 WHERE id = $2',
        [email(), row.id]
      );
      expect(updated.rowCount).toBe(0);
      const deleted = await importer.query('DELETE FROM uts.accounts WHERE id = $1', [row.id]);
      expect(deleted.rowCount).toBe(0);
      expect(
        (await owner.query('SELECT primary_email FROM uts.accounts WHERE id = $1', [row.id])).rows
      ).toEqual([{ primary_email: row.email }]);
      expect(
        (await importer.query('SELECT id FROM uts.accounts WHERE id = $1', [row.id])).rowCount
      ).toBe(1);
    }

    const updatedAt = new Date();
    const updated = await importer.query('UPDATE uts.accounts SET updated_at = $1 WHERE id = $2', [
      updatedAt,
      importedId,
    ]);
    expect(updated.rowCount).toBe(1);
    expect(
      (await owner.query('SELECT updated_at FROM uts.accounts WHERE id = $1', [importedId])).rows
    ).toEqual([{ updated_at: updatedAt }]);

    const renameState = await sqlStateOf(() =>
      importer.query('UPDATE uts.accounts SET id = $1 WHERE id = $2', [
        `uts_${randomUUID()}`,
        importedId,
      ])
    );
    expect(['42501', '23514']).toContain(renameState);
    expect(
      await sqlStateOf(() => importer.query('DELETE FROM uts.accounts WHERE id = $1', [importedId]))
    ).toBe('23514');

    const app = await db.connect('uts_app_a');
    const native = protectedRows[0];
    const locked = await app.query('SELECT id FROM uts.accounts WHERE id = $1 FOR UPDATE', [
      native.id,
    ]);
    expect(locked.rowCount).toBe(1);
    expect(
      await sqlStateOf(() => app.query('DELETE FROM uts.accounts WHERE id = $1', [native.id]))
    ).toBe('23514');
  });

  it('restricts import receipts and sign-in methods to imported non-reserved accounts', async () => {
    const owner = await db.connectAsOwner();
    const importer = await db.connect('uts_import');
    const email = () => `${randomUUID()}@example.test`;

    const policies = await owner.query<{
      policyname: string;
      permissive: string;
      roles: string[];
    }>(
      `SELECT policyname, permissive, roles::text[] AS roles FROM pg_policies
       WHERE schemaname = 'uts' AND tablename = 'sign_in_methods'
         AND policyname IN (
           'sign_in_methods_use', 'sign_in_methods_authority_remove',
           'sign_in_methods_import_insert', 'sign_in_methods_import_update',
           'sign_in_methods_import_delete'
         )
       ORDER BY policyname`
    );
    expect(policies.rows).toEqual([
      {
        policyname: 'sign_in_methods_authority_remove',
        permissive: 'PERMISSIVE',
        roles: ['uts_app'],
      },
      {
        policyname: 'sign_in_methods_import_delete',
        permissive: 'PERMISSIVE',
        roles: ['uts_import'],
      },
      {
        policyname: 'sign_in_methods_import_insert',
        permissive: 'RESTRICTIVE',
        roles: ['uts_import'],
      },
      {
        policyname: 'sign_in_methods_import_update',
        permissive: 'PERMISSIVE',
        roles: ['uts_import'],
      },
      { policyname: 'sign_in_methods_use', permissive: 'PERMISSIVE', roles: ['uts_app'] },
    ]);
    const receiptsRls = await owner.query<{ relrowsecurity: boolean }>(
      `SELECT c.relrowsecurity FROM pg_class AS c
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = 'uts' AND c.relname = 'account_import_receipts'`
    );
    expect(receiptsRls.rows).toEqual([{ relrowsecurity: true }]);

    type Method = {
      id: string;
      provider: 'google' | 'email';
      subject: string;
      legacy: Buffer | null;
    };
    const addAccount = async (id: string, importedAt: Date | null) => {
      const address = email();
      await owner.query(
        'INSERT INTO uts.accounts (id, primary_email, imported_at) VALUES ($1, $2, $3)',
        [id, address, importedAt]
      );
      const addMethod = async (
        provider: 'google' | 'email',
        subject: string,
        legacy: Buffer | null
      ) => {
        const { rows } = await owner.query<{ id: string }>(
          `INSERT INTO uts.sign_in_methods
             (account_id, provider, provider_subject, verified_email, added_at, legacy_credential_ref)
           VALUES ($1, $2, $3, $4, now(), $5)
           RETURNING id`,
          [id, provider, subject, provider === 'email' ? subject : address, legacy]
        );
        return { id: rows[0]!.id, provider, subject, legacy };
      };
      return {
        id,
        address,
        google: await addMethod('google', `google-${id}`, null),
        emailMethod: await addMethod('email', address, randomHash()),
      };
    };

    const imported = await addAccount(randomUUID(), new Date());
    const otherImported = await addAccount(randomUUID(), new Date());
    const protectedAccounts = [
      await addAccount(randomUUID(), null),
      await addAccount(`uts_${randomUUID()}`, new Date()),
      await addAccount(`bot-ci-${randomUUID()}`, new Date()),
      await addAccount(`bot-internal-${randomUUID()}`, new Date()),
    ];

    const protectedMethods: Method[] = protectedAccounts.flatMap(account => [
      account.google,
      account.emailMethod,
    ]);
    for (const account of protectedAccounts) {
      for (const method of [account.google, account.emailMethod]) {
        expect(
          await sqlStateOf(() =>
            importer.query(
              `INSERT INTO uts.account_import_receipts (account_id, provider, provider_subject, xid)
               VALUES ($1, $2, $3, pg_current_xact_id())`,
              [account.id, method.provider, method.subject]
            )
          )
        ).toBe('42501');
        await owner.query(
          `INSERT INTO uts.account_import_receipts (account_id, provider, provider_subject, xid)
           VALUES ($1, $2, $3, '1'::xid8)`,
          [account.id, method.provider, method.subject]
        );
        const refreshed = await importer.query(
          `UPDATE uts.account_import_receipts SET xid = pg_current_xact_id()
           WHERE account_id = $1 AND provider = $2 AND provider_subject = $3`,
          [account.id, method.provider, method.subject]
        );
        expect(refreshed.rowCount).toBe(0);
        expect(
          (
            await owner.query(
              `SELECT xid::text AS xid FROM uts.account_import_receipts
               WHERE account_id = $1 AND provider = $2 AND provider_subject = $3`,
              [account.id, method.provider, method.subject]
            )
          ).rows
        ).toEqual([{ xid: '1' }]);
      }

      expect(
        await sqlStateOf(() =>
          importer.query(
            `INSERT INTO uts.sign_in_methods
               (account_id, provider, provider_subject, verified_email, added_at)
             VALUES ($1, 'google', $2, $3, now())`,
            [account.id, `insert-${account.id}`, account.address]
          )
        )
      ).toBe('42501');

      for (const method of [account.google, account.emailMethod]) {
        for (const [column, value] of [
          ['verified_email', 'changed@example.test'],
          ['workos_connection_id', 'changed-connection'],
          ['legacy_credential_ref', randomHash()],
        ] as const) {
          const updated = await importer.query(
            `UPDATE uts.sign_in_methods SET ${column} = $1 WHERE id = $2`,
            [value, method.id]
          );
          expect(updated.rowCount).toBe(0);
        }
        const deleted = await importer.query('DELETE FROM uts.sign_in_methods WHERE id = $1', [
          method.id,
        ]);
        expect(deleted.rowCount).toBe(0);
        expect(
          (await owner.query('SELECT id FROM uts.sign_in_methods WHERE id = $1', [method.id]))
            .rowCount
        ).toBe(1);
      }
    }
    expect(protectedMethods).toHaveLength(8);

    expect(
      await sqlStateOf(() =>
        importer.query(
          `INSERT INTO uts.account_import_receipts (account_id, provider, provider_subject, xid)
           VALUES ($1, $2, $3, pg_current_xact_id())`,
          [otherImported.id, imported.google.provider, imported.google.subject]
        )
      )
    ).toBe('42501');

    expect(
      await sqlStateOf(() =>
        importer.query(
          `INSERT INTO uts.account_import_receipts (account_id, provider, provider_subject, xid)
           VALUES ($1, $2, $3, '1'::xid8)`,
          [imported.id, imported.google.provider, imported.google.subject]
        )
      )
    ).toBe('42501');

    await owner.query(
      `INSERT INTO uts.account_import_receipts (account_id, provider, provider_subject, xid)
       VALUES ($1, $2, $3, '1'::xid8)`,
      [imported.id, imported.google.provider, imported.google.subject]
    );
    expect(
      await sqlStateOf(() =>
        importer.query(
          `UPDATE uts.account_import_receipts SET xid = '1'::xid8
           WHERE account_id = $1 AND provider = $2 AND provider_subject = $3`,
          [imported.id, imported.google.provider, imported.google.subject]
        )
      )
    ).toBe('42501');
    const refreshed = await importer.query(
      `INSERT INTO uts.account_import_receipts (account_id, provider, provider_subject, xid)
       VALUES ($1, $2, $3, pg_current_xact_id())
       ON CONFLICT (account_id, provider, provider_subject) DO UPDATE SET xid = excluded.xid`,
      [imported.id, imported.google.provider, imported.google.subject]
    );
    expect(refreshed.rowCount).toBe(1);
    const refreshedAgain = await importer.query(
      `INSERT INTO uts.account_import_receipts (account_id, provider, provider_subject, xid)
       VALUES ($1, $2, $3, pg_current_xact_id())
       ON CONFLICT (account_id, provider, provider_subject) DO UPDATE SET xid = excluded.xid`,
      [imported.id, imported.google.provider, imported.google.subject]
    );
    expect(refreshedAgain.rowCount).toBe(1);

    const updatedRef = randomHash();
    const importerTx = await db.connect('uts_import');
    await importerTx.query('BEGIN');
    const updatedMethod = await importerTx.query(
      `UPDATE uts.sign_in_methods
       SET verified_email = $1, legacy_credential_ref = $2
       WHERE id = $3`,
      ['updated@example.test', updatedRef, imported.google.id]
    );
    expect(updatedMethod.rowCount).toBe(1);
    await importerTx.query(
      `INSERT INTO uts.account_import_receipts (account_id, provider, provider_subject, xid)
       VALUES ($1, $2, $3, pg_current_xact_id())
       ON CONFLICT (account_id, provider, provider_subject) DO UPDATE SET xid = excluded.xid`,
      [imported.id, imported.google.provider, imported.google.subject]
    );
    await importerTx.query('COMMIT');
    expect(
      (
        await owner.query(
          `SELECT verified_email, legacy_credential_ref FROM uts.sign_in_methods WHERE id = $1`,
          [imported.google.id]
        )
      ).rows
    ).toEqual([{ verified_email: 'updated@example.test', legacy_credential_ref: updatedRef }]);

    const bareUpdate = await db.connect('uts_import');
    await bareUpdate.query('BEGIN');
    const bare = await bareUpdate.query(
      'UPDATE uts.sign_in_methods SET legacy_credential_ref = $1 WHERE id = $2',
      [randomHash(), imported.emailMethod.id]
    );
    expect(bare.rowCount).toBe(1);
    expect(await sqlStateOf(() => bareUpdate.query('COMMIT'))).toBe('23514');
    expect(
      (
        await owner.query('SELECT legacy_credential_ref FROM uts.sign_in_methods WHERE id = $1', [
          imported.emailMethod.id,
        ])
      ).rows
    ).toEqual([{ legacy_credential_ref: imported.emailMethod.legacy }]);

    const insertTx = await db.connect('uts_import');
    await insertTx.query('BEGIN');
    await insertTx.query(
      `INSERT INTO uts.web_account_mirrors (subject, source_version, snapshot_hash, deleted)
       VALUES ($1, 1, $2, false)`,
      [imported.id, randomHash()]
    );
    const insertedMethod = await insertTx.query(
      `INSERT INTO uts.sign_in_methods
         (account_id, provider, provider_subject, verified_email, added_at, legacy_credential_ref)
       VALUES ($1, 'google', $2, $3, now(), $4)`,
      [imported.id, `mirror-${imported.id}`, imported.address, randomHash()]
    );
    expect(insertedMethod.rowCount).toBe(1);
    await insertTx.query(
      `INSERT INTO uts.account_import_receipts (account_id, provider, provider_subject, xid)
       VALUES ($1, 'google', $2, pg_current_xact_id())`,
      [imported.id, `mirror-${imported.id}`]
    );
    await insertTx.query('COMMIT');
    expect(
      (
        await owner.query(
          `SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1 AND provider_subject = $2`,
          [imported.id, `mirror-${imported.id}`]
        )
      ).rowCount
    ).toBe(1);
  });
});
