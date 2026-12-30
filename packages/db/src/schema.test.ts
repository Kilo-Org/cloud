import { afterAll, afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import * as fs from 'fs';
import * as path from 'path';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as schema from './schema';
import { SCHEMA_CHECK_ENUMS } from './schema';
import { createDrizzleClient } from './client';
import { computeDatabaseUrl } from './database-url';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassCadence,
  KiloPassIssuanceSource,
  KiloPassPaymentProvider,
  KiloPassTier,
  UserDeletionCloudSubjectResolution,
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from './schema-types';

const schemaTestDb = createDrizzleClient({
  connectionString: computeDatabaseUrl(),
  poolConfig: { application_name: 'db-schema-test', max: 1 },
});

afterAll(async () => {
  await schemaTestDb.pool.end();
});

describe('kilocode_users pepper default', () => {
  it('gives a new account a pepper so a rotation revokes every token it can mint', async () => {
    const pepperUserId = `oauth/schema-pepper-${crypto.randomUUID()}`;
    try {
      const [user] = await schemaTestDb.db
        .insert(schema.kilocode_users)
        .values({
          id: pepperUserId,
          google_user_email: `${pepperUserId}@example.com`,
          google_user_name: 'Schema pepper test',
          google_user_image_url: '',
          stripe_customer_id: `cus_${crypto.randomUUID()}`,
        })
        .returning();
      expect(user.api_token_pepper).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
      );
    } finally {
      await schemaTestDb.db
        .delete(schema.kilocode_users)
        .where(eq(schema.kilocode_users.id, pepperUserId));
    }
  });
});

describe('cloud agent stacked workspace schema', () => {
  let userId: string;
  let otherUserId: string;
  let organizationId: string;
  let otherOrganizationId: string;

  beforeEach(async () => {
    userId = `oauth/schema-sidebar-${crypto.randomUUID()}`;
    otherUserId = `oauth/schema-sidebar-${crypto.randomUUID()}`;
    organizationId = crypto.randomUUID();
    otherOrganizationId = crypto.randomUUID();
    await schemaTestDb.db.insert(schema.kilocode_users).values(
      [userId, otherUserId].map(id => ({
        id,
        google_user_email: `${id}@example.com`,
        google_user_name: 'Sidebar schema test',
        google_user_image_url: '',
        stripe_customer_id: `cus_${crypto.randomUUID()}`,
      }))
    );
    await schemaTestDb.db.insert(schema.organizations).values([
      { id: organizationId, name: 'Sidebar schema organization' },
      { id: otherOrganizationId, name: 'Other sidebar schema organization' },
    ]);
  });

  afterEach(async () => {
    await schemaTestDb.db
      .delete(schema.cloud_agent_worktrees)
      .where(inArray(schema.cloud_agent_worktrees.kilo_user_id, [userId, otherUserId]));
    await schemaTestDb.db
      .delete(schema.kilocode_users)
      .where(inArray(schema.kilocode_users.id, [userId, otherUserId]));
    await schemaTestDb.db
      .delete(schema.organizations)
      .where(inArray(schema.organizations.id, [organizationId, otherOrganizationId]));
  });

  it('defaults worktrees to version 1 and preserves version 2 on tombstones', async () => {
    const [legacy, workspace] = await schemaTestDb.db
      .insert(schema.cloud_agent_worktrees)
      .values([
        { worktree_id: `worktree_${crypto.randomUUID()}`, kilo_user_id: userId },
        { worktree_id: `worktree_${crypto.randomUUID()}`, kilo_user_id: userId, version: 2 },
      ])
      .returning();
    expect(legacy?.version).toBe(1);
    if (!workspace) throw new Error('Missing workspace after insert');
    const [tombstone] = await schemaTestDb.db
      .update(schema.cloud_agent_worktrees)
      .set({
        deletion_started_at: sql`now()`,
        deletion_completed_at: sql`now()`,
      })
      .where(eq(schema.cloud_agent_worktrees.worktree_id, workspace.worktree_id))
      .returning();
    expect(tombstone?.version).toBe(2);
  });

  it('nulls a deleted worktree parent without losing the child base or sidebar position', async () => {
    const parentId = `workspace_${crypto.randomUUID()}`;
    const childId = `workspace_${crypto.randomUUID()}`;
    const baseSha = 'a'.repeat(40);
    await schemaTestDb.db.insert(schema.cloud_agent_worktrees).values({
      worktree_id: parentId,
      kilo_user_id: userId,
    });
    const [child] = await schemaTestDb.db
      .insert(schema.cloud_agent_worktrees)
      .values({
        worktree_id: childId,
        kilo_user_id: userId,
        parent_worktree_id: parentId,
        base_branch: 'feature/parent',
        base_sha: baseSha,
        sidebar_position: 'a0',
      })
      .returning();
    expect(child).toMatchObject({ parent_worktree_id: parentId });
    await expect(
      schemaTestDb.db.insert(schema.cloud_agent_worktrees).values({
        worktree_id: `workspace_${crypto.randomUUID()}`,
        kilo_user_id: userId,
        parent_worktree_id: `workspace_${crypto.randomUUID()}`,
      })
    ).rejects.toMatchObject({ cause: { code: '23503' } });

    await schemaTestDb.db
      .delete(schema.cloud_agent_worktrees)
      .where(eq(schema.cloud_agent_worktrees.worktree_id, parentId));
    const children = await schemaTestDb.db
      .select()
      .from(schema.cloud_agent_worktrees)
      .where(eq(schema.cloud_agent_worktrees.worktree_id, childId));
    expect(children).toEqual([
      expect.objectContaining({
        parent_worktree_id: null,
        base_branch: 'feature/parent',
        base_sha: baseSha,
        sidebar_position: 'a0',
      }),
    ]);
  });

  it('defaults user settings to manual order and no overrides, with one row per user', async () => {
    const settings = await schemaTestDb.db
      .insert(schema.cloud_agent_user_settings)
      .values([{ kilo_user_id: userId }, { kilo_user_id: otherUserId, workspace_order: 'created' }])
      .returning();
    expect(settings).toEqual([
      expect.objectContaining({ workspace_order: 'manual', builtin_agents: {} }),
      expect.objectContaining({ workspace_order: 'created', builtin_agents: {} }),
    ]);
    await expect(
      schemaTestDb.db.insert(schema.cloud_agent_user_settings).values({ kilo_user_id: userId })
    ).rejects.toMatchObject({ cause: { code: '23505' } });
    await expect(
      schemaTestDb.db.execute(sql`
        UPDATE cloud_agent_user_settings SET workspace_order = 'invalid'
        WHERE kilo_user_id = ${userId}
      `)
    ).rejects.toMatchObject({
      cause: { constraint: 'cloud_agent_user_settings_workspace_order_check' },
    });
  });

  it('defaults manual folders and scopes smart preset uniqueness by owner and organization', async () => {
    const manualFolders = await schemaTestDb.db
      .insert(schema.cloud_agent_workspace_folders)
      .values([
        { kilo_user_id: userId, name: 'Manual one', position: 0 },
        { kilo_user_id: userId, name: 'Manual two', position: 1 },
      ])
      .returning();
    for (const folder of manualFolders) {
      expect(folder).toMatchObject({ kind: 'manual', smart_preset: null, sort_mode: 'manual' });
    }
    const smartFolder = {
      kilo_user_id: userId,
      name: 'Needs you',
      position: 2,
      kind: 'smart',
      smart_preset: 'needs_you',
    } as const;
    const smartFolders = await schemaTestDb.db
      .insert(schema.cloud_agent_workspace_folders)
      .values([
        smartFolder,
        { ...smartFolder, organization_id: organizationId },
        { ...smartFolder, organization_id: otherOrganizationId },
        { ...smartFolder, kilo_user_id: otherUserId, organization_id: organizationId },
        { ...smartFolder, kilo_user_id: otherUserId },
        { ...smartFolder, smart_preset: 'in_review', sort_mode: 'created' },
        { ...smartFolder, smart_preset: 'done', sort_mode: 'activity' },
      ])
      .returning();
    expect(smartFolders).toHaveLength(7);
    for (const scope of [null, organizationId]) {
      await expect(
        schemaTestDb.db
          .insert(schema.cloud_agent_workspace_folders)
          .values({ ...smartFolder, organization_id: scope })
      ).rejects.toMatchObject({ cause: { code: '23505' } });
    }
  });

  it.each([
    ['invalid', null, 'manual', 'kind'],
    ['manual', 'needs_you', 'manual', 'smart_preset'],
    ['smart', null, 'manual', 'smart_preset'],
    ['smart', 'invalid', 'manual', 'smart_preset'],
    ['manual', null, 'invalid', 'sort_mode'],
  ])('rejects folder kind=%s preset=%s sort=%s', async (kind, preset, sort, constraint) => {
    await expect(
      schemaTestDb.db.execute(sql`
        INSERT INTO cloud_agent_workspace_folders
          (kilo_user_id, name, position, kind, smart_preset, sort_mode)
        VALUES (${userId}, 'Invalid folder', 0, ${kind}, ${preset}, ${sort})
      `)
    ).rejects.toMatchObject({
      cause: { constraint: `cloud_agent_workspace_folders_${constraint}_check` },
    });
  });
});

it('migration 0345 preserves retry safety around its concurrent indexes', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0345_cloud_agent_stacked_workspaces.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  const commitPosition = statements.indexOf('COMMIT;');
  expect(statements.slice(commitPosition, commitPosition + 11)).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_cli_sessions_v2_user_activity";',
    'DROP INDEX CONCURRENTLY IF EXISTS "UQ_cloud_agent_workspace_folders_smart_preset";',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_cloud_agent_worktrees_parent_worktree_id";',
    'CREATE INDEX CONCURRENTLY "IDX_cli_sessions_v2_user_activity" ON "cli_sessions_v2" USING btree ("kilo_user_id",coalesce("last_activity_at", "created_at"));',
    expect.stringMatching(
      /^CREATE UNIQUE INDEX CONCURRENTLY "UQ_cloud_agent_workspace_folders_smart_preset" /
    ),
    'CREATE INDEX CONCURRENTLY "IDX_cloud_agent_worktrees_parent_worktree_id" ON "cloud_agent_worktrees" USING btree ("parent_worktree_id") WHERE "cloud_agent_worktrees"."parent_worktree_id" is not null;',
    'RESET statement_timeout;',
    'BEGIN;',
    expect.stringContaining('cloud_agent_workspace_folders_kind_check'),
  ]);
  expect(statements[0]).toContain(
    "IF to_regclass('public.cloud_agent_user_settings') IS NULL THEN"
  );
  expect(statements[0]).toContain('CREATE TABLE "cloud_agent_user_settings"');
  expect(statements[0]).toContain('ADD COLUMN "base_sha" text;');
  expect(statements[0]).toMatch(/END IF;\s*END \$\$;$/);
});

it('migration 0578 adds retry-safe concurrent effective-date indexes on security_audit_log', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0578_security_audit_log_effective_at_indexes.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_security_audit_log_org_effective_at";',
    'CREATE INDEX CONCURRENTLY "IDX_security_audit_log_org_effective_at" ON "security_audit_log" USING btree ("owned_by_organization_id",COALESCE("occurred_at", "created_at"),"id") WHERE "security_audit_log"."owned_by_organization_id" IS NOT NULL;',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_security_audit_log_user_effective_at";',
    'CREATE INDEX CONCURRENTLY "IDX_security_audit_log_user_effective_at" ON "security_audit_log" USING btree ("owned_by_user_id",COALESCE("occurred_at", "created_at"),"id") WHERE "security_audit_log"."owned_by_user_id" IS NOT NULL;',
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const snapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0578_snapshot.json'), 'utf8')
  ) as { tables: Record<string, { indexes: Record<string, unknown> }> };
  const indexes = snapshot.tables['public.security_audit_log']?.indexes;
  expect(indexes?.['IDX_security_audit_log_org_effective_at']).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: `"security_audit_log"."owned_by_organization_id" IS NOT NULL`,
  });
  expect(indexes?.['IDX_security_audit_log_user_effective_at']).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: `"security_audit_log"."owned_by_user_id" IS NOT NULL`,
  });
});

it('migration 0580 adds retry-safe concurrent auto-dismiss candidate indexes', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0580_security_findings_auto_dismiss_candidates_indexes.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  const predicate = (ownerColumn: string) =>
    `"security_findings"."status" = 'open' AND "security_findings"."analysis_status" = 'completed' AND ("security_findings"."analysis"->'triage'->>'suggestedAction') = 'dismiss' AND "security_findings"."${ownerColumn}" IS NOT NULL`;

  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_org_auto_dismiss_candidates";',
    `CREATE INDEX CONCURRENTLY "idx_security_findings_org_auto_dismiss_candidates" ON "security_findings" USING btree ("owned_by_organization_id","id") WHERE ${predicate('owned_by_organization_id')};`,
    'DROP INDEX CONCURRENTLY IF EXISTS "idx_security_findings_user_auto_dismiss_candidates";',
    `CREATE INDEX CONCURRENTLY "idx_security_findings_user_auto_dismiss_candidates" ON "security_findings" USING btree ("owned_by_user_id","id") WHERE ${predicate('owned_by_user_id')};`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const snapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0580_snapshot.json'), 'utf8')
  ) as { tables: Record<string, { indexes: Record<string, unknown> }> };
  const indexes = snapshot.tables['public.security_findings']?.indexes;
  expect(indexes?.['idx_security_findings_org_auto_dismiss_candidates']).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: predicate('owned_by_organization_id'),
  });
  expect(indexes?.['idx_security_findings_user_auto_dismiss_candidates']).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: predicate('owned_by_user_id'),
  });
});

const PLATFORM_ACCESS_TOKEN_CREDENTIALS_INTEGRATION_INDEX =
  'IDX_platform_access_token_credentials_platform_integration_id';

it('migration 0583 adds retry-safe non-partial platform_access_token_credentials platform_integration_id index', () => {
  const migration = fs.readFileSync(
    path.join(
      __dirname,
      'migrations/0583_platform_access_token_credentials_integration_id_index.sql'
    ),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${PLATFORM_ACCESS_TOKEN_CREDENTIALS_INTEGRATION_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${PLATFORM_ACCESS_TOKEN_CREDENTIALS_INTEGRATION_INDEX}" ON "platform_access_token_credentials" USING btree ("platform_integration_id");`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const tableConfig = getTableConfig(schema.platform_access_token_credentials);
  const indexes = new Map(tableConfig.indexes.map(index => [index.config.name, index]));
  const integrationIndex = indexes.get(PLATFORM_ACCESS_TOKEN_CREDENTIALS_INTEGRATION_INDEX);
  expect(integrationIndex).toBeDefined();
  if (!integrationIndex) throw new Error('missing platform integration index');
  expect(integrationIndex.config.unique).toBe(false);
  expect(integrationIndex.config.concurrently).toBe(true);
  expect(integrationIndex.config.where).toBeUndefined();
  expect(
    integrationIndex.config.columns.map(column =>
      typeof (column as { name?: unknown }).name === 'string'
        ? (column as { name: string }).name
        : dialect.sqlToQuery(column as SQL).sql
    )
  ).toEqual(['platform_integration_id']);

  // Existing partial unique indexes leading with the same column remain intact.
  expect(
    indexes.get('UQ_platform_access_token_credentials_integration_level')?.config
  ).toMatchObject({ unique: true });
  expect(indexes.get('UQ_platform_access_token_credentials_resource')?.config).toMatchObject({
    unique: true,
  });

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0583_platform_access_token_credentials_integration_id_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(583);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0582_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0583_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  expect(
    currentSnapshot.tables['public.platform_access_token_credentials']?.indexes[
      PLATFORM_ACCESS_TOKEN_CREDENTIALS_INTEGRATION_INDEX
    ]
  ).toEqual({
    name: PLATFORM_ACCESS_TOKEN_CREDENTIALS_INTEGRATION_INDEX,
    columns: [
      { expression: 'platform_integration_id', isExpression: false, asc: true, nulls: 'last' },
    ],
    isUnique: false,
    concurrently: true,
    method: 'btree',
    with: {},
  });
});

it('migration 0588 adds retry-safe concurrent deletion queue list and summary indexes', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0588_user_deletion_queue_indexes.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_deletion_requests_active_created_id";',
    'CREATE INDEX CONCURRENTLY "IDX_user_deletion_requests_active_created_id" ON "user_deletion_requests" USING btree ("created_at","id") WHERE "user_deletion_requests"."status" IN (\'pending\', \'in_progress\', \'finalizing\');',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_deletion_requests_status_created_id";',
    'CREATE INDEX CONCURRENTLY "IDX_user_deletion_requests_status_created_id" ON "user_deletion_requests" USING btree ("status","created_at","id");',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_deletion_requests_completed_at";',
    'CREATE INDEX CONCURRENTLY "IDX_user_deletion_requests_completed_at" ON "user_deletion_requests" USING btree ("completed_at") WHERE "user_deletion_requests"."status" = \'completed\';',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_deletion_steps_attention_request_id";',
    'CREATE INDEX CONCURRENTLY "IDX_user_deletion_steps_attention_request_id" ON "user_deletion_steps" USING btree ("request_id","step_key") WHERE "user_deletion_steps"."status" IN (\'needs_attention\', \'manual_action_required\') AND "user_deletion_steps"."step_key" <> \'csa_support_db\';',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_deletion_steps_rate_limited_request_id";',
    'CREATE INDEX CONCURRENTLY "IDX_user_deletion_steps_rate_limited_request_id" ON "user_deletion_steps" USING btree ("request_id") WHERE "user_deletion_steps"."step_key" <> \'csa_support_db\' AND ("user_deletion_steps"."rate_limited_since" IS NOT NULL OR ("user_deletion_steps"."status" = \'retry_wait\' AND "user_deletion_steps"."last_error_code" = \'rate_limited\'));',
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const indexesFor = (table: PgTable) => {
    const entries = getTableConfig(table).indexes.map(
      index =>
        [
          index.config.name,
          {
            columns: index.config.columns.map(column => {
              const name = (column as { name?: unknown }).name;
              return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
            }),
            unique: index.config.unique,
            concurrently: index.config.concurrently,
            where: index.config.where ? dialect.sqlToQuery(index.config.where).sql : null,
          },
        ] as const
    );
    return new Map(entries);
  };
  const requestIndexes = indexesFor(schema.user_deletion_requests);
  const stepIndexes = indexesFor(schema.user_deletion_steps);
  expect(requestIndexes.get('IDX_user_deletion_requests_active_created_id')).toEqual({
    columns: ['created_at', 'id'],
    unique: false,
    concurrently: true,
    where: `"user_deletion_requests"."status" IN ('pending', 'in_progress', 'finalizing')`,
  });
  expect(requestIndexes.get('IDX_user_deletion_requests_status_created_id')).toEqual({
    columns: ['status', 'created_at', 'id'],
    unique: false,
    concurrently: true,
    where: null,
  });
  expect(requestIndexes.get('IDX_user_deletion_requests_completed_at')).toEqual({
    columns: ['completed_at'],
    unique: false,
    concurrently: true,
    where: `"user_deletion_requests"."status" = 'completed'`,
  });
  expect(stepIndexes.get('IDX_user_deletion_steps_attention_request_id')).toEqual({
    columns: ['request_id', 'step_key'],
    unique: false,
    concurrently: true,
    where: `"user_deletion_steps"."status" IN ('needs_attention', 'manual_action_required') AND "user_deletion_steps"."step_key" <> 'csa_support_db'`,
  });
  expect(stepIndexes.get('IDX_user_deletion_steps_rate_limited_request_id')).toEqual({
    columns: ['request_id'],
    unique: false,
    concurrently: true,
    where: `"user_deletion_steps"."step_key" <> 'csa_support_db' AND ("user_deletion_steps"."rate_limited_since" IS NOT NULL OR ("user_deletion_steps"."status" = 'retry_wait' AND "user_deletion_steps"."last_error_code" = 'rate_limited'))`,
  });

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0588_user_deletion_queue_indexes'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(588);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }
});

it('migration 0591 adds retry-safe app_reported_messages ownership, retention indexes, and backfill', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0591_app_reported_messages_ownership_retention.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());

  expect(statements[0]).toBe('COMMIT;');
  const addColumnIndex = statements.findIndex(statement =>
    statement.includes('ALTER TABLE "app_reported_messages" ADD COLUMN "kilo_user_id"')
  );
  expect(addColumnIndex).toBeGreaterThan(-1);
  expect(statements[addColumnIndex]).toContain('pg_attribute');
  expect(statements[addColumnIndex]).toContain('lock_not_available');
  expect(statements.slice(addColumnIndex - 2, addColumnIndex)).toEqual([
    'BEGIN;',
    "SET LOCAL lock_timeout = '1s';",
  ]);
  expect(statements[addColumnIndex + 1]).toBe('COMMIT;');

  const addConstraintIndex = statements.findIndex(statement =>
    statement.includes(
      'ALTER TABLE "app_reported_messages" ADD CONSTRAINT "app_reported_messages_kilo_user_id_kilocode_users_id_fk"'
    )
  );
  expect(addConstraintIndex).toBeGreaterThan(-1);
  expect(statements[addConstraintIndex]).toContain('pg_constraint');
  expect(statements[addConstraintIndex]).toContain('lock_not_available');
  expect(statements[addConstraintIndex]).toContain('ON DELETE set null ON UPDATE cascade');
  expect(statements.slice(addConstraintIndex - 2, addConstraintIndex)).toEqual([
    'BEGIN;',
    "SET LOCAL lock_timeout = '1s';",
  ]);
  expect(statements[addConstraintIndex + 1]).toBe('COMMIT;');

  const concurrentStart = statements.indexOf('SET statement_timeout = 0;');
  expect(concurrentStart).toBeGreaterThan(addConstraintIndex);
  expect(statements.slice(concurrentStart)).toEqual([
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    'DROP INDEX CONCURRENTLY IF EXISTS "idx_app_reported_messages_kilo_user_id";',
    'CREATE INDEX CONCURRENTLY "idx_app_reported_messages_kilo_user_id" ON "app_reported_messages" USING btree ("kilo_user_id");',
    'DROP INDEX CONCURRENTLY IF EXISTS "idx_app_reported_messages_created_at";',
    'CREATE INDEX CONCURRENTLY "idx_app_reported_messages_created_at" ON "app_reported_messages" USING btree ("created_at");',
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
    expect.stringContaining('UPDATE "app_reported_messages"'),
  ]);
  const backfill = statements.at(-1) ?? '';
  expect(backfill).toContain('FROM "cli_sessions"');
  expect(backfill).toContain(
    '"app_reported_messages"."cli_session_id" = "cli_sessions"."session_id"'
  );
  expect(backfill).toContain('"app_reported_messages"."kilo_user_id" IS NULL');

  const tableConfig = getTableConfig(schema.app_reported_messages);
  expect(tableConfig.columns.find(column => column.name === 'kilo_user_id')?.notNull).toBe(false);
  const indexes = new Map(tableConfig.indexes.map(index => [index.config.name, index.config]));
  expect(indexes.get('idx_app_reported_messages_kilo_user_id')).toMatchObject({
    concurrently: true,
  });
  expect(indexes.get('idx_app_reported_messages_created_at')).toMatchObject({
    concurrently: true,
  });

  const snapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0591_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<
      string,
      {
        columns: Record<string, { notNull: boolean }>;
        indexes: Record<string, { concurrently: boolean }>;
        foreignKeys: Record<string, { tableTo: string; onDelete: string; onUpdate: string }>;
      }
    >;
  };
  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0590_snapshot.json'), 'utf8')
  ) as { id: string };
  expect(snapshot.prevId).toBe(previousSnapshot.id);
  const table = snapshot.tables['public.app_reported_messages'];
  expect(table?.columns.kilo_user_id?.notNull).toBe(false);
  expect(table?.indexes.idx_app_reported_messages_kilo_user_id?.concurrently).toBe(true);
  expect(table?.indexes.idx_app_reported_messages_created_at?.concurrently).toBe(true);
  expect(table?.foreignKeys.app_reported_messages_kilo_user_id_kilocode_users_id_fk).toMatchObject({
    tableTo: 'kilocode_users',
    onDelete: 'set null',
    onUpdate: 'cascade',
  });

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0591_app_reported_messages_ownership_retention'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(591);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }
});

it('migration 0592 adds retry-safe concurrent id tie-breaker indexes on user_notification_history', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0592_user_notification_history_id_tiebreaker_indexes.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_notification_history_user_created_id";',
    'CREATE INDEX CONCURRENTLY "IDX_user_notification_history_user_created_id" ON "user_notification_history" USING btree ("user_id","created_at","id");',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_notification_history_user_category_created_id";',
    'CREATE INDEX CONCURRENTLY "IDX_user_notification_history_user_category_created_id" ON "user_notification_history" USING btree ("user_id","category","created_at","id");',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_user_notification_history_created_at_id";',
    'CREATE INDEX CONCURRENTLY "IDX_user_notification_history_created_at_id" ON "user_notification_history" USING btree ("created_at","id");',
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const indexesFor = (table: PgTable) => {
    const entries = getTableConfig(table).indexes.map(
      index =>
        [
          index.config.name,
          {
            columns: index.config.columns.map(column => {
              const name = (column as { name?: unknown }).name;
              return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
            }),
            unique: index.config.unique,
            concurrently: index.config.concurrently,
            where: index.config.where ? dialect.sqlToQuery(index.config.where).sql : null,
          },
        ] as const
    );
    return new Map(entries);
  };
  const indexes = indexesFor(schema.user_notification_history);
  expect(indexes.get('IDX_user_notification_history_user_created_id')).toEqual({
    columns: ['user_id', 'created_at', 'id'],
    unique: false,
    concurrently: true,
    where: null,
  });
  expect(indexes.get('IDX_user_notification_history_user_category_created_id')).toEqual({
    columns: ['user_id', 'category', 'created_at', 'id'],
    unique: false,
    concurrently: true,
    where: null,
  });
  expect(indexes.get('IDX_user_notification_history_created_at_id')).toEqual({
    columns: ['created_at', 'id'],
    unique: false,
    concurrently: true,
    where: null,
  });
  // The prefix-only indexes stay in place during the expand rollout.
  expect(indexes.get('IDX_user_notification_history_user_created')).toEqual({
    columns: ['user_id', 'created_at'],
    unique: false,
    concurrently: undefined,
    where: null,
  });
  expect(indexes.get('IDX_user_notification_history_user_category_created')).toEqual({
    columns: ['user_id', 'category', 'created_at'],
    unique: false,
    concurrently: undefined,
    where: null,
  });
  expect(indexes.get('IDX_user_notification_history_created_at')).toEqual({
    columns: ['created_at'],
    unique: false,
    concurrently: undefined,
    where: null,
  });

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0592_user_notification_history_id_tiebreaker_indexes'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(592);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0591_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0592_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  const snapshotIndexes = currentSnapshot.tables['public.user_notification_history']?.indexes;
  expect(snapshotIndexes?.['IDX_user_notification_history_user_created_id']).toEqual({
    name: 'IDX_user_notification_history_user_created_id',
    columns: [
      { expression: 'user_id', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
    ],
    isUnique: false,
    concurrently: true,
    method: 'btree',
    with: {},
  });
  expect(snapshotIndexes?.['IDX_user_notification_history_user_category_created_id']).toEqual({
    name: 'IDX_user_notification_history_user_category_created_id',
    columns: [
      { expression: 'user_id', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'category', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
    ],
    isUnique: false,
    concurrently: true,
    method: 'btree',
    with: {},
  });
  expect(snapshotIndexes?.['IDX_user_notification_history_created_at_id']).toEqual({
    name: 'IDX_user_notification_history_created_at_id',
    columns: [
      { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
    ],
    isUnique: false,
    concurrently: true,
    method: 'btree',
    with: {},
  });
  expect(snapshotIndexes?.['IDX_user_notification_history_user_created']).toBeDefined();
  expect(snapshotIndexes?.['IDX_user_notification_history_user_category_created']).toBeDefined();
  expect(snapshotIndexes?.['IDX_user_notification_history_created_at']).toBeDefined();
});

it('migration 0593 scopes the forge grant retirement index to queued rows with a retry-safe concurrent index', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0593_user_github_forge_grants_retirement_partial_index.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    'DROP INDEX CONCURRENTLY IF EXISTS "idx_user_github_forge_grants_retirement_queued";',
    `CREATE INDEX CONCURRENTLY "idx_user_github_forge_grants_retirement_queued" ON "user_github_forge_grants" USING btree ("environment","next_retire_attempt_at","grant_id") WHERE "user_github_forge_grants"."next_retire_attempt_at" < 'infinity'::timestamptz;`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const indexes = new Map(
    getTableConfig(schema.user_github_forge_grants).indexes.map(index => [
      index.config.name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: index.config.where ? dialect.sqlToQuery(index.config.where).sql : null,
      },
    ])
  );
  // The base index stays in place during the expand rollout, so existing deployments do not
  // lose an index before the new partial index is available.
  expect(indexes.get('idx_user_github_forge_grants_retirement')).toEqual({
    columns: ['environment', 'next_retire_attempt_at', 'grant_id'],
    unique: false,
    concurrently: undefined,
    where: null,
  });
  expect(indexes.get('idx_user_github_forge_grants_retirement_queued')).toEqual({
    columns: ['environment', 'next_retire_attempt_at', 'grant_id'],
    unique: false,
    concurrently: true,
    where: `"user_github_forge_grants"."next_retire_attempt_at" < 'infinity'::timestamptz`,
  });

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0593_user_github_forge_grants_retirement_partial_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(593);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0592_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0593_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  expect(
    currentSnapshot.tables['public.user_github_forge_grants']?.indexes[
      'idx_user_github_forge_grants_retirement'
    ]
  ).toMatchObject({ concurrently: false });
  expect(
    currentSnapshot.tables['public.user_github_forge_grants']?.indexes[
      'idx_user_github_forge_grants_retirement_queued'
    ]
  ).toMatchObject({
    concurrently: true,
    where: `"user_github_forge_grants"."next_retire_attempt_at" < 'infinity'::timestamptz`,
  });
});

it('migration 0595 adds a retry-safe concurrent urgent due index for the authority outbox', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0595_uts_web_authority_outbox_urgent_due_index.sql'),
    'utf8'
  );
  const descriptor = `"web_uts_authority"."uts_web_authority_outbox"`;
  const predicate = `${descriptor}."dead_reason" IS NULL AND ${descriptor}."kind" = 'revoke' AND coalesce(${descriptor}."body"->>'reason' IN ('account_deleted', 'access_block'), false)`;
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    'DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."uts_web_authority_outbox_urgent_due_idx";',
    `CREATE INDEX CONCURRENTLY "uts_web_authority_outbox_urgent_due_idx" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("due_at","operation_id") WHERE ${predicate};`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const indexes = new Map(
    getTableConfig(schema.uts_web_authority_outbox).indexes.map(index => [
      index.config.name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
      },
    ])
  );
  // The base due index stays in place during the expand rollout.
  expect(indexes.get('uts_web_authority_outbox_due_idx')).toEqual({
    columns: ['due_at', 'operation_id'],
    unique: false,
    concurrently: undefined,
  });
  expect(indexes.get('uts_web_authority_outbox_urgent_due_idx')).toEqual({
    columns: ['due_at', 'operation_id'],
    unique: false,
    concurrently: true,
  });

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0595_uts_web_authority_outbox_urgent_due_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(595);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0594_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0595_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  expect(
    currentSnapshot.tables['web_uts_authority.uts_web_authority_outbox']?.indexes
      .uts_web_authority_outbox_due_idx
  ).toMatchObject({
    concurrently: false,
    where: `"web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS NULL`,
  });
  expect(
    currentSnapshot.tables['web_uts_authority.uts_web_authority_outbox']?.indexes
      .uts_web_authority_outbox_urgent_due_idx
  ).toMatchObject({
    concurrently: true,
    where: predicate,
  });
});

it('migration 0599 adds a retry-safe concurrent organization membership role index', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0599_organization_memberships_org_role_user_index.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_organization_memberships_org_role_user";',
    'CREATE INDEX CONCURRENTLY "IDX_organization_memberships_org_role_user" ON "organization_memberships" USING btree ("organization_id","role","kilo_user_id");',
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const tableConfig = getTableConfig(schema.organization_memberships);
  const indexes = new Map(
    tableConfig.indexes.map(index => [
      index.config.name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
      },
    ])
  );
  // Existing membership indexes and the organization/user uniqueness constraint remain intact.
  expect(indexes.get('IDX_organization_memberships_org_id')).toEqual({
    columns: ['organization_id'],
    unique: false,
    concurrently: undefined,
  });
  expect(indexes.get('IDX_organization_memberships_user_id')).toEqual({
    columns: ['kilo_user_id'],
    unique: false,
    concurrently: undefined,
  });
  expect(indexes.get('IDX_organization_memberships_org_role_user')).toEqual({
    columns: ['organization_id', 'role', 'kilo_user_id'],
    unique: false,
    concurrently: true,
  });
  expect(tableConfig.uniqueConstraints.map(constraint => constraint.name)).toContain(
    'UQ_organization_memberships_org_user'
  );

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0599_organization_memberships_org_role_user_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(599);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0598_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0599_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<
      string,
      {
        indexes: Record<string, unknown>;
        uniqueConstraints?: Record<string, unknown>;
      }
    >;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  const memberships = currentSnapshot.tables['public.organization_memberships'];
  expect(memberships?.indexes['IDX_organization_memberships_org_id']).toBeDefined();
  expect(memberships?.indexes['IDX_organization_memberships_user_id']).toBeDefined();
  expect(memberships?.uniqueConstraints?.['UQ_organization_memberships_org_user']).toBeDefined();
  expect(memberships?.indexes['IDX_organization_memberships_org_role_user']).toEqual({
    name: 'IDX_organization_memberships_org_role_user',
    columns: [
      { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'role', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
    ],
    isUnique: false,
    concurrently: true,
    method: 'btree',
    with: {},
  });
});

it('migration 0602 adds retry-safe concurrent actor email and target id indexes on admin_action_audit_logs', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0602_admin_action_audit_logs_filter_indexes.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_admin_action_audit_logs_lower_actor_email_created_id";',
    'CREATE INDEX CONCURRENTLY "IDX_admin_action_audit_logs_lower_actor_email_created_id" ON "admin_action_audit_logs" USING btree (lower("actor_email"),"created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);',
    'DROP INDEX CONCURRENTLY IF EXISTS "IDX_admin_action_audit_logs_target_id_created_id";',
    'CREATE INDEX CONCURRENTLY "IDX_admin_action_audit_logs_target_id_created_id" ON "admin_action_audit_logs" USING btree ("target_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);',
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const tableConfig = getTableConfig(schema.admin_action_audit_logs);
  const indexes = new Map(
    tableConfig.indexes.map(index => {
      const columns = index.config.columns.map(column => {
        const name = (column as { name?: unknown }).name;
        const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
          .indexConfig;
        const expression =
          typeof name === 'string'
            ? name
            : dialect.sqlToQuery(column as SQL).sql.replaceAll('"admin_action_audit_logs".', '');
        return {
          expression,
          order: indexConfig?.order ?? 'asc',
          nulls: indexConfig?.nulls ?? 'last',
        };
      });
      return [
        index.config.name,
        {
          columns,
          unique: index.config.unique,
          concurrently: index.config.concurrently,
        },
      ];
    })
  );
  expect(indexes.get('IDX_admin_action_audit_logs_lower_actor_email_created_id')).toEqual({
    columns: [
      { expression: 'lower("actor_email")', order: 'asc', nulls: 'last' },
      { expression: 'created_at', order: 'desc', nulls: 'first' },
      { expression: 'id', order: 'desc', nulls: 'first' },
    ],
    unique: false,
    concurrently: true,
  });
  expect(indexes.get('IDX_admin_action_audit_logs_target_id_created_id')).toEqual({
    columns: [
      { expression: 'target_id', order: 'asc', nulls: 'last' },
      { expression: 'created_at', order: 'desc', nulls: 'first' },
      { expression: 'id', order: 'desc', nulls: 'first' },
    ],
    unique: false,
    concurrently: true,
  });
  for (const existing of [
    'IDX_admin_action_audit_logs_created_at',
    'IDX_admin_action_audit_logs_action_created_at',
    'IDX_admin_action_audit_logs_actor_id_created_at',
    'IDX_admin_action_audit_logs_target_created_at',
  ]) {
    expect(indexes.has(existing)).toBe(true);
  }

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0602_admin_action_audit_logs_filter_indexes'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(602);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0601_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0602_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  const auditLogIndexes = currentSnapshot.tables['public.admin_action_audit_logs']?.indexes;
  expect(auditLogIndexes?.['IDX_admin_action_audit_logs_created_at']).toBeDefined();
  expect(auditLogIndexes?.['IDX_admin_action_audit_logs_action_created_at']).toBeDefined();
  expect(auditLogIndexes?.['IDX_admin_action_audit_logs_actor_id_created_at']).toBeDefined();
  expect(auditLogIndexes?.['IDX_admin_action_audit_logs_target_created_at']).toBeDefined();
  expect(auditLogIndexes?.['IDX_admin_action_audit_logs_lower_actor_email_created_id']).toEqual({
    name: 'IDX_admin_action_audit_logs_lower_actor_email_created_id',
    columns: [
      { expression: 'lower("actor_email")', isExpression: true, asc: true, nulls: 'last' },
      { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      { expression: 'id', isExpression: false, asc: false, nulls: 'first' },
    ],
    isUnique: false,
    concurrently: true,
    method: 'btree',
    with: {},
  });
  expect(auditLogIndexes?.['IDX_admin_action_audit_logs_target_id_created_id']).toEqual({
    name: 'IDX_admin_action_audit_logs_target_id_created_id',
    columns: [
      { expression: 'target_id', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'created_at', isExpression: false, asc: false, nulls: 'first' },
      { expression: 'id', isExpression: false, asc: false, nulls: 'first' },
    ],
    isUnique: false,
    concurrently: true,
    method: 'btree',
    with: {},
  });
});

const SERVICE_FEE_ROLLBACK_CANDIDATES_INDEX =
  'IDX_stripe_service_fee_assessments_rollback_candidates';
const SERVICE_FEE_UNSETTLED_CHARGED_INDEX = 'IDX_stripe_service_fee_assessments_unsettled_charged';
const SERVICE_FEE_PENDING_UPDATED_INDEX = 'IDX_service_fee_rollback_refunds_pending_updated_at';
const SERVICE_FEE_ROLLBACK_CANDIDATES_PREDICATE = `"stripe_service_fee_assessments"."outcome" = 'charged' AND "stripe_service_fee_assessments"."settled_at" IS NOT NULL AND "stripe_service_fee_assessments"."charged_fee_minor" > 0 AND ("stripe_service_fee_assessments"."charged_fee_minor" - "stripe_service_fee_assessments"."refunded_fee_minor" - "stripe_service_fee_assessments"."disputed_fee_minor") > 0`;
const SERVICE_FEE_UNSETTLED_CHARGED_PREDICATE = `"stripe_service_fee_assessments"."outcome" = 'charged' AND "stripe_service_fee_assessments"."settled_at" IS NULL AND "stripe_service_fee_assessments"."charged_fee_minor" > 0`;
const SERVICE_FEE_PENDING_UPDATED_PREDICATE = `"service_fee_rollback_refunds"."status" = 'pending'`;

it('migration 0608 adds retry-safe concurrent partial indexes for service fee rollback', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0608_service_fee_rollback_partial_indexes.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${SERVICE_FEE_ROLLBACK_CANDIDATES_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${SERVICE_FEE_ROLLBACK_CANDIDATES_INDEX}" ON "stripe_service_fee_assessments" USING btree ("created_at","assessment_key") WHERE ${SERVICE_FEE_ROLLBACK_CANDIDATES_PREDICATE};`,
    `DROP INDEX CONCURRENTLY IF EXISTS "${SERVICE_FEE_UNSETTLED_CHARGED_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${SERVICE_FEE_UNSETTLED_CHARGED_INDEX}" ON "stripe_service_fee_assessments" USING btree ("created_at") WHERE ${SERVICE_FEE_UNSETTLED_CHARGED_PREDICATE};`,
    `DROP INDEX CONCURRENTLY IF EXISTS "${SERVICE_FEE_PENDING_UPDATED_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${SERVICE_FEE_PENDING_UPDATED_INDEX}" ON "service_fee_rollback_refunds" USING btree ("updated_at") WHERE ${SERVICE_FEE_PENDING_UPDATED_PREDICATE};`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const indexesFor = (table: PgTable) =>
    new Map(
      getTableConfig(table).indexes.map(index => [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          concurrently: index.config.concurrently,
          where: index.config.where ? dialect.sqlToQuery(index.config.where).sql : null,
        },
      ])
    );
  const assessmentIndexes = indexesFor(schema.stripe_service_fee_assessments);
  expect(assessmentIndexes.get(SERVICE_FEE_ROLLBACK_CANDIDATES_INDEX)).toEqual({
    columns: ['created_at', 'assessment_key'],
    concurrently: true,
    where: SERVICE_FEE_ROLLBACK_CANDIDATES_PREDICATE,
  });
  expect(assessmentIndexes.get(SERVICE_FEE_UNSETTLED_CHARGED_INDEX)).toEqual({
    columns: ['created_at'],
    concurrently: true,
    where: SERVICE_FEE_UNSETTLED_CHARGED_PREDICATE,
  });
  const rollbackIndexes = indexesFor(schema.service_fee_rollback_refunds);
  expect(rollbackIndexes.get(SERVICE_FEE_PENDING_UPDATED_INDEX)).toEqual({
    columns: ['updated_at'],
    concurrently: true,
    where: SERVICE_FEE_PENDING_UPDATED_PREDICATE,
  });
  expect(rollbackIndexes.has('IDX_service_fee_rollback_refunds_status')).toBe(true);

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0608_service_fee_rollback_partial_indexes'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(608);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0607_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0608_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  expect(
    currentSnapshot.tables['public.stripe_service_fee_assessments']?.indexes[
      SERVICE_FEE_ROLLBACK_CANDIDATES_INDEX
    ]
  ).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: SERVICE_FEE_ROLLBACK_CANDIDATES_PREDICATE,
  });
  expect(
    currentSnapshot.tables['public.stripe_service_fee_assessments']?.indexes[
      SERVICE_FEE_UNSETTLED_CHARGED_INDEX
    ]
  ).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: SERVICE_FEE_UNSETTLED_CHARGED_PREDICATE,
  });
  expect(
    currentSnapshot.tables['public.service_fee_rollback_refunds']?.indexes[
      SERVICE_FEE_PENDING_UPDATED_INDEX
    ]
  ).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: SERVICE_FEE_PENDING_UPDATED_PREDICATE,
  });
});

const INTERNAL_READ_PROXY_REVOCATIONS_PENDING_INDEX =
  'IDX_internal_read_proxy_revocations_pending_attempt_created';
const INTERNAL_READ_PROXY_REVOCATIONS_PENDING_SQL_PREDICATE = `"internal_read_proxy_revocations"."delivered_at" IS NULL`;
const INTERNAL_READ_PROXY_REVOCATIONS_PENDING_PREDICATE = `"internal_read_proxy_revocations"."delivered_at" is null`;

it('migration 0609 adds a retry-safe concurrent partial index for pending revocation outbox queries', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0609_internal_read_proxy_revocations_pending_index.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${INTERNAL_READ_PROXY_REVOCATIONS_PENDING_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${INTERNAL_READ_PROXY_REVOCATIONS_PENDING_INDEX}" ON "internal_read_proxy_revocations" USING btree ("attempt_count","created_at") WHERE ${INTERNAL_READ_PROXY_REVOCATIONS_PENDING_SQL_PREDICATE};`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const indexes = new Map(
    getTableConfig(schema.internal_read_proxy_revocations).indexes.map(index => [
      index.config.name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        concurrently: index.config.concurrently,
        where: index.config.where ? dialect.sqlToQuery(index.config.where).sql : null,
      },
    ])
  );
  expect(indexes.get(INTERNAL_READ_PROXY_REVOCATIONS_PENDING_INDEX)).toEqual({
    columns: ['attempt_count', 'created_at'],
    concurrently: true,
    where: INTERNAL_READ_PROXY_REVOCATIONS_PENDING_PREDICATE,
  });
  expect(indexes.has('IDX_internal_read_proxy_revocations_delivered_at_created_at')).toBe(true);
  expect(indexes.has('IDX_internal_read_proxy_revocations_user_id')).toBe(true);

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0609_internal_read_proxy_revocations_pending_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(609);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0608_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0609_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  const revocationIndexes =
    currentSnapshot.tables['public.internal_read_proxy_revocations']?.indexes;
  expect(revocationIndexes[INTERNAL_READ_PROXY_REVOCATIONS_PENDING_INDEX]).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: INTERNAL_READ_PROXY_REVOCATIONS_PENDING_PREDICATE,
  });
  expect(
    revocationIndexes['IDX_internal_read_proxy_revocations_delivered_at_created_at']
  ).toBeDefined();
  expect(revocationIndexes['IDX_internal_read_proxy_revocations_user_id']).toBeDefined();
});

const CODE_INDEXING_MANIFEST_AGG_INDEX = 'IDX_code_indexing_manifest_org_project_branch_path_hash';
const CODE_INDEXING_MANIFEST_AGG_COLUMNS = [
  'organization_id',
  'project_id',
  'git_branch',
  'file_path',
  'file_hash',
  'total_lines',
  'total_ai_lines',
];

it('migration 0610 adds a retry-safe concurrent covering index for manifest aggregation', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0610_code_indexing_manifest_manifest_agg_index.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${CODE_INDEXING_MANIFEST_AGG_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${CODE_INDEXING_MANIFEST_AGG_INDEX}" ON "code_indexing_manifest" USING btree (${CODE_INDEXING_MANIFEST_AGG_COLUMNS.map(column => `"${column}"`).join(',')});`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const tableConfig = getTableConfig(schema.code_indexing_manifest);
  const index = tableConfig.indexes.find(
    candidate => candidate.config.name === CODE_INDEXING_MANIFEST_AGG_INDEX
  );
  expect(index).toBeDefined();
  if (!index) throw new Error('missing manifest aggregation index');
  expect(index.config.concurrently).toBe(true);
  expect(index.config.unique).toBe(false);
  expect(index.config.columns.map(column => (column as { name?: unknown }).name)).toEqual(
    CODE_INDEXING_MANIFEST_AGG_COLUMNS
  );

  const indexNames = new Set(tableConfig.indexes.map(candidate => candidate.config.name));
  for (const existing of [
    'IDX_code_indexing_manifest_organization_id',
    'IDX_code_indexing_manifest_kilo_user_id',
    'IDX_code_indexing_manifest_project_id',
    'IDX_code_indexing_manifest_git_branch',
    'IDX_code_indexing_manifest_created_at',
  ]) {
    expect(indexNames.has(existing)).toBe(true);
  }
  const uniqueConstraint = tableConfig.uniqueConstraints.find(
    constraint => constraint.name === 'UQ_code_indexing_manifest_org_user_project_hash_branch'
  );
  expect(uniqueConstraint).toBeDefined();
  expect(uniqueConstraint?.columns.map(column => column.name)).toEqual([
    'organization_id',
    'kilo_user_id',
    'project_id',
    'file_path',
    'git_branch',
  ]);

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0610_code_indexing_manifest_manifest_agg_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(610);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0609_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0610_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  const manifestIndexes = currentSnapshot.tables['public.code_indexing_manifest']?.indexes;
  expect(manifestIndexes[CODE_INDEXING_MANIFEST_AGG_INDEX]).toMatchObject({
    isUnique: false,
    concurrently: true,
    columns: CODE_INDEXING_MANIFEST_AGG_COLUMNS.map(column => ({
      expression: column,
      isExpression: false,
      asc: true,
      nulls: 'last',
    })),
  });
  for (const existing of [
    'IDX_code_indexing_manifest_organization_id',
    'IDX_code_indexing_manifest_kilo_user_id',
    'IDX_code_indexing_manifest_project_id',
    'IDX_code_indexing_manifest_git_branch',
    'IDX_code_indexing_manifest_created_at',
  ]) {
    expect(manifestIndexes[existing]).toBeDefined();
  }
});

const BYOK_UNSUPPORTED_CLEANUP_INDEX = 'IDX_byok_api_keys_user_provider_created_at';
const BYOK_UNSUPPORTED_CLEANUP_COLUMNS = ['provider_id', 'created_at'];
const BYOK_UNSUPPORTED_CLEANUP_PREDICATE = `"byok_api_keys"."management_source" = 'user'`;

it('migration 0614 adds a retry-safe concurrent partial covering index for unsupported BYOK key cleanup', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0614_byok_api_keys_user_provider_created_at_index.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${BYOK_UNSUPPORTED_CLEANUP_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${BYOK_UNSUPPORTED_CLEANUP_INDEX}" ON "byok_api_keys" USING btree (${BYOK_UNSUPPORTED_CLEANUP_COLUMNS.map(column => `"${column}"`).join(',')}) WHERE ${BYOK_UNSUPPORTED_CLEANUP_PREDICATE};`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const tableConfig = getTableConfig(schema.byok_api_keys);
  const index = tableConfig.indexes.find(
    candidate => candidate.config.name === BYOK_UNSUPPORTED_CLEANUP_INDEX
  );
  expect(index).toBeDefined();
  if (!index) throw new Error('missing unsupported BYOK cleanup index');
  expect(index.config.concurrently).toBe(true);
  expect(index.config.unique).toBe(false);
  expect(index.config.columns.map(column => (column as { name?: unknown }).name)).toEqual(
    BYOK_UNSUPPORTED_CLEANUP_COLUMNS
  );
  expect(index.config.where).toBeDefined();
  expect(dialect.sqlToQuery(index.config.where as SQL).sql).toBe(
    BYOK_UNSUPPORTED_CLEANUP_PREDICATE
  );

  const indexNames = new Set(tableConfig.indexes.map(candidate => candidate.config.name));
  for (const existing of [
    'IDX_byok_api_keys_organization_id',
    'IDX_byok_api_keys_kilo_user_id',
    'IDX_byok_api_keys_provider_id',
  ]) {
    expect(indexNames.has(existing)).toBe(true);
  }
  const uniqueConstraintNames = new Set(
    tableConfig.uniqueConstraints.map(constraint => constraint.name)
  );
  for (const existing of ['UQ_byok_api_keys_org_provider', 'UQ_byok_api_keys_user_provider']) {
    expect(uniqueConstraintNames.has(existing)).toBe(true);
  }

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0614_byok_api_keys_user_provider_created_at_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(614);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0613_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0614_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  const byokIndexes = currentSnapshot.tables['public.byok_api_keys']?.indexes;
  expect(byokIndexes[BYOK_UNSUPPORTED_CLEANUP_INDEX]).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: BYOK_UNSUPPORTED_CLEANUP_PREDICATE,
    columns: BYOK_UNSUPPORTED_CLEANUP_COLUMNS.map(column => ({
      expression: column,
      isExpression: false,
      asc: true,
      nulls: 'last',
    })),
  });
  for (const existing of [
    'IDX_byok_api_keys_organization_id',
    'IDX_byok_api_keys_kilo_user_id',
    'IDX_byok_api_keys_provider_id',
  ]) {
    expect(byokIndexes[existing]).toBeDefined();
  }
});

const USER_GITHUB_APP_TOKENS_SIGNING_KEY_INDEX =
  'IDX_user_github_app_tokens_signing_key_kms_key_arn';
const USER_GITHUB_APP_TOKENS_SIGNING_KEY_SQL_PREDICATE = `"user_github_app_tokens"."signing_key_kms_key_arn" IS NOT NULL`;
const USER_GITHUB_APP_TOKENS_SIGNING_KEY_PREDICATE = `"user_github_app_tokens"."signing_key_kms_key_arn" IS NOT NULL`;

it('migration 0624 adds a retry-safe concurrent partial index for signing key lookups', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0624_user_github_app_tokens_signing_key_arn_index.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${USER_GITHUB_APP_TOKENS_SIGNING_KEY_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${USER_GITHUB_APP_TOKENS_SIGNING_KEY_INDEX}" ON "user_github_app_tokens" USING btree ("signing_key_kms_key_arn") WHERE ${USER_GITHUB_APP_TOKENS_SIGNING_KEY_SQL_PREDICATE};`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const indexes = new Map(
    getTableConfig(schema.user_github_app_tokens).indexes.map(index => [
      index.config.name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: index.config.where ? dialect.sqlToQuery(index.config.where).sql : null,
      },
    ])
  );
  expect(indexes.get(USER_GITHUB_APP_TOKENS_SIGNING_KEY_INDEX)).toEqual({
    columns: ['signing_key_kms_key_arn'],
    unique: false,
    concurrently: true,
    where: USER_GITHUB_APP_TOKENS_SIGNING_KEY_PREDICATE,
  });
  expect(indexes.get('UQ_user_github_app_tokens_user_app')).toMatchObject({
    columns: ['kilo_user_id', 'github_app_type'],
    unique: true,
    where: null,
  });
  expect(indexes.get('UQ_user_github_app_tokens_github_user_app')).toMatchObject({
    columns: ['github_user_id', 'github_app_type'],
    unique: true,
    where: null,
  });

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0624_user_github_app_tokens_signing_key_arn_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(624);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0623_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0624_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  const tokenIndexes = currentSnapshot.tables['public.user_github_app_tokens']?.indexes;
  expect(tokenIndexes[USER_GITHUB_APP_TOKENS_SIGNING_KEY_INDEX]).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: USER_GITHUB_APP_TOKENS_SIGNING_KEY_PREDICATE,
    columns: [
      {
        expression: 'signing_key_kms_key_arn',
        isExpression: false,
        asc: true,
        nulls: 'last',
      },
    ],
  });
  expect(tokenIndexes['UQ_user_github_app_tokens_user_app']).toBeDefined();
  expect(tokenIndexes['UQ_user_github_app_tokens_github_user_app']).toBeDefined();
});

const AGENT_BRIEFING_GENERATION_INDEX = 'agent_briefing_snapshots_generation_id';

it('migration 0629 adds a retry-safe concurrent partial index for briefing usage receipt lookup', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0629_agent_briefing_snapshots_generation_id_index.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${AGENT_BRIEFING_GENERATION_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${AGENT_BRIEFING_GENERATION_INDEX}" ON "agent_briefing_snapshots" USING btree ("generation_id") WHERE "agent_briefing_snapshots"."generation_id" is not null;`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  const tableConfig = getTableConfig(schema.agent_briefing_snapshots);
  const index = tableConfig.indexes.find(
    candidate => candidate.config.name === AGENT_BRIEFING_GENERATION_INDEX
  );
  expect(index).toBeDefined();
  if (!index) throw new Error('missing briefing generation index');
  expect(index.config.concurrently).toBe(true);
  expect(index.config.unique).toBe(false);
  expect(index.config.columns.map(column => (column as { name?: unknown }).name)).toEqual([
    'generation_id',
  ]);
  expect(index.config.where).toBeDefined();
  expect(dialect.sqlToQuery(index.config.where as SQL).sql).toBe(
    `"agent_briefing_snapshots"."generation_id" is not null`
  );

  const indexNames = new Set(tableConfig.indexes.map(candidate => candidate.config.name));
  for (const existing of [
    'agent_briefing_snapshots_window',
    'agent_briefing_snapshots_user_history',
    'agent_briefing_snapshots_job_due',
    'agent_briefing_snapshots_expiry',
    'agent_briefing_snapshots_charge_due',
    'agent_briefing_snapshots_notification_due',
    'agent_briefing_snapshots_running_deadline',
  ]) {
    expect(indexNames.has(existing)).toBe(true);
  }

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0629_agent_briefing_snapshots_generation_id_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(629);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0628_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0629_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  const briefingIndexes = currentSnapshot.tables['public.agent_briefing_snapshots']?.indexes;
  expect(briefingIndexes[AGENT_BRIEFING_GENERATION_INDEX]).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: `"agent_briefing_snapshots"."generation_id" is not null`,
    columns: [
      {
        expression: 'generation_id',
        isExpression: false,
        asc: true,
        nulls: 'last',
      },
    ],
  });
  for (const existing of [
    'agent_briefing_snapshots_window',
    'agent_briefing_snapshots_user_history',
    'agent_briefing_snapshots_job_due',
    'agent_briefing_snapshots_expiry',
    'agent_briefing_snapshots_charge_due',
    'agent_briefing_snapshots_notification_due',
    'agent_briefing_snapshots_running_deadline',
  ]) {
    expect(briefingIndexes[existing]).toBeDefined();
  }
});

const CREDIT_EXPIRATION_ORDERING_INDEXES = [
  {
    name: 'IDX_kilocode_users_next_credit_expiration_at_id',
    table: schema.kilocode_users,
    tableName: 'kilocode_users',
    existing: 'IDX_kilocode_users_next_credit_expiration_at',
  },
  {
    name: 'IDX_organizations_next_credit_expiration_at_id',
    table: schema.organizations,
    tableName: 'organizations',
    existing: 'IDX_organizations_next_credit_expiration_at',
  },
] as const;

it('migration 0636 adds retry-safe concurrent composite partial indexes for credit expiration ordering', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0636_credit_expiration_ordering_indexes.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    ...CREDIT_EXPIRATION_ORDERING_INDEXES.flatMap(index => [
      `DROP INDEX CONCURRENTLY IF EXISTS "${index.name}";`,
      `CREATE INDEX CONCURRENTLY "${index.name}" ON "${index.tableName}" USING btree ("next_credit_expiration_at","id") WHERE "${index.tableName}"."next_credit_expiration_at" IS NOT NULL;`,
    ]),
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const dialect = new PgDialect();
  for (const definition of CREDIT_EXPIRATION_ORDERING_INDEXES) {
    const tableConfig = getTableConfig(definition.table);
    const index = tableConfig.indexes.find(candidate => candidate.config.name === definition.name);
    expect(index).toBeDefined();
    if (!index) throw new Error(`missing ${definition.name}`);
    expect(index.config.concurrently).toBe(true);
    expect(index.config.unique).toBe(false);
    expect(index.config.columns.map(column => (column as { name?: unknown }).name)).toEqual([
      'next_credit_expiration_at',
      'id',
    ]);
    expect(index.config.where).toBeDefined();
    expect(dialect.sqlToQuery(index.config.where as SQL).sql).toBe(
      `"${definition.tableName}"."next_credit_expiration_at" IS NOT NULL`
    );

    const indexNames = new Set(tableConfig.indexes.map(candidate => candidate.config.name));
    expect(indexNames.has(definition.existing)).toBe(true);
  }

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0636_credit_expiration_ordering_indexes'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(636);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0635_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0636_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  for (const definition of CREDIT_EXPIRATION_ORDERING_INDEXES) {
    const tableIndexes = currentSnapshot.tables[`public.${definition.tableName}`]?.indexes;
    expect(tableIndexes?.[definition.name]).toMatchObject({
      isUnique: false,
      concurrently: true,
      where: `"${definition.tableName}"."next_credit_expiration_at" IS NOT NULL`,
      columns: ['next_credit_expiration_at', 'id'].map(column => ({
        expression: column,
        isExpression: false,
        asc: true,
        nulls: 'last',
      })),
    });
    expect(tableIndexes?.[definition.existing]).toBeDefined();
  }
});

type CreditTransactionIndexDefinition = {
  columns: string[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function creditTransactionIndexDefinitions(
  table: PgTable
): Map<string, CreditTransactionIndexDefinition> {
  const dialect = new PgDialect();
  return new Map(
    getTableConfig(table).indexes.map(index => {
      const name = index.config.name;
      if (name === undefined) throw new Error('Drizzle index is missing a name');
      const where = index.config.where;
      return [
        name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where) : null,
        },
      ];
    })
  );
}

const ORG_VISIBLE_LEDGER_INDEX = 'IDX_credit_transactions_org_visible_created_id';
const ORG_VISIBLE_LEDGER_PREDICATE = `"credit_transactions"."organization_id" IS NOT NULL AND ("credit_transactions"."credit_category" IS NULL OR "credit_transactions"."credit_category" NOT LIKE 'kpo:consumption:%')`;

it('migration 0579 adds retry-safe concurrent visible organization ledger index', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0579_credit_transactions_org_visible_ledger_index.sql'),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_VISIBLE_LEDGER_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${ORG_VISIBLE_LEDGER_INDEX}" ON "credit_transactions" USING btree ("organization_id","created_at","id") WHERE ${ORG_VISIBLE_LEDGER_PREDICATE};`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const indexes = creditTransactionIndexDefinitions(schema.credit_transactions);
  expect(indexes.get(ORG_VISIBLE_LEDGER_INDEX)).toEqual({
    columns: ['organization_id', 'created_at', 'id'],
    unique: false,
    concurrently: true,
    where: { sql: ORG_VISIBLE_LEDGER_PREDICATE, params: [] },
  });
  // The additive migration must leave the existing broad organization index intact.
  expect(indexes.get('IDX_credit_transactions_organization_id')).toEqual({
    columns: ['organization_id'],
    unique: false,
    concurrently: undefined,
    where: null,
  });

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0579_credit_transactions_org_visible_ledger_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(579);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0578_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0579_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  expect(
    currentSnapshot.tables['public.credit_transactions']?.indexes[ORG_VISIBLE_LEDGER_INDEX]
  ).toEqual({
    name: ORG_VISIBLE_LEDGER_INDEX,
    columns: [
      { expression: 'organization_id', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
    ],
    isUnique: false,
    where: ORG_VISIBLE_LEDGER_PREDICATE,
    concurrently: true,
    method: 'btree',
    with: {},
  });
});

const USER_PAID_POSITIVE_CREATED_INDEX = 'IDX_credit_transactions_user_paid_positive_created_id';
const USER_PAID_POSITIVE_CREATED_PREDICATE = `"credit_transactions"."organization_id" IS NULL AND "credit_transactions"."is_free" = false AND "credit_transactions"."amount_microdollars" > 0`;

it('migration 0640 adds retry-safe concurrent personal paid purchase history index', () => {
  const migration = fs.readFileSync(
    path.join(
      __dirname,
      'migrations/0640_credit_transactions_user_paid_positive_created_id_index.sql'
    ),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${USER_PAID_POSITIVE_CREATED_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${USER_PAID_POSITIVE_CREATED_INDEX}" ON "credit_transactions" USING btree ("kilo_user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE ${USER_PAID_POSITIVE_CREATED_PREDICATE};`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);

  const indexes = creditTransactionIndexDefinitions(schema.credit_transactions);
  expect(indexes.get(USER_PAID_POSITIVE_CREATED_INDEX)).toEqual({
    columns: ['kilo_user_id', 'created_at', 'id'],
    unique: false,
    concurrently: true,
    where: { sql: USER_PAID_POSITIVE_CREATED_PREDICATE, params: [] },
  });
  // The additive migration must leave the existing broad personal index intact.
  expect(indexes.get('IDX_credit_transactions_kilo_user_id')).toEqual({
    columns: ['kilo_user_id'],
    unique: false,
    concurrently: undefined,
    where: null,
  });

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0640_credit_transactions_user_paid_positive_created_id_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(640);
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0639_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0640_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  expect(
    currentSnapshot.tables['public.credit_transactions']?.indexes[USER_PAID_POSITIVE_CREATED_INDEX]
  ).toEqual({
    name: USER_PAID_POSITIVE_CREATED_INDEX,
    columns: [
      { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
      { expression: 'created_at', isExpression: false, asc: false, nulls: 'last' },
      { expression: 'id', isExpression: false, asc: false, nulls: 'last' },
    ],
    isUnique: false,
    where: USER_PAID_POSITIVE_CREATED_PREDICATE,
    concurrently: true,
    method: 'btree',
    with: {},
  });
});

const ANALYTICS_ENROLLED_ATTEMPTS_INDEX =
  'idx_cloud_agent_code_review_attempts_analytics_completed';
const ANALYTICS_ENROLLED_ATTEMPTS_COLUMNS = [
  'completed_at',
  'code_review_id',
  'attempt_number',
  'id',
];
const ANALYTICS_ENROLLED_ATTEMPTS_PREDICATE = `"cloud_agent_code_review_attempts"."status" = 'completed' AND "cloud_agent_code_review_attempts"."analytics_enabled_at_dispatch" IS TRUE AND "cloud_agent_code_review_attempts"."completed_at" IS NOT NULL`;

it('migration 0641 adds a retry-safe concurrent partial date-first analytics enrollment index', () => {
  expect(ANALYTICS_ENROLLED_ATTEMPTS_INDEX.length).toBeLessThanOrEqual(63);
  const migration = fs.readFileSync(
    path.join(
      __dirname,
      'migrations/0641_cloud_agent_code_review_attempts_analytics_completed_index.sql'
    ),
    'utf8'
  );
  const statements = migration.split('--> statement-breakpoint').map(statement => statement.trim());
  expect(statements).toEqual([
    'COMMIT;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    `DROP INDEX CONCURRENTLY IF EXISTS "${ANALYTICS_ENROLLED_ATTEMPTS_INDEX}";`,
    `CREATE INDEX CONCURRENTLY "${ANALYTICS_ENROLLED_ATTEMPTS_INDEX}" ON "cloud_agent_code_review_attempts" USING btree (${ANALYTICS_ENROLLED_ATTEMPTS_COLUMNS.map(column => `"${column}"`).join(',')}) WHERE ${ANALYTICS_ENROLLED_ATTEMPTS_PREDICATE};`,
    'RESET lock_timeout;',
    'RESET statement_timeout;',
    'BEGIN;',
  ]);
  expect(migration).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);

  const tableConfig = getTableConfig(schema.cloud_agent_code_review_attempts);
  const index = tableConfig.indexes.find(
    candidate => candidate.config.name === ANALYTICS_ENROLLED_ATTEMPTS_INDEX
  );
  expect(index).toBeDefined();
  if (!index) throw new Error('missing analytics enrollment index');
  expect(index.config.concurrently).toBe(true);
  expect(index.config.unique).toBe(false);
  expect(index.config.columns.map(column => (column as { name?: unknown }).name)).toEqual(
    ANALYTICS_ENROLLED_ATTEMPTS_COLUMNS
  );
  expect(index.config.where).toBeDefined();
  if (!index.config.where) throw new Error('missing analytics enrollment predicate');
  expect(new PgDialect().sqlToQuery(index.config.where)).toEqual({
    sql: ANALYTICS_ENROLLED_ATTEMPTS_PREDICATE,
    params: [],
  });

  const journal = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
  const entry = journal.entries.find(
    candidate => candidate.tag === '0641_cloud_agent_code_review_attempts_analytics_completed_index'
  );
  expect(entry).toBeDefined();
  if (!entry) throw new Error('missing journal entry');
  expect(entry.idx).toBe(641);
  const previous = journal.entries.find(candidate => candidate.idx === 640);
  expect(previous?.tag).toBe('0640_credit_transactions_user_paid_positive_created_id_index');
  for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
    expect(entry.when).toBeGreaterThan(earlier.when);
  }

  const previousSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0640_snapshot.json'), 'utf8')
  ) as { id: string };
  const currentSnapshot = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations/meta/0641_snapshot.json'), 'utf8')
  ) as {
    prevId: string;
    tables: Record<string, { indexes: Record<string, unknown> }>;
  };
  expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
  const attemptIndexes = currentSnapshot.tables['public.cloud_agent_code_review_attempts']?.indexes;
  expect(attemptIndexes[ANALYTICS_ENROLLED_ATTEMPTS_INDEX]).toMatchObject({
    isUnique: false,
    concurrently: true,
    where: ANALYTICS_ENROLLED_ATTEMPTS_PREDICATE,
    columns: ANALYTICS_ENROLLED_ATTEMPTS_COLUMNS.map(column => ({
      expression: column,
      isExpression: false,
      asc: true,
      nulls: 'last',
    })),
  });
  expect(attemptIndexes['idx_cloud_agent_code_review_attempts_created_at']).toBeDefined();
});

type LedgerRow = {
  id: string;
  organization_id: string;
  credit_category: string | null;
  created_at: number;
};

function sqlLikeToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/%/g, '.*')
    .replace(/_/g, '.');
  return new RegExp(`^${escaped}$`);
}

function matchesDeclaredLedgerPredicate(whereSql: string | null, row: LedgerRow): boolean {
  if (!whereSql) return true;
  const outer = /^(.*) AND \((.*)\)$/.exec(whereSql);
  if (!outer) throw new Error(`Unsupported index predicate: ${whereSql}`);
  const [, organizationClause, visibilityClause] = outer;
  if (organizationClause !== '"credit_transactions"."organization_id" IS NOT NULL') {
    throw new Error(`Unsupported organization predicate: ${organizationClause}`);
  }
  const visibilityMatches = (visibilityClause ?? '').split(' OR ').some(clause => {
    if (clause === '"credit_transactions"."credit_category" IS NULL') {
      return row.credit_category === null;
    }
    const notLike = /^"credit_transactions"\."credit_category" NOT LIKE '([^']*)'$/.exec(clause);
    if (notLike) {
      return (
        row.credit_category !== null && !sqlLikeToRegExp(notLike[1] ?? '').test(row.credit_category)
      );
    }
    throw new Error(`Unsupported visibility predicate clause: ${clause}`);
  });
  return row.organization_id !== null && visibilityMatches;
}

it('migration 0579 partial index prunes consumption rows from visible organization ledger work', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const rows: LedgerRow[] = [];
  for (let index = 0; index < 1200; index++) {
    const organization_id =
      index % 6 === 0 ? '00000000-0000-4000-8000-000000000002' : organizationId;
    const credit_category =
      index % 5 === 0
        ? null
        : index % 5 === 1
          ? 'purchase'
          : `kpo:consumption:ai-gateway:${index.toString().padStart(5, '0')}`;
    rows.push({
      id: index.toString(16).padStart(8, '0') + '-0000-4000-8000-000000000000',
      organization_id,
      credit_category,
      created_at: index,
    });
  }
  const newestFirst = (a: LedgerRow, b: LedgerRow) =>
    b.created_at - a.created_at || b.id.localeCompare(a.id);
  // The paged organization ledger filters to the organization and excludes
  // internal consumption bookkeeping before ordering and taking page + 1.
  const queryVisible = rows
    .filter(
      row =>
        row.organization_id === organizationId &&
        (row.credit_category === null || !row.credit_category.startsWith('kpo:consumption:'))
    )
    .sort(newestFirst);
  const pageSize = 50;
  const expectedEntries = queryVisible.slice(0, pageSize + 1);

  const indexes = creditTransactionIndexDefinitions(schema.credit_transactions);
  const declared = indexes.get(ORG_VISIBLE_LEDGER_INDEX);
  expect(declared).toBeDefined();
  if (!declared) throw new Error('missing visible organization ledger index');
  expect(declared.columns).toEqual(['organization_id', 'created_at', 'id']);
  expect(declared.unique).toBe(false);
  expect(declared.concurrently).toBe(true);

  const indexEntries = rows
    .filter(row => matchesDeclaredLedgerPredicate(declared.where?.sql ?? null, row))
    .filter(row => row.organization_id === organizationId)
    .sort(newestFirst)
    .slice(0, pageSize + 1);
  expect(indexEntries).toEqual(expectedEntries);
  // Consumption rows must never enter the partial index.
  expect(
    rows
      .filter(row => matchesDeclaredLedgerPredicate(declared.where?.sql ?? null, row))
      .filter(row => row.credit_category?.startsWith('kpo:consumption:'))
  ).toEqual([]);

  const indexedWork = indexEntries.length;
  const fullScanWork = rows.length + queryVisible.length;
  expect(indexedWork * 2).toBeLessThan(fullScanWork);
});

it('migration 0370 keeps one busy-table lock per transaction', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0370_anthropic_user_profiles.sql'),
    'utf8'
  );
  const chunks = migration
    .split('--> statement-breakpoint')
    .map(chunk => chunk.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);

  // Replay the transaction boundaries the migrator executes. It opens the first
  // transaction itself, so chunks before the first COMMIT share one transaction,
  // and every chunk outside a transaction is its own implicit transaction.
  const transactions: string[][] = [[]];
  let open = true;
  for (const chunk of chunks) {
    if (chunk === 'COMMIT;') {
      open = false;
      continue;
    }
    if (chunk === 'BEGIN;') {
      transactions.push([]);
      open = true;
      continue;
    }
    if (open) transactions.at(-1)!.push(chunk);
    else transactions.push([chunk]);
  }

  // The migrator inserts the recording row inside the transaction this last BEGIN opens.
  expect(chunks.at(-1)).toBe('BEGIN;');

  for (const statements of transactions) {
    const alteredTables = ['kilocode_users', 'organizations'].filter(table =>
      statements.some(statement => statement.includes(`ALTER TABLE "${table}"`))
    );
    // Waiting for a second busy table while holding a lock on the first deadlocks
    // with live traffic that locks the same tables in the opposite order.
    expect(alteredTables.length).toBeLessThanOrEqual(1);
    if (alteredTables.length === 1) {
      const lockTimeout = statements.findIndex(statement =>
        statement.startsWith('SET LOCAL lock_timeout')
      );
      const alter = statements.findIndex(statement => statement.includes('ALTER TABLE'));
      expect(lockTimeout).toBeGreaterThan(-1);
      expect(lockTimeout).toBeLessThan(alter);
    }
  }

  const alterStatements = chunks.filter(chunk =>
    chunk.includes('ADD COLUMN "anthropic_user_profile_id" text;')
  );
  expect(alterStatements).toHaveLength(2);
  for (const statement of alterStatements) {
    // A guard on the column itself skips a retry without taking a lock on the table.
    expect(statement).toContain('pg_attribute');
    expect(statement).toContain('IF EXISTS');
    expect(statement).toMatch(/END \$\$;$/);
  }

  const createTables = chunks.find(chunk =>
    chunk.includes('CREATE TABLE "anthropic_user_profile_cleanup_state"')
  );
  expect(createTables).not.toContain('ALTER TABLE');
});

describe('migration 0455 makes the webhook event bodies nullable', () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0455_webhook_events_v2_nullable_bodies.sql'),
    'utf8'
  );
  const chunks = migration
    .split('--> statement-breakpoint')
    .map(chunk => chunk.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
  const doBlock = chunks.find(chunk => chunk.includes('DO $$'));

  it('retries the lock in its own short transaction', () => {
    // Replay the transaction boundaries the migrator executes, as in the 0370 test.
    const transactions: string[][] = [[]];
    let open = true;
    for (const chunk of chunks) {
      if (chunk === 'COMMIT;') {
        open = false;
        continue;
      }
      if (chunk === 'BEGIN;') {
        transactions.push([]);
        open = true;
        continue;
      }
      if (open) transactions.at(-1)!.push(chunk);
      else transactions.push([chunk]);
    }

    // The migrator inserts the recording row inside the transaction this last BEGIN opens.
    expect(chunks.at(-1)).toBe('BEGIN;');
    expect(chunks.slice(0, 2)).toEqual(['COMMIT;', 'BEGIN;']);

    const altering = transactions.filter(statements =>
      statements.some(statement => statement.includes('ALTER TABLE "webhook_events_v2"'))
    );
    expect(altering).toHaveLength(1);
    const statements = altering[0]!;
    const lockTimeout = statements.findIndex(statement =>
      statement.startsWith('SET LOCAL lock_timeout')
    );
    const alter = statements.findIndex(statement => statement.includes('ALTER TABLE'));
    expect(lockTimeout).toBeGreaterThan(-1);
    expect(lockTimeout).toBeLessThan(alter);

    expect(doBlock).toBeDefined();
    expect(statements.filter(statement => statement.includes('ALTER TABLE'))).toEqual([doBlock]);
    expect(doBlock).toContain(
      'ALTER TABLE "webhook_events_v2" ALTER COLUMN "payload" DROP NOT NULL;'
    );
    expect(doBlock).toContain(
      'ALTER TABLE "webhook_events_v2" ALTER COLUMN "headers" DROP NOT NULL;'
    );
    // A guard on the catalog skips a retry without taking a lock on the table.
    expect(doBlock).toContain('pg_attribute');
    expect(doBlock).toContain('attnotnull');
    expect(doBlock).toContain('lock_not_available');
    expect(doBlock).toMatch(/END \$\$;$/);
  });

  it('leaves payload and headers nullable on the table and every partition', async () => {
    const columns = await schemaTestDb.db.execute<{
      relation: string;
      name: string;
      not_null: boolean;
    }>(sql`
      SELECT attrelid::regclass::text AS relation, attname AS name, attnotnull AS not_null
      FROM pg_attribute
      WHERE attrelid IN (
          SELECT 'public.webhook_events_v2'::regclass
          UNION ALL
          SELECT inhrelid FROM pg_inherits WHERE inhparent = 'public.webhook_events_v2'::regclass
        )
        AND attname IN ('payload', 'headers')
        AND NOT attisdropped
    `);
    const parent = columns.rows.filter(column => column.relation === 'webhook_events_v2');
    expect(parent.map(column => column.name).sort()).toEqual(['headers', 'payload']);
    expect(columns.rows.filter(column => column.not_null)).toEqual([]);
  });

  it('takes no lock on a retry and stores NULL bodies', async () => {
    const rollback = new Error('rollback webhook_events_v2 migration retry');
    await expect(
      schemaTestDb.db.transaction(async tx => {
        await tx.execute(sql.raw(doBlock!));

        const locks = await tx.execute<{ mode: string }>(sql`
          SELECT mode FROM pg_locks
          WHERE pid = pg_backend_pid()
            AND locktype = 'relation'
            AND relation = 'public.webhook_events_v2'::regclass
            AND mode = 'AccessExclusiveLock'
        `);
        expect(locks.rows).toEqual([]);

        // A partition far from the live ones, so the insert does not depend on provisioning.
        await tx.execute(sql`
          CREATE TABLE webhook_events_v2_migration_test PARTITION OF webhook_events_v2
          FOR VALUES FROM ('2099-01-01 00:00:00+00') TO ('2099-01-02 00:00:00+00')
        `);
        const inserted = await tx.execute<{ payload: unknown; headers: unknown }>(sql`
          INSERT INTO webhook_events_v2
            (platform, event_type, event_signature, owned_by_organization_id, created_at)
          VALUES
            ('github', 'push', ${`sig-${crypto.randomUUID()}`}, ${crypto.randomUUID()}::uuid,
             '2099-01-01 12:00:00+00')
          RETURNING payload, headers
        `);
        expect(inserted.rows).toEqual([{ payload: null, headers: null }]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });
});

it('keeps legacy usage metadata lookups free of foreign key checks', async () => {
  // The snapshot alone cannot detect a drop skipped by a catalog guard on a truncated name.
  const result = await schemaTestDb.db.execute(sql`
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.microdollar_usage_metadata'::regclass AND contype = 'f'
      AND confrelid IN (
        'public.http_user_agent'::regclass, 'public.http_ip'::regclass,
        'public.vercel_ip_city'::regclass, 'public.vercel_ip_country'::regclass,
        'public.ja4_digest'::regclass
      )
  `);
  expect(result.rows).toEqual([]);
});

describe('microdollar_usage_v2', () => {
  it('covers the combined legacy schema except for deliberately replaced or retired fields', async () => {
    const columns = await schemaTestDb.db.execute<{
      table_name: string;
      column_name: string;
      data_type: string;
    }>(sql`
      SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('microdollar_usage', 'microdollar_usage_metadata', 'microdollar_usage_v2')
    `);
    const replacements = new Map([
      ['kilo_user_id', 'user_numeric_id'],
      ['organization_id', 'organization_numeric_id'],
      ['provider', 'provider_id'],
      ['model', 'model_id'],
      ['requested_model', 'requested_model_id'],
      ['inference_provider', 'inference_provider_id'],
      ['project_id', 'project_id'],
      ['machine_id', 'machine_numeric_id'],
      ['session_id', 'session_numeric_id'],
      ['parent_session_id', 'parent_session_numeric_id'],
    ]);
    const omitted = new Set(['cache_discount', 'routing_candidates', 'routing_candidate_count']);
    const expected = new Map<string, string>();
    const actual = new Map<string, string>();
    for (const { table_name, column_name, data_type } of columns.rows) {
      if (table_name === 'microdollar_usage_v2') {
        actual.set(column_name, data_type);
      } else if (!omitted.has(column_name)) {
        const replacement = replacements.get(column_name);
        if (replacement) {
          const wide = column_name === 'machine_id' || column_name.endsWith('session_id');
          expected.set(replacement, wide ? 'bigint' : 'integer');
        } else {
          expected.set(column_name, data_type);
        }
      }
    }
    expect(actual).toEqual(expected);
    // Every request pays for this row. See "Adding columns or indexes" in AGENTS.md
    // before extending either list.
    const narrowTypes = new Set(['bigint', 'integer', 'smallint', 'real', 'boolean']);
    expect(Object.fromEntries([...actual].filter(([, type]) => !narrowTypes.has(type)))).toEqual({
      id: 'uuid',
      created_at: 'timestamp with time zone',
      client_request_id: 'text',
    });
  });

  it('has no unlisted indexes', async () => {
    const parent = await schemaTestDb.db.execute<{ definition: string }>(sql`
      SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index
      WHERE indrelid = 'public.microdollar_usage_v2'::regclass
    `);
    expect(parent.rows.map(row => row.definition).sort()).toEqual([
      'CREATE INDEX "IDX_microdollar_usage_v2_created_at" ON ONLY public.microdollar_usage_v2 USING brin (created_at)',
      'CREATE INDEX "IDX_microdollar_usage_v2_org_numeric_created_at" ON ONLY public.microdollar_usage_v2 USING btree (organization_numeric_id, created_at) WHERE (organization_numeric_id IS NOT NULL)',
      'CREATE INDEX "IDX_microdollar_usage_v2_session" ON ONLY public.microdollar_usage_v2 USING btree (session_numeric_id) WHERE (session_numeric_id IS NOT NULL)',
      'CREATE INDEX "IDX_microdollar_usage_v2_user_created_at" ON ONLY public.microdollar_usage_v2 USING btree (user_numeric_id, created_at) WHERE (user_numeric_id IS NOT NULL)',
      'CREATE UNIQUE INDEX microdollar_usage_v2_id_created_at_pk ON ONLY public.microdollar_usage_v2 USING btree (id, created_at)',
    ]);

    const unattached = await schemaTestDb.db.execute<{ definition: string }>(sql`
      SELECT pg_get_indexdef(pg_index.indexrelid) AS definition
      FROM pg_inherits partition
      JOIN pg_index ON pg_index.indrelid = partition.inhrelid
      WHERE partition.inhparent = 'public.microdollar_usage_v2'::regclass
        AND NOT EXISTS (SELECT FROM pg_inherits WHERE inhrelid = pg_index.indexrelid)
    `);
    expect(unattached.rows).toEqual([]);
  });

  it('routes UTC month boundaries and configures vacuum on each leaf', async () => {
    const result = await schemaTestDb.db.execute(sql`
      SELECT pg_get_partkeydef(p.oid) AS key, bool_and(c.reloptions @> ARRAY[
        'autovacuum_vacuum_insert_scale_factor=0', 'autovacuum_vacuum_insert_threshold=500000',
        'autovacuum_freeze_min_age=0', 'autovacuum_vacuum_cost_delay=20',
        'autovacuum_analyze_scale_factor=0.01'
      ] AND c.reloptions IS NOT NULL) AS tuned
      FROM pg_class p JOIN pg_inherits i ON p.oid = i.inhparent
      JOIN pg_class c ON c.oid = i.inhrelid
      WHERE p.oid = 'public.microdollar_usage_v2'::regclass GROUP BY p.oid
    `);
    expect(result.rows).toEqual([{ key: 'RANGE (created_at)', tuned: true }]);
    const rollback = new Error('rollback partition probes');
    await expect(
      schemaTestDb.db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL TIME ZONE 'America/Los_Angeles'`);
        const now = new Date();
        const dates = [
          '2025-03-01T00:00:00.000Z',
          '2025-03-31T23:59:59.999Z',
          '2025-04-01T00:00:00Z',
          ...[0, 1, 2].map(offset =>
            new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString()
          ),
        ];
        const id = crypto.randomUUID();
        const [machine] = await tx
          .insert(schema.usage_machine)
          .values({ machine_id: id, machine_numeric_id: 2 ** 31 })
          .returning();
        const usage = {
          id,
          machine_numeric_id: machine.machine_numeric_id,
          cost: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_write_tokens: 0,
          cache_hit_tokens: 0,
        };
        await expect(
          tx.transaction(async nested => {
            await nested.insert(schema.microdollar_usage_v2).values({
              ...usage,
              created_at: '2025-02-28T23:59:59.999999Z',
            });
          })
        ).rejects.toMatchObject({ cause: { code: '23514' } });
        const rows = await tx
          .insert(schema.microdollar_usage_v2)
          .values(dates.map(created_at => ({ ...usage, created_at })))
          .returning({ leaf: sql<string>`tableoid::regclass::text` });
        expect(rows.map(row => row.leaf).sort()).toEqual(
          dates.map(date => `microdollar_usage_v2_${date.slice(0, 7).replace('-', '_')}`).sort()
        );
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });
});

it('migration 0384 keeps insert-triggered autovacuum frequent on microdollar_usage', async () => {
  const result = await schemaTestDb.db.execute<{ reloptions: string[] | null }>(sql`
    SELECT reloptions FROM pg_class WHERE oid = to_regclass('public.microdollar_usage')
  `);
  expect(result.rows[0]?.reloptions).toEqual(
    expect.arrayContaining([
      'autovacuum_vacuum_insert_scale_factor=0',
      'autovacuum_vacuum_insert_threshold=500000',
    ])
  );
});

it('migration 0436 freezes usage rows early and throttles their vacuum', async () => {
  const result = await schemaTestDb.db.execute<{
    relname: string;
    reloptions: string[] | null;
  }>(sql`
    SELECT relname, reloptions FROM pg_class
    WHERE oid IN (
      to_regclass('public.microdollar_usage'),
      to_regclass('public.microdollar_usage_metadata')
    )
  `);
  const byName = new Map(result.rows.map(row => [row.relname, row.reloptions]));
  const expected = expect.arrayContaining([
    'autovacuum_vacuum_insert_scale_factor=0',
    'autovacuum_vacuum_insert_threshold=500000',
    'autovacuum_freeze_min_age=0',
    'autovacuum_vacuum_cost_delay=20',
  ]);

  expect(byName.get('microdollar_usage')).toEqual(expected);
  expect(byName.get('microdollar_usage_metadata')).toEqual(expected);
});

it('migration 0463 drops the unused abuse classification index', async () => {
  const result = await schemaTestDb.db.execute<{ index: string | null }>(sql`
    SELECT to_regclass('public.idx_abuse_classification')::text AS index
  `);
  expect(result.rows).toEqual([{ index: null }]);
});

it('migration 0464 drops the abuse classification column and the index that carried it', async () => {
  const result = await schemaTestDb.db.execute<{
    agg_index: string | null;
    usage_column: boolean;
    view_column: boolean;
    has_usage_default: string | null;
    has_usage_not_null: boolean | null;
  }>(sql`
    SELECT
      to_regclass('public.idx_kilo_user_id_abuse_agg1')::text AS agg_index,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'microdollar_usage'
          AND column_name = 'abuse_classification'
      ) AS usage_column,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'microdollar_usage_view'
          AND column_name = 'abuse_classification'
      ) AS view_column,
      (SELECT column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'kilocode_users'
          AND column_name = 'has_usage') AS has_usage_default,
      (SELECT is_nullable = 'NO' FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'kilocode_users'
          AND column_name = 'has_usage') AS has_usage_not_null
  `);
  expect(result.rows).toEqual([
    {
      agg_index: null,
      usage_column: false,
      view_column: false,
      has_usage_default: 'false',
      has_usage_not_null: true,
    },
  ]);
});

it('migration 0462 builds the production microdollar_usage organization index', async () => {
  const result = await schemaTestDb.db.execute<{ indexdef: string; indisvalid: boolean }>(sql`
    SELECT pg_get_indexdef(x.indexrelid) AS indexdef, x.indisvalid
    FROM pg_index x
    WHERE x.indexrelid = to_regclass('public.idx_microdollar_usage_org_created_at')
  `);
  expect(result.rows).toEqual([
    {
      indexdef:
        'CREATE INDEX idx_microdollar_usage_org_created_at ON public.microdollar_usage USING btree (organization_id, created_at) WHERE (organization_id IS NOT NULL)',
      indisvalid: true,
    },
  ]);
});

it('migration 0345 backfills old owners and folders to activity and copies built-in agent overrides', async () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0345_cloud_agent_stacked_workspaces.sql'),
    'utf8'
  );
  const backfills = migration
    .split('-->  statement-breakpoint')
    .slice(1)
    .map(statement => statement.trim());
  expect(backfills).toHaveLength(3);
  expect(backfills[0]).toContain('INSERT INTO "cloud_agent_user_settings"');
  expect(backfills[1]).toContain('FROM "cloud_agent_builtin_agent_settings"');
  expect(backfills[2]).toContain('UPDATE "cloud_agent_workspace_folders"');

  await schemaTestDb.db.transaction(async tx => {
    for (const table of [
      'cloud_agent_user_settings',
      'cloud_agent_builtin_agent_settings',
      'cloud_agent_worktrees',
      'cloud_agent_workspace_folders',
    ]) {
      await tx.execute(
        sql.raw(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL) ON COMMIT DROP`)
      );
    }
    const organizationId = crypto.randomUUID();
    await tx.insert(schema.cloud_agent_worktrees).values([
      { worktree_id: 'old-personal-one', kilo_user_id: 'oauth/old-owner' },
      { worktree_id: 'old-personal-two', kilo_user_id: 'oauth/old-owner' },
      { worktree_id: 'old-org', kilo_user_id: 'oauth/old-owner', organization_id: organizationId },
      { worktree_id: 'old-other-owner', kilo_user_id: 'oauth/other-owner' },
      { worktree_id: 'old-explicit-preference', kilo_user_id: 'oauth/explicit-owner' },
    ]);
    await tx.insert(schema.cloud_agent_user_settings).values({
      kilo_user_id: 'oauth/explicit-owner',
      workspace_order: 'created',
    });
    const oldOwnerAgents = { explore: { model: 'kilo/anthropic/claude-haiku-4.5' } };
    const agentsOnlyAgents = { plan: { disable: true } };
    await tx.insert(schema.cloud_agent_builtin_agent_settings).values([
      { user_id: 'oauth/old-owner', agents: oldOwnerAgents },
      { user_id: 'oauth/agents-only-owner', agents: agentsOnlyAgents },
    ]);
    const oldFolders = await tx
      .insert(schema.cloud_agent_workspace_folders)
      .values([
        { kilo_user_id: 'oauth/old-owner', name: 'Old personal', position: 0 },
        {
          kilo_user_id: 'oauth/old-owner',
          organization_id: organizationId,
          name: 'Old organization',
          position: 0,
        },
        { kilo_user_id: 'oauth/folder-only-owner', name: 'No worktree', position: 0 },
      ])
      .returning();
    for (const statement of backfills) await tx.execute(sql.raw(statement));
    const settings = await tx.select().from(schema.cloud_agent_user_settings);
    expect(settings).toHaveLength(4);
    expect(settings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kilo_user_id: 'oauth/old-owner',
          workspace_order: 'activity',
          builtin_agents: oldOwnerAgents,
        }),
        expect.objectContaining({
          kilo_user_id: 'oauth/other-owner',
          workspace_order: 'activity',
          builtin_agents: {},
        }),
        expect.objectContaining({
          kilo_user_id: 'oauth/explicit-owner',
          workspace_order: 'created',
          builtin_agents: {},
        }),
        expect.objectContaining({
          kilo_user_id: 'oauth/agents-only-owner',
          workspace_order: 'manual',
          builtin_agents: agentsOnlyAgents,
        }),
      ])
    );
    const updatedFolders = await tx.select().from(schema.cloud_agent_workspace_folders);
    expect(updatedFolders).toHaveLength(oldFolders.length);
    for (const folder of oldFolders) {
      expect(updatedFolders).toContainEqual({ ...folder, sort_mode: 'activity' });
    }
    const [newSettings] = await tx
      .insert(schema.cloud_agent_user_settings)
      .values({ kilo_user_id: 'oauth/new-owner' })
      .returning();
    expect(newSettings).toMatchObject({ workspace_order: 'manual', builtin_agents: {} });
    const [newFolder] = await tx
      .insert(schema.cloud_agent_workspace_folders)
      .values({ kilo_user_id: 'oauth/new-owner', name: 'New folder', position: 0 })
      .returning();
    expect(newFolder).toMatchObject({ kind: 'manual', smart_preset: null, sort_mode: 'manual' });
  });
});

it('webhook profile migration preserves saved rows and only relaxes the explicit profile requirement', async () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0297_white_lenny_balinger.sql'),
    'utf8'
  );
  await schemaTestDb.db.transaction(async tx => {
    // A temporary clone isolates the migration from the real shared table.
    await tx.execute(
      sql.raw(
        'CREATE TEMP TABLE cloud_agent_webhook_triggers (LIKE public.cloud_agent_webhook_triggers INCLUDING ALL) ON COMMIT DROP'
      )
    );
    await tx.execute(
      sql.raw(
        'ALTER TABLE cloud_agent_webhook_triggers DROP CONSTRAINT "CHK_cloud_agent_webhook_triggers_cloud_agent_fields"'
      )
    );
    await tx.execute(
      sql.raw(
        `ALTER TABLE cloud_agent_webhook_triggers ADD CONSTRAINT "CHK_cloud_agent_webhook_triggers_cloud_agent_fields" CHECK (target_type != 'cloud_agent' OR (github_repo IS NOT NULL AND profile_id IS NOT NULL))`
      )
    );
    await tx.execute(sql`INSERT INTO cloud_agent_webhook_triggers (trigger_id, user_id, github_repo, profile_id)
      VALUES ('saved-trigger', 'oauth/migration-user', 'owner/repo', '00000000-0000-4000-8000-000000000001')`);
    const before = await tx.execute(sql`SELECT * FROM cloud_agent_webhook_triggers`);
    for (const statement of migration.split('--> statement-breakpoint')) {
      if (statement.trim()) await tx.execute(sql.raw(statement));
    }
    const after = await tx.execute(sql`SELECT * FROM cloud_agent_webhook_triggers`);
    expect(after.rows).toEqual(before.rows);
    await tx.execute(sql`INSERT INTO cloud_agent_webhook_triggers (trigger_id, user_id, github_repo)
      VALUES ('no-profile', 'oauth/migration-user', 'owner/repo')`);
    const optional = await tx.execute(
      sql`SELECT profile_id FROM cloud_agent_webhook_triggers WHERE trigger_id = 'no-profile'`
    );
    expect(optional.rows).toEqual([{ profile_id: null }]);
    await expect(
      tx.transaction(async nested => {
        await nested.execute(sql`INSERT INTO cloud_agent_webhook_triggers (trigger_id, user_id)
        VALUES ('no-repo', 'oauth/migration-user')`);
      })
    ).rejects.toThrow();
    await expect(
      tx.transaction(async nested => {
        await nested.execute(sql`INSERT INTO cloud_agent_webhook_triggers (trigger_id, github_repo)
        VALUES ('no-owner', 'owner/repo')`);
      })
    ).rejects.toThrow();
    await expect(
      tx.transaction(async nested => {
        await nested.execute(sql`INSERT INTO cloud_agent_webhook_triggers (trigger_id, user_id, target_type)
        VALUES ('no-instance', 'oauth/migration-user', 'kiloclaw_chat')`);
      })
    ).rejects.toThrow();
  });
});

it('migration 0239 executes the deterministic GitHub installation backfill idempotently', async () => {
  const migration = fs.readFileSync(
    path.join(__dirname, 'migrations/0239_old_hemingway.sql'),
    'utf8'
  );
  const dml = migration
    .split('-->  statement-breakpoint')
    .map(statement => statement.trim())
    .filter(statement => statement.startsWith('WITH eligible AS'));
  expect(dml).toHaveLength(2);
  expect(dml[0]).toContain('INSERT INTO github_app_installations');
  expect(dml[1]).toContain('UPDATE platform_integrations');
  const rollback = new Error('rollback migration 0238 execution test');
  await expect(
    schemaTestDb.db.transaction(async tx => {
      const userId = `github-migration-${crypto.randomUUID()}`;
      await tx.insert(schema.kilocode_users).values({
        id: userId,
        google_user_email: `${userId}@example.com`,
        google_user_name: 'GitHub migration test',
        google_user_image_url: '',
        stripe_customer_id: `cus_${crypto.randomUUID()}`,
      });
      const otherUserId = `github-migration-${crypto.randomUUID()}`;
      await tx.insert(schema.kilocode_users).values({
        id: otherUserId,
        google_user_email: `${otherUserId}@example.com`,
        google_user_name: 'GitHub migration peer',
        google_user_image_url: '',
        stripe_customer_id: `cus_${crypto.randomUUID()}`,
      });
      const prefix = Date.now().toString();
      const ids = {
        standard: `${prefix}01`,
        lite: `${prefix}02`,
        preexisting: `${prefix}03`,
        malformed: `bad-${prefix}`,
        inactive: `${prefix}04`,
        suspended: `${prefix}05`,
        authInvalid: `${prefix}06`,
        disconnected: `${prefix}07`,
        nonApp: `${prefix}08`,
        ambiguous: `${prefix}09`,
        deduplicated: `${prefix}10`,
      };
      const [preexisting] = await tx
        .insert(schema.github_app_installations)
        .values({
          github_app_type: 'standard',
          installation_id: ids.preexisting,
          lifecycle_state: 'active',
        })
        .returning();
      const base = {
        owned_by_user_id: userId,
        platform: 'github',
        integration_type: 'app',
        integration_status: 'active',
      } as const;
      const fixtures = await tx
        .insert(schema.platform_integrations)
        .values([
          { ...base, platform_installation_id: ids.standard, github_app_type: null },
          { ...base, platform_installation_id: ids.lite, github_app_type: 'lite' },
          { ...base, platform_installation_id: ids.preexisting, github_app_type: 'standard' },
          { ...base, platform_installation_id: ids.malformed, github_app_type: 'standard' },
          {
            ...base,
            platform_installation_id: ids.inactive,
            github_app_type: 'standard',
            integration_status: 'suspended',
          },
          {
            ...base,
            platform_installation_id: ids.suspended,
            github_app_type: 'standard',
            suspended_at: new Date().toISOString(),
            suspended_by: 'github_suspended',
          },
          {
            ...base,
            platform_installation_id: ids.authInvalid,
            github_app_type: 'standard',
            auth_invalid_at: new Date().toISOString(),
            auth_invalid_reason: 'test',
          },
          {
            ...base,
            platform_installation_id: ids.disconnected,
            github_app_type: 'standard',
            github_disconnected_at: new Date().toISOString(),
          },
          {
            ...base,
            platform_installation_id: ids.nonApp,
            github_app_type: 'standard',
            integration_type: 'token',
          },
          { ...base, platform_installation_id: ids.ambiguous, github_app_type: null },
          {
            ...base,
            owned_by_user_id: otherUserId,
            platform_installation_id: ids.ambiguous,
            github_app_type: 'standard',
          },
          {
            ...base,
            platform_installation_id: null,
            github_app_type: 'standard',
            integration_status: 'suspended',
            suspended_at: new Date().toISOString(),
            suspended_by: 'migration-0205-github-dedup',
            metadata: { github_dedup: { original_installation_id: ids.deduplicated } },
          },
        ])
        .returning();
      for (const statement of dml) await tx.execute(sql.raw(statement));
      const firstCanonicalCount = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.github_app_installations);
      const linked = await tx
        .select()
        .from(schema.platform_integrations)
        .where(eq(schema.platform_integrations.owned_by_user_id, userId));
      const linkedIds = linked
        .filter(row => row.github_installation_id)
        .map(row => row.platform_installation_id);
      expect(linkedIds.sort()).toEqual([ids.lite, ids.preexisting, ids.standard].sort());
      expect(
        linked.find(row => row.platform_installation_id === ids.preexisting)?.github_installation_id
      ).toBe(preexisting.id);
      const canonicalRows = await tx
        .select({
          id: schema.github_app_installations.id,
          appType: schema.github_app_installations.github_app_type,
          installationId: schema.github_app_installations.installation_id,
        })
        .from(schema.github_app_installations)
        .where(inArray(schema.github_app_installations.installation_id, Object.values(ids)));
      expect(
        canonicalRows
          .map(row => ({ appType: row.appType, installationId: row.installationId }))
          .sort((left, right) => left.installationId.localeCompare(right.installationId))
      ).toEqual(
        [
          { appType: 'standard', installationId: ids.standard },
          { appType: 'lite', installationId: ids.lite },
          { appType: 'standard', installationId: ids.preexisting },
        ].sort((left, right) => left.installationId.localeCompare(right.installationId))
      );
      for (const excluded of [
        ids.malformed,
        ids.inactive,
        ids.suspended,
        ids.authInvalid,
        ids.disconnected,
        ids.deduplicated,
        ids.nonApp,
        ids.ambiguous,
      ]) {
        expect(canonicalRows.some(row => row.installationId === excluded)).toBe(false);
      }
      for (const statement of dml) await tx.execute(sql.raw(statement));
      const secondCanonicalCount = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.github_app_installations);
      expect(secondCanonicalCount).toEqual(firstCanonicalCount);
      const rebound = await tx
        .select()
        .from(schema.platform_integrations)
        .where(eq(schema.platform_integrations.id, fixtures[2]?.id ?? ''));
      expect(rebound[0]?.github_installation_id).toBe(preexisting.id);
      throw rollback;
    })
  ).rejects.toBe(rollback);
});

async function withKiloPassTestUser(
  testFn: (params: { userId: string }) => Promise<void>
): Promise<void> {
  const userId = `schema-kilo-pass-${crypto.randomUUID()}`;

  await schemaTestDb.db.insert(schema.kilocode_users).values({
    id: userId,
    google_user_email: `${userId}@example.com`,
    google_user_name: 'Schema Test User',
    google_user_image_url: 'https://example.com/avatar.png',
    stripe_customer_id: `cus_${crypto.randomUUID()}`,
  });

  try {
    await testFn({ userId });
  } finally {
    await schemaTestDb.db.delete(schema.kilocode_users).where(eq(schema.kilocode_users.id, userId));
  }
}

async function insertKiloPassSubscription(values: {
  userId: string;
  paymentProvider: KiloPassPaymentProvider;
  providerSubscriptionId: string | null;
  stripeSubscriptionId: string | null;
}): Promise<string> {
  const [subscription] = await schemaTestDb.db
    .insert(schema.kilo_pass_subscriptions)
    .values({
      kilo_user_id: values.userId,
      payment_provider: values.paymentProvider,
      provider_subscription_id: values.providerSubscriptionId,
      stripe_subscription_id: values.stripeSubscriptionId,
      tier: KiloPassTier.Tier19,
      cadence: KiloPassCadence.Monthly,
      status: 'active',
    })
    .returning({ id: schema.kilo_pass_subscriptions.id });

  if (!subscription) {
    throw new Error('Failed to insert Kilo Pass subscription');
  }

  return subscription.id;
}

async function insertKiloPassStorePurchase(values: {
  subscriptionId: string;
  userId: string;
  paymentProvider: KiloPassPaymentProvider;
  providerSubscriptionId: string;
  providerTransactionId?: string;
}): Promise<void> {
  await schemaTestDb.db.insert(schema.kilo_pass_store_purchases).values({
    kilo_pass_subscription_id: values.subscriptionId,
    kilo_user_id: values.userId,
    payment_provider: values.paymentProvider,
    product_id: 'kilopass.tier19.monthly.v1',
    provider_subscription_id: values.providerSubscriptionId,
    provider_transaction_id: values.providerTransactionId ?? `tx-${crypto.randomUUID()}`,
    environment: 'Sandbox',
    purchased_at: '2026-05-01T00:00:00.000Z',
  });
}

async function expectProviderIdsCheckViolation(insertPromise: Promise<unknown>): Promise<void> {
  await expect(insertPromise).rejects.toMatchObject({
    cause: {
      constraint: 'kilo_pass_subscriptions_provider_ids_check',
    },
  });
}

async function expectStorePurchaseConstraintViolation(
  insertPromise: Promise<unknown>,
  constraint: string
): Promise<void> {
  await expect(insertPromise).rejects.toMatchObject({
    cause: {
      constraint,
    },
  });
}

describe('user data export cleanup reasons', () => {
  afterEach(async () => {
    await schemaTestDb.db.execute(sql`
      DELETE FROM user_data_export_object_deletions
      WHERE object_key LIKE 'exports/schema-recovery-test-%'
    `);
  });

  it.each(['account_deletion', 'admin_cancel', 'admin_replace'] as const)(
    'accepts %s cleanup work',
    async reason => {
      const key = `exports/schema-recovery-test-${reason}/kilo-data-export.jsonl.gz`;
      await expect(
        schemaTestDb.db.insert(schema.user_data_export_object_deletions).values({
          object_key: key,
          reason,
        })
      ).resolves.toBeDefined();
    }
  );

  it('rejects unknown cleanup reasons', async () => {
    await expect(
      schemaTestDb.db.execute(sql`
        INSERT INTO user_data_export_object_deletions (object_key, reason)
        VALUES ('exports/schema-recovery-test-unknown/kilo-data-export.jsonl.gz', 'unknown')
      `)
    ).rejects.toMatchObject({
      cause: { constraint: 'user_data_export_object_deletions_reason_check' },
    });
  });
});

type CodingPlanInventoryInsert = typeof schema.coding_plan_key_inventory.$inferInsert;
type CodingPlanSubscriptionInsert = typeof schema.coding_plan_subscriptions.$inferInsert;

async function withCodingPlanSchemaUser(
  testFn: (params: { userId: string }) => Promise<void>
): Promise<void> {
  const userId = `schema-coding-plan-${crypto.randomUUID()}`;

  await schemaTestDb.db.insert(schema.kilocode_users).values({
    id: userId,
    google_user_email: `${userId}@example.com`,
    google_user_name: 'Schema Test User',
    google_user_image_url: 'https://example.com/avatar.png',
    stripe_customer_id: `cus_${crypto.randomUUID()}`,
  });

  try {
    await testFn({ userId });
  } finally {
    await schemaTestDb.db
      .delete(schema.coding_plan_subscriptions)
      .where(eq(schema.coding_plan_subscriptions.user_id, userId));
    await schemaTestDb.db
      .delete(schema.coding_plan_key_inventory)
      .where(eq(schema.coding_plan_key_inventory.assigned_to_user_id, userId));
    await schemaTestDb.db.delete(schema.kilocode_users).where(eq(schema.kilocode_users.id, userId));
  }
}

async function insertCodingPlanInventoryKey(values: {
  userId: string;
  planId: string;
  providerId: string;
  upstreamUsageId?: string;
}): Promise<string> {
  const [inventoryKey] = await schemaTestDb.db
    .insert(schema.coding_plan_key_inventory)
    .values({
      plan_id: values.planId,
      provider_id: values.providerId,
      upstream_plan_id: `upstream-${crypto.randomUUID()}`,
      upstream_usage_id: values.upstreamUsageId,
      credential_fingerprint: `fingerprint-${crypto.randomUUID()}`,
      assigned_to_user_id: values.userId,
      status: 'assigned',
    } satisfies CodingPlanInventoryInsert)
    .returning({ id: schema.coding_plan_key_inventory.id });

  if (!inventoryKey) {
    throw new Error('Failed to insert Coding Plan inventory key');
  }

  return inventoryKey.id;
}

async function insertCodingPlanSubscription(values: {
  userId: string;
  planId: string;
  providerId: string;
  keyInventoryId: string;
  status?: CodingPlanSubscriptionInsert['status'];
}): Promise<void> {
  await schemaTestDb.db.insert(schema.coding_plan_subscriptions).values({
    user_id: values.userId,
    plan_id: values.planId,
    provider_id: values.providerId,
    key_inventory_id: values.keyInventoryId,
    status: values.status ?? 'active',
    cost_microdollars: 20_000_000,
    billing_period_days: 30,
    current_period_start: '2026-06-01T00:00:00.000Z',
    current_period_end: '2026-07-01T00:00:00.000Z',
    credit_renewal_at: '2026-07-01T00:00:00.000Z',
  } satisfies CodingPlanSubscriptionInsert);
}

type PlatformIntegrationInsert = typeof schema.platform_integrations.$inferInsert;
type PlatformOAuthCredentialInsert = typeof schema.platform_oauth_credentials.$inferInsert;
type PlatformAccessTokenCredentialInsert =
  typeof schema.platform_access_token_credentials.$inferInsert;

async function withPlatformAccessTokenTestData(
  testFn: (params: {
    userId: string;
    organizationId: string;
    otherOrganizationId: string;
  }) => Promise<void>
): Promise<void> {
  const userId = `schema-platform-token-${crypto.randomUUID()}`;

  await schemaTestDb.db.insert(schema.kilocode_users).values({
    id: userId,
    google_user_email: `${userId}@example.com`,
    google_user_name: 'Schema Platform Token User',
    google_user_image_url: 'https://example.com/avatar.png',
    stripe_customer_id: `cus_${crypto.randomUUID()}`,
  });

  const organizationRows = await schemaTestDb.db
    .insert(schema.organizations)
    .values([
      { name: `Schema Platform Token Org ${crypto.randomUUID()}` },
      { name: `Schema Platform Token Other Org ${crypto.randomUUID()}` },
    ])
    .returning({ id: schema.organizations.id });
  const organization = organizationRows[0];
  const otherOrganization = organizationRows[1];
  if (!organization || !otherOrganization) {
    throw new Error('Failed to insert platform access token test organizations');
  }

  try {
    await testFn({
      userId,
      organizationId: organization.id,
      otherOrganizationId: otherOrganization.id,
    });
  } finally {
    await schemaTestDb.db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, organization.id));
    await schemaTestDb.db
      .delete(schema.organizations)
      .where(eq(schema.organizations.id, otherOrganization.id));
    await schemaTestDb.db.delete(schema.kilocode_users).where(eq(schema.kilocode_users.id, userId));
  }
}

async function insertPlatformIntegration(
  organizationId: string,
  overrides: Partial<PlatformIntegrationInsert> = {}
): Promise<typeof schema.platform_integrations.$inferSelect> {
  const [integration] = await schemaTestDb.db
    .insert(schema.platform_integrations)
    .values({
      owned_by_organization_id: organizationId,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      integration_status: 'active',
      ...overrides,
    })
    .returning();

  if (!integration) {
    throw new Error('Failed to insert platform integration');
  }

  return integration;
}

async function insertPlatformAccessTokenCredential(
  integration: typeof schema.platform_integrations.$inferSelect,
  overrides: Partial<PlatformAccessTokenCredentialInsert> = {}
): Promise<typeof schema.platform_access_token_credentials.$inferSelect> {
  const now = '2026-06-24T10:00:00.000Z';
  const [credential] = await schemaTestDb.db
    .insert(schema.platform_access_token_credentials)
    .values({
      platform_integration_id: integration.id,
      token_encrypted: 'encrypted-workspace-access-token',
      provider_credential_type: 'workspace_access_token',
      provider_scopes: ['account', 'repository', 'repository:write'],
      provider_verified_at: now,
      last_validated_at: now,
      ...overrides,
    })
    .returning();

  if (!credential) {
    throw new Error('Failed to insert platform access token credential');
  }

  return credential;
}

async function insertPlatformOAuthCredential(
  integration: typeof schema.platform_integrations.$inferSelect,
  overrides: Partial<PlatformOAuthCredentialInsert> = {}
): Promise<typeof schema.platform_oauth_credentials.$inferSelect> {
  const [credential] = await schemaTestDb.db
    .insert(schema.platform_oauth_credentials)
    .values({
      platform_integration_id: integration.id,
      authorized_by_user_id: null,
      provider_subject_id: 'gitlab-subject-123',
      provider_subject_login: 'gitlab-user',
      provider_base_url: 'https://gitlab.example.com',
      access_token_encrypted: 'encrypted-gitlab-oauth-access-token',
      refresh_token_encrypted: null,
      oauth_client_secret_encrypted: 'encrypted-gitlab-oauth-client-secret',
      ...overrides,
    })
    .returning();

  if (!credential) {
    throw new Error('Failed to insert platform OAuth credential');
  }

  return credential;
}

async function expectPlatformCredentialConstraintViolation(
  insertPromise: Promise<unknown>,
  constraint: string
): Promise<void> {
  await expect(insertPromise).rejects.toMatchObject({
    cause: {
      constraint,
    },
  });
}

describe('database schema', () => {
  it('enforces blacklisted domain primary key values', async () => {
    const rollback = new Error('rollback blacklisted domain fixtures');
    await expect(
      schemaTestDb.db.transaction(async tx => {
        const domain = 'Api.Deep.Example.COM';
        const [inserted] = await tx
          .insert(schema.blacklisted_domains)
          .values({ domain })
          .returning();
        expect(inserted).toEqual({ domain });

        await expect(
          tx.transaction(nested => nested.insert(schema.blacklisted_domains).values({ domain }))
        ).rejects.toMatchObject({
          cause: { constraint: 'blacklisted_domains_pkey' },
        });

        await expect(
          tx.transaction(nested =>
            nested.execute(sql`INSERT INTO ${schema.blacklisted_domains} (domain) VALUES (NULL)`)
          )
        ).rejects.toMatchObject({ cause: { code: '23502', column: 'domain' } });

        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it('indexes Enkrypt usage lookups by inference usage across monthly partitions', async () => {
    await schemaTestDb.db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const plan = await tx.execute(sql`
        EXPLAIN SELECT * FROM ${schema.enkrypt_usage_v2}
        WHERE ${schema.enkrypt_usage_v2.microdollar_usage_id} = ${crypto.randomUUID()}::uuid
      `);
      expect(JSON.stringify(plan.rows)).toContain('Index Cond: (microdollar_usage_id =');
    });
  });

  it('indexes Enkrypt usage lookups by user across monthly partitions', async () => {
    await schemaTestDb.db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const plan = await tx.execute(sql`
        EXPLAIN SELECT * FROM ${schema.enkrypt_usage_v2}
        WHERE ${schema.enkrypt_usage_v2.user_numeric_id} = 987654321
      `);
      expect(JSON.stringify(plan.rows)).toContain('Index Cond: (user_numeric_id =');
    });
  });

  it('indexes Enkrypt usage lookups by organization across monthly partitions', async () => {
    await schemaTestDb.db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const plan = await tx.execute(sql`
        EXPLAIN SELECT * FROM ${schema.enkrypt_usage_v2}
        WHERE ${schema.enkrypt_usage_v2.organization_numeric_id} = 987654321
      `);
      expect(JSON.stringify(plan.rows)).toContain('Index Cond: (organization_numeric_id =');
    });
  });

  it('routes Enkrypt usage into monthly partitions with a timestamp-qualified primary key', async () => {
    const partitioning = await schemaTestDb.db.execute(sql`
      SELECT pg_get_partkeydef(partrelid) AS key
      FROM pg_partitioned_table
      WHERE partrelid = 'public.enkrypt_usage_v2'::regclass
    `);
    expect(partitioning.rows).toEqual([{ key: 'RANGE (created_at)' }]);

    const rollback = new Error('rollback Enkrypt partition fixtures');
    await expect(
      schemaTestDb.db.transaction(async tx => {
        const now = new Date();
        const timestamps = [0, 1].map(offset =>
          new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString()
        );
        const usage = {
          id: crypto.randomUUID(),
          microdollar_usage_id: crypto.randomUUID(),
          organization_numeric_id: 987654321,
          user_numeric_id: 987654321,
          session_numeric_id: null,
          requested_model_id: null,
          project_id: null,
          decision_id: 1,
          guardrail_id: 1,
          charged_microdollars: 100,
          enkrypt_credits_cost: 1,
          latency_ms: 10,
          scanned_characters: 100,
          fired_detector_ids: null,
        };
        await tx
          .insert(schema.enkrypt_usage_v2)
          .values(timestamps.map(created_at => ({ ...usage, created_at })));
        const partitions = await tx.execute(sql`
          SELECT tableoid::regclass::text AS name
          FROM ${schema.enkrypt_usage_v2}
          WHERE ${schema.enkrypt_usage_v2.id} = ${usage.id}
          ORDER BY ${schema.enkrypt_usage_v2.created_at}
        `);
        expect(partitions.rows).toEqual(
          timestamps.map(timestamp => ({
            name: `enkrypt_usage_v2_${timestamp.slice(0, 7).replace('-', '_')}`,
          }))
        );
        await expect(
          tx.transaction(nested =>
            nested.insert(schema.enkrypt_usage_v2).values({ ...usage, created_at: timestamps[0] })
          )
        ).rejects.toMatchObject({
          cause: {
            code: '23505',
            constraint: `enkrypt_usage_v2_${timestamps[0].slice(0, 7).replace('-', '_')}_pkey`,
          },
        });
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it('enforces NOT NULL on exactly the required Enkrypt usage columns and accepts NULL on the rest', async () => {
    const columns = await schemaTestDb.db.execute(sql`
      SELECT attname AS name, attnotnull AS not_null
      FROM pg_attribute
      WHERE attrelid = 'public.enkrypt_usage_v2'::regclass AND attnum > 0 AND NOT attisdropped
      ORDER BY attnum
    `);
    const notNullColumns = [
      'id',
      'created_at',
      'charged_microdollars',
      'organization_numeric_id',
      'user_numeric_id',
      'decision_id',
      'guardrail_id',
    ] as const;
    const nullableColumns = [
      'session_numeric_id',
      'microdollar_usage_id',
      'requested_model_id',
      'project_id',
      'enkrypt_credits_cost',
      'latency_ms',
      'scanned_characters',
      'fired_detector_ids',
    ] as const;
    expect(
      columns.rows
        .filter(column => column.not_null)
        .map(column => column.name)
        .sort()
    ).toEqual([...notNullColumns].sort());
    expect(
      columns.rows
        .filter(column => !column.not_null)
        .map(column => column.name)
        .sort()
    ).toEqual([...nullableColumns].sort());

    const rollback = new Error('rollback Enkrypt NOT NULL fixtures');
    await expect(
      schemaTestDb.db.transaction(async tx => {
        const usage = {
          id: crypto.randomUUID(),
          microdollar_usage_id: crypto.randomUUID(),
          organization_numeric_id: 987654321,
          user_numeric_id: 987654321,
          session_numeric_id: 1,
          requested_model_id: 1,
          project_id: 1,
          decision_id: 1,
          guardrail_id: 1,
          charged_microdollars: 100,
          enkrypt_credits_cost: 1,
          latency_ms: 10,
          scanned_characters: 100,
          fired_detector_ids: [1],
        };
        // A NULL `created_at` is rejected earlier, as a row no partition accepts (23514).
        for (const column of notNullColumns.filter(column => column !== 'created_at')) {
          await expect(
            tx.transaction(nested =>
              nested.insert(schema.enkrypt_usage_v2).values({ ...usage, [column]: null as never })
            )
          ).rejects.toMatchObject({ cause: { code: '23502', column } });
        }

        const nulls = Object.fromEntries(nullableColumns.map(column => [column, null]));
        await tx.insert(schema.enkrypt_usage_v2).values({ ...usage, ...nulls });
        const [stored] = await tx
          .select()
          .from(schema.enkrypt_usage_v2)
          .where(eq(schema.enkrypt_usage_v2.id, usage.id));
        expect(stored).toMatchObject(nulls);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it("should be up to date with migrations (run 'pnpm drizzle generate' if this fails)", async () => {
    const migrationsDir = path.join(__dirname, 'migrations');

    // Get the latest snapshot from the migrations folder
    const journalPath = path.join(migrationsDir, 'meta', '_journal.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf-8')) as {
      entries: { idx: number }[];
    };
    const latestEntry = journal.entries[journal.entries.length - 1];
    const latestSnapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latestEntry.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(latestSnapshotPath, 'utf-8')
    );

    // Generate current schema state
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);

    // Generate migration diff
    const migrationStatements = await generateMigration(latestSnapshot, currentSchema);

    const expect_unmigrated_changes = false;
    const has_unmigrated_changes = migrationStatements.length > 0;
    if (expect_unmigrated_changes !== has_unmigrated_changes) {
      if (expect_unmigrated_changes)
        throw new Error(
          'Schema is back up to date, please set expect_unmigrated_changes back to false'
        );
      throw new Error(
        `Schema is out of date! Run 'pnpm drizzle generate' to fix.\n` +
          `WARNING: note that IF you're DELETING esp. columns, ` +
          `then you may need to deploy the code with a schema that is lacking those columns but NOT yet migrated.\n` +
          `If you deploy a code with a column deletion in both migration and schema, the in-prod code that does effectively "select * ..." will cause drizzle's POJO mapper to crash complaining about a missing column. ` +
          `In this case, you must set const expect_unmigrated_changes = true; above. Please do generate the migration soon, however, so that other devs don't run into tricky semantic merge conflicts when they generate migrations. ` +
          `\n\nPending changes:\n${migrationStatements.join('\n')}`
      );
    }
  });

  it('requires cloud agent run diagnostic text and expiry to be set and cleared together', async () => {
    const sessionId = `schema-cloud-agent-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    await schemaTestDb.db.insert(schema.cloud_agent_sessions).values({
      cloud_agent_session_id: sessionId,
      kilo_session_id: `${sessionId}-kilo`,
      initial_message_id: `${sessionId}-initial`,
      created_at: now,
    });

    try {
      const runs = await schemaTestDb.db
        .insert(schema.cloud_agent_session_runs)
        .values([
          {
            cloud_agent_session_id: sessionId,
            message_id: 'no-diagnostic',
            status: 'failed',
          },
          {
            cloud_agent_session_id: sessionId,
            message_id: 'retained-diagnostic',
            status: 'failed',
            error_message_redacted: 'The model context limit was exceeded',
            error_expires_at: now,
          },
        ])
        .returning();

      expect(runs).toHaveLength(2);
      const clearedRuns = await schemaTestDb.db
        .update(schema.cloud_agent_session_runs)
        .set({ error_message_redacted: null, error_expires_at: null })
        .where(eq(schema.cloud_agent_session_runs.cloud_agent_session_id, sessionId))
        .returning();
      expect(clearedRuns).toHaveLength(2);
      for (const run of clearedRuns) {
        expect(run).toMatchObject({ error_message_redacted: null, error_expires_at: null });
      }
      await expect(
        schemaTestDb.db.insert(schema.cloud_agent_session_runs).values({
          cloud_agent_session_id: sessionId,
          message_id: 'missing-text',
          status: 'failed',
          error_expires_at: now,
        })
      ).rejects.toMatchObject({
        cause: { constraint: 'cloud_agent_session_runs_error_expiry_check' },
      });
      await expect(
        schemaTestDb.db.insert(schema.cloud_agent_session_runs).values({
          cloud_agent_session_id: sessionId,
          message_id: 'missing-expiry',
          status: 'failed',
          error_message_redacted: 'The model context limit was exceeded',
        })
      ).rejects.toMatchObject({
        cause: { constraint: 'cloud_agent_session_runs_error_expiry_check' },
      });
    } finally {
      await schemaTestDb.db
        .delete(schema.cloud_agent_sessions)
        .where(eq(schema.cloud_agent_sessions.cloud_agent_session_id, sessionId));
    }
  });

  describe('cloud agent repository environments', () => {
    it('enforces ownership XOR and V1 platform identity consistency', async () => {
      const userId = `schema-env-${crypto.randomUUID()}`;
      await schemaTestDb.db.insert(schema.kilocode_users).values({
        id: userId,
        google_user_email: `${userId}@example.com`,
        google_user_name: 'Schema env test',
        google_user_image_url: '',
        stripe_customer_id: `cus_${crypto.randomUUID()}`,
      });
      const [organization] = await schemaTestDb.db
        .insert(schema.organizations)
        .values({ name: `Schema env org ${crypto.randomUUID()}` })
        .returning({ id: schema.organizations.id });

      const workspaceUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const repositoryUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

      try {
        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            owned_by_organization_id: organization.id,
            name: 'both-owners',
            platform: 'github',
            repo_full_name: 'acme/widgets',
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_owner_check' },
        });

        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            name: 'no-owner',
            platform: 'github',
            repo_full_name: 'acme/widgets',
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_owner_check' },
        });

        // Raw SQL because 'gitea' is not a valid value of the typed platform
        // union; the database check is the guard for non-TypeScript writers.
        await expect(
          schemaTestDb.db.execute(sql`
            INSERT INTO cloud_agent_environments
              (owned_by_user_id, name, platform, repo_full_name, gitlab_clone_url, bitbucket_workspace_uuid)
            VALUES
              (${userId}, 'bad-platform', 'gitea', 'acme/widgets', 'https://gitlab.com/group/project.git', ${workspaceUuid}::uuid)
          `)
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_identity_check' },
        });

        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'github-with-url',
            platform: 'github',
            repo_full_name: 'acme/widgets',
            gitlab_clone_url: 'https://gitlab.com/group/project.git',
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_identity_check' },
        });

        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'gitlab-without-url',
            platform: 'gitlab',
            repo_full_name: 'group/project',
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_identity_check' },
        });

        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'bitbucket-half',
            platform: 'bitbucket',
            repo_full_name: 'team/repo',
            bitbucket_workspace_uuid: workspaceUuid,
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_identity_check' },
        });

        // V1 rows with exactly one column that breaks the rule. Each term of the
        // V1 alternative needs its own case, because removing a single term must
        // fail a test. `repo_full_name` is nullable only for V2 rows.
        const gitlabUrl = 'https://gitlab.com/group/project.git';
        const brokenV1Rows = [
          ['github-no-repo-name', { platform: 'github' }],
          [
            'github-workspace-uuid',
            {
              platform: 'github',
              repo_full_name: 'acme/widgets',
              bitbucket_workspace_uuid: workspaceUuid,
            },
          ],
          [
            'github-repository-uuid',
            {
              platform: 'github',
              repo_full_name: 'acme/widgets',
              bitbucket_repository_uuid: repositoryUuid,
            },
          ],
          [
            'gitlab-workspace-uuid',
            {
              platform: 'gitlab',
              repo_full_name: 'group/project',
              gitlab_clone_url: gitlabUrl,
              bitbucket_workspace_uuid: workspaceUuid,
            },
          ],
          [
            'gitlab-repository-uuid',
            {
              platform: 'gitlab',
              repo_full_name: 'group/project',
              gitlab_clone_url: gitlabUrl,
              bitbucket_repository_uuid: repositoryUuid,
            },
          ],
          [
            'bitbucket-no-workspace-uuid',
            {
              platform: 'bitbucket',
              repo_full_name: 'team/repo',
              bitbucket_repository_uuid: repositoryUuid,
            },
          ],
          [
            'bitbucket-with-gitlab-url',
            {
              platform: 'bitbucket',
              repo_full_name: 'team/repo',
              bitbucket_workspace_uuid: workspaceUuid,
              bitbucket_repository_uuid: repositoryUuid,
              gitlab_clone_url: gitlabUrl,
            },
          ],
        ] as const satisfies readonly (readonly [
          string,
          Partial<typeof schema.cloud_agent_environments.$inferInsert>,
        ])[];
        for (const [name, columns] of brokenV1Rows) {
          await expect(
            schemaTestDb.db
              .insert(schema.cloud_agent_environments)
              .values({ owned_by_user_id: userId, name, ...columns })
          ).rejects.toMatchObject({
            cause: { constraint: 'cloud_agent_environments_identity_check' },
          });
        }

        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          owned_by_user_id: userId,
          name: 'github-ok',
          platform: 'github',
          repo_full_name: 'acme/widgets',
        });
        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          owned_by_organization_id: organization.id,
          name: 'bitbucket-ok',
          platform: 'bitbucket',
          repo_full_name: 'team/repo',
          bitbucket_workspace_uuid: workspaceUuid,
          bitbucket_repository_uuid: repositoryUuid,
        });
      } finally {
        await schemaTestDb.db
          .delete(schema.cloud_agent_environments)
          .where(eq(schema.cloud_agent_environments.owned_by_user_id, userId));
        await schemaTestDb.db
          .delete(schema.cloud_agent_environments)
          .where(eq(schema.cloud_agent_environments.owned_by_organization_id, organization.id));
        await schemaTestDb.db
          .delete(schema.organizations)
          .where(eq(schema.organizations.id, organization.id));
        await schemaTestDb.db
          .delete(schema.kilocode_users)
          .where(eq(schema.kilocode_users.id, userId));
      }
    });

    it('accepts exactly one of the V1 and V2 identity alternatives', async () => {
      const userId = `schema-env-v2-${crypto.randomUUID()}`;
      await schemaTestDb.db.insert(schema.kilocode_users).values({
        id: userId,
        google_user_email: `${userId}@example.com`,
        google_user_name: 'Schema env V2 test',
        google_user_image_url: '',
        stripe_customer_id: `cus_${crypto.randomUUID()}`,
      });
      const members = [
        { platform: 'github', repoFullName: 'acme/widgets' },
        { platform: 'github', repoFullName: 'acme/gadgets' },
      ];
      const workspaceUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const repositoryUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const identityCheck = { cause: { constraint: 'cloud_agent_environments_identity_check' } };

      try {
        // V1: no repositories and the whole identity.
        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          owned_by_user_id: userId,
          name: 'v1',
          platform: 'github',
          repo_full_name: 'acme/widgets',
        });

        // V2: repositories and no identity column.
        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          owned_by_user_id: userId,
          name: 'v2',
          repositories: members,
        });

        // A V2 environment may contain a repository that also has a V1 environment,
        // and a second V2 environment may repeat the same members.
        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          owned_by_user_id: userId,
          name: 'v2-again',
          repositories: members,
        });

        // Neither alternative: an all-null row.
        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'neither',
          })
        ).rejects.toMatchObject(identityCheck);

        // V1 with a null platform: `platform = 'github'` would be UNKNOWN, so the
        // check must test `platform IS NOT NULL` explicitly.
        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'v1-null-platform',
            repo_full_name: 'acme/widgets',
          })
        ).rejects.toMatchObject(identityCheck);

        // Both alternatives at once.
        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'both',
            platform: 'github',
            repo_full_name: 'acme/widgets',
            repositories: members,
          })
        ).rejects.toMatchObject(identityCheck);

        // V2 with an empty list.
        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'v2-empty',
            repositories: [],
          })
        ).rejects.toMatchObject(identityCheck);

        // V2 whose value is not an array.
        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'v2-object',
            repositories: { platform: 'github', repoFullName: 'acme/widgets' },
          })
        ).rejects.toMatchObject(identityCheck);

        // V2 with any one identity column set. Each column needs its own case:
        // dropping one `IS NULL` term from the V2 alternative must fail one case.
        const strayIdentityColumns = [
          { platform: 'github' },
          { repo_full_name: 'acme/widgets' },
          { gitlab_clone_url: 'https://gitlab.com/group/project.git' },
          { bitbucket_workspace_uuid: workspaceUuid },
          { bitbucket_repository_uuid: repositoryUuid },
        ] satisfies Partial<typeof schema.cloud_agent_environments.$inferInsert>[];
        for (const stray of strayIdentityColumns) {
          await expect(
            schemaTestDb.db.insert(schema.cloud_agent_environments).values({
              owned_by_user_id: userId,
              name: `v2-stray-${Object.keys(stray)[0]}`,
              repositories: members,
              ...stray,
            })
          ).rejects.toMatchObject(identityCheck);
        }

        // The V1 unique indexes cover V1 rows only: a second V1 row for the same
        // repository is still rejected.
        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'v1-again',
            platform: 'github',
            repo_full_name: 'acme/widgets',
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'UQ_cloud_agent_environments_github_user' },
        });

        const migration = fs.readFileSync(
          path.join(__dirname, 'migrations/0330_windy_iron_monger.sql'),
          'utf8'
        );
        const client = await schemaTestDb.pool.connect();
        try {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            await client.query('BEGIN');
            for (const statement of migration.split('--> statement-breakpoint')) {
              await client.query(statement);
            }
            await client.query('COMMIT');
          }
          const index = await client.query(`
            SELECT indisvalid, indisready FROM pg_index
            WHERE indexrelid = '"IDX_cloud_agent_environments_repositories"'::regclass
          `);
          expect(index.rows).toEqual([{ indisvalid: true, indisready: true }]);
        } finally {
          await client.query('ROLLBACK');
          client.release();
        }

        const matches = await schemaTestDb.db
          .select({ name: schema.cloud_agent_environments.name })
          .from(schema.cloud_agent_environments)
          .where(
            sql`${schema.cloud_agent_environments.owned_by_user_id} = ${userId} AND ${schema.cloud_agent_environments.repositories} @> ${JSON.stringify([members[1]])}::jsonb`
          );
        expect(matches.map(row => row.name).sort()).toEqual(['v2', 'v2-again']);
      } finally {
        await schemaTestDb.db
          .delete(schema.cloud_agent_environments)
          .where(eq(schema.cloud_agent_environments.owned_by_user_id, userId));
        await schemaTestDb.db
          .delete(schema.kilocode_users)
          .where(eq(schema.kilocode_users.id, userId));
      }
    });

    it('enforces a consistent nullable network policy', async () => {
      const userId = `schema-env-egress-${crypto.randomUUID()}`;
      await schemaTestDb.db.insert(schema.kilocode_users).values({
        id: userId,
        google_user_email: `${userId}@example.com`,
        google_user_name: 'Schema env egress test',
        google_user_image_url: '',
        stripe_customer_id: `cus_${crypto.randomUUID()}`,
      });
      const base = {
        owned_by_user_id: userId,
        platform: 'github' as const,
      };

      try {
        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          ...base,
          name: 'absent',
          repo_full_name: 'acme/absent',
        });
        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          ...base,
          name: 'full',
          repo_full_name: 'acme/full',
          egress_mode: 'unrestricted',
        });
        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          ...base,
          name: 'none',
          repo_full_name: 'acme/none',
          egress_mode: 'allowlist',
          egress_allowlist: [],
        });
        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          ...base,
          name: 'limited',
          repo_full_name: 'acme/limited',
          egress_mode: 'allowlist',
          egress_allowlist: ['api.example.com'],
        });

        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            ...base,
            name: 'allowlist-without-list',
            repo_full_name: 'acme/allowlist-without-list',
            egress_mode: 'allowlist',
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_egress_policy_check' },
        });

        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            ...base,
            name: 'unrestricted-with-list',
            repo_full_name: 'acme/unrestricted-with-list',
            egress_mode: 'unrestricted',
            egress_allowlist: ['api.example.com'],
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_egress_policy_check' },
        });

        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            ...base,
            name: 'mode-absent-with-list',
            repo_full_name: 'acme/mode-absent-with-list',
            egress_allowlist: ['api.example.com'],
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_egress_policy_check' },
        });

        // Raw SQL because 'gitea' is not a valid value of the typed mode union;
        // the database check is the guard for non-TypeScript writers.
        await expect(
          schemaTestDb.db.execute(sql`
            INSERT INTO cloud_agent_environments
              (owned_by_user_id, name, platform, repo_full_name, egress_mode, egress_allowlist)
            VALUES
              (${userId}, 'unknown-mode', 'github', 'acme/unknown-mode', 'unknown', ARRAY['api.example.com'])
          `)
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_egress_policy_check' },
        });
      } finally {
        await schemaTestDb.db
          .delete(schema.cloud_agent_environments)
          .where(eq(schema.cloud_agent_environments.owned_by_user_id, userId));
        await schemaTestDb.db
          .delete(schema.kilocode_users)
          .where(eq(schema.kilocode_users.id, userId));
      }
    });

    it('enforces one name per repository identity and owner', async () => {
      const userId = `schema-env-unique-${crypto.randomUUID()}`;
      await schemaTestDb.db.insert(schema.kilocode_users).values({
        id: userId,
        google_user_email: `${userId}@example.com`,
        google_user_name: 'Schema env unique test',
        google_user_image_url: '',
        stripe_customer_id: `cus_${crypto.randomUUID()}`,
      });

      try {
        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          owned_by_user_id: userId,
          name: 'duplicate',
          platform: 'github',
          repo_full_name: 'acme/widgets',
        });

        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'duplicate',
            platform: 'github',
            repo_full_name: 'acme/widgets',
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'UQ_cloud_agent_environments_github_user' },
        });
      } finally {
        await schemaTestDb.db
          .delete(schema.cloud_agent_environments)
          .where(eq(schema.cloud_agent_environments.owned_by_user_id, userId));
        await schemaTestDb.db
          .delete(schema.kilocode_users)
          .where(eq(schema.kilocode_users.id, userId));
      }
    });

    it('rejects a draft target on an environment that is not a draft', async () => {
      const userId = `schema-env-draft-target-${crypto.randomUUID()}`;
      await schemaTestDb.db.insert(schema.kilocode_users).values({
        id: userId,
        google_user_email: `${userId}@example.com`,
        google_user_name: 'Schema env draft test',
        google_user_image_url: '',
        stripe_customer_id: `cus_${crypto.randomUUID()}`,
      });

      try {
        const [target] = await schemaTestDb.db
          .insert(schema.cloud_agent_environments)
          .values({
            owned_by_user_id: userId,
            name: 'target',
            platform: 'github',
            repo_full_name: 'acme/widgets',
          })
          .returning({ id: schema.cloud_agent_environments.id });

        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environments).values({
            owned_by_user_id: userId,
            name: 'not-a-draft',
            platform: 'github',
            repo_full_name: 'acme/other',
            draft_for_environment_id: target.id,
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'cloud_agent_environments_draft_target_check' },
        });

        await schemaTestDb.db.insert(schema.cloud_agent_environments).values({
          owned_by_user_id: userId,
          name: 'draft',
          repositories: [{ platform: 'github', repoFullName: 'acme/widgets' }],
          is_draft: true,
          draft_for_environment_id: target.id,
        });
      } finally {
        await schemaTestDb.db
          .delete(schema.cloud_agent_environments)
          .where(eq(schema.cloud_agent_environments.owned_by_user_id, userId));
        await schemaTestDb.db
          .delete(schema.kilocode_users)
          .where(eq(schema.kilocode_users.id, userId));
      }
    });
  });

  describe('cloud agent environment setup runs', () => {
    it('enforces exactly one owner and a known status', async () => {
      const userId = `schema-setup-owner-${crypto.randomUUID()}`;
      await schemaTestDb.db.insert(schema.kilocode_users).values({
        id: userId,
        google_user_email: `${userId}@example.com`,
        google_user_name: 'Schema setup run test',
        google_user_image_url: '',
        stripe_customer_id: `cus_${crypto.randomUUID()}`,
      });
      const [organization] = await schemaTestDb.db
        .insert(schema.organizations)
        .values({ name: `Schema setup org ${crypto.randomUUID()}` })
        .returning({ id: schema.organizations.id });

      const runValues = {
        created_by_user_id: userId,
        data: schema.environmentSetupRunDataSchema.parse({
          requirements: 'Set up the local dev stack.',
          model: 'anthropic/claude-sonnet-4',
          launch_repo_full_name: 'acme/widgets',
        }),
      } satisfies Partial<typeof schema.cloud_agent_environment_setup_runs.$inferInsert>;

      try {
        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environment_setup_runs).values({
            ...runValues,
            owned_by_user_id: userId,
            owned_by_organization_id: organization.id,
          })
        ).rejects.toMatchObject({
          cause: { constraint: 'env_setup_runs_owner_check' },
        });

        await expect(
          schemaTestDb.db.insert(schema.cloud_agent_environment_setup_runs).values(runValues)
        ).rejects.toMatchObject({
          cause: { constraint: 'env_setup_runs_owner_check' },
        });

        await expect(
          schemaTestDb.db.execute(sql`
            INSERT INTO cloud_agent_environment_setup_runs
              (owned_by_user_id, created_by_user_id, data, status)
            VALUES
              (${userId}, ${userId}, ${JSON.stringify(runValues.data)}::jsonb, 'unknown')
          `)
        ).rejects.toMatchObject({
          cause: { constraint: 'env_setup_runs_status_check' },
        });
      } finally {
        await schemaTestDb.db
          .delete(schema.cloud_agent_environment_setup_runs)
          .where(
            eq(schema.cloud_agent_environment_setup_runs.owned_by_organization_id, organization.id)
          );
        await schemaTestDb.db
          .delete(schema.cloud_agent_environment_setup_runs)
          .where(eq(schema.cloud_agent_environment_setup_runs.owned_by_user_id, userId));
        await schemaTestDb.db
          .delete(schema.organizations)
          .where(eq(schema.organizations.id, organization.id));
        await schemaTestDb.db
          .delete(schema.kilocode_users)
          .where(eq(schema.kilocode_users.id, userId));
      }
    });

    it('allows one open run per target and any number of finished runs', async () => {
      const userId = `schema-setup-open-${crypto.randomUUID()}`;
      await schemaTestDb.db.insert(schema.kilocode_users).values({
        id: userId,
        google_user_email: `${userId}@example.com`,
        google_user_name: 'Schema setup open test',
        google_user_image_url: '',
        stripe_customer_id: `cus_${crypto.randomUUID()}`,
      });

      try {
        const [target] = await schemaTestDb.db
          .insert(schema.cloud_agent_environments)
          .values({
            owned_by_user_id: userId,
            name: 'target',
            platform: 'github',
            repo_full_name: 'acme/widgets',
          })
          .returning({ id: schema.cloud_agent_environments.id });

        const runValues = {
          owned_by_user_id: userId,
          created_by_user_id: userId,
          target_environment_id: target.id,
          data: schema.environmentSetupRunDataSchema.parse({
            requirements: 'Set up the local dev stack.',
            model: 'anthropic/claude-sonnet-4',
            launch_repo_full_name: 'acme/widgets',
          }),
        } satisfies Partial<typeof schema.cloud_agent_environment_setup_runs.$inferInsert>;

        await schemaTestDb.db
          .insert(schema.cloud_agent_environment_setup_runs)
          .values({ ...runValues, status: 'running' });

        await expect(
          schemaTestDb.db
            .insert(schema.cloud_agent_environment_setup_runs)
            .values({ ...runValues, status: 'verifying' })
        ).rejects.toMatchObject({
          cause: { constraint: 'UQ_env_setup_runs_open_target' },
        });

        await schemaTestDb.db
          .insert(schema.cloud_agent_environment_setup_runs)
          .values({ ...runValues, status: 'published' });
        await schemaTestDb.db
          .insert(schema.cloud_agent_environment_setup_runs)
          .values({ ...runValues, status: 'cancelled' });
      } finally {
        await schemaTestDb.db
          .delete(schema.cloud_agent_environment_setup_runs)
          .where(eq(schema.cloud_agent_environment_setup_runs.owned_by_user_id, userId));
        await schemaTestDb.db
          .delete(schema.cloud_agent_environments)
          .where(eq(schema.cloud_agent_environments.owned_by_user_id, userId));
        await schemaTestDb.db
          .delete(schema.kilocode_users)
          .where(eq(schema.kilocode_users.id, userId));
      }
    });
  });

  /**
   * This test ensures that if someone adds/removes values from enums used in schema check constraints,
   * they are reminded to generate a migration. The check constraints in the database must match the
   * enum values in the code.
   *
   * If this test fails:
   * 1. Run 'pnpm drizzle generate' to create a migration for the check constraint changes
   * 2. Update the snapshot below with the new enum values
   */
  it('should have stable enum values for schema check constraints (run pnpm drizzle generate if you changed an enum)', () => {
    // Snapshot of expected enum values - update this when intentionally changing enums
    // After updating, run 'pnpm drizzle generate' to create the migration
    const expectedEnumValues = {
      TodoItemSessionOrigin: ['started', 'linked'],
      WorkspaceFolderColor: [
        'default',
        'red',
        'orange',
        'yellow',
        'green',
        'teal',
        'blue',
        'purple',
      ],
      WorkspaceFolderKind: ['manual', 'smart'],
      SmartFolderPreset: ['needs_you', 'in_review', 'done'],
      WorkspaceSortMode: ['manual', 'created', 'activity'],
      KiloPassTier: ['tier_19', 'tier_49', 'tier_199'],
      KiloPassCadence: ['monthly', 'yearly'],
      KiloPassPaymentProvider: ['stripe', 'app_store', 'google_play'],
      KiloPassIssuanceSource: [
        'stripe_invoice',
        'app_store_transaction',
        'google_play_transaction',
        'cron',
      ],
      KiloPassIssuanceItemKind: ['base', 'bonus', 'promo_first_month_50pct', 'referral_bonus'],
      KiloPassWelcomePromoPaymentFingerprintType: [
        'card',
        'sepa_debit',
        'us_bank_account',
        'bacs_debit',
        'au_becs_debit',
      ],
      KiloPassWelcomePromoEligibilityReason: [
        'first_payment_fingerprint_claim',
        'fingerprint_previously_claimed',
        'missing_fingerprint',
        'no_supported_fingerprint',
        'no_positive_settlement',
        'settlement_unresolved',
      ],
      KiloPassAuditLogAction: [
        'stripe_webhook_received',
        'kilo_pass_invoice_paid_handled',
        'store_purchase_completed',
        'store_notification_received',
        'store_subscription_renewed',
        'store_subscription_canceled',
        'store_subscription_expired',
        'store_subscription_refunded',
        'base_credits_issued',
        'bonus_credits_issued',
        'bonus_credits_skipped_idempotent',
        'first_month_50pct_promo_issued',
        'yearly_monthly_base_cron_started',
        'yearly_monthly_base_cron_completed',
        'issue_yearly_remaining_credits',
        'duplicate_card_subscription_canceled',
        'yearly_monthly_bonus_cron_started',
        'yearly_monthly_bonus_cron_completed',
      ],
      KiloPassAuditLogResult: ['success', 'skipped_idempotent', 'failed'],
      KiloPassScheduledChangeStatus: ['not_started', 'active', 'completed', 'released', 'canceled'],
      KiloPassOrgAgreementState: ['pending_payment', 'active', 'cancel_at_period_end', 'ended'],
      KiloPassOrgProcessingCondition: [
        'ready',
        'manual',
        'blocked',
        'overallocated',
        'failed',
        'suspended_for_review',
      ],
      KiloPassOrgPurchaseChannel: ['self_serve', 'manual'],
      KiloPassOrgProcessingRunState: ['pending', 'running', 'succeeded', 'blocked', 'failed'],
      KiloPassOrgBonusMode: ['after_base', 'upfront'],
      KiloPassOrgIssuanceKind: ['regular', 'bridge', 'supplement'],
      CliSessionSharedState: ['public', 'organization'],
      SecurityAuditLogAction: [
        'security.finding.created',
        'security.finding.severity_changed',
        'security.finding.status_change',
        'security.finding.dismissed',
        'security.finding.auto_dismissed',
        'security.finding.superseded',
        'security.finding.analysis_started',
        'security.finding.analysis_completed',
        'security.finding.analysis_failed',
        'security.remediation.queued',
        'security.remediation.started',
        'security.remediation.pr_opened',
        'security.remediation.failed',
        'security.remediation.blocked',
        'security.remediation.no_changes_needed',
        'security.remediation.cancelled',
        'security.remediation.retried',
        'security.finding.deleted',
        'security.config.enabled',
        'security.config.disabled',
        'security.config.updated',
        'security.sync.triggered',
        'security.sync.completed',
        'security.audit_log.exported',
        'security.audit_report.generated',
      ],
      SecurityAuditLogActorType: ['customer_user', 'kilo_admin', 'system'],
      SecurityFindingAuditSourceContext: [
        'security_sync',
        'web',
        'analysis_worker',
        'remediation_callback',
        'rollout_baseline',
      ],
      KiloClawPlan: ['trial', 'commit', 'standard'],
      KiloClawScheduledPlan: ['commit', 'standard'],
      KiloClawScheduledBy: ['auto', 'user'],
      KiloClawSubscriptionStatus: ['trialing', 'active', 'past_due', 'canceled', 'unpaid'],
      KiloClawSubscriptionAccessOrigin: ['earlybird'],
      KiloClawSubscriptionChangeActorType: ['user', 'system'],
      KiloClawSubscriptionChangeAction: [
        'created',
        'status_changed',
        'plan_switched',
        'period_advanced',
        'canceled',
        'reactivated',
        'suspended',
        'destruction_scheduled',
        'reassigned',
        'backfilled',
        'payment_source_changed',
        'schedule_changed',
        'admin_override',
      ],
      KiloClawTerminalRenewalFailureStatus: ['unresolved', 'resolved', 'waived', 'superseded'],
      KiloClawTerminalRenewalFailureCode: [
        'credit_balance_read_failed',
        'renewal_transaction_failed',
        'auto_top_up_marker_write_failed',
        'worker_timeout',
        'poison_payload',
        'queue_delivery_exhausted',
      ],
      KiloClawTerminalRenewalFailureResolutionActorType: ['operator', 'system'],
      StripeEarlyFraudWarningOwnerClassification: [
        'personal',
        'organization',
        'ambiguous',
        'unmatched',
      ],
      StripeEarlyFraudWarningCaseStatus: [
        'queued',
        'contained',
        'processing',
        'completed',
        'review_required',
        'failed',
        'remediated',
        'dismissed',
      ],
      StripeEarlyFraudWarningActionType: [
        'containment',
        'refund',
        'payment_value_clawback',
        'subscription_termination',
        'access_termination',
        'kiloclaw_suspension',
        'affiliate_payout_reversal',
        'referral_reward_reversal',
        'user_notice',
      ],
      StripeEarlyFraudWarningActionStatus: [
        'queued',
        'processing',
        'completed',
        'failed',
        'review_required',
        'dismissed',
      ],
      StripeDisputeOwnerClassification: ['personal', 'organization', 'ambiguous', 'unmatched'],
      StripeDisputeCaseStatus: [
        'needs_action',
        'processing',
        'accepted',
        'acceptance_failed',
        'enforcement_failed',
        'review_required',
        'closed',
      ],
      StripeDisputeActionType: [
        'stripe_acceptance',
        'user_block',
        'auto_top_up_disable',
        'credit_balance_reset',
        'subscription_cancellation',
        'access_termination',
        'kiloclaw_suspension',
      ],
      StripeDisputeActionStatus: ['queued', 'processing', 'completed', 'failed', 'skipped'],
      StripeServiceFeeFlow: [
        'personal_top_up',
        'organization_top_up',
        'personal_auto_top_up_setup',
        'organization_auto_top_up_setup',
        'personal_auto_top_up',
        'organization_auto_top_up',
        'personal_kilo_pass',
        'organization_kilo_pass',
      ],
      StripeServiceFeeOutcome: [
        'pending',
        'charged',
        'exempt',
        'pre_activation',
        'zero_rounded',
        'unsupported_currency',
        'missed',
      ],
      AffiliateProvider: ['impact'],
      AffiliateEventType: ['signup', 'trial_start', 'trial_end', 'sale', 'sale_reversal'],
      AffiliateEventDeliveryState: ['queued', 'blocked', 'sending', 'delivered', 'failed'],
      UserDeletionRequestStatus: ['pending', 'in_progress', 'finalizing', 'completed', 'cancelled'],
      UserDeletionStepStatus: [
        'pending',
        'running',
        'retry_wait',
        'needs_attention',
        'manual_action_required',
        'succeeded',
        'not_applicable',
        'manually_verified',
      ],
      UserDeletionStepKey: [
        'kiloclaw_destroy',
        'customerio',
        'cli_v1_blobs',
        'cli_v2_sessions',
        'usage_prompt_prefixes',
        'posthog',
        'substack',
        'iterable',
        'api_request_logs',
        'kfactory_data',
        'anonymize',
        'pylon_reply',
        'pylon_finalize',
        'completion_email',
        'pylon_contact',
        'csa_support_db',
      ],
      UserDeletionCloudSubjectResolution: [
        'current_user',
        'authoritative_absence',
        'prior_queue_cleanup',
        'legacy_identity_unresolved',
        'unresolved',
      ],
      UserDeletionAuditEventType: [
        'request_created',
        'intake_refused',
        'access_disabled',
        'access_absent',
        'preflight_disposition',
        'task_disposition',
        'manual_retry',
        'manual_action',
        'anonymized',
        'deletion_ready_for_customer_reply',
        'cancelled',
        'completed',
      ],
      UserDeletionProviderScope: [
        'kiloclaw',
        'customerio',
        'cloud_storage',
        'session_ingest',
        'posthog',
        'substack',
        'pylon',
        'csa',
      ],
      ImpactReferralProduct: ['kiloclaw', 'kilo_pass'],
      ImpactAdvocateProgramKey: ['kiloclaw', 'kilo_pass'],
      ImpactAttributionTouchType: ['affiliate', 'referral'],
      ImpactAttributionTouchProvider: ['impact_advocate', 'impact_performance'],
      ImpactAdvocateRegistrationState: ['pending', 'retrying', 'registered', 'failed'],
      ImpactAdvocateAttemptDeliveryState: ['queued', 'sending', 'succeeded', 'failed'],
      ImpactReferralBeneficiaryRole: ['referrer', 'referee'],
      ImpactReferralWinningTouchType: ['referral', 'affiliate', 'none'],
      ImpactReferralDecisionOutcome: ['granted', 'cap_limited', 'disqualified'],
      ImpactReferralRewardStatus: [
        'pending',
        'earned',
        'applied',
        'reversed',
        'expired',
        'canceled',
        'review_required',
      ],
      ImpactReferralRewardKind: ['kiloclaw_free_month', 'kilo_pass_bonus'],
      ImpactReferralPaymentProvider: ['stripe', 'credits', 'app_store', 'google_play'],
      ImpactConversionReportState: ['queued', 'retrying', 'delivered', 'failed'],
      ImpactAdvocateRewardRedemptionState: ['queued', 'retrying', 'redeemed', 'failed'],
      BYOKManagementSource: ['user', 'coding_plan'],
      ClaudeBillingConnectionStatus: ['pending', 'connected', 'billing_unavailable', 'removed'],
      CodingPlanCredentialStatus: [
        'available',
        'assigned',
        'revocation_pending',
        'revoked',
        'revocation_failed',
      ],
      CodingPlanSubscriptionStatus: ['active', 'past_due', 'canceled'],
      CodingPlanTermKind: ['activation', 'extension', 'renewal'],
      CodeReviewAnalyticsCaptureStatus: ['captured', 'missing', 'invalid', 'omitted'],
      CodeReviewPublicationStatus: [
        'missing',
        'not_applicable',
        'published',
        'unchanged',
        'unknown',
      ],
      CodeReviewAnalyticsChangeType: [
        'bug_fix',
        'feature',
        'refactor',
        'maintenance',
        'dependency',
        'test',
        'documentation',
        'mixed',
        'other',
      ],
      CodeReviewAnalyticsImpactLevel: ['low', 'medium', 'high'],
      CodeReviewAnalyticsComplexityLevel: ['low', 'medium', 'high'],
      CodeReviewAnalyticsClassificationConfidence: ['low', 'medium', 'high'],
      CodeReviewFindingSeverity: ['critical', 'warning', 'suggestion'],
      CodeReviewFindingCategory: [
        'security',
        'correctness',
        'reliability',
        'data_integrity',
        'performance',
        'compatibility',
        'maintainability',
        'test_quality',
        'documentation',
        'accessibility',
        'other',
      ],
      CodeReviewFindingSecurityClass: [
        'auth_access',
        'injection',
        'data_protection',
        'request_resource_boundary',
        'deserialization_object_integrity',
        'dependency_supply_chain',
        'memory_safety',
        'availability',
        'concurrency',
        'security_configuration',
        'other',
      ],
      SecurityFindingNotificationKind: ['new_finding', 'sla_warning', 'sla_breach'],
      SecurityFindingNotificationStatus: [
        'staged',
        'pending',
        'sending',
        'sent',
        'failed',
        'cancelled',
      ],
      CustomRouterBaseRouter: ['efficient', 'frontier'],
      CustomRouterMode: ['cost_per_accuracy', 'best_accuracy', 'cheapest'],
      BitbucketGrantRetirementPlatform: ['bitbucketWorkspace', 'bitbucketCodeReview'],
    };

    const actualEnumValues: Record<string, string[]> = {};
    for (const [name, enumObj] of Object.entries(SCHEMA_CHECK_ENUMS)) {
      actualEnumValues[name] = (Object.values(enumObj) as string[]).sort();
    }

    // Sort expected values for comparison
    const sortedExpected: Record<string, string[]> = {};
    for (const [name, values] of Object.entries(expectedEnumValues)) {
      sortedExpected[name] = [...values].sort();
    }

    // Check for missing or extra enums in the registry
    const expectedEnumNames = Object.keys(expectedEnumValues).sort();
    const actualEnumNames = Object.keys(actualEnumValues).sort();

    if (JSON.stringify(expectedEnumNames) !== JSON.stringify(actualEnumNames)) {
      const missing = expectedEnumNames.filter(n => !actualEnumNames.includes(n));
      const extra = actualEnumNames.filter(n => !expectedEnumNames.includes(n));
      throw new Error(
        `SCHEMA_CHECK_ENUMS registry mismatch!\n` +
          (missing.length ? `Missing enums: ${missing.join(', ')}\n` : '') +
          (extra.length ? `Extra enums: ${extra.join(', ')}\n` : '') +
          `Update the expectedEnumValues snapshot in this test.`
      );
    }

    // Check each enum's values
    for (const [name, expectedValues] of Object.entries(sortedExpected)) {
      const actualValues = actualEnumValues[name];

      if (JSON.stringify(expectedValues) !== JSON.stringify(actualValues)) {
        const missing = expectedValues.filter(v => !actualValues.includes(v));
        const added = actualValues.filter(v => !expectedValues.includes(v));

        throw new Error(
          `Enum ${name} values have changed!\n` +
            (missing.length ? `Removed values: ${missing.join(', ')}\n` : '') +
            (added.length ? `Added values: ${added.join(', ')}\n` : '') +
            `\nIf this change is intentional:\n` +
            `1. Run 'pnpm drizzle generate' to create a migration for the check constraint\n` +
            `2. Update the expectedEnumValues.${name} snapshot in packages/db/src/schema.test.ts`
        );
      }
    }
  });

  it('exposes provider-aware Kilo Pass store tables', () => {
    expect(Object.hasOwn(schema, 'kilo_pass_store_events')).toBe(true);
    expect(Object.hasOwn(schema, 'kilo_pass_store_purchases')).toBe(true);
  });

  it('enforces one live Coding Plan subscription per user and provider', async () => {
    await withCodingPlanSchemaUser(async ({ userId }) => {
      const plusInventoryId = await insertCodingPlanInventoryKey({
        userId,
        planId: 'minimax-token-plan-plus',
        providerId: 'minimax',
      });
      const maxInventoryId = await insertCodingPlanInventoryKey({
        userId,
        planId: 'minimax-token-plan-max',
        providerId: 'minimax',
      });

      await insertCodingPlanSubscription({
        userId,
        planId: 'minimax-token-plan-plus',
        providerId: 'minimax',
        keyInventoryId: plusInventoryId,
      });

      await expect(
        insertCodingPlanSubscription({
          userId,
          planId: 'minimax-token-plan-max',
          providerId: 'minimax',
          keyInventoryId: maxInventoryId,
        })
      ).rejects.toMatchObject({
        cause: {
          constraint: 'UQ_coding_plan_sub_live_user_provider',
        },
      });
    });
  });

  it('prevents a provider usage subject from being attached to multiple inventory rows', async () => {
    await withCodingPlanSchemaUser(async ({ userId }) => {
      await insertCodingPlanInventoryKey({
        userId,
        planId: 'byteplus-coding-plan-team-lite',
        providerId: 'byteplus-coding',
        upstreamUsageId: 'seat-123',
      });

      await expect(
        insertCodingPlanInventoryKey({
          userId,
          planId: 'byteplus-coding-plan-team-pro',
          providerId: 'byteplus-coding',
          upstreamUsageId: 'seat-123',
        })
      ).rejects.toMatchObject({
        cause: {
          constraint: 'UQ_coding_plan_key_inv_provider_usage_id',
        },
      });
    });
  });

  it('exposes provider-neutral access token credentials', () => {
    expect(Object.hasOwn(schema, 'platform_access_token_credentials')).toBe(true);
  });

  describe('platform OAuth credentials', () => {
    it('stores a legacy GitLab OAuth credential with a custom client secret and no recoverable authorizer or refresh token', async () => {
      await withPlatformAccessTokenTestData(async ({ organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId, {
          platform: 'gitlab',
          integration_type: 'oauth',
        });

        const credential = await insertPlatformOAuthCredential(integration);

        expect(credential).toEqual(
          expect.objectContaining({
            platform_integration_id: integration.id,
            authorized_by_user_id: null,
            provider_base_url: 'https://gitlab.example.com',
            refresh_token_encrypted: null,
            oauth_client_secret_encrypted: 'encrypted-gitlab-oauth-client-secret',
          })
        );
      });
    });

    it('rejects a non-positive credential version', async () => {
      await withPlatformAccessTokenTestData(async ({ organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId, {
          platform: 'gitlab',
          integration_type: 'oauth',
        });

        await expectPlatformCredentialConstraintViolation(
          insertPlatformOAuthCredential(integration, { credential_version: 0 }),
          'platform_oauth_credentials_credential_version_check'
        );
      });
    });
  });

  describe('platform access token credentials', () => {
    it('stores a GitLab PAT credential without fabricated organization or validation evidence', async () => {
      await withPlatformAccessTokenTestData(async ({ userId, organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId, {
          owned_by_organization_id: null,
          owned_by_user_id: userId,
          platform: 'gitlab',
          integration_type: 'pat',
        });

        const credential = await insertPlatformAccessTokenCredential(integration, {
          provider_credential_type: 'personal_access_token',
          provider_scopes: null,
          provider_verified_at: null,
          last_validated_at: null,
          provider_resource_id: null,
          provider_base_url: 'https://gitlab.example.com',
          authorized_by_user_id: userId,
          provider_metadata: {},
        });

        expect(credential).toEqual(
          expect.objectContaining({
            provider_credential_type: 'personal_access_token',
            provider_scopes: null,
            provider_verified_at: null,
            last_validated_at: null,
            provider_resource_id: null,
            provider_base_url: 'https://gitlab.example.com',
            authorized_by_user_id: userId,
            provider_metadata: {},
          })
        );
      });
    });

    it('stores one integration-level credential and multiple resource-scoped credentials', async () => {
      await withPlatformAccessTokenTestData(async ({ organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId, {
          platform: 'gitlab',
          integration_type: 'pat',
        });

        await insertPlatformAccessTokenCredential(integration, {
          provider_credential_type: 'personal_access_token',
          provider_base_url: 'https://gitlab.example.com',
        });
        await insertPlatformAccessTokenCredential(integration, {
          provider_credential_type: 'project_access_token',
          provider_resource_id: '100',
          provider_base_url: 'https://gitlab.example.com',
        });
        await insertPlatformAccessTokenCredential(integration, {
          provider_credential_type: 'project_access_token',
          provider_resource_id: '200',
          provider_base_url: 'https://gitlab.example.com',
        });

        expect(
          await schemaTestDb.db
            .select()
            .from(schema.platform_access_token_credentials)
            .where(
              eq(schema.platform_access_token_credentials.platform_integration_id, integration.id)
            )
        ).toHaveLength(3);
      });
    });

    it('stores one verified Bitbucket Workspace Access Token credential whose parent owns its identity', async () => {
      await withPlatformAccessTokenTestData(async ({ organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId);

        const credential = await insertPlatformAccessTokenCredential(integration);

        expect(credential).toEqual(
          expect.objectContaining({
            platform_integration_id: integration.id,
            provider_credential_type: 'workspace_access_token',
            credential_version: 1,
          })
        );
        expect(integration).toEqual(
          expect.objectContaining({
            owned_by_organization_id: organizationId,
            platform: 'bitbucket',
            integration_type: 'workspace_access_token',
          })
        );
        expect(credential).not.toHaveProperty('capability_profile');
      });
    });

    it('rejects a credential without a parent integration', async () => {
      await withPlatformAccessTokenTestData(async ({ organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId);

        await expectPlatformCredentialConstraintViolation(
          insertPlatformAccessTokenCredential(integration, {
            platform_integration_id: crypto.randomUUID(),
          }),
          'FK_platform_access_token_credentials_parent'
        );
      });
    });

    it('rejects a non-positive credential version', async () => {
      await withPlatformAccessTokenTestData(async ({ organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId);

        await expectPlatformCredentialConstraintViolation(
          insertPlatformAccessTokenCredential(integration, { credential_version: 0 }),
          'platform_access_token_credentials_credential_version_check'
        );
      });
    });

    it('rejects an empty resource ID', async () => {
      await withPlatformAccessTokenTestData(async ({ organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId, {
          platform: 'gitlab',
          integration_type: 'pat',
        });

        await expectPlatformCredentialConstraintViolation(
          insertPlatformAccessTokenCredential(integration, {
            provider_credential_type: 'project_access_token',
            provider_resource_id: '',
          }),
          'platform_access_token_credentials_resource_id_check'
        );
      });
    });

    it('rejects a second integration-level credential for the same integration', async () => {
      await withPlatformAccessTokenTestData(async ({ organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId);
        await insertPlatformAccessTokenCredential(integration);

        await expectPlatformCredentialConstraintViolation(
          insertPlatformAccessTokenCredential(integration),
          'UQ_platform_access_token_credentials_integration_level'
        );
      });
    });

    it('rejects a duplicate resource credential for the same integration and type', async () => {
      await withPlatformAccessTokenTestData(async ({ organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId, {
          platform: 'gitlab',
          integration_type: 'pat',
        });
        const resourceCredential: Partial<PlatformAccessTokenCredentialInsert> = {
          provider_credential_type: 'project_access_token',
          provider_resource_id: '100',
        };
        await insertPlatformAccessTokenCredential(integration, resourceCredential);

        await expectPlatformCredentialConstraintViolation(
          insertPlatformAccessTokenCredential(integration, resourceCredential),
          'UQ_platform_access_token_credentials_resource'
        );
      });
    });

    it('cascades credential deletion with its parent integration', async () => {
      await withPlatformAccessTokenTestData(async ({ organizationId }) => {
        const integration = await insertPlatformIntegration(organizationId);
        const credential = await insertPlatformAccessTokenCredential(integration);

        await schemaTestDb.db
          .delete(schema.platform_integrations)
          .where(eq(schema.platform_integrations.id, integration.id));

        expect(
          await schemaTestDb.db
            .select()
            .from(schema.platform_access_token_credentials)
            .where(eq(schema.platform_access_token_credentials.id, credential.id))
        ).toHaveLength(0);
      });
    });
  });

  describe('Kilo Pass subscription provider IDs', () => {
    it('rejects Stripe subscriptions with null provider IDs', async () => {
      await withKiloPassTestUser(async ({ userId }) => {
        await expectProviderIdsCheckViolation(
          insertKiloPassSubscription({
            userId,
            paymentProvider: KiloPassPaymentProvider.Stripe,
            providerSubscriptionId: null,
            stripeSubscriptionId: null,
          })
        );
      });
    });

    it('rejects Stripe subscriptions with mismatched provider and Stripe IDs', async () => {
      await withKiloPassTestUser(async ({ userId }) => {
        await expectProviderIdsCheckViolation(
          insertKiloPassSubscription({
            userId,
            paymentProvider: KiloPassPaymentProvider.Stripe,
            providerSubscriptionId: 'sub_provider',
            stripeSubscriptionId: 'sub_stripe',
          })
        );
      });
    });

    it('rejects store provider subscriptions with a Stripe ID', async () => {
      await withKiloPassTestUser(async ({ userId }) => {
        await expectProviderIdsCheckViolation(
          insertKiloPassSubscription({
            userId,
            paymentProvider: KiloPassPaymentProvider.AppStore,
            providerSubscriptionId: '2000000000000001',
            stripeSubscriptionId: 'sub_store_invalid',
          })
        );
      });
    });

    it('allows valid Stripe subscriptions with matching provider and Stripe IDs', async () => {
      await withKiloPassTestUser(async ({ userId }) => {
        await insertKiloPassSubscription({
          userId,
          paymentProvider: KiloPassPaymentProvider.Stripe,
          providerSubscriptionId: 'sub_valid_stripe',
          stripeSubscriptionId: 'sub_valid_stripe',
        });
      });
    });

    it('allows valid App Store subscriptions with provider ID and null Stripe ID', async () => {
      await withKiloPassTestUser(async ({ userId }) => {
        await insertKiloPassSubscription({
          userId,
          paymentProvider: KiloPassPaymentProvider.AppStore,
          providerSubscriptionId: '2000000000000002',
          stripeSubscriptionId: null,
        });
      });
    });
  });

  describe('Kilo Pass store purchases', () => {
    it('allows valid App Store purchases for their referenced subscription owner', async () => {
      await withKiloPassTestUser(async ({ userId }) => {
        const providerSubscriptionId = `orig-${crypto.randomUUID()}`;
        const subscriptionId = await insertKiloPassSubscription({
          userId,
          paymentProvider: KiloPassPaymentProvider.AppStore,
          providerSubscriptionId,
          stripeSubscriptionId: null,
        });

        await insertKiloPassStorePurchase({
          subscriptionId,
          userId,
          paymentProvider: KiloPassPaymentProvider.AppStore,
          providerSubscriptionId,
        });
      });
    });

    it('rejects store purchases whose user does not own the referenced subscription', async () => {
      await withKiloPassTestUser(async ({ userId }) => {
        const otherUserId = `schema-kilo-pass-${crypto.randomUUID()}`;
        await schemaTestDb.db.insert(schema.kilocode_users).values({
          id: otherUserId,
          google_user_email: `${otherUserId}@example.com`,
          google_user_name: 'Schema Test Other User',
          google_user_image_url: 'https://example.com/avatar.png',
          stripe_customer_id: `cus_${crypto.randomUUID()}`,
        });

        try {
          const providerSubscriptionId = `orig-${crypto.randomUUID()}`;
          const subscriptionId = await insertKiloPassSubscription({
            userId,
            paymentProvider: KiloPassPaymentProvider.AppStore,
            providerSubscriptionId,
            stripeSubscriptionId: null,
          });

          await expectStorePurchaseConstraintViolation(
            insertKiloPassStorePurchase({
              subscriptionId,
              userId: otherUserId,
              paymentProvider: KiloPassPaymentProvider.AppStore,
              providerSubscriptionId,
            }),
            'FK_kilo_pass_store_purchases_subscription_owner_provider'
          );
        } finally {
          await schemaTestDb.db
            .delete(schema.kilocode_users)
            .where(eq(schema.kilocode_users.id, otherUserId));
        }
      });
    });

    it('rejects store purchases whose provider does not match the referenced subscription', async () => {
      await withKiloPassTestUser(async ({ userId }) => {
        const providerSubscriptionId = `orig-${crypto.randomUUID()}`;
        const subscriptionId = await insertKiloPassSubscription({
          userId,
          paymentProvider: KiloPassPaymentProvider.AppStore,
          providerSubscriptionId,
          stripeSubscriptionId: null,
        });

        await expectStorePurchaseConstraintViolation(
          insertKiloPassStorePurchase({
            subscriptionId,
            userId,
            paymentProvider: KiloPassPaymentProvider.GooglePlay,
            providerSubscriptionId,
          }),
          'FK_kilo_pass_store_purchases_subscription_owner_provider'
        );
      });
    });

    it('rejects store purchases whose provider subscription ID does not match the referenced subscription', async () => {
      await withKiloPassTestUser(async ({ userId }) => {
        const providerSubscriptionId = `orig-${crypto.randomUUID()}`;
        const subscriptionId = await insertKiloPassSubscription({
          userId,
          paymentProvider: KiloPassPaymentProvider.AppStore,
          providerSubscriptionId,
          stripeSubscriptionId: null,
        });

        await expectStorePurchaseConstraintViolation(
          insertKiloPassStorePurchase({
            subscriptionId,
            userId,
            paymentProvider: KiloPassPaymentProvider.AppStore,
            providerSubscriptionId: `orig-${crypto.randomUUID()}`,
          }),
          'FK_kilo_pass_store_purchases_subscription_owner_provider'
        );
      });
    });

    it('rejects Stripe store purchase rows', async () => {
      await withKiloPassTestUser(async ({ userId }) => {
        const providerSubscriptionId = `sub_${crypto.randomUUID()}`;
        const subscriptionId = await insertKiloPassSubscription({
          userId,
          paymentProvider: KiloPassPaymentProvider.Stripe,
          providerSubscriptionId,
          stripeSubscriptionId: providerSubscriptionId,
        });

        await expectStorePurchaseConstraintViolation(
          insertKiloPassStorePurchase({
            subscriptionId,
            userId,
            paymentProvider: KiloPassPaymentProvider.Stripe,
            providerSubscriptionId,
          }),
          'kilo_pass_store_purchases_store_provider_check'
        );
      });
    });
  });

  describe('GitHub platform integration sharing constraints', () => {
    const uniqueIndexName = 'UQ_platform_integrations_github_user_canonical';
    const installationId = `8${Date.now()}`;
    let userIdA: string;
    let userIdB: string;

    beforeEach(async () => {
      userIdA = `schema-github-idx-a-${crypto.randomUUID()}`;
      userIdB = `schema-github-idx-b-${crypto.randomUUID()}`;

      await schemaTestDb.db.insert(schema.kilocode_users).values([
        {
          id: userIdA,
          google_user_email: `${userIdA}@example.com`,
          google_user_name: 'GitHub Idx User A',
          google_user_image_url: 'https://example.com/avatar.png',
          stripe_customer_id: `cus_${crypto.randomUUID()}`,
        },
        {
          id: userIdB,
          google_user_email: `${userIdB}@example.com`,
          google_user_name: 'GitHub Idx User B',
          google_user_image_url: 'https://example.com/avatar.png',
          stripe_customer_id: `cus_${crypto.randomUUID()}`,
        },
      ]);
    });

    afterEach(async () => {
      await schemaTestDb.db
        .delete(schema.platform_integrations)
        .where(eq(schema.platform_integrations.platform_installation_id, installationId));
      await schemaTestDb.db
        .delete(schema.kilocode_users)
        .where(eq(schema.kilocode_users.id, userIdA));
      await schemaTestDb.db
        .delete(schema.kilocode_users)
        .where(eq(schema.kilocode_users.id, userIdB));
      await schemaTestDb.db
        .delete(schema.github_app_installations)
        .where(eq(schema.github_app_installations.installation_id, installationId));
    });

    it('allows different owners to associate with one canonical GitHub installation', async () => {
      const [canonical] = await schemaTestDb.db
        .insert(schema.github_app_installations)
        .values({ github_app_type: 'standard', installation_id: installationId })
        .returning({ id: schema.github_app_installations.id });
      if (!canonical) throw new Error('Expected canonical GitHub installation');
      const base = {
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: installationId,
        platform_account_id: '12345',
        platform_account_login: 'test-owner',
        integration_status: 'active',
        repository_access: 'all',
        github_app_type: 'standard',
        github_installation_id: canonical.id,
        installed_at: '2026-07-01T00:00:00.000Z',
      } satisfies typeof schema.platform_integrations.$inferInsert;

      // First insert succeeds.
      await schemaTestDb.db.insert(schema.platform_integrations).values({
        ...base,
        owned_by_user_id: userIdA,
      });

      await expect(
        schemaTestDb.db.insert(schema.platform_integrations).values({
          ...base,
          owned_by_user_id: userIdB,
        })
      ).resolves.not.toThrow();
    });

    it('rejects a second association from the same owner to one canonical installation', async () => {
      const [canonical] = await schemaTestDb.db
        .insert(schema.github_app_installations)
        .values({ github_app_type: 'standard', installation_id: installationId })
        .returning({ id: schema.github_app_installations.id });
      if (!canonical) throw new Error('Expected canonical GitHub installation');
      const base = {
        platform: 'github',
        integration_type: 'app',
        platform_account_id: '12345',
        platform_account_login: 'test-owner',
        integration_status: 'active',
        repository_access: 'all',
        github_app_type: 'standard',
        github_installation_id: canonical.id,
        owned_by_user_id: userIdA,
      } satisfies typeof schema.platform_integrations.$inferInsert;
      await schemaTestDb.db.insert(schema.platform_integrations).values({
        ...base,
        platform_installation_id: installationId,
      });
      await expect(
        schemaTestDb.db.insert(schema.platform_integrations).values({
          ...base,
          platform_installation_id: `${installationId}0`,
        })
      ).rejects.toMatchObject({
        cause: {
          constraint: uniqueIndexName,
        },
      });
    });

    it('allows same platform_installation_id with different github_app_type', async () => {
      const base = {
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: installationId,
        platform_account_id: '12345',
        platform_account_login: 'test-owner',
        integration_status: 'active',
        repository_access: 'all',
        installed_at: '2026-07-01T00:00:00.000Z',
      } satisfies typeof schema.platform_integrations.$inferInsert;

      // 'standard' app type.
      await schemaTestDb.db.insert(schema.platform_integrations).values({
        ...base,
        github_app_type: 'standard',
        owned_by_user_id: userIdA,
      });

      // 'lite' app type — uses a different indexed column value.
      const lite = schemaTestDb.db.insert(schema.platform_integrations).values({
        ...base,
        github_app_type: 'lite',
        owned_by_user_id: userIdB,
      });

      // Should not fail — the unique index includes github_app_type.
      await expect(lite).resolves.not.toThrow();
    });

    it('runs the GitHub installation backfill before creating its unique index', async () => {
      // The backfill and the unique index that this test exercises live in
      // `0205_device_auth_hardening.sql` in the current journal; the earlier
      // `0204_brainy_baron_strucker.sql` name no longer exists on disk.
      const migrationPath = path.join(__dirname, 'migrations/0205_device_auth_hardening.sql');
      const fullMigration = fs.readFileSync(migrationPath, 'utf8');
      const statements = fullMigration.split('--> statement-breakpoint');
      // The dedup DO block is its own statement. The COMMIT/CONCURRENTLY/BEGIN
      // markers that follow it in the migration must not run inside this test's
      // transaction, so extract just the DO block and the unique-index DDL.
      const migration = statements.find(stmt => stmt.includes('-- Backfill:'));
      const createUniqueIndex = statements.find(stmt =>
        stmt.includes(
          'CREATE UNIQUE INDEX CONCURRENTLY "UQ_platform_integrations_github_platform_inst"'
        )
      );
      if (migration === undefined || createUniqueIndex === undefined) {
        throw new Error('migration 0204 backfill or unique index statement not found');
      }
      const rollback = new Error('rollback migration test');

      try {
        await schemaTestDb.db.transaction(async tx => {
          const base = {
            platform: 'github',
            integration_type: 'app',
            platform_installation_id: installationId,
            platform_account_id: `dedup-${installationId}`,
            platform_account_login: 'dedup-owner',
            integration_status: 'active',
            repository_access: 'all',
            github_app_type: 'standard',
          } satisfies typeof schema.platform_integrations.$inferInsert;
          const [older] = await tx
            .insert(schema.platform_integrations)
            .values({
              ...base,
              owned_by_user_id: userIdA,
              installed_at: '2026-07-01T00:00:00.000Z',
            })
            .returning({ id: schema.platform_integrations.id });
          const [newer] = await tx
            .insert(schema.platform_integrations)
            .values({
              ...base,
              owned_by_user_id: userIdB,
              installed_at: '2026-07-02T00:00:00.000Z',
            })
            .returning({ id: schema.platform_integrations.id });

          await tx.execute(sql.raw(migration));

          // The migration creates the unique index CONCURRENTLY after the
          // backfill. Inside this transaction, use the plain form; the point is
          // that the index now succeeds on deduped rows.
          await tx.execute(sql.raw(createUniqueIndex.replace('CONCURRENTLY ', '')));

          const rows = await tx
            .select({
              id: schema.platform_integrations.id,
              status: schema.platform_integrations.integration_status,
              installationId: schema.platform_integrations.platform_installation_id,
              metadata: schema.platform_integrations.metadata,
            })
            .from(schema.platform_integrations)
            .where(eq(schema.platform_integrations.platform_account_id, base.platform_account_id));
          const winner = rows.find(row => row.id === newer?.id);
          const loser = rows.find(row => row.id === older?.id);

          expect(winner).toMatchObject({ status: 'active', installationId });
          expect(loser).toMatchObject({ status: 'suspended', installationId: null });
          expect(loser?.metadata).toMatchObject({
            github_dedup: {
              reason: 'Duplicate installation resolved by migration 0205',
              original_installation_id: installationId,
            },
          });
          await expect(
            tx.insert(schema.platform_integrations).values({ ...base, owned_by_user_id: userIdA })
          ).rejects.toMatchObject({
            cause: { constraint: 'UQ_platform_integrations_github_platform_inst' },
          });

          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) {
          throw error;
        }
      }
    });
  });
});

describe('user deletion queue invariants', () => {
  async function withDeletionTestUser(
    testFn: (params: { userId: string; email: string }) => Promise<void>
  ): Promise<void> {
    const userId = `schema-deletion-${crypto.randomUUID()}`;
    const email = `${userId}@example.com`;

    await schemaTestDb.db.insert(schema.kilocode_users).values({
      id: userId,
      google_user_email: email,
      google_user_name: 'Deletion Schema Test User',
      google_user_image_url: 'https://example.com/avatar.png',
      stripe_customer_id: `cus_${crypto.randomUUID()}`,
    });

    try {
      await testFn({ userId, email });
    } finally {
      await schemaTestDb.db
        .delete(schema.user_deletion_requests)
        .where(eq(schema.user_deletion_requests.user_id, userId));
      await schemaTestDb.db
        .delete(schema.kilocode_users)
        .where(eq(schema.kilocode_users.id, userId));
    }
  }

  function requestValues(params: {
    userId?: string | null;
    email: string;
    hmac: string;
    pylonTicket?: string | null;
    status?: (typeof UserDeletionRequestStatus)[keyof typeof UserDeletionRequestStatus];
    completedAt?: string | null;
    cancelledAt?: string | null;
  }): typeof schema.user_deletion_requests.$inferInsert {
    const status = params.status ?? UserDeletionRequestStatus.Pending;
    return {
      user_id: params.userId === undefined ? undefined : params.userId,
      status,
      target_email:
        status === UserDeletionRequestStatus.Completed ||
        status === UserDeletionRequestStatus.Cancelled
          ? null
          : params.email,
      target_email_hmac: params.hmac,
      pylon_ticket_ref: params.pylonTicket ?? null,
      cloud_subject_resolution:
        params.userId === null
          ? UserDeletionCloudSubjectResolution.AuthoritativeAbsence
          : UserDeletionCloudSubjectResolution.CurrentUser,
      completed_at: params.completedAt ?? null,
      cancelled_at: params.cancelledAt ?? null,
    };
  }

  it('rejects a second active request for the same email HMAC', async () => {
    await withDeletionTestUser(async ({ userId, email }) => {
      const hmac = `hmac-${crypto.randomUUID()}`;
      await schemaTestDb.db
        .insert(schema.user_deletion_requests)
        .values(requestValues({ userId, email, hmac }));

      await expect(
        schemaTestDb.db.insert(schema.user_deletion_requests).values(
          requestValues({
            userId: null,
            email,
            hmac,
          })
        )
      ).rejects.toMatchObject({
        cause: { constraint: 'UQ_user_deletion_requests_active_email_hmac' },
      });
    });
  });

  it('rejects a second active request for the same user id', async () => {
    await withDeletionTestUser(async ({ userId, email }) => {
      await schemaTestDb.db.insert(schema.user_deletion_requests).values(
        requestValues({
          userId,
          email,
          hmac: `hmac-${crypto.randomUUID()}`,
        })
      );

      await expect(
        schemaTestDb.db.insert(schema.user_deletion_requests).values(
          requestValues({
            userId,
            email: `other-${email}`,
            hmac: `hmac-${crypto.randomUUID()}`,
          })
        )
      ).rejects.toMatchObject({
        cause: { constraint: 'UQ_user_deletion_requests_active_user_id' },
      });
    });
  });

  it('rejects a second active request for the same Pylon ticket', async () => {
    await withDeletionTestUser(async ({ userId, email }) => {
      await schemaTestDb.db.insert(schema.user_deletion_requests).values(
        requestValues({
          userId,
          email,
          hmac: `hmac-${crypto.randomUUID()}`,
          pylonTicket: '#iss-shared',
        })
      );

      await expect(
        schemaTestDb.db.insert(schema.user_deletion_requests).values(
          requestValues({
            userId: null,
            email: `other-${email}`,
            hmac: `hmac-${crypto.randomUUID()}`,
            pylonTicket: 'iss-shared',
          })
        )
      ).rejects.toMatchObject({
        cause: { constraint: 'UQ_user_deletion_requests_active_pylon_ticket' },
      });
    });
  });

  it('allows a new request after the previous one completed', async () => {
    await withDeletionTestUser(async ({ userId, email }) => {
      const hmac = `hmac-${crypto.randomUUID()}`;
      await schemaTestDb.db.insert(schema.user_deletion_requests).values(
        requestValues({
          userId,
          email,
          hmac,
          status: UserDeletionRequestStatus.Completed,
          completedAt: '2026-08-11T00:00:00.000Z',
        })
      );

      await expect(
        schemaTestDb.db.insert(schema.user_deletion_requests).values(
          requestValues({
            userId,
            email,
            hmac,
          })
        )
      ).resolves.toBeDefined();
    });
  });

  it('rejects unknown request status, completed without timestamp, and in-progress without email', async () => {
    await withDeletionTestUser(async ({ userId, email }) => {
      await expect(
        schemaTestDb.db.execute(sql`
          INSERT INTO user_deletion_requests (
            user_id, status, target_email, target_email_hmac,
            cloud_subject_resolution
          ) VALUES (
            ${userId}, 'anonymized', NULL, ${`hmac-${crypto.randomUUID()}`}, 'current_user'
          )
        `)
      ).rejects.toMatchObject({
        cause: { constraint: 'user_deletion_requests_status_check' },
      });

      await expect(
        schemaTestDb.db.insert(schema.user_deletion_requests).values(
          requestValues({
            userId,
            email,
            hmac: `hmac-${crypto.randomUUID()}`,
            status: UserDeletionRequestStatus.Completed,
          })
        )
      ).rejects.toMatchObject({
        cause: { constraint: 'user_deletion_requests_completed_at_check' },
      });

      await expect(
        schemaTestDb.db.execute(sql`
          INSERT INTO user_deletion_requests (
            user_id, status, target_email, target_email_hmac,
            cloud_subject_resolution
          ) VALUES (
            ${userId}, 'in_progress', NULL, ${`hmac-${crypto.randomUUID()}`}, 'current_user'
          )
        `)
      ).rejects.toMatchObject({
        cause: { constraint: 'user_deletion_requests_active_email_check' },
      });
    });
  });

  it('allows a ticket-only pending request without email or HMAC', async () => {
    await withDeletionTestUser(async ({ userId }) => {
      await expect(
        schemaTestDb.db.insert(schema.user_deletion_requests).values({
          user_id: userId,
          status: UserDeletionRequestStatus.Pending,
          target_email: null,
          target_email_hmac: null,
          pylon_ticket_ref: `#iss-${crypto.randomUUID()}`,
          cloud_subject_resolution: UserDeletionCloudSubjectResolution.Unresolved,
        })
      ).resolves.toBeDefined();
    });
  });

  it('allows the api request log and kfactory erasure step keys', async () => {
    await withDeletionTestUser(async ({ userId, email }) => {
      const [request] = await schemaTestDb.db
        .insert(schema.user_deletion_requests)
        .values(requestValues({ userId, email, hmac: `hmac-${crypto.randomUUID()}` }))
        .returning({ id: schema.user_deletion_requests.id });
      if (!request) throw new Error('Failed to insert deletion request');

      for (const stepKey of [
        UserDeletionStepKey.ApiRequestLogs,
        UserDeletionStepKey.KfactoryData,
      ]) {
        await expect(
          schemaTestDb.db.insert(schema.user_deletion_steps).values({
            request_id: request.id,
            step_key: stepKey,
          })
        ).resolves.toBeDefined();
      }
    });
  });

  it('rejects duplicate catalog keys, skipped status, and mismatched claim fields', async () => {
    await withDeletionTestUser(async ({ userId, email }) => {
      const [request] = await schemaTestDb.db
        .insert(schema.user_deletion_requests)
        .values(requestValues({ userId, email, hmac: `hmac-${crypto.randomUUID()}` }))
        .returning({ id: schema.user_deletion_requests.id });

      if (!request) {
        throw new Error('Failed to insert deletion request');
      }

      await schemaTestDb.db.insert(schema.user_deletion_steps).values({
        request_id: request.id,
        step_key: UserDeletionStepKey.Customerio,
      });

      await expect(
        schemaTestDb.db.insert(schema.user_deletion_steps).values({
          request_id: request.id,
          step_key: UserDeletionStepKey.Customerio,
        })
      ).rejects.toMatchObject({
        cause: { constraint: 'UQ_user_deletion_steps_request_step' },
      });

      await expect(
        schemaTestDb.db.execute(sql`
          INSERT INTO user_deletion_steps (request_id, step_key, status)
          VALUES (${request.id}, 'anonymize', 'skipped')
        `)
      ).rejects.toMatchObject({
        cause: { constraint: 'user_deletion_steps_status_check' },
      });

      await expect(
        schemaTestDb.db.insert(schema.user_deletion_steps).values({
          request_id: request.id,
          step_key: UserDeletionStepKey.Anonymize,
          claim_token: crypto.randomUUID(),
        })
      ).rejects.toMatchObject({
        cause: { constraint: 'user_deletion_steps_claim_fields_check' },
      });

      await expect(
        schemaTestDb.db.insert(schema.user_deletion_steps).values({
          request_id: request.id,
          step_key: UserDeletionStepKey.Posthog,
          status: UserDeletionStepStatus.ManuallyVerified,
        })
      ).rejects.toMatchObject({
        cause: { constraint: 'user_deletion_steps_manual_evidence_check' },
      });
    });
  });
});

describe('sandbox operation ledger schema', () => {
  it('has a valid expiry index limited to sandbox v1 receipts', async () => {
    const { rows } = await schemaTestDb.db.execute(sql`
      SELECT idx.indisvalid AS valid,
        pg_get_indexdef(idx.indexrelid, 1, true) AS column_name,
        pg_get_expr(idx.indpred, idx.indrelid) AS predicate
      FROM pg_index idx
      WHERE idx.indrelid = 'public.operation_ledgers'::regclass
        AND idx.indexrelid = 'public."IDX_operation_ledgers_sandbox_v1_expires_at"'::regclass
    `);
    expect(rows).toEqual([
      { valid: true, column_name: 'expires_at', predicate: "(domain = 'sandbox_v1'::text)" },
    ]);
  });
});

describe('auto routing session hourly partitions', () => {
  it('partitions by hour with monthly session leaves', async () => {
    const result = await schemaTestDb.db.execute<{ key: string; leaf: string }>(sql`
      SELECT pg_get_partkeydef(i.inhparent) AS key, child.relname AS leaf
      FROM pg_inherits i
      JOIN pg_class child ON child.oid = i.inhrelid
      WHERE i.inhparent = 'public.auto_routing_session_hourly'::regclass
    `);
    // The migration replay in usage-partitions.test.ts verifies exact UTC bounds at apply time.
    expect(result.rows.length).toBeGreaterThanOrEqual(3);
    for (const row of result.rows) {
      expect(row.key).toBe('RANGE (hour)');
      expect(row.leaf).toMatch(/^auto_routing_session_hourly_\d{4}_\d{2}$/);
    }
  });
});

describe('manual request label partitions', () => {
  const { manual_request_labels: labels, manual_request_label_attempts: attempts } = schema;
  const { first_step, tool_follow_up } = schema.MANUAL_REQUEST_LABEL_STEP_KIND_CODES;
  const { claimed, labelled, failed } = schema.MANUAL_REQUEST_LABEL_STATUS_CODES;
  const rollback = new Error('roll back manual label fixtures');

  // Drizzle's snapshot omits the hand-written partition declarations and month bounds.
  it('bootstraps both range keys with complete UTC months and no default partition', async () => {
    await schemaTestDb.db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
      const result = await tx.execute(sql`
        SELECT parent.relname AS parent, pg_get_partkeydef(parent.oid) AS key,
          child.relname AS leaf, pg_get_expr(child.relpartbound, child.oid) AS bounds
        FROM pg_inherits i
        JOIN pg_class parent ON parent.oid = i.inhparent
        JOIN pg_class child ON child.oid = i.inhrelid
        WHERE parent.oid IN ('public.manual_request_labels'::regclass,
          'public.manual_request_label_attempts'::regclass)
        ORDER BY parent.relname, child.relname
      `);
      const now = new Date();
      const months = [0, 1, 2, 3].map(i =>
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1))
          .toISOString()
          .slice(0, 10)
      );
      for (const parent of ['manual_request_label_attempts', 'manual_request_labels']) {
        const leaves = result.rows.filter(row => row.parent === parent);
        expect(leaves.map(row => row.bounds)).not.toContain('DEFAULT');
        for (const [index, start] of months.slice(0, 3).entries()) {
          expect(leaves).toContainEqual({
            parent,
            key: 'RANGE (created_at)',
            leaf: parent + '_' + start.slice(0, 7).replace('-', '_'),
            bounds: `FOR VALUES FROM ('${start} 00:00:00+00') TO ('${months[index + 1]} 00:00:00+00')`,
          });
        }
      }
    });
  });

  it('keeps numeric keys, compact claims and a required link without insertion-time defaults', async () => {
    const columns = await schemaTestDb.db.execute(sql`
      SELECT table_name, column_name, data_type, is_nullable, column_default
      FROM information_schema.columns WHERE table_schema = 'public'
        AND table_name IN ('manual_request_labels', 'manual_request_label_attempts')
        AND column_name IN ('request_claim','user_numeric_id','session_numeric_id','created_at',
          'label_created_at','session_id','kilo_user_id','turn_message_id')
      ORDER BY table_name, column_name
    `);
    const time = 'timestamp with time zone';
    const a = 'manual_request_label_attempts';
    const l = 'manual_request_labels';
    expect(columns.rows.map(row => Object.values(row))).toEqual([
      [a, 'created_at', time, 'NO', null],
      [a, 'label_created_at', time, 'NO', null],
      [a, 'request_claim', 'bytea', 'NO', null],
      [a, 'user_numeric_id', 'integer', 'NO', null],
      [l, 'created_at', time, 'NO', null],
      [l, 'request_claim', 'bytea', 'NO', null],
      [l, 'session_numeric_id', 'bigint', 'YES', null],
      [l, 'user_numeric_id', 'integer', 'NO', null],
    ]);
  });

  function fixture(ms: number) {
    const time = ms.toString(16).padStart(12, '0');
    return {
      id: `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`,
      at: new Date(ms).toISOString(),
    };
  }

  const now = new Date();
  const boundary = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const first = fixture(boundary - 2);
  const tool = fixture(boundary - 1);
  const retry = fixture(boundary + 1);
  const firstClaim = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
  const toolClaim = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
  const firstLabel = {
    request_claim: firstClaim,
    user_numeric_id: 41,
    requested_model_id: 1,
    step_kind: first_step,
    first_usage_id: first.id,
    created_at: first.at,
    status: claimed,
  };
  const retryAttempt = {
    usage_id: retry.id,
    created_at: retry.at,
    label_created_at: first.at,
    request_claim: firstClaim,
    user_numeric_id: 41,
  };

  it('links a cross-month retry to the original first step and rejects a replay by any user', async () => {
    await expect(
      schemaTestDb.db.transaction(async tx => {
        const usageCount = async () =>
          (await tx.execute(sql`SELECT count(*) FROM microdollar_usage`)).rows;
        const before = await usageCount();
        await tx.insert(labels).values([
          { ...firstLabel, status: labelled, labelled_at: retry.at, task_type: 1 },
          {
            ...firstLabel,
            step_kind: tool_follow_up,
            first_usage_id: tool.id,
            created_at: tool.at,
            request_claim: toolClaim,
            status: failed,
          },
        ]);
        expect(
          await tx.insert(labels).values(firstLabel).onConflictDoNothing().returning()
        ).toHaveLength(0);
        await tx.insert(attempts).values([
          { ...retryAttempt, usage_id: first.id, created_at: first.at },
          {
            ...retryAttempt,
            usage_id: tool.id,
            created_at: tool.at,
            label_created_at: tool.at,
            request_claim: toolClaim,
          },
        ]);
        const counts = async () => {
          const result = await tx.execute(sql`
            SELECT (SELECT count(*)::int FROM ${labels} WHERE user_numeric_id = 41) AS labels,
              (SELECT count(*)::int FROM ${attempts} WHERE user_numeric_id = 41) AS attempts
          `);
          return result.rows;
        };
        await tx.insert(attempts).values(retryAttempt);
        expect(await counts()).toEqual([{ labels: 2, attempts: 3 }]);
        for (const user of [41, 42]) {
          expect(
            await tx
              .insert(attempts)
              .values({ ...retryAttempt, user_numeric_id: user })
              .onConflictDoNothing()
              .returning()
          ).toHaveLength(0);
        }
        expect(await counts()).toEqual([{ labels: 2, attempts: 3 }]);
        expect(await usageCount()).toEqual(before);

        // A later label with the same claim must never move a recorded attempt.
        await tx
          .insert(labels)
          .values({ ...firstLabel, first_usage_id: retry.id, created_at: retry.at });
        const other = fixture(boundary + 2);
        await tx.insert(attempts).values({
          ...retryAttempt,
          usage_id: other.id,
          created_at: other.at,
          user_numeric_id: 42,
        });
        const joined = await tx.execute(sql`
          SELECT a.usage_id, l.first_usage_id, l.request_claim
          FROM ${attempts} a LEFT JOIN ${labels} l
            ON l.request_claim = a.request_claim AND l.created_at = a.label_created_at
            AND l.user_numeric_id = a.user_numeric_id
          WHERE a.usage_id IN (${retry.id}, ${other.id}) ORDER BY a.created_at
        `);
        expect(joined.rows).toEqual([
          { usage_id: retry.id, first_usage_id: first.id, request_claim: firstClaim },
          { usage_id: other.id, first_usage_id: null, request_claim: null },
        ]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it('migration 0556 backfills raced yearly-upgrade cron issuances idempotently and skips conflicts', async () => {
    const migration = fs.readFileSync(
      path.join(__dirname, 'migrations/0556_backfill_raced_yearly_upgrade_issuance_source.sql'),
      'utf-8'
    );
    const rollback = new Error('rollback migration 0556 execution test');

    await expect(
      schemaTestDb.db.transaction(async tx => {
        const userId = `kp-m0555-${crypto.randomUUID()}`;
        await tx.insert(schema.kilocode_users).values({
          id: userId,
          google_user_email: `${userId}@example.com`,
          google_user_name: 'Migration 0555 test',
          google_user_image_url: '',
          stripe_customer_id: `cus_${crypto.randomUUID()}`,
        });

        const subId1 = `sub_m0555_1_${crypto.randomUUID()}`;
        const subId2 = `sub_m0555_2_${crypto.randomUUID()}`;
        const [sub1, sub2] = await tx
          .insert(schema.kilo_pass_subscriptions)
          .values([
            {
              kilo_user_id: userId,
              payment_provider: KiloPassPaymentProvider.Stripe,
              provider_subscription_id: subId1,
              stripe_subscription_id: subId1,
              tier: KiloPassTier.Tier49,
              cadence: KiloPassCadence.Yearly,
              status: 'active',
            },
            {
              kilo_user_id: userId,
              payment_provider: KiloPassPaymentProvider.Stripe,
              provider_subscription_id: subId2,
              stripe_subscription_id: subId2,
              tier: KiloPassTier.Tier49,
              cadence: KiloPassCadence.Yearly,
              status: 'active',
            },
          ])
          .returning({ id: schema.kilo_pass_subscriptions.id });

        const alreadyBoundInvoice = `in_m0553_existing_${crypto.randomUUID()}`;
        const racedInvoiceEarly = `in_m0553_raced_${crypto.randomUUID()}`;
        const racedInvoiceLater = `in_m0553_raced_dup_${crypto.randomUUID()}`;
        const failedInvoice = `in_m0553_failed_${crypto.randomUUID()}`;

        const [
          racedIssuance,
          normalCronIssuance,
          failedAuditIssuance,
          conflictingIssuance,
          existingInvoiceIssuance,
        ] = await tx
          .insert(schema.kilo_pass_issuances)
          .values([
            {
              kilo_pass_subscription_id: sub1!.id,
              issue_month: '2026-11-01',
              source: KiloPassIssuanceSource.Cron,
              stripe_invoice_id: null,
            },
            {
              kilo_pass_subscription_id: sub1!.id,
              issue_month: '2026-12-01',
              source: KiloPassIssuanceSource.Cron,
              stripe_invoice_id: null,
            },
            {
              kilo_pass_subscription_id: sub1!.id,
              issue_month: '2026-10-01',
              source: KiloPassIssuanceSource.Cron,
              stripe_invoice_id: null,
            },
            {
              kilo_pass_subscription_id: sub2!.id,
              issue_month: '2026-11-01',
              source: KiloPassIssuanceSource.Cron,
              stripe_invoice_id: null,
            },
            {
              kilo_pass_subscription_id: sub2!.id,
              issue_month: '2026-10-01',
              source: KiloPassIssuanceSource.StripeInvoice,
              stripe_invoice_id: alreadyBoundInvoice,
            },
          ])
          .returning({ id: schema.kilo_pass_issuances.id });

        await tx.insert(schema.kilo_pass_audit_log).values([
          {
            action: KiloPassAuditLogAction.KiloPassInvoicePaidHandled,
            result: KiloPassAuditLogResult.Success,
            kilo_user_id: userId,
            kilo_pass_subscription_id: sub1!.id,
            stripe_invoice_id: racedInvoiceEarly,
            related_monthly_issuance_id: racedIssuance!.id,
            created_at: '2026-11-17T09:51:34.000Z',
          },
          {
            action: KiloPassAuditLogAction.KiloPassInvoicePaidHandled,
            result: KiloPassAuditLogResult.Success,
            kilo_user_id: userId,
            kilo_pass_subscription_id: sub1!.id,
            stripe_invoice_id: racedInvoiceLater,
            related_monthly_issuance_id: racedIssuance!.id,
            created_at: '2026-11-17T09:55:00.000Z',
          },
          {
            action: KiloPassAuditLogAction.KiloPassInvoicePaidHandled,
            result: KiloPassAuditLogResult.Failed,
            kilo_user_id: userId,
            kilo_pass_subscription_id: sub1!.id,
            stripe_invoice_id: failedInvoice,
            related_monthly_issuance_id: failedAuditIssuance!.id,
            created_at: '2026-10-17T09:51:34.000Z',
          },
          {
            action: KiloPassAuditLogAction.KiloPassInvoicePaidHandled,
            result: KiloPassAuditLogResult.Success,
            kilo_user_id: userId,
            kilo_pass_subscription_id: sub2!.id,
            stripe_invoice_id: alreadyBoundInvoice,
            related_monthly_issuance_id: conflictingIssuance!.id,
            created_at: '2026-11-17T09:51:34.000Z',
          },
        ]);

        const runBackfill = async () => {
          for (const stmt of migration.split('--> statement-breakpoint')) {
            const trimmed = stmt.trim();
            if (trimmed) await tx.execute(sql.raw(trimmed));
          }
        };

        await runBackfill();
        await runBackfill();

        const rows = await tx
          .select({
            id: schema.kilo_pass_issuances.id,
            source: schema.kilo_pass_issuances.source,
            stripeInvoiceId: schema.kilo_pass_issuances.stripe_invoice_id,
          })
          .from(schema.kilo_pass_issuances)
          .where(
            inArray(schema.kilo_pass_issuances.id, [
              racedIssuance!.id,
              normalCronIssuance!.id,
              failedAuditIssuance!.id,
              conflictingIssuance!.id,
              existingInvoiceIssuance!.id,
            ])
          );

        const byId = new Map(rows.map(r => [r.id, r]));
        expect(byId.get(racedIssuance!.id)).toEqual({
          id: racedIssuance!.id,
          source: 'stripe_invoice',
          stripeInvoiceId: racedInvoiceEarly,
        });
        expect(byId.get(normalCronIssuance!.id)).toEqual({
          id: normalCronIssuance!.id,
          source: 'cron',
          stripeInvoiceId: null,
        });
        expect(byId.get(failedAuditIssuance!.id)).toEqual({
          id: failedAuditIssuance!.id,
          source: 'cron',
          stripeInvoiceId: null,
        });
        expect(byId.get(conflictingIssuance!.id)).toEqual({
          id: conflictingIssuance!.id,
          source: 'cron',
          stripeInvoiceId: null,
        });
        expect(byId.get(existingInvoiceIssuance!.id)).toEqual({
          id: existingInvoiceIssuance!.id,
          source: 'stripe_invoice',
          stripeInvoiceId: alreadyBoundInvoice,
        });

        throw rollback;
      })
    ).rejects.toBe(rollback);
  });

  it('rejects inconsistent times, invalid claim lengths and inconsistent label states', async () => {
    await schemaTestDb.db.transaction(async tx => {
      for (const [overrides, check] of [
        [{ created_at: retry.at }, 'time'],
        [{ first_usage_id: first.id.slice(0, 14) + '4' + first.id.slice(15) }, 'time'],
        [{ request_claim: Buffer.alloc(31) }, 'claim'],
        [{ step_kind: 0 }, 'step_kind'],
        [{ status: 0 }, 'status'],
        [{ status: labelled }, 'status'],
        [{ status: failed, task_type: 1 }, 'status'],
        [{ labelled_at: retry.at }, 'status'],
      ] as const) {
        await expect(
          tx.transaction(savepoint =>
            savepoint.insert(labels).values({ ...firstLabel, ...overrides })
          )
        ).rejects.toMatchObject({
          cause: { code: '23514', constraint: `manual_request_labels_${check}_check` },
        });
      }
      for (const [overrides, check] of [
        [{ created_at: first.at }, 'time'],
        [{ request_claim: Buffer.alloc(33) }, 'claim'],
      ] as const) {
        await expect(
          tx.transaction(savepoint =>
            savepoint.insert(attempts).values({ ...retryAttempt, ...overrides })
          )
        ).rejects.toMatchObject({
          cause: { code: '23514', constraint: `manual_request_label_attempts_${check}_check` },
        });
      }
    });
  });
});
