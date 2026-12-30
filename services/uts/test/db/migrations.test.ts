import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DRIZZLE_DIR,
  MIGRATIONS_DIR,
  MigrationStateError,
  type Migration,
  applyMigrations,
  loadMigrations,
} from '../../scripts/migrator';
import { is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from '../../src/db/schema';
import { dropDatabase, waitForNoBackends } from './connection';
import { TestDatabase, insertAccount, randomHash, sqlStateOf } from './harness';

const factoryBindingCatalog = `SELECT
  format_type(atttypid, atttypmod) AS type,
  attnotnull AS required,
  has_column_privilege(attrelid, attnum, 'SELECT') AS read,
  has_column_privilege(attrelid, attnum, 'INSERT') AS insert,
  has_column_privilege(attrelid, attnum, 'UPDATE') AS update
  FROM pg_attribute
  WHERE attrelid = 'uts.workflow_grants'::regclass
    AND attname = 'factory_binding' AND NOT attisdropped`;
const expectedFactoryBinding = [
  { type: 'jsonb', required: false, read: true, insert: true, update: false },
];

let migrations: Migration[];
let builder: TestDatabase | undefined;
const checkpoints = new Map<number, string>();

const checkpointDatabase = (index: number): Promise<TestDatabase> => {
  const template = checkpoints.get(index);
  if (template === undefined) throw new Error(`No migration checkpoint at index ${index}`);
  return TestDatabase.createFromTemplate(template);
};

beforeAll(async () => {
  migrations = await loadMigrations();
  const indices = [
    migrations.findIndex(migration => migration.name.endsWith('_factory_workflow_binding.sql')),
    migrations.findIndex(migration =>
      migration.name.endsWith('_allow_account_erasure_cascade_deletes.sql')
    ),
    migrations.findIndex(migration =>
      migration.name.endsWith('_authority_hold_recovery_required.sql')
    ),
    migrations.findIndex(migration =>
      migration.name.endsWith('_third_party_client_cache_seconds.sql')
    ),
    migrations.findIndex(migration =>
      migration.name.endsWith('_personal_pat_sso_provenance_validate_and_backfill.sql')
    ),
    migrations.findIndex(({ name }) => name.endsWith('_drizzle_baseline.sql')),
  ].filter(index => index > 0);
  const ordered = [...new Set(indices)].sort((a, b) => a - b);
  builder = await TestDatabase.create('empty');
  let applied = 0;
  for (const index of ordered) {
    if (index > applied) {
      const admin = await builder.connect();
      await applyMigrations(admin, migrations.slice(0, index));
      await builder.endConnections();
      await waitForNoBackends(builder.name);
      applied = index;
    }
    const snapshot = await TestDatabase.createFromTemplate(builder.name);
    checkpoints.set(index, snapshot.name);
  }
}, 60_000);

afterAll(async () => {
  for (const template of checkpoints.values()) await dropDatabase(template);
  await builder?.drop();
});

describe('identity-store migrations', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await TestDatabase.create('empty');
  }, 60_000);
  afterAll(async () => {
    await db.drop();
  });

  it('apply to an empty database, and a second run applies nothing', async () => {
    const admin = await db.connect();
    const names = migrations.map(migration => migration.name);

    expect(await applyMigrations(admin, migrations)).toEqual({
      applied: names,
      alreadyApplied: [],
    });
    expect(await applyMigrations(admin, migrations)).toEqual({
      applied: [],
      alreadyApplied: names,
    });

    const tables = await admin.query<{ relname: string }>(
      `SELECT relname FROM pg_class
       WHERE relnamespace = 'uts'::regnamespace AND relkind IN ('r', 'p') AND NOT relispartition
       ORDER BY relname`
    );
    const expected = Object.values(schema)
      .filter(table => is(table, PgTable))
      .map(table => getTableConfig(table).name)
      .sort();
    expect(tables.rows.map(row => row.relname)).toEqual(expected);

    const owners = await admin.query<{ owner: string; count: number }>(
      `SELECT pg_get_userbyid(relowner) AS owner, count(*)::int AS count FROM pg_class
       WHERE relnamespace IN ('uts'::regnamespace, 'uts_read'::regnamespace)
       GROUP BY 1`
    );
    expect(owners.rows.map(row => row.owner)).toEqual(['uts_owner']);

    const app = await db.connect('uts_app_a');
    expect((await app.query(factoryBindingCatalog)).rows).toEqual(expectedFactoryBinding);
  }, 60_000);

  it('retries the Factory binding migration without blocking readers, then applies after contention', async () => {
    const index = migrations.findIndex(migration =>
      migration.name.endsWith('_factory_workflow_binding.sql')
    );
    expect(index).toBeGreaterThan(0);
    const { name } = migrations[index];
    const empty = await checkpointDatabase(index);
    try {
      const admin = await empty.connect();
      await applyMigrations(admin, migrations.slice(0, index));
      const blocker = await empty.connectAsOwner();
      const reader = await empty.connect();
      await reader.query("SET lock_timeout = '250ms'");
      const {
        rows: [migrator],
      } = await admin.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await blocker.query('BEGIN; LOCK TABLE uts.workflow_grants IN ACCESS SHARE MODE');
      const pending = migrations.slice(0, index + 1);
      const blocked = applyMigrations(admin, pending).then(
        result => ({ result }),
        error => ({ error })
      );
      try {
        await vi.waitFor(async () => {
          const { rows } = await reader.query<{ wait_event: string }>(
            'SELECT wait_event FROM pg_stat_activity WHERE pid = $1',
            [migrator.pid]
          );
          expect(['PgSleep', 'relation']).toContain(rows[0]?.wait_event);
        });
        await reader.query('SET ROLE uts_owner');
        expect((await reader.query('SELECT id FROM uts.workflow_grants')).rows).toEqual([]);
        expect(await blocked).toMatchObject({ error: { code: '55P03' } });
        expect(
          (await admin.query('SELECT name FROM uts_migrations.applied WHERE name = $1', [name]))
            .rows
        ).toEqual([]);
        expect(
          await sqlStateOf(() => reader.query('SELECT factory_binding FROM uts.workflow_grants'))
        ).toBe('42703');
      } finally {
        await blocker.query('ROLLBACK');
        await blocked;
      }
      expect(await applyMigrations(admin, pending)).toMatchObject({ applied: [name] });
      const app = await empty.connect('uts_app_a');
      expect((await app.query(factoryBindingCatalog)).rows).toEqual(expectedFactoryBinding);
    } finally {
      await empty.drop();
    }
  }, 60_000);

  it('acquires the trigger tables exclusively with NOWAIT before patching account erasure guards', async () => {
    const index = migrations.findIndex(migration =>
      migration.name.endsWith('_allow_account_erasure_cascade_deletes.sql')
    );
    expect(index).toBeGreaterThan(0);
    const empty = await checkpointDatabase(index);
    try {
      const admin = await empty.connect();
      await applyMigrations(admin, migrations.slice(0, index));
      const blocker = await empty.connectAsOwner();
      await blocker.query('BEGIN; LOCK TABLE uts.sign_in_flows IN ACCESS SHARE MODE');
      const pending = migrations.slice(0, index + 1);
      const blocked = applyMigrations(admin, pending).then(
        result => ({ result }),
        error => ({ error })
      );
      try {
        expect(await blocked).toMatchObject({ error: { code: '55P03' } });
        expect(
          (
            await admin.query('SELECT name FROM uts_migrations.applied WHERE name = $1', [
              migrations[index].name,
            ])
          ).rows
        ).toEqual([]);
      } finally {
        await blocker.query('ROLLBACK');
        await blocked;
      }
      expect(await applyMigrations(admin, pending)).toMatchObject({
        applied: [migrations[index].name],
      });
    } finally {
      await empty.drop();
    }
  }, 60_000);

  it('adds the hold recovery flag without blocking live holds and validates its check later', async () => {
    const addIndex = migrations.findIndex(migration =>
      migration.name.endsWith('_authority_hold_recovery_required.sql')
    );
    const validateIndex = migrations.findIndex(migration =>
      migration.name.endsWith('_validate_authority_hold_recovery_required.sql')
    );
    expect(addIndex).toBeGreaterThan(0);
    expect(validateIndex).toBe(addIndex + 1);
    const empty = await checkpointDatabase(addIndex);
    try {
      const admin = await empty.connect();
      await applyMigrations(admin, migrations.slice(0, addIndex));
      const blocker = await empty.connectAsOwner();
      const reader = await empty.connect();
      await reader.query("SET lock_timeout = '250ms'");
      const {
        rows: [migrator],
      } = await admin.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await blocker.query('BEGIN; LOCK TABLE uts.authority_holds IN ACCESS SHARE MODE');
      const pending = migrations.slice(0, addIndex + 1);
      const blocked = applyMigrations(admin, pending).then(
        result => ({ result }),
        error => ({ error })
      );
      try {
        await vi.waitFor(async () => {
          const { rows } = await reader.query<{ wait_event: string }>(
            'SELECT wait_event FROM pg_stat_activity WHERE pid = $1',
            [migrator.pid]
          );
          expect(['PgSleep', 'relation']).toContain(rows[0]?.wait_event);
        });
        await reader.query('SET ROLE uts_owner');
        expect((await reader.query('SELECT count(*)::int FROM uts.authority_holds')).rows).toEqual([
          { count: 0 },
        ]);
        expect(await blocked).toMatchObject({ error: { code: '55P03' } });
        expect(
          (
            await admin.query('SELECT name FROM uts_migrations.applied WHERE name = $1', [
              migrations[addIndex].name,
            ])
          ).rows
        ).toEqual([]);
        expect(
          await sqlStateOf(() => reader.query('SELECT recovery_required FROM uts.authority_holds'))
        ).toBe('42703');
      } finally {
        await blocker.query('ROLLBACK');
        await blocked;
      }
      expect(await applyMigrations(admin, pending)).toMatchObject({
        applied: [migrations[addIndex].name],
      });
      const owner = await empty.connectAsOwner();
      const checkCatalog = `SELECT convalidated FROM pg_constraint
        WHERE conrelid = 'uts.authority_holds'::regclass
          AND conname = 'authority_holds_recovery_required_check'`;
      expect((await owner.query<{ convalidated: boolean }>(checkCatalog)).rows).toEqual([
        { convalidated: false },
      ]);
      await owner.query('BEGIN; SELECT count(*) FROM uts.authority_holds');
      try {
        expect(await applyMigrations(admin, migrations.slice(0, validateIndex + 1))).toMatchObject({
          applied: [migrations[validateIndex].name],
        });
      } finally {
        await owner.query('ROLLBACK');
      }
      expect((await owner.query<{ convalidated: boolean }>(checkCatalog)).rows).toEqual([
        { convalidated: true },
      ]);
      const account = await insertAccount(owner);
      expect(
        await sqlStateOf(() =>
          owner.query(
            `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
               batch_digest, state, recovery_required)
             VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared', true)`,
            [randomUUID(), account]
          )
        )
      ).toBe('23514');
      const holdId = randomUUID();
      await owner.query(
        `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
           batch_digest, state)
         VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared')`,
        [holdId, account]
      );
      expect(
        (
          await owner.query(
            'SELECT recovery_required FROM uts.authority_holds WHERE intent_id = $1',
            [holdId]
          )
        ).rows
      ).toEqual([{ recovery_required: false }]);
    } finally {
      await empty.drop();
    }
  }, 60_000);

  it('clamps cache_seconds during the third-party client backfill, even past integer range dates', async () => {
    const index = migrations.findIndex(migration =>
      migration.name.endsWith('_third_party_client_cache_seconds.sql')
    );
    expect(index).toBeGreaterThan(0);
    const empty = await checkpointDatabase(index);
    try {
      const admin = await empty.connect();
      await applyMigrations(admin, migrations.slice(0, index));
      const owner = await empty.connectAsOwner();
      await owner.query(
        `INSERT INTO uts.third_party_clients
            (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
           VALUES
            ('https://client.example.test/long/client.json', 'Long', ARRAY['https://client.example.test/cb'],
             '{}'::jsonb, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'::timestamptz + interval '100 years'),
            ('https://client.example.test/short/client.json', 'Short', ARRAY['https://client.example.test/cb'],
             '{}'::jsonb, '2026-01-01T00:00:00Z', '2026-01-01T00:10:00Z'),
            ('https://client.example.test/forever/client.json', 'Forever', ARRAY['https://client.example.test/cb'],
             '{}'::jsonb, '2026-01-01T00:00:00Z', 'infinity'::timestamptz)`
      );
      expect(await applyMigrations(admin, migrations.slice(0, index + 1))).toMatchObject({
        applied: [migrations[index].name],
      });
      const rows = await owner.query<{ client_id: string; cache_seconds: number }>(
        `SELECT client_id, cache_seconds FROM uts.third_party_clients
         WHERE client_id LIKE 'https://client.example.test/%'
         ORDER BY client_id`
      );
      expect(rows.rows).toEqual([
        { client_id: 'https://client.example.test/forever/client.json', cache_seconds: 3600 },
        { client_id: 'https://client.example.test/long/client.json', cache_seconds: 86400 },
        { client_id: 'https://client.example.test/short/client.json', cache_seconds: 600 },
      ]);
    } finally {
      await empty.drop();
    }
  }, 60_000);

  it('backfills personal PAT SSO provenance and validates the SSO shape constraint', async () => {
    const index = migrations.findIndex(migration =>
      migration.name.endsWith('_personal_pat_sso_provenance_validate_and_backfill.sql')
    );
    expect(index).toBeGreaterThan(0);
    const empty = await checkpointDatabase(index);
    try {
      const admin = await empty.connect();
      await applyMigrations(admin, migrations.slice(0, index));
      const owner = await empty.connectAsOwner();
      const shapeCatalog = `SELECT convalidated FROM pg_constraint
        WHERE conrelid = 'uts.personal_access_tokens'::regclass
          AND conname = 'personal_access_tokens_sso_shape'`;
      expect((await owner.query<{ convalidated: boolean }>(shapeCatalog)).rows).toEqual([
        { convalidated: false },
      ]);

      const account = await insertAccount(owner);

      async function insertBrowserSessionFixture(
        sso?: { organizationId: string; connectionId: string },
        revoked = false
      ): Promise<string> {
        const { rows } = await owner.query<{ id: string }>(
          `INSERT INTO uts.browser_sessions
             (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at,
              sso_organization_id, sso_connection_id, status, revoked_at, revoke_reason)
           VALUES ($1, $2, now(), $3, now() + interval '14 days', now() + interval '29 days',
                   $4, $5, $6, $7, $8)
           RETURNING id`,
          [
            account,
            randomHash(),
            sso ? ['sso'] : ['oauth'],
            sso?.organizationId ?? null,
            sso?.connectionId ?? null,
            revoked ? 'revoked' : 'active',
            revoked ? new Date() : null,
            revoked ? 'sign_out' : null,
          ]
        );
        return rows[0].id;
      }

      async function insertDeviceSessionFixture(): Promise<string> {
        const { rows } = await owner.query<{ id: string }>(
          `INSERT INTO uts.device_sessions
             (account_id, client_class, device_label, platform, auth_time, amr)
           VALUES ($1, 'desktop', 'test device', 'linux', now(), '{passkey}')
           RETURNING id`,
          [account]
        );
        return rows[0].id;
      }

      async function insertGatePassFixture(session: {
        browserSessionId?: string;
        deviceSessionId?: string;
      }): Promise<string> {
        const { rows } = await owner.query<{ id: string }>(
          `INSERT INTO uts.gate_passes
             (account_id, browser_session_id, device_session_id, tier, action, satisfied_by,
              passed_at, expires_at, status, consumed_at)
           VALUES ($1, $2, $3, 'b', 'pat_create', '{recent_sign_in}', now(),
                   now() + interval '5 minutes', 'consumed', now())
           RETURNING id`,
          [account, session.browserSessionId ?? null, session.deviceSessionId ?? null]
        );
        return rows[0].id;
      }

      async function insertRefreshGrantFixture(
        deviceSessionId: string,
        sso?: { organizationId: string; connectionId: string },
        revoked = false
      ): Promise<void> {
        await owner.query(
          `INSERT INTO uts.refresh_grants
             (account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
              allowed_scopes, idle_expires_at, expires_at, selected_sso_organization,
              selected_sso_connection, selected_sso_activation, status, revoked_at, revoke_reason)
           VALUES ($1, $2, 'kilo-cli', 'desktop', $3, $4, '{gateway:models.read}',
                   now() + interval '29 days', now() + interval '179 days', $5, $6, $7, $8, $9, $10)`,
          [
            account,
            deviceSessionId,
            randomHash(),
            randomHash(),
            sso?.organizationId ?? null,
            sso?.connectionId ?? null,
            sso ? randomUUID() : null,
            revoked ? 'revoked' : 'active',
            revoked ? new Date() : null,
            revoked ? 'sign_out' : null,
          ]
        );
      }

      async function insertPatFixture(
        name: string,
        gatePassId: string,
        options: {
          orgId?: string;
          revoked?: boolean;
          sso?: { organizationId: string; connectionId: string };
        } = {}
      ): Promise<string> {
        const { rows } = await owner.query<{ id: string }>(
          `INSERT INTO uts.personal_access_tokens
             (account_id, name, token_hash, last_four, audience, scope, org_id, gate_pass_id,
              expires_at, status, revoked_at, revoke_reason, sso_organization_id,
              sso_connection_id)
           VALUES ($1, $2, $3, 'abcd', 'uts', 'uts:probe.read', $4, $5,
                   now() + interval '30 days', $6, $7, $8, $9, $10)
           RETURNING id`,
          [
            account,
            name,
            randomHash(),
            options.orgId ?? null,
            gatePassId,
            options.revoked ? 'revoked' : 'active',
            options.revoked ? new Date() : null,
            options.revoked ? 'user_revoke' : null,
            options.sso?.organizationId ?? null,
            options.sso?.connectionId ?? null,
          ]
        );
        return rows[0].id;
      }

      const browserActive = await insertBrowserSessionFixture({
        organizationId: 'org_browser_active',
        connectionId: 'conn_browser_active',
      });
      const browserRevoked = await insertBrowserSessionFixture(
        { organizationId: 'org_browser_revoked', connectionId: 'conn_browser_revoked' },
        true
      );
      const browserPlain = await insertBrowserSessionFixture();
      await insertPatFixture(
        'browser-active',
        await insertGatePassFixture({ browserSessionId: browserActive })
      );
      await insertPatFixture(
        'browser-revoked-session',
        await insertGatePassFixture({ browserSessionId: browserRevoked })
      );
      await insertPatFixture(
        'browser-non-sso',
        await insertGatePassFixture({ browserSessionId: browserPlain })
      );
      await insertPatFixture(
        'browser-revoked-pat',
        await insertGatePassFixture({ browserSessionId: browserActive }),
        { revoked: true }
      );
      await insertPatFixture(
        'browser-org-bound',
        await insertGatePassFixture({ browserSessionId: browserActive }),
        { orgId: randomUUID() }
      );
      await insertPatFixture(
        'browser-already-sso',
        await insertGatePassFixture({ browserSessionId: browserActive }),
        {
          sso: { organizationId: 'org_browser_existing', connectionId: 'conn_browser_existing' },
        }
      );

      const deviceSingle = await insertDeviceSessionFixture();
      const singleSso = {
        organizationId: 'org_device_single',
        connectionId: 'conn_device_single',
      };
      await insertRefreshGrantFixture(deviceSingle, singleSso);
      await insertRefreshGrantFixture(deviceSingle);
      await insertRefreshGrantFixture(deviceSingle, singleSso, true);
      await insertPatFixture(
        'device-single-active',
        await insertGatePassFixture({ deviceSessionId: deviceSingle })
      );
      await insertPatFixture(
        'device-single-revoked',
        await insertGatePassFixture({ deviceSessionId: deviceSingle }),
        { revoked: true }
      );
      await insertPatFixture(
        'device-single-org-bound',
        await insertGatePassFixture({ deviceSessionId: deviceSingle }),
        { orgId: randomUUID() }
      );

      const deviceAmbiguous = await insertDeviceSessionFixture();
      await insertRefreshGrantFixture(deviceAmbiguous, {
        organizationId: 'org_device_ambiguous',
        connectionId: 'conn_device_ambiguous_a',
      });
      await insertRefreshGrantFixture(deviceAmbiguous, {
        organizationId: 'org_device_ambiguous',
        connectionId: 'conn_device_ambiguous_b',
      });
      await insertPatFixture(
        'device-ambiguous',
        await insertGatePassFixture({ deviceSessionId: deviceAmbiguous })
      );

      const deviceAmbiguousOrg = await insertDeviceSessionFixture();
      await insertRefreshGrantFixture(deviceAmbiguousOrg, {
        organizationId: 'org_device_ambiguous_a',
        connectionId: 'conn_device_shared',
      });
      await insertRefreshGrantFixture(deviceAmbiguousOrg, {
        organizationId: 'org_device_ambiguous_b',
        connectionId: 'conn_device_shared',
      });
      await insertPatFixture(
        'device-ambiguous-org',
        await insertGatePassFixture({ deviceSessionId: deviceAmbiguousOrg })
      );

      const deviceNonSso = await insertDeviceSessionFixture();
      await insertRefreshGrantFixture(deviceNonSso);
      await insertPatFixture(
        'device-non-sso',
        await insertGatePassFixture({ deviceSessionId: deviceNonSso })
      );

      expect(await applyMigrations(admin, migrations.slice(0, index + 1))).toMatchObject({
        applied: [migrations[index].name],
      });
      expect((await owner.query<{ convalidated: boolean }>(shapeCatalog)).rows).toEqual([
        { convalidated: true },
      ]);
      const rows = await owner.query<{
        name: string;
        sso_organization_id: string | null;
        sso_connection_id: string | null;
      }>(
        `SELECT name, sso_organization_id, sso_connection_id
         FROM uts.personal_access_tokens
         WHERE account_id = $1
         ORDER BY name`,
        [account]
      );
      expect(rows.rows).toEqual([
        {
          name: 'browser-active',
          sso_organization_id: 'org_browser_active',
          sso_connection_id: 'conn_browser_active',
        },
        {
          name: 'browser-already-sso',
          sso_organization_id: 'org_browser_existing',
          sso_connection_id: 'conn_browser_existing',
        },
        { name: 'browser-non-sso', sso_organization_id: null, sso_connection_id: null },
        { name: 'browser-org-bound', sso_organization_id: null, sso_connection_id: null },
        { name: 'browser-revoked-pat', sso_organization_id: null, sso_connection_id: null },
        {
          name: 'browser-revoked-session',
          sso_organization_id: 'org_browser_revoked',
          sso_connection_id: 'conn_browser_revoked',
        },
        { name: 'device-ambiguous', sso_organization_id: null, sso_connection_id: null },
        { name: 'device-ambiguous-org', sso_organization_id: null, sso_connection_id: null },
        { name: 'device-non-sso', sso_organization_id: null, sso_connection_id: null },
        {
          name: 'device-single-active',
          sso_organization_id: 'org_device_single',
          sso_connection_id: 'conn_device_single',
        },
        { name: 'device-single-org-bound', sso_organization_id: null, sso_connection_id: null },
        { name: 'device-single-revoked', sso_organization_id: null, sso_connection_id: null },
      ]);

      await insertPatFixture(
        'post-validate-valid-sso',
        await insertGatePassFixture({ browserSessionId: browserActive }),
        {
          sso: { organizationId: 'org_post_validate', connectionId: 'conn_post_validate' },
        }
      );
      const invalidGatePass = await insertGatePassFixture({ browserSessionId: browserActive });
      expect(
        await sqlStateOf(() =>
          owner.query(
            `INSERT INTO uts.personal_access_tokens
               (account_id, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at,
                sso_organization_id, sso_connection_id)
             VALUES ($1, 'post-validate-half-null', $2, 'abcd', 'uts', 'uts:probe.read', $3,
                     now() + interval '30 days', 'org_post_validate', NULL)`,
            [account, randomHash(), invalidGatePass]
          )
        )
      ).toBe('23514');
    } finally {
      await empty.drop();
    }
  }, 60_000);

  it('set the 10-second idle limit for every session and take TEMP from PUBLIC', async () => {
    const admin = await db.connect();
    const settings = await admin.query<{ setconfig: string[] }>(
      `SELECT setconfig FROM pg_db_role_setting
       WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND setrole = 0`
    );
    expect(settings.rows).toEqual([{ setconfig: ['idle_in_transaction_session_timeout=10s'] }]);
    const show = await admin.query<{ idle_in_transaction_session_timeout: string }>(
      'SHOW idle_in_transaction_session_timeout'
    );
    expect(show.rows[0].idle_in_transaction_session_timeout).toBe('10s');

    const app = await db.connect('uts_app_a');
    expect(await sqlStateOf(() => app.query('CREATE TEMP TABLE scratch (id int)'))).toBe('42501');
  });

  it('stop when an applied migration changed', async () => {
    const admin = await db.connect();
    const changed = migrations.map((migration, index) =>
      index === migrations.length - 1 ? { ...migration, checksum: '0'.repeat(64) } : migration
    );
    await expect(applyMigrations(admin, changed)).rejects.toThrow(
      new MigrationStateError(`Migration ${migrations.at(-1)?.name} changed after it was applied`)
    );
  });

  it('stop when an applied migration has no file', async () => {
    const admin = await db.connect();
    await expect(applyMigrations(admin, migrations.slice(0, -1))).rejects.toThrow(/has no file/);
  });

  it('stop when a new file sorts before an applied one', async () => {
    const admin = await db.connect();
    const inserted: Migration = { name: '0001_aaa_inserted.sql', sql: 'SELECT 1', checksum: 'x' };
    const withInserted = [...migrations, inserted].sort((a, b) => a.name.localeCompare(b.name));
    await expect(applyMigrations(admin, withInserted)).rejects.toThrow(/sorts before/);
  });

  it('refuses to write once the approved window has ended, before the first migration', async () => {
    const admin = await db.connect();
    const pending: Migration = {
      name: '9999_after_window.sql',
      sql: 'CREATE TABLE uts_migrations.after_window (id int);',
      checksum: 'w',
    };
    await expect(
      applyMigrations(admin, [...migrations, pending], () => true, Date.now() - 1_000)
    ).rejects.toThrow(/window has ended/);
    const state = await admin.query<{ table: string | null; recorded: boolean }>(
      `SELECT to_regclass('uts_migrations.after_window')::text AS table,
              EXISTS (SELECT 1 FROM uts_migrations.applied WHERE name = '9999_after_window.sql') AS recorded`
    );
    expect(state.rows[0]).toEqual({ table: null, recorded: false });
  });

  it('rechecks the approved window between migrations, keeping earlier commits', async () => {
    const admin = await db.connect();
    const first: Migration = {
      name: '9998_first_in_window.sql',
      // Runs well past the 50 ms window below, so the recheck before the second
      // migration transaction is what must refuse it.
      sql: 'SELECT pg_sleep(0.3); CREATE TABLE uts_migrations.first_in_window (id int);',
      checksum: 'v',
    };
    const second: Migration = {
      name: '9999_second_after_window.sql',
      sql: 'CREATE TABLE uts_migrations.second_after_window (id int);',
      checksum: 'u',
    };
    try {
      await expect(
        applyMigrations(admin, [...migrations, first, second], () => true, Date.now() + 50)
      ).rejects.toThrow(/window has ended/);
      const state = await admin.query<{ first: string | null; second: string | null }>(
        `SELECT to_regclass('uts_migrations.first_in_window')::text AS first,
                to_regclass('uts_migrations.second_after_window')::text AS second`
      );
      // Timing decides whether the first committed; the second never applies past the window.
      expect(state.rows[0]?.second).toBeNull();
    } finally {
      await admin.query('DROP TABLE IF EXISTS uts_migrations.first_in_window');
      await admin.query(
        "DELETE FROM uts_migrations.applied WHERE name = '9998_first_in_window.sql'"
      );
    }
  });

  it('roll back a failing migration and record nothing', async () => {
    const admin = await db.connect();
    const failing: Migration = {
      name: '9999_failing.sql',
      sql: 'CREATE TABLE uts_migrations.partial (id int); SELECT 1 / 0;',
      checksum: 'y',
    };
    await expect(applyMigrations(admin, [...migrations, failing])).rejects.toThrow(
      /division by zero/
    );
    const state = await admin.query<{ table: string | null; recorded: boolean }>(
      `SELECT to_regclass('uts_migrations.partial')::text AS table,
              EXISTS (SELECT 1 FROM uts_migrations.applied WHERE name = '9999_failing.sql') AS recorded`
    );
    expect(state.rows[0]).toEqual({ table: null, recorded: false });
  });

  it('reject a file name outside NNNN_name.sql', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'uts-migrations-'));
    try {
      await writeFile(path.join(dir, 'roles.sql'), 'SELECT 1');
      await expect(loadMigrations(dir)).rejects.toThrow(/does not match/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('rejects two files with the same migration number', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'uts-migrations-'));
    try {
      await writeFile(path.join(dir, '0045_first.sql'), 'SELECT 1');
      await writeFile(path.join(dir, '0045_second.sql'), 'SELECT 2');
      await expect(loadMigrations(dir)).rejects.toThrow(/More than one migration uses number 0045/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe('one ledger across the Drizzle baseline', () => {
  it('upgrades populated legacy data, applies a journal entry, and rolls back only the failing file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'uts-drizzle-rehearsal-'));
    let db: TestDatabase | undefined;
    try {
      await mkdir(path.join(dir, 'meta'));
      for (const file of ['0000_baseline.sql', 'meta/0000_snapshot.json']) {
        await copyFile(path.join(DRIZZLE_DIR, file), path.join(dir, file));
      }
      const entries = ['0000_baseline', '0001_fixture', '0002_failure'].map((tag, idx) => ({
        tag,
        idx,
        when: idx + 1,
        version: '7',
        breakpoints: true,
      }));
      await writeFile(
        path.join(dir, 'meta', '_journal.json'),
        JSON.stringify({
          version: '7',
          dialect: 'postgresql',
          entries,
        })
      );
      await writeFile(
        path.join(dir, '0001_fixture.sql'),
        `
        CREATE TABLE uts.drizzle_rehearsal (id integer PRIMARY KEY);--> statement-breakpoint
        GRANT SELECT ON uts.drizzle_rehearsal TO uts_app;
      `
      );
      const failing = path.join(dir, '0002_failure.sql');
      await writeFile(
        failing,
        `
        ALTER TABLE uts.drizzle_rehearsal ADD COLUMN partial integer;
        --> statement-breakpoint
        SELECT 1 / 0;
      `
      );
      const manifest = await loadMigrations(MIGRATIONS_DIR, dir);
      const baseline = manifest.findIndex(({ name }) => name.endsWith('_drizzle_baseline.sql'));
      expect(baseline).toBeGreaterThan(0);
      const rehearsalDb = await checkpointDatabase(baseline);
      db = rehearsalDb;
      const admin = await rehearsalDb.connect();
      const owner = await rehearsalDb.connectAsOwner();
      const account = await insertAccount(owner);
      await expect(applyMigrations(admin, manifest)).rejects.toThrow('division by zero');
      const { rows } = await admin.query(`
        SELECT name FROM uts_migrations.applied WHERE name LIKE 'drizzle/%' ORDER BY name
      `);
      expect(rows).toEqual([{ name: 'drizzle/0001_fixture.sql' }]);
      await expect(applyMigrations(admin, manifest.slice(0, baseline + 1))).rejects.toThrow(
        'Applied migration drizzle/0001_fixture.sql has no file'
      );
      await writeFile(
        failing,
        `
        ALTER TABLE uts.drizzle_rehearsal ADD COLUMN partial integer;
        --> statement-breakpoint
        /* outer /* nested */ comment */ ; COMMIT;
      `
      );
      await expect(
        applyMigrations(admin, await loadMigrations(MIGRATIONS_DIR, dir))
      ).rejects.toThrow('Drizzle migrations may not control transactions');
      const app = await rehearsalDb.connect('uts_app_a');
      expect(
        (await app.query('SELECT id FROM uts.accounts WHERE id = $1', [account])).rows
      ).toEqual([{ id: account }]);
      expect((await app.query('SELECT id FROM uts.drizzle_rehearsal')).rows).toEqual([]);
      expect(await sqlStateOf(() => app.query('SELECT partial FROM uts.drizzle_rehearsal'))).toBe(
        '42703'
      );
      expect(
        await sqlStateOf(() => app.query('INSERT INTO uts.drizzle_rehearsal VALUES (1)'))
      ).toBe('42501');
      expect(
        (
          await owner.query(`
        SELECT relowner::regrole::text AS owner FROM pg_class WHERE oid = 'uts.drizzle_rehearsal'::regclass
      `)
        ).rows
      ).toEqual([{ owner: 'uts_owner' }]);
      await writeFile(path.join(dir, '0000_baseline.sql'), 'SELECT 1;');
      await expect(loadMigrations(MIGRATIONS_DIR, dir)).rejects.toThrow(
        'The Drizzle baseline artifact does not match its marker'
      );
    } finally {
      await db?.drop();
      await rm(dir, { recursive: true });
    }
  });
});
