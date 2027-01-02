import { env, reset, runInDurableObject } from 'cloudflare:test';
import { asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { afterEach, describe, expect, it } from 'vitest';
import migrations from '../../src/control-plane/sandbox/drizzle/migrations.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  allocation as allocationTable,
  routes as routesTable,
  scopeGrants,
  workspaceDiskAllocation,
  workspaceDiskSnapshots,
} from '../../src/control-plane/sandbox/sqlite-schema.js';

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace }).SANDBOX_CONTROL;

type ColumnSignature = {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
};

const sqliteMaster = sqliteTable('sqlite_master', {
  name: text('name').notNull(),
  type: text('type').notNull(),
});
const migrationLog = sqliteTable('__drizzle_migrations', {
  hash: text('hash').notNull(),
  created_at: integer('created_at').notNull(),
});
type MigrationDb = ReturnType<typeof drizzle>;

const EXPECTED_ALLOCATION_COLUMNS: ColumnSignature[] = [
  { name: 'allocation_id', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'connection_id', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'create_attempt', type: 'integer', notnull: 1, dflt_value: '0', pk: 0 },
  { name: 'create_deadline_at', type: 'integer', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'create_storage_retry_count', type: 'integer', notnull: 1, dflt_value: '0', pk: 0 },
  { name: 'create_storage_retry_paused', type: 'integer', notnull: 1, dflt_value: 'false', pk: 0 },
  { name: 'create_storage_retry_until', type: 'integer', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'first_connect_deadline_at', type: 'integer', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'id', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
  { name: 'last_activity_at', type: 'integer', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'last_frame_at', type: 'integer', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'provider_pin', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'provider_ref', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  {
    name: 'startup_failure_retry_attempts',
    type: 'integer',
    notnull: 1,
    dflt_value: '0',
    pk: 0,
  },
  { name: 'startup_failure_retry_until', type: 'integer', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'state', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
  { name: 'stop_at', type: 'integer', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'stop_attempt', type: 'integer', notnull: 1, dflt_value: null, pk: 0 },
  { name: 'stop_pending', type: 'integer', notnull: 1, dflt_value: null, pk: 0 },
  { name: 'unconfirmed_provider_ref', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'wrapper_id', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
];

const EXPECTED_ROUTES_COLUMNS: ColumnSignature[] = [
  { name: 'attempt_deadline_at', type: 'integer', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'attempt_id', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
  { name: 'billing_failure', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'credential_source', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'environment', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'failure_subtype', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'grant', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'reason', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'repo_key', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
  { name: 'session_id', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
  { name: 'spec', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
  { name: 'state', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
  { name: 'updated_at', type: 'integer', notnull: 1, dflt_value: null, pk: 0 },
];

const CONSOLIDATED_MIGRATION_AT = 1790455891314;
const SCOPE_GRANTS_MIGRATION_AT = 1790793579352;
const REPO_KEY_MIGRATION_AT = 1790860790832;
const ROUTE_ENVIRONMENT_MIGRATION_AT = 1792104724546;
const WORKSPACE_DISK_MIGRATION_AT = 1793713237356;
const CREATE_ATTEMPT_MIGRATION_AT = 1794145671968;
const BILLING_FAILURE_MIGRATION_AT = 1794258032795;
const WORKSPACE_ARTIFACTS_MIGRATION_AT = 1794406959569;
const NETWORK_SECRET_SNAPSHOTS_MIGRATION_AT = 1794934771584;
const COMMIT_READ_SUBTYPE_MIGRATION_AT = 1796209881345;
const CREATE_STORAGE_RETRY_MIGRATION_AT = 1796671364196;
const SANDBOX_WORKSPACE_RUNTIME_MIGRATION_AT = 1796846466529;
const STARTUP_FAILURE_RETRY_MIGRATION_AT = 1797065220349;
const WORKSPACE_SCM_GRANT_MIGRATION_AT = 1797453917992;
const SANDBOX_PROCESS_AND_ORPHAN_INDEXES_MIGRATION_AT = 1797638400000;
const ORPHAN_SIZE_BYTES_MIGRATION_AT = 1797724800000;
const ORPHAN_RESERVATION_EXPIRES_AT_MIGRATION_AT = 1797811200000;

const OLD_FOUR_MIGRATIONS = {
  journal: {
    entries: [
      { idx: 0, when: 1790455891314, tag: '0000_sandbox_control_v2', breakpoints: true },
      { idx: 1, when: 1790457686115, tag: '0001_fantastic_stranger', breakpoints: true },
      { idx: 2, when: 1790463007428, tag: '0002_optimal_demogoblin', breakpoints: true },
      { idx: 3, when: 1790511032804, tag: '0003_unconfirmed_provider_ref', breakpoints: true },
    ],
  },
  migrations: {
    m0000: [
      'CREATE TABLE `allocation` (',
      '  `id` text PRIMARY KEY NOT NULL,',
      '  `state` text NOT NULL,',
      '  `allocation_id` text,',
      '  `connection_id` text,',
      '  `provider_ref` text,',
      '  `wrapper_id` text,',
      '  `last_frame_at` integer,',
      '  `last_activity_at` integer,',
      '  `create_deadline_at` integer,',
      '  `first_connect_deadline_at` integer,',
      '  `stop_attempt` integer NOT NULL,',
      '  `stop_pending` integer NOT NULL,',
      '  `stop_at` integer,',
      '  `provider_pin` text',
      ');',
      '--> statement-breakpoint',
      'CREATE TABLE `routes` (',
      '  `session_id` text PRIMARY KEY NOT NULL,',
      '  `spec` text NOT NULL,',
      '  `state` text NOT NULL,',
      '  `attempt_id` text NOT NULL,',
      '  `attempt_deadline_at` integer,',
      '  `reason` text,',
      '  `updated_at` integer NOT NULL',
      ');',
    ].join('\n'),
    m0001: 'ALTER TABLE `routes` ADD `grant` text;',
    m0002: 'ALTER TABLE `routes` ADD `credential_source` text;',
    m0003: 'ALTER TABLE `allocation` ADD `unconfirmed_provider_ref` text;',
  },
};

function newSandboxStub(): DurableObjectStub<SandboxControlV2> {
  return sandboxes.get(sandboxes.idFromName(`migration_${crypto.randomUUID()}`));
}

function clearSchema(db: MigrationDb): void {
  db.run(sql`DROP TABLE IF EXISTS workspace_scm_grant`);
  db.run(sql`DROP TABLE IF EXISTS workspace_prepare_grant`);
  db.run(sql`DROP TABLE IF EXISTS sandbox_processes`);
  db.run(sql`DROP TABLE IF EXISTS workspace_spec`);
  db.run(sql`DROP TABLE IF EXISTS network_secret_snapshots`);
  db.run(sql`DROP TABLE IF EXISTS workspace_artifact_orphans`);
  db.run(sql`DROP TABLE IF EXISTS workspace_artifacts`);
  db.run(sql`DROP TABLE IF EXISTS workspace_disk_allocation`);
  db.run(sql`DROP TABLE IF EXISTS workspace_disk_snapshots`);
  db.run(sql`DROP TABLE IF EXISTS scope_grants`);
  db.run(sql`DROP TABLE IF EXISTS allocation`);
  db.run(sql`DROP TABLE IF EXISTS routes`);
  db.run(sql`DROP TABLE IF EXISTS __drizzle_migrations`);
}

function appTableNames(db: MigrationDb): string[] {
  return db
    .select({ name: sqliteMaster.name })
    .from(sqliteMaster)
    .where(eq(sqliteMaster.type, 'table'))
    .orderBy(asc(sqliteMaster.name))
    .all()
    .map(row => row.name)
    .filter(name => !name.startsWith('_') && !name.startsWith('sqlite_'));
}

function columnSignatures(db: MigrationDb, table: string): ColumnSignature[] {
  return db
    .select({
      name: sql<string>`name`,
      type: sql<string>`type`,
      notnull: sql<number>`"notnull"`,
      dflt_value: sql<string | null>`dflt_value`,
      pk: sql<number>`pk`,
    })
    .from(sql`pragma_table_info(${table})`)
    .all()
    .map(({ name, type, notnull, dflt_value, pk }) => ({
      name,
      type: type.toLowerCase(),
      notnull,
      dflt_value,
      pk,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function appliedMigrations(db: MigrationDb): { hash: string; created_at: number }[] {
  return db.select().from(migrationLog).orderBy(asc(migrationLog.created_at)).all();
}

afterEach(async () => {
  await reset();
});

describe('sandbox control V2 consolidated migrations', () => {
  it('applies the current migrations to a fresh database', async () => {
    const stub = newSandboxStub();
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      clearSchema(db);

      await migrate(db, migrations);

      expect(appTableNames(db)).toEqual([
        'allocation',
        'network_secret_snapshots',
        'routes',
        'sandbox_processes',
        'scope_grants',
        'workspace_artifact_orphans',
        'workspace_artifacts',
        'workspace_disk_allocation',
        'workspace_disk_snapshots',
        'workspace_prepare_grant',
        'workspace_scm_grant',
        'workspace_spec',
      ]);
      expect(columnSignatures(db, 'allocation')).toEqual(EXPECTED_ALLOCATION_COLUMNS);
      expect(columnSignatures(db, 'routes')).toEqual(EXPECTED_ROUTES_COLUMNS);
      expect(columnSignatures(db, 'workspace_disk_allocation')).toEqual([
        { name: 'data', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'id', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
      ]);
      expect(columnSignatures(db, 'workspace_disk_snapshots')).toEqual([
        { name: 'data', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'workspace_id', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
      ]);
      expect(columnSignatures(db, 'workspace_artifacts')).toEqual([
        { name: 'content_hash', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'content_type', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'object_key', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'relative_path', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
        { name: 'size_bytes', type: 'integer', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'updated_at', type: 'integer', notnull: 1, dflt_value: null, pk: 0 },
      ]);
      expect(columnSignatures(db, 'workspace_artifact_orphans')).toEqual([
        { name: 'object_key', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
        { name: 'queued_at', type: 'integer', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'reservation_expires_at', type: 'integer', notnull: 0, dflt_value: null, pk: 0 },
        { name: 'size_bytes', type: 'integer', notnull: 1, dflt_value: '0', pk: 0 },
      ]);
      expect(columnSignatures(db, 'network_secret_snapshots')).toEqual([
        { name: 'scope_id', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
        { name: 'secrets', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
      ]);
      expect(db.select().from(workspaceDiskAllocation).all()).toEqual([]);
      expect(db.select().from(workspaceDiskSnapshots).all()).toEqual([]);
      expect(columnSignatures(db, 'sandbox_processes').map(column => column.name)).toEqual([
        'allocation_generation',
        'argv_json',
        'cwd',
        'ended_at',
        'error',
        'exit_code',
        'idempotency_key',
        'last_seq',
        'pending_signal',
        'pending_signal_expires_at',
        'pending_signal_request_id',
        'pid',
        'request_sha256',
        'signal',
        'started_at',
        'status',
        'timed_out',
        'updated_at',
      ]);
      expect(columnSignatures(db, 'workspace_prepare_grant')).toEqual([
        { name: 'expires_at', type: 'integer', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'git_host', type: 'text', notnull: 0, dflt_value: null, pk: 0 },
        { name: 'id', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
        { name: 'issued_at', type: 'integer', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'network_secret_names', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'workspace_id', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
      ]);
      expect(columnSignatures(db, 'workspace_scm_grant')).toEqual([
        { name: 'allocation_id', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'expires_at', type: 'integer', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'grant_json', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'id', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
        { name: 'workspace_id', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
      ]);
      expect(columnSignatures(db, 'workspace_spec')).toContainEqual({
        name: 'prepare_spec_json',
        type: 'text',
        notnull: 0,
        dflt_value: null,
        pk: 0,
      });
      expect(columnSignatures(db, 'workspace_spec')).toContainEqual({
        name: 'desired_state',
        type: 'text',
        notnull: 1,
        dflt_value: "'stopped'",
        pk: 0,
      });

      expect(columnSignatures(db, 'scope_grants')).toEqual([
        { name: 'grant', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'id', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
      ]);
      expect(appliedMigrations(db)).toEqual([
        { hash: '', created_at: CONSOLIDATED_MIGRATION_AT },
        { hash: '', created_at: SCOPE_GRANTS_MIGRATION_AT },
        { hash: '', created_at: REPO_KEY_MIGRATION_AT },
        { hash: '', created_at: ROUTE_ENVIRONMENT_MIGRATION_AT },
        { hash: '', created_at: WORKSPACE_DISK_MIGRATION_AT },
        { hash: '', created_at: CREATE_ATTEMPT_MIGRATION_AT },
        { hash: '', created_at: BILLING_FAILURE_MIGRATION_AT },
        { hash: '', created_at: WORKSPACE_ARTIFACTS_MIGRATION_AT },
        { hash: '', created_at: NETWORK_SECRET_SNAPSHOTS_MIGRATION_AT },
        { hash: '', created_at: COMMIT_READ_SUBTYPE_MIGRATION_AT },
        { hash: '', created_at: CREATE_STORAGE_RETRY_MIGRATION_AT },
        { hash: '', created_at: SANDBOX_WORKSPACE_RUNTIME_MIGRATION_AT },
        { hash: '', created_at: STARTUP_FAILURE_RETRY_MIGRATION_AT },
        { hash: '', created_at: WORKSPACE_SCM_GRANT_MIGRATION_AT },
        { hash: '', created_at: SANDBOX_PROCESS_AND_ORPHAN_INDEXES_MIGRATION_AT },
        { hash: '', created_at: ORPHAN_SIZE_BYTES_MIGRATION_AT },
        { hash: '', created_at: ORPHAN_RESERVATION_EXPIRES_AT_MIGRATION_AT },
      ]);
      expect(db.all<{ name: string }>(sql`PRAGMA index_list(sandbox_processes)`)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'sandbox_processes_idempotency_key_idx' }),
          expect.objectContaining({ name: 'sandbox_processes_status_ended_at_idx' }),
          expect.objectContaining({ name: 'sandbox_processes_pending_signal_idx', partial: 1 }),
          expect.objectContaining({
            name: 'sandbox_processes_pending_signal_request_id_idx',
            partial: 1,
          }),
        ])
      );
      expect(db.all<{ name: string }>(sql`PRAGMA index_list(workspace_artifact_orphans)`)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'workspace_artifact_orphans_queued_at_object_key_idx',
          }),
          expect.objectContaining({
            name: 'workspace_artifact_orphans_reservation_expires_at_idx',
            partial: 1,
          }),
        ])
      );
      const applied = appliedMigrations(db);
      await migrate(db, migrations);
      expect(appliedMigrations(db)).toEqual(applied);
    });
  });

  it('skips the consolidated migration but adds the repo key on a database already migrated by the old four, preserving data', async () => {
    const stub = newSandboxStub();
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      clearSchema(db);
      await migrate(db, OLD_FOUR_MIGRATIONS);

      const oldRoutesColumns = columnSignatures(db, 'routes');
      const oldApplied = appliedMigrations(db);
      expect(oldApplied.at(-1)?.created_at).toBe(1790511032804);

      // Raw SQL: the table schema already has `create_attempt`, which the old
      // database lacks.
      db.run(
        sql`INSERT INTO allocation (id, state, stop_attempt, stop_pending, unconfirmed_provider_ref)
            VALUES ('current', 'stopped', 0, 0, '{"fixture":"old-provider-ref"}')`
      );
      // Raw SQL: the table schema already has `repo_key`, which the old database lacks.
      db.run(
        sql`INSERT INTO routes (session_id, spec, state, attempt_id, updated_at, grant, credential_source)
            VALUES ('workspace_old', '{"kind":"old"}', 'routed', 'attempt_old', 111,
                    '{"fixture":"old-grant"}', '{"fixture":"old-credential-source"}')`
      );

      await expect(migrate(db, migrations)).resolves.toBeUndefined();

      expect(appliedMigrations(db).slice(0, oldApplied.length)).toEqual(oldApplied);
      expect(appliedMigrations(db).slice(oldApplied.length)).toEqual([
        { hash: '', created_at: SCOPE_GRANTS_MIGRATION_AT },
        { hash: '', created_at: REPO_KEY_MIGRATION_AT },
        { hash: '', created_at: ROUTE_ENVIRONMENT_MIGRATION_AT },
        { hash: '', created_at: WORKSPACE_DISK_MIGRATION_AT },
        { hash: '', created_at: CREATE_ATTEMPT_MIGRATION_AT },
        { hash: '', created_at: BILLING_FAILURE_MIGRATION_AT },
        { hash: '', created_at: WORKSPACE_ARTIFACTS_MIGRATION_AT },
        { hash: '', created_at: NETWORK_SECRET_SNAPSHOTS_MIGRATION_AT },
        { hash: '', created_at: COMMIT_READ_SUBTYPE_MIGRATION_AT },
        { hash: '', created_at: CREATE_STORAGE_RETRY_MIGRATION_AT },
        { hash: '', created_at: SANDBOX_WORKSPACE_RUNTIME_MIGRATION_AT },
        { hash: '', created_at: STARTUP_FAILURE_RETRY_MIGRATION_AT },
        { hash: '', created_at: WORKSPACE_SCM_GRANT_MIGRATION_AT },
        { hash: '', created_at: SANDBOX_PROCESS_AND_ORPHAN_INDEXES_MIGRATION_AT },
        { hash: '', created_at: ORPHAN_SIZE_BYTES_MIGRATION_AT },
        { hash: '', created_at: ORPHAN_RESERVATION_EXPIRES_AT_MIGRATION_AT },
      ]);
      expect(db.select().from(scopeGrants).all()).toEqual([]);
      expect(columnSignatures(db, 'allocation')).toEqual(EXPECTED_ALLOCATION_COLUMNS);
      expect(columnSignatures(db, 'routes')).toEqual(EXPECTED_ROUTES_COLUMNS);
      expect(columnSignatures(db, 'workspace_disk_allocation')).toEqual([
        { name: 'data', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'id', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
      ]);
      expect(columnSignatures(db, 'workspace_disk_snapshots')).toEqual([
        { name: 'data', type: 'text', notnull: 1, dflt_value: null, pk: 0 },
        { name: 'workspace_id', type: 'text', notnull: 1, dflt_value: null, pk: 1 },
      ]);
      expect(db.select().from(workspaceDiskAllocation).all()).toEqual([]);
      expect(db.select().from(workspaceDiskSnapshots).all()).toEqual([]);

      expect(
        columnSignatures(db, 'routes').filter(
          column =>
            !['repo_key', 'environment', 'billing_failure', 'failure_subtype'].includes(column.name)
        )
      ).toEqual(oldRoutesColumns);
      expect(db.select().from(allocationTable).get()).toMatchObject({
        id: 'current',
        state: 'stopped',
        unconfirmed_provider_ref: '{"fixture":"old-provider-ref"}',
      });
      expect(db.select().from(routesTable).get()).toMatchObject({
        session_id: 'workspace_old',
        attempt_id: 'attempt_old',
        updated_at: 111,
        grant: '{"fixture":"old-grant"}',
        credential_source: '{"fixture":"old-credential-source"}',
        repo_key: null,
        environment: null,
        billing_failure: null,
      });
    });
  });
});
