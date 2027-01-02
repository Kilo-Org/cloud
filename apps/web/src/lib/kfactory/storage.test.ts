import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { z } from 'zod';
import {
  agent_environment_profile_instructions,
  agent_environment_profile_skills,
  agent_environment_profiles,
  device_sessions,
  kilocode_users,
  organizations,
} from '@kilocode/db/schema';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { generateApiToken } from '../auth/kilo-token-signing';
import { kfactoryRouter } from '@/routers/kfactory-router';
import { admitKFactoryApiRequest } from './api-access';
import { acknowledgeKFactoryArtifactConsumption, withdrawKFactoryArtifact } from './artifacts';
import { kfactoryBlobStore } from './blob';
import type { KFactoryBlobStore } from './blob-store';
import { getKFactoryBrowserAccess } from './browser-access';
import { createKFactoryConfiguration, KFACTORY_STARTER_PROMPT } from './configurations';
import {
  assertKFactoryContentReady,
  cleanAbandonedKFactoryContent,
  KFactoryContentUnavailableError,
  publishKFactoryContent,
  readKFactoryContent,
  readKFactoryContents,
  stageKFactoryContent,
} from './content';
import {
  kfactoryPgConfig,
  openKFactoryDatabase,
  type KFactoryDatabase,
  type KFactoryTransaction,
} from './database';
import { kfactoryDocumentSummarySchema, type KFactoryDocumentSummary } from './documents';
import {
  kfactoryIdempotencyKeySchema,
  hashKFactoryRequest,
  runKFactoryIdempotentWrite,
  kfactoryStoredIdempotencyScope,
} from './idempotency';
import {
  countKFactoryOwnerBlobRows,
  decodeKFactoryErasureCursor,
  encodeKFactoryErasureCursor,
  eraseKFactoryOwnerData,
  listKFactoryOwnerBlobBatch,
  type KFactoryErasureCursor,
} from './erasure';
import {
  cleanAbandonedKFactoryInstructions,
  pinKFactoryInstructions,
  readKFactoryInstructions,
  storeKFactoryInstructions,
} from './instructions';
import {
  appendKFactoryJournalEntry,
  KFactoryJournalCursorError,
  readKFactoryJournalPage,
} from './journal';
import { applyKFactoryMigrations, migrateKFactoryDatabase } from './migrate';
import { bindKFactoryConfigurationProfile } from './profile-bindings';
import { publishKFactoryConfigurationProfile } from './profile-publication';
import { KFACTORY_PROFILE_INSTRUCTION_NAME } from './profile-projection';
import { createCloudProfileStore, type KFactoryProfileStore } from './profile-store';
import {
  attemptInstructions,
  configurationProfileBindings,
  configurationProfileManagedItems,
  configurationProfilePublications,
  contentVersions,
  kfactoryAccessGrants,
  kfactoryJournal,
  idempotencyRecords,
  instructionVersions,
} from './schema';
import { resetKFactoryStorageReadinessForTests } from './runtime';
import { createKFactoryTask } from './tasks';
import { DEFAULT_KFACTORY_WORKFLOW_DEFINITION, type KFactoryWorkflowDefinition } from './workflows';
import {
  maximumSafeParallelWorkflow,
  prdDrivenWorkflow,
  quickFixWorkflow,
} from './workflows.fixture';

jest.mock('./blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('./database', () => ({
  ...jest.requireActual('./database'),
  openKFactoryDatabase: jest.fn(),
}));

beforeEach(() => {
  resetKFactoryStorageReadinessForTests();
});

function personalWorkspace(userId: string) {
  return `user:${userId}`;
}

function memoryStore(overrides: Partial<KFactoryBlobStore> = {}) {
  const objects = new Map<string, string>();
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      objects.delete(key);
    },
    ...overrides,
  };
  return { objects, store };
}

async function responseText(stream: ReadableStream<Uint8Array> | null) {
  if (!stream) throw new Error('Expected a content stream');
  return new Response(stream).text();
}

async function createDeviceToken(user: Parameters<typeof generateApiToken>[0]) {
  const [session] = await cloudDb
    .insert(device_sessions)
    .values({ kilo_user_id: user.id })
    .returning({ id: device_sessions.id });
  if (!session) throw new Error('Expected a device session');
  return generateApiToken(user, { deviceSessionId: session.id }, { expiresIn: 3600 });
}

function kfactoryApiRequest(
  token: string,
  url: string,
  options: {
    method?: string;
    idempotencyKey?: string;
    body?: unknown;
  } = {}
) {
  return new Request(url, {
    method: options.method ?? 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      ...(options.idempotencyKey !== undefined
        ? { 'idempotency-key': options.idempotencyKey }
        : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

async function loadKFactoryRoutes() {
  const [collection, item, revisions, profile, publish, journal] = await Promise.all([
    import('@/app/api/kfactory/configurations/route'),
    import('@/app/api/kfactory/configurations/[configurationId]/route'),
    import('@/app/api/kfactory/configurations/[configurationId]/revisions/[revisionId]/route'),
    import('@/app/api/kfactory/configurations/[configurationId]/profile/route'),
    import('@/app/api/kfactory/configurations/[configurationId]/publish/route'),
    import('@/app/api/kfactory/configurations/[configurationId]/journal/route'),
  ]);
  return { collection, item, revisions, profile, publish, journal };
}

describe('KFactory storage with real PostgreSQL', () => {
  const databaseName = `factory_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let db: ReturnType<typeof openKFactoryDatabase>['db'];
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory storage tests require loopback PostgreSQL');
    }
    url.pathname = '/factory';
    const config = kfactoryPgConfig(url.toString());
    admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ ...config, database: databaseName });
    await client.connect();
    await applyKFactoryMigrations(client);
    await applyKFactoryMigrations(client);
    const pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory test connection failed'));
    db = drizzle(pool);
  });

  afterAll(async () => {
    await db?.$client.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  it('bootstraps its own schema and applies migrations only once', async () => {
    const result = await db.execute(
      'select count(*)::int as count from factory_migrations.__drizzle_migrations'
    );
    expect(result.rows).toEqual([{ count: 16 }]);
    const idempotencyScopeColumns = await client!.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_schema = 'factory' and table_name = 'idempotency_records' and column_name in ('actor_id', 'key', 'owner_id', 'scope') order by column_name"
    );
    expect(idempotencyScopeColumns.rows).toEqual([
      { column_name: 'actor_id' },
      { column_name: 'key' },
      { column_name: 'owner_id' },
      { column_name: 'scope' },
    ]);
    const columns = await client!.query<{ table_name: string; column_name: string }>(
      "select table_name, column_name from information_schema.columns where table_schema = 'factory' and column_name in ('owner_id', 'actor_kind') order by table_name, column_name"
    );
    expect(columns.rows).toEqual([
      { table_name: 'artifact_acceptances', column_name: 'owner_id' },
      { table_name: 'artifact_acknowledgments', column_name: 'owner_id' },
      { table_name: 'artifact_consumptions', column_name: 'owner_id' },
      { table_name: 'artifact_publications', column_name: 'owner_id' },
      { table_name: 'configuration_profile_bindings', column_name: 'owner_id' },
      { table_name: 'configuration_profile_publications', column_name: 'owner_id' },
      { table_name: 'configurations', column_name: 'owner_id' },
      { table_name: 'content_versions', column_name: 'owner_id' },
      { table_name: 'context_links', column_name: 'owner_id' },
      { table_name: 'documents', column_name: 'owner_id' },
      { table_name: 'handoffs', column_name: 'owner_id' },
      { table_name: 'idempotency_records', column_name: 'owner_id' },
      { table_name: 'instruction_versions', column_name: 'owner_id' },
      { table_name: 'journal', column_name: 'actor_kind' },
      { table_name: 'journal', column_name: 'owner_id' },
      { table_name: 'manual_assertions', column_name: 'owner_id' },
      { table_name: 'messages', column_name: 'actor_kind' },
      { table_name: 'messages', column_name: 'owner_id' },
      { table_name: 'tasks', column_name: 'owner_id' },
    ]);
    const tables = await client!.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'factory' and table_name in ('artifact_acceptances', 'artifact_acknowledgments', 'artifact_consumptions', 'artifact_publications', 'configuration_profile_bindings', 'configuration_profile_managed_items', 'configuration_profile_publications', 'configuration_revision_skills', 'configuration_revisions', 'configurations', 'content_versions', 'context_links', 'document_revisions', 'documents', 'handoff_revision_outputs', 'handoff_revisions', 'handoffs', 'idempotency_records', 'manual_assertions', 'task_revision_milestones', 'task_revision_unit_checklist', 'task_revision_unit_conditions', 'task_revision_units', 'task_revisions', 'tasks') order by table_name"
    );
    expect(tables.rows).toEqual([
      { table_name: 'artifact_acceptances' },
      { table_name: 'artifact_acknowledgments' },
      { table_name: 'artifact_consumptions' },
      { table_name: 'artifact_publications' },
      { table_name: 'configuration_profile_bindings' },
      { table_name: 'configuration_profile_managed_items' },
      { table_name: 'configuration_profile_publications' },
      { table_name: 'configuration_revision_skills' },
      { table_name: 'configuration_revisions' },
      { table_name: 'configurations' },
      { table_name: 'content_versions' },
      { table_name: 'context_links' },
      { table_name: 'document_revisions' },
      { table_name: 'documents' },
      { table_name: 'handoff_revision_outputs' },
      { table_name: 'handoff_revisions' },
      { table_name: 'handoffs' },
      { table_name: 'idempotency_records' },
      { table_name: 'manual_assertions' },
      { table_name: 'task_revision_milestones' },
      { table_name: 'task_revision_unit_checklist' },
      { table_name: 'task_revision_unit_conditions' },
      { table_name: 'task_revision_units' },
      { table_name: 'task_revisions' },
      { table_name: 'tasks' },
    ]);
    const journalColumns = await client!.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_schema = 'factory' and table_name = 'journal' and column_name in ('condition_id', 'configuration_id', 'document_id', 'document_revision_id', 'evidence', 'from_state', 'revision_id', 'task_id', 'task_revision_id', 'to_state', 'transition_id', 'unit_id', 'version') order by column_name"
    );
    expect(journalColumns.rows).toEqual([
      { column_name: 'condition_id' },
      { column_name: 'configuration_id' },
      { column_name: 'document_id' },
      { column_name: 'document_revision_id' },
      { column_name: 'evidence' },
      { column_name: 'from_state' },
      { column_name: 'revision_id' },
      { column_name: 'task_id' },
      { column_name: 'task_revision_id' },
      { column_name: 'to_state' },
      { column_name: 'transition_id' },
      { column_name: 'unit_id' },
      { column_name: 'version' },
    ]);
    const indexes = await client!.query<{ indexname: string; indexdef: string }>(
      "select indexname, indexdef from pg_indexes where schemaname = 'factory' and indexname in ('factory_configuration_profile_publications_revision_idx', 'factory_configuration_revisions_prompt_content_idx', 'factory_configuration_skills_content_idx', 'factory_document_revisions_content_idx', 'factory_documents_milestone_name_unique', 'factory_documents_owner_task_list_idx', 'factory_documents_task_name_unique', 'factory_documents_unit_name_unique', 'factory_journal_configuration_cursor_idx', 'factory_journal_task_cursor_idx', 'factory_task_revisions_prompt_content_idx') order by indexname"
    );
    expect(indexes.rows.map(row => row.indexname)).toEqual([
      'factory_configuration_profile_publications_revision_idx',
      'factory_configuration_revisions_prompt_content_idx',
      'factory_configuration_skills_content_idx',
      'factory_document_revisions_content_idx',
      'factory_documents_milestone_name_unique',
      'factory_documents_owner_task_list_idx',
      'factory_documents_task_name_unique',
      'factory_documents_unit_name_unique',
      'factory_journal_configuration_cursor_idx',
      'factory_journal_task_cursor_idx',
      'factory_task_revisions_prompt_content_idx',
    ]);
    const journalIndex = indexes.rows.find(
      row => row.indexname === 'factory_journal_configuration_cursor_idx'
    );
    expect(journalIndex?.indexdef).toMatch(/where .*configuration_id is not null/i);
    const taskJournalIndex = indexes.rows.find(
      row => row.indexname === 'factory_journal_task_cursor_idx'
    );
    expect(taskJournalIndex?.indexdef).toMatch(/where .*task_id is not null/i);
    const documentTaskNameIndex = indexes.rows.find(
      row => row.indexname === 'factory_documents_task_name_unique'
    );
    expect(documentTaskNameIndex?.indexdef).toMatch(
      /unique index .*\(task_id, name\) where .*unit_id is null.*and .*milestone_id is null/i
    );
    const documentMilestoneNameIndex = indexes.rows.find(
      row => row.indexname === 'factory_documents_milestone_name_unique'
    );
    expect(documentMilestoneNameIndex?.indexdef).toMatch(
      /unique index .*\(task_id, milestone_id, name\) where .*milestone_id is not null/i
    );
    const documentUnitNameIndex = indexes.rows.find(
      row => row.indexname === 'factory_documents_unit_name_unique'
    );
    expect(documentUnitNameIndex?.indexdef).toMatch(
      /unique index .*\(task_id, unit_id, name\) where .*unit_id is not null/i
    );
    const currentRevisionConstraint = await client!.query<{
      condeferrable: boolean;
      condeferred: boolean;
      definition: string;
    }>(
      "select condeferrable, condeferred, pg_get_constraintdef(oid) as definition from pg_constraint where conname = 'factory_configurations_current_revision_fk'"
    );
    expect(currentRevisionConstraint.rows).toHaveLength(1);
    expect(currentRevisionConstraint.rows[0]).toMatchObject({
      condeferrable: true,
      condeferred: true,
    });
    expect(currentRevisionConstraint.rows[0]?.definition).toMatch(
      /foreign key \(id, current_revision_id\) references factory\.configuration_revisions\(configuration_id, id\) deferrable initially deferred/i
    );
    const profileConstraints = await client!.query<{ conname: string }>(
      "select conname from pg_constraint where connamespace = 'factory'::regnamespace and conname in ('factory_configuration_profile_bindings_profile_unique', 'factory_configuration_profile_managed_cloud_unique', 'factory_profile_binding_pending', 'factory_profile_publication_confirmed_pair', 'factory_profile_publication_confirmed_status') order by conname"
    );
    expect(profileConstraints.rows).toEqual([
      { conname: 'factory_configuration_profile_bindings_profile_unique' },
      { conname: 'factory_configuration_profile_managed_cloud_unique' },
      { conname: 'factory_profile_binding_pending' },
      { conname: 'factory_profile_publication_confirmed_pair' },
      { conname: 'factory_profile_publication_confirmed_status' },
    ]);
    const confirmedStatusConstraint = await client!.query<{ definition: string }>(
      "select pg_get_constraintdef(oid) as definition from pg_constraint where connamespace = 'factory'::regnamespace and conname = 'factory_profile_publication_confirmed_status'"
    );
    expect(confirmedStatusConstraint.rows[0]?.definition).toMatch(
      /NOT \(confirmed_revision_id IS DISTINCT FROM revision_id\)/i
    );
    const workflowColumn = await client!.query<{
      data_type: string;
      is_nullable: string;
    }>(
      "select data_type, is_nullable from information_schema.columns where table_schema = 'factory' and table_name = 'configuration_revisions' and column_name = 'workflow'"
    );
    expect(workflowColumn.rows).toEqual([{ data_type: 'jsonb', is_nullable: 'YES' }]);
    const workflowConstraint = await client!.query<{ definition: string }>(
      "select pg_get_constraintdef(oid) as definition from pg_constraint where conname = 'factory_configuration_revision_workflow'"
    );
    expect(workflowConstraint.rows).toHaveLength(1);
    expect(workflowConstraint.rows[0]?.definition).toMatch(
      /jsonb_typeof\(.*workflow.*\) = 'object'/i
    );
    const taskRevisionConstraint = await client!.query<{
      condeferrable: boolean;
      condeferred: boolean;
      definition: string;
    }>(
      "select condeferrable, condeferred, pg_get_constraintdef(oid) as definition from pg_constraint where conname = 'factory_tasks_current_revision_fk'"
    );
    expect(taskRevisionConstraint.rows).toHaveLength(1);
    expect(taskRevisionConstraint.rows[0]).toMatchObject({
      condeferrable: true,
      condeferred: true,
    });
    expect(taskRevisionConstraint.rows[0]?.definition).toMatch(
      /foreign key \(id, current_revision_id\) references factory\.task_revisions\(task_id, id\) deferrable initially deferred/i
    );
    const documentRevisionConstraint = await client!.query<{
      condeferrable: boolean;
      condeferred: boolean;
      definition: string;
    }>(
      "select condeferrable, condeferred, pg_get_constraintdef(oid) as definition from pg_constraint where conname = 'factory_documents_current_revision_fk'"
    );
    expect(documentRevisionConstraint.rows).toHaveLength(1);
    expect(documentRevisionConstraint.rows[0]).toMatchObject({
      condeferrable: true,
      condeferred: true,
    });
    expect(documentRevisionConstraint.rows[0]?.definition).toMatch(
      /foreign key \(id, current_revision_id\) references factory\.document_revisions\(document_id, id\) deferrable initially deferred/i
    );
    const handoffRevisionConstraint = await client!.query<{
      condeferrable: boolean;
      condeferred: boolean;
      definition: string;
    }>(
      "select condeferrable, condeferred, pg_get_constraintdef(oid) as definition from pg_constraint where conname = 'factory_handoffs_current_revision_fk'"
    );
    expect(handoffRevisionConstraint.rows).toHaveLength(1);
    expect(handoffRevisionConstraint.rows[0]).toMatchObject({
      condeferrable: true,
      condeferred: true,
    });
    expect(handoffRevisionConstraint.rows[0]?.definition).toMatch(
      /foreign key \(id, current_revision_id\) references factory\.handoff_revisions\(handoff_id, id\) deferrable initially deferred/i
    );
    await expect(
      migrateKFactoryDatabase('postgres://user:secret@127.0.0.1/postgres')
    ).rejects.toThrow('dedicated factory database');
  });

  it('erases only the target owner through the security definer erasure function', async () => {
    const fn = await client!.query<{ prosecdef: boolean; proconfig: string[] | null }>(
      "select prosecdef, proconfig from pg_proc where oid = 'factory.erase_owner_data(text)'::regprocedure"
    );
    expect(fn.rows[0]?.prosecdef).toBe(true);
    expect(
      fn.rows[0]?.proconfig?.some(value => /search_path=.*pg_catalog.*factory/i.test(value))
    ).toBe(true);
    const publicExecute = await client!.query<{ allowed: boolean }>(
      `select exists(
         select 1
         from pg_catalog.pg_proc p,
              pg_catalog.aclexplode(
                coalesce(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))
              ) a
         where p.oid = 'factory.erase_owner_data(text)'::regprocedure
           and a.grantee = 0
           and a.privilege_type = 'EXECUTE'
       ) as allowed`
    );
    expect(publicExecute.rows[0]?.allowed).toBe(false);
    await expect(client!.query('select factory.erase_owner_data(null)')).rejects.toThrow(
      /owner id is required/
    );
    await expect(client!.query("select factory.erase_owner_data('   ')")).rejects.toThrow(
      /owner id is required/
    );

    const ownerId = `erasure-owner-${randomUUID()}`;
    const otherOwnerId = `erasure-other-${randomUUID()}`;

    async function seedOwner(owner: string) {
      const ids = {
        contentId: randomUUID(),
        instructionId: randomUUID(),
        attemptId: `attempt-${randomUUID()}`,
        configId: randomUUID(),
        configRevId: randomUUID(),
        profileId: randomUUID(),
        managedCloudId: randomUUID(),
        taskId: randomUUID(),
        taskRevId: randomUUID(),
        docId: randomUUID(),
        docRevId: randomUUID(),
        msgRootId: randomUUID(),
        msgReplyId: randomUUID(),
        pubId: randomUUID(),
        pub2Id: randomUUID(),
        acceptanceId: randomUUID(),
        consumptionId: randomUUID(),
        acknowledgmentId: randomUUID(),
        handoffId: randomUUID(),
        handoffRevId: randomUUID(),
        contextLinkId: randomUUID(),
        assertionId: randomUUID(),
      };
      await client!.query('begin');
      try {
        await client!.query('insert into factory.access_grants (user_id) values ($1)', [owner]);
        await client!.query(
          `insert into factory.journal (owner_id, actor, actor_kind, action, target, outcome)
           values ($1, $1, 'user', 'test', 'target', 'ok'),
                  (null, $1, 'user', 'test', 'target', 'ok'),
                  ($2, $1, 'user', 'test', 'target', 'ok')`,
          [owner, `org:shared-${owner}`]
        );
        await client!.query(
          `insert into factory.instruction_versions (id, owner_id, object_key, state)
           values ($1, $2, $3, 'ready')`,
          [ids.instructionId, owner, `instructions/${ids.instructionId}`]
        );
        await client!.query(
          'insert into factory.attempt_instructions (attempt_id, version_id) values ($1, $2)',
          [ids.attemptId, ids.instructionId]
        );
        await client!.query(
          `insert into factory.content_versions (id, owner_id, object_key, state)
           values ($1, $2, $3, 'ready')`,
          [ids.contentId, owner, `content/${ids.contentId}`]
        );
        await client!.query(
          `insert into factory.idempotency_records (owner_id, scope, key, request_hash)
           values ($1, 'scope', 'key', $2)`,
          [owner, 'a'.repeat(64)]
        );
        await client!.query(
          `insert into factory.configurations (id, owner_id, version, current_revision_id)
           values ($1, $2, 1, $3)`,
          [ids.configId, owner, ids.configRevId]
        );
        await client!.query(
          `insert into factory.configuration_revisions
             (id, configuration_id, version, prompt_content_id)
           values ($1, $2, 1, $3)`,
          [ids.configRevId, ids.configId, ids.contentId]
        );
        await client!.query(
          `insert into factory.configuration_revision_skills (revision_id, name, content_id)
           values ($1, 'skill', $2)`,
          [ids.configRevId, ids.contentId]
        );
        await client!.query(
          `insert into factory.configuration_profile_bindings
             (configuration_id, owner_id, profile_id, status, pending_profile_name)
           values ($1, $2, $3, 'connected', null)`,
          [ids.configId, owner, ids.profileId]
        );
        await client!.query(
          `insert into factory.configuration_profile_managed_items
             (configuration_id, kind, name, cloud_id)
           values ($1, 'skill', 'skill', $2)`,
          [ids.configId, ids.managedCloudId]
        );
        await client!.query(
          `insert into factory.configuration_profile_publications
             (configuration_id, owner_id, revision_id, status, confirmed_revision_id, confirmed_at)
           values ($1, $2, $3, 'confirmed', $3, now())`,
          [ids.configId, owner, ids.configRevId]
        );
        await client!.query(
          `insert into factory.tasks (id, owner_id, version, current_revision_id)
           values ($1, $2, 1, $3)`,
          [ids.taskId, owner, ids.taskRevId]
        );
        await client!.query(
          `insert into factory.task_revisions
             (id, task_id, version, prompt_content_id, configuration_id, configuration_revision_id)
           values ($1, $2, 1, $3, $4, $5)`,
          [ids.taskRevId, ids.taskId, ids.contentId, ids.configId, ids.configRevId]
        );
        await client!.query(
          `insert into factory.task_revision_milestones
             (revision_id, milestone_id, position, plan_content_id, exit_criteria_content_id, outline)
           values ($1, 'M', 0, $2, $2, false)`,
          [ids.taskRevId, ids.contentId]
        );
        await client!.query(
          `insert into factory.task_revision_units
             (revision_id, unit_id, milestone_id, position, description_content_id)
           values ($1, 'U', 'M', 0, $2)`,
          [ids.taskRevId, ids.contentId]
        );
        await client!.query(
          `insert into factory.task_revision_unit_conditions
             (revision_id, unit_id, position, prerequisite_unit_id, prerequisite_state)
           values ($1, 'U', 0, 'U', 'pending')`,
          [ids.taskRevId]
        );
        await client!.query(
          `insert into factory.task_revision_unit_checklist
             (revision_id, unit_id, checklist_item_id, position, label_content_id)
           values ($1, 'U', 'C', 0, $2)`,
          [ids.taskRevId, ids.contentId]
        );
        await client!.query(
          `insert into factory.documents
             (id, owner_id, task_id, name, version, current_revision_id)
           values ($1, $2, $3, 'doc', 1, $4)`,
          [ids.docId, owner, ids.taskId, ids.docRevId]
        );
        await client!.query(
          `insert into factory.document_revisions
             (id, document_id, task_id, version, content_id, media_type, created_by)
           values ($1, $2, $3, 1, $4, 'text/plain', $5)`,
          [ids.docRevId, ids.docId, ids.taskId, ids.contentId, owner]
        );
        await client!.query(
          `insert into factory.messages
             (id, owner_id, task_id, kind, actor_kind, actor_id, thread_id,
              document_id, document_revision_id, body_content_id)
           values ($1, $2, $3, 'update', 'user', $2, $1, $4, $5, $6)`,
          [ids.msgRootId, owner, ids.taskId, ids.docId, ids.docRevId, ids.contentId]
        );
        await client!.query(
          `insert into factory.messages
             (id, owner_id, task_id, kind, actor_kind, actor_id, reply_to_message_id,
              thread_id, body_content_id)
           values ($1, $2, $3, 'reply', 'user', $2, $4, $4, $5)`,
          [ids.msgReplyId, owner, ids.taskId, ids.msgRootId, ids.contentId]
        );
        await client!.query(
          `insert into factory.artifact_publications
             (id, owner_id, task_id, producer_unit_id, document_id, document_revision_id,
              version, created_by)
           values ($1, $2, $3, 'U', $4, $5, 1, $2)`,
          [ids.pubId, owner, ids.taskId, ids.docId, ids.docRevId]
        );
        await client!.query(
          `insert into factory.artifact_publications
             (id, owner_id, task_id, producer_unit_id, document_id, document_revision_id,
              version, supersedes_publication_id, created_by)
           values ($1, $2, $3, 'U', $4, $5, 2, $6, $2)`,
          [ids.pub2Id, owner, ids.taskId, ids.docId, ids.docRevId, ids.pubId]
        );
        await client!.query(
          `insert into factory.artifact_acceptances
             (id, owner_id, task_id, publication_id, action, actor, version)
           values ($1, $2, $3, $4, 'accept', $2, 1)`,
          [ids.acceptanceId, owner, ids.taskId, ids.pubId]
        );
        await client!.query(
          `insert into factory.artifact_consumptions
             (id, owner_id, task_id, consumer_unit_id, publication_id, document_id,
              document_revision_id, version, created_by)
           values ($1, $2, $3, 'U', $4, $5, $6, 1, $2)`,
          [ids.consumptionId, owner, ids.taskId, ids.pubId, ids.docId, ids.docRevId]
        );
        await client!.query(
          `insert into factory.artifact_acknowledgments
             (id, owner_id, task_id, consumption_id, consumer_unit_id, publication_id,
              document_id, document_revision_id, actor)
           values ($1, $2, $3, $4, 'U', $5, $6, $7, $2)`,
          [
            ids.acknowledgmentId,
            owner,
            ids.taskId,
            ids.consumptionId,
            ids.pubId,
            ids.docId,
            ids.docRevId,
          ]
        );
        await client!.query(
          `insert into factory.handoffs
             (id, owner_id, task_id, producer_unit_id, version, current_revision_id)
           values ($1, $2, $3, 'U', 1, $4)`,
          [ids.handoffId, owner, ids.taskId, ids.handoffRevId]
        );
        await client!.query(
          `insert into factory.handoff_revisions
             (id, handoff_id, task_id, producer_unit_id, version, kind,
              summary_content_id, notes_content_id, created_by)
           values ($1, $2, $3, 'U', 1, 'final', $4, $4, $5)`,
          [ids.handoffRevId, ids.handoffId, ids.taskId, ids.contentId, owner]
        );
        await client!.query(
          `insert into factory.handoff_revision_outputs
             (revision_id, task_id, producer_unit_id, position, publication_id,
              document_id, document_revision_id)
           values ($1, $2, 'U', 0, $3, $4, $5)`,
          [ids.handoffRevId, ids.taskId, ids.pubId, ids.docId, ids.docRevId]
        );
        await client!.query(
          `insert into factory.context_links
             (id, owner_id, task_id, source_unit_id, target_kind, target_unit_id, created_by)
           values ($1, $2, $3, 'U', 'unit', 'W', $2)`,
          [ids.contextLinkId, owner, ids.taskId]
        );
        await client!.query(
          `insert into factory.manual_assertions
             (id, owner_id, task_id, target_kind, condition_id, asserted, version, actor)
           values ($1, $2, $3, 'task', 'gate', true, 1, $2)`,
          [ids.assertionId, owner, ids.taskId]
        );
        await client!.query('commit');
      } catch (error) {
        await client!.query('rollback');
        throw error;
      }
      return {
        ids,
        checks: [
          { table: 'access_grants', column: 'user_id', value: owner },
          { table: 'journal', column: 'owner_id', value: owner },
          { table: 'content_versions', column: 'owner_id', value: owner },
          { table: 'instruction_versions', column: 'owner_id', value: owner },
          { table: 'idempotency_records', column: 'owner_id', value: owner },
          { table: 'configurations', column: 'owner_id', value: owner },
          { table: 'tasks', column: 'owner_id', value: owner },
          { table: 'documents', column: 'owner_id', value: owner },
          { table: 'messages', column: 'owner_id', value: owner, remaining: 2 },
          { table: 'artifact_publications', column: 'owner_id', value: owner, remaining: 2 },
          { table: 'artifact_acceptances', column: 'owner_id', value: owner },
          { table: 'artifact_consumptions', column: 'owner_id', value: owner },
          { table: 'artifact_acknowledgments', column: 'owner_id', value: owner },
          { table: 'handoffs', column: 'owner_id', value: owner },
          { table: 'context_links', column: 'owner_id', value: owner },
          { table: 'manual_assertions', column: 'owner_id', value: owner },
          { table: 'attempt_instructions', column: 'attempt_id', value: ids.attemptId },
          { table: 'configuration_revisions', column: 'configuration_id', value: ids.configId },
          { table: 'configuration_revision_skills', column: 'revision_id', value: ids.configRevId },
          {
            table: 'configuration_profile_bindings',
            column: 'configuration_id',
            value: ids.configId,
          },
          {
            table: 'configuration_profile_managed_items',
            column: 'configuration_id',
            value: ids.configId,
          },
          {
            table: 'configuration_profile_publications',
            column: 'configuration_id',
            value: ids.configId,
          },
          { table: 'task_revisions', column: 'task_id', value: ids.taskId },
          { table: 'task_revision_milestones', column: 'revision_id', value: ids.taskRevId },
          { table: 'task_revision_units', column: 'revision_id', value: ids.taskRevId },
          { table: 'task_revision_unit_conditions', column: 'revision_id', value: ids.taskRevId },
          { table: 'task_revision_unit_checklist', column: 'revision_id', value: ids.taskRevId },
          { table: 'document_revisions', column: 'document_id', value: ids.docId },
          { table: 'handoff_revisions', column: 'handoff_id', value: ids.handoffId },
          { table: 'handoff_revision_outputs', column: 'revision_id', value: ids.handoffRevId },
        ] as Array<{ table: string; column: string; value: string; remaining?: number }>,
      };
    }

    const target = await seedOwner(ownerId);
    const other = await seedOwner(otherOwnerId);

    try {
      const erased = await client!.query<{ deleted: number }>(
        'select factory.erase_owner_data($1) as deleted',
        [ownerId]
      );
      expect(Number(erased.rows[0]?.deleted ?? 0)).toBeGreaterThan(0);
      for (const check of target.checks) {
        const remaining = await client!.query<{ count: number }>(
          `select count(*)::int as count from factory.${check.table}
           where ${check.column} = $1`,
          [check.value]
        );
        expect({ table: check.table, count: remaining.rows[0]?.count }).toEqual({
          table: check.table,
          count: 0,
        });
      }
      for (const check of other.checks) {
        const remaining = await client!.query<{ count: number }>(
          `select count(*)::int as count from factory.${check.table}
           where ${check.column} = $1`,
          [check.value]
        );
        expect({ table: check.table, count: remaining.rows[0]?.count }).toEqual({
          table: check.table,
          count: check.remaining ?? 1,
        });
      }
      const targetActorJournal = await client!.query<{ count: number }>(
        'select count(*)::int as count from factory.journal where owner_id is null and actor = $1',
        [ownerId]
      );
      expect(targetActorJournal.rows[0]).toEqual({ count: 0 });
      const sharedOrganizationJournal = await client!.query<{ count: number }>(
        'select count(*)::int as count from factory.journal where owner_id = $1 and actor = $2',
        [`org:shared-${ownerId}`, ownerId]
      );
      expect(sharedOrganizationJournal.rows[0]).toEqual({ count: 1 });
      const otherActorJournal = await client!.query<{ count: number }>(
        'select count(*)::int as count from factory.journal where owner_id is null and actor = $1',
        [otherOwnerId]
      );
      expect(otherActorJournal.rows[0]).toEqual({ count: 1 });
    } finally {
      await client!.query('delete from factory.journal where owner_id like $1', [
        `org:shared-erasure-%`,
      ]);
      for (const owner of [ownerId, otherOwnerId]) {
        try {
          await client!.query('select factory.erase_owner_data($1)', [owner]);
        } catch {
          // Ignore cleanup failures so the original assertion result is preserved.
        }
      }
    }
  });

  it('lists and counts Personal workspace and legacy bare-owner blobs together', async () => {
    const userId = `legacy-owner-${randomUUID()}`;
    const workspaceOwner = `user:${userId}`;
    const otherOwner = `erasure-other-${randomUUID()}`;
    const workspaceId = randomUUID();
    const legacyId = randomUUID();
    const otherId = randomUUID();
    await client!.query(
      `insert into factory.content_versions (id, owner_id, object_key, state)
       values ($1, $2, $3, 'ready'), ($4, $5, $6, 'ready'), ($7, $8, $9, 'ready')`,
      [
        workspaceId,
        workspaceOwner,
        `content/${workspaceId}`,
        legacyId,
        userId,
        `content/${legacyId}`,
        otherId,
        otherOwner,
        `content/${otherId}`,
      ]
    );

    try {
      const batch = await listKFactoryOwnerBlobBatch(db, [workspaceOwner, userId], undefined, 10);
      expect(batch.rows.map(row => row.id).sort()).toEqual([legacyId, workspaceId].sort());
      expect(await countKFactoryOwnerBlobRows(db, [workspaceOwner, userId])).toBe(2);
    } finally {
      for (const owner of [workspaceOwner, userId, otherOwner]) {
        await eraseKFactoryOwnerData(db, owner);
      }
    }
  });

  it('paginates owner blob rows by exact microsecond cursor without duplicates or skips', async () => {
    const ownerId = `erasure-pagination-${randomUUID()}`;
    await client!.query(
      `with rows as (
         select gen_random_uuid() as id, g
         from generate_series(1, 23) as g
       )
       insert into factory.content_versions (id, owner_id, object_key, state, created_at)
       select id, $1, 'content/' || id, 'ready',
              timestamptz '2026-01-01 00:00:00.123456+00' + g * interval '1 microsecond'
       from rows`,
      [ownerId]
    );
    await client!.query(
      `with rows as (
         select gen_random_uuid() as id, g
         from generate_series(1, 14) as g
       )
       insert into factory.instruction_versions (id, owner_id, object_key, state, created_at)
       select id, $1, 'instructions/' || id, 'ready',
              timestamptz '2026-01-02 00:00:00.654321+00' + g * interval '1 microsecond'
       from rows`,
      [ownerId]
    );

    const seen = new Map<string, string>();
    let cursor: KFactoryErasureCursor | undefined;
    let batches = 0;
    const batchSize = 10;
    while (true) {
      const batch = await listKFactoryOwnerBlobBatch(db, ownerId, cursor, batchSize);
      if (batch.rows.length === 0) break;
      batches += 1;
      expect(batch.rows.length).toBeLessThanOrEqual(batchSize);
      for (const row of batch.rows) {
        expect(seen.has(row.id)).toBe(false);
        seen.set(row.id, row.objectKey);
      }
      if (batch.lastCursor) {
        cursor = decodeKFactoryErasureCursor(encodeKFactoryErasureCursor(batch.lastCursor));
        expect(cursor).toEqual(batch.lastCursor);
      } else {
        cursor = undefined;
      }
    }

    expect(batches).toBeGreaterThanOrEqual(4);
    expect(seen.size).toBe(37);
    expect(await countKFactoryOwnerBlobRows(db, ownerId)).toBe(37);
    expect([...seen.values()].filter(key => key.startsWith('content/'))).toHaveLength(23);
    expect([...seen.values()].filter(key => key.startsWith('instructions/'))).toHaveLength(14);

    const deleted = await eraseKFactoryOwnerData(db, ownerId);
    expect(deleted).toBe(37);
    expect(await countKFactoryOwnerBlobRows(db, ownerId)).toBe(0);
  });

  it('checks the Cloud primary on each browser request, never historical grants or session flags', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    try {
      const legacy = await insertTestUser({ is_admin: true });
      await db.insert(kfactoryAccessGrants).values({ userId: legacy.id });
      const ordinary = await insertTestUser();
      const elevated = await insertTestUser({ is_admin: true, is_super_admin: true });
      const blocked = await insertTestUser({
        is_admin: true,
        can_access_factory: true,
        blocked_reason: 'blocked',
      });
      const suspended = await insertTestUser({
        is_admin: true,
        can_access_factory: true,
        blocked_at: '2026-01-01T00:00:00Z',
      });
      for (const id of [legacy.id, ordinary.id, elevated.id, blocked.id, suspended.id, 'missing']) {
        await expect(getKFactoryBrowserAccess(id, 'session')).resolves.toBe('denied');
      }
      expect(openKFactoryDatabase).not.toHaveBeenCalled();
      expect(kfactoryBlobStore).not.toHaveBeenCalled();

      const user = await insertTestUser({ is_admin: true, can_access_factory: true });
      const session = createCallerFactory(kfactoryRouter)({ user, credential: 'uts_session' });
      await expect(session.uiAccess()).resolves.toEqual({
        enabled: true,
        email: user.google_user_email,
      });
      await cloudDb
        .update(kilocode_users)
        .set({ can_access_factory: false })
        .where(eq(kilocode_users.id, user.id));
      await expect(session.uiAccess()).resolves.toEqual({ enabled: false });
      expect(kfactoryBlobStore).toHaveBeenCalledTimes(1);
    } finally {
      env.restore();
    }
  });

  it('admits only current permitted device-session bearer tokens and revokes immediately', async () => {
    const { store } = memoryStore();
    const blobCallsBefore = jest.mocked(kfactoryBlobStore).mock.calls.length;
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherAdmin = await insertTestUser({ is_admin: true, can_access_factory: true });
      const legacy = await insertTestUser({ is_admin: true });
      await db.insert(kfactoryAccessGrants).values({ userId: legacy.id });
      const ownerToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherAdmin);
      const unmarkedOwnerToken = await generateApiToken(owner, undefined, { expiresIn: 3600 });
      const legacyToken = await generateApiToken(legacy, undefined, { expiresIn: 3600 });
      const delegatedToken = await generateApiToken(
        owner,
        { tokenSource: 'cloud-agent' },
        { expiresIn: 3600 }
      );
      const apiRequest = (bearer: string, id = '3fc551e5-4674-4258-abc8-3a21a75807ef') =>
        new Request(`https://app.kilo.ai/api/kfactory/content/${id}`, {
          headers: { authorization: `Bearer ${bearer}` },
        });

      await expect(admitKFactoryApiRequest(apiRequest(ownerToken))).resolves.toEqual({
        allowed: true,
        actorUserId: owner.id,
        ownerId: personalWorkspace(owner.id),
        workspace: {
          kind: 'personal',
          ownerId: personalWorkspace(owner.id),
          organizationId: null,
        },
        credential: 'bearer',
      });
      await expect(admitKFactoryApiRequest(apiRequest(otherToken))).resolves.toEqual({
        allowed: true,
        actorUserId: otherAdmin.id,
        ownerId: personalWorkspace(otherAdmin.id),
        workspace: {
          kind: 'personal',
          ownerId: personalWorkspace(otherAdmin.id),
          organizationId: null,
        },
        credential: 'bearer',
      });
      expect(jest.mocked(kfactoryBlobStore).mock.calls.length).toBe(blobCallsBefore + 1);

      for (const denied of [legacyToken, unmarkedOwnerToken, delegatedToken]) {
        const admission = await admitKFactoryApiRequest(apiRequest(denied));
        expect(admission.allowed).toBe(false);
        if (!admission.allowed) {
          expect(admission.response.status).toBe(404);
          expect(admission.response.headers.get('cache-control')).toBe('private, no-store');
          expect(await admission.response.text()).toBe('');
        }
      }

      await cloudDb
        .update(kilocode_users)
        .set({ can_access_factory: false })
        .where(eq(kilocode_users.id, owner.id));
      const revoked = await admitKFactoryApiRequest(apiRequest(ownerToken));
      expect(revoked.allowed).toBe(false);
      if (!revoked.allowed) expect(revoked.response.status).toBe(404);

      await cloudDb
        .update(kilocode_users)
        .set({ is_admin: false, can_access_factory: false })
        .where(eq(kilocode_users.id, otherAdmin.id));
      const demoted = await admitKFactoryApiRequest(apiRequest(otherToken));
      expect(demoted.allowed).toBe(false);
      if (!demoted.allowed) expect(demoted.response.status).toBe(404);
    } finally {
      env.restore();
    }
  });

  it('serves owned content through the authenticated API route and denies another permitted owner by ID', async () => {
    const { store } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherOwner);
      const unmarkedToken = await generateApiToken(owner, undefined, { expiresIn: 3600 });
      const versionId = await stageKFactoryContent(
        db,
        store,
        personalWorkspace(owner.id),
        'owned private text'
      );
      await db.transaction(tx =>
        publishKFactoryContent(tx, personalWorkspace(owner.id), versionId)
      );
      const { GET } = await import('@/app/api/kfactory/content/[versionId]/route');
      const download = (
        bearer: string,
        url = `https://app.kilo.ai/api/kfactory/content/${versionId}`
      ) =>
        GET(new Request(url, { headers: { authorization: `Bearer ${bearer}` } }), {
          params: Promise.resolve({ versionId }),
        });

      const owned = await download(ownerToken);
      expect(owned.status).toBe(200);
      expect(owned.headers.get('cache-control')).toBe('private, no-store');
      expect(owned.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(owned.headers.get('content-disposition')).toBe(
        'attachment; filename="kfactory-content.txt"'
      );
      expect(owned.headers.has('location')).toBe(false);
      expect(await owned.text()).toBe('owned private text');

      const unmarked = await download(unmarkedToken);
      expect(unmarked.status).toBe(404);
      expect(await unmarked.text()).toBe('');

      const foreign = await download(
        otherToken,
        `https://app.kilo.ai/api/kfactory/content/${versionId}?ownerId=${encodeURIComponent(owner.id)}`
      );
      expect(foreign.status).toBe(404);
      expect(foreign.headers.get('cache-control')).toBe('private, no-store');
      expect(await foreign.text()).toBe('');

      await cloudDb
        .update(kilocode_users)
        .set({ can_access_factory: false })
        .where(eq(kilocode_users.id, owner.id));
      const revoked = await download(ownerToken);
      expect(revoked.status).toBe(404);

      jest.mocked(kfactoryBlobStore).mockRejectedValueOnce(new Error('missing OIDC'));
      const unavailable = await download(otherToken);
      expect(unavailable.status).toBe(503);
    } finally {
      env.restore();
    }
  });

  it('never publishes failed instruction writes and cleans their object without deleting a pinned version', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const { objects, store } = memoryStore({
      put: async (key, text) => {
        objects.set(key, text);
        if (text === 'failed') throw new Error('Blob write confirmation failed');
      },
    });

    await expect(storeKFactoryInstructions(db, store, ownerId, 'failed')).rejects.toThrow(
      'confirmation failed'
    );
    const [pending] = await db
      .select()
      .from(instructionVersions)
      .where(
        and(eq(instructionVersions.state, 'pending'), eq(instructionVersions.ownerId, ownerId))
      );
    expect(pending).toBeDefined();
    if (!pending) throw new Error('Expected an unpublished upload record');
    expect(pending.ownerId).toBe(ownerId);
    expect(await readKFactoryInstructions(db, store, ownerId, pending.id)).toBeNull();
    expect(await readKFactoryInstructions(db, store, otherOwnerId, pending.id)).toBeNull();
    await expect(
      db.transaction(tx => pinKFactoryInstructions(tx, ownerId, 'attempt', pending.id))
    ).rejects.toThrow('not ready');

    const first = await storeKFactoryInstructions(db, store, ownerId, 'original');
    await db.transaction(tx => pinKFactoryInstructions(tx, ownerId, 'attempt', first));
    const second = await storeKFactoryInstructions(db, store, ownerId, 'revised');
    await expect(
      db.transaction(tx => pinKFactoryInstructions(tx, ownerId, 'attempt', second))
    ).rejects.toThrow('another version');
    await expect(
      db.transaction(tx => pinKFactoryInstructions(tx, otherOwnerId, 'attempt-other', first))
    ).rejects.toThrow('not ready');
    expect(await readKFactoryInstructions(db, store, otherOwnerId, first)).toBeNull();

    await db
      .update(instructionVersions)
      .set({ createdAt: new Date(0) })
      .where(eq(instructionVersions.id, pending.id));
    await db
      .update(instructionVersions)
      .set({ createdAt: new Date(0) })
      .where(eq(instructionVersions.id, first));
    expect(await cleanAbandonedKFactoryInstructions(db, store)).toBe(1);
    expect(objects.has(pending.objectKey)).toBe(false);
    expect(await db.select().from(attemptInstructions)).toContainEqual({
      attemptId: 'attempt',
      versionId: first,
    });
    expect(await responseText(await readKFactoryInstructions(db, store, ownerId, first))).toBe(
      'original'
    );
    expect(await responseText(await readKFactoryInstructions(db, store, ownerId, second))).toBe(
      'revised'
    );
  });

  it('denies legacy unowned instructions and preserves pinned legacy history during cleanup', async () => {
    const { objects, store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const legacyId = randomUUID();
    const legacyKey = `instructions/${legacyId}`;
    objects.set(legacyKey, 'legacy text');
    await db
      .insert(instructionVersions)
      .values({ id: legacyId, objectKey: legacyKey, state: 'ready' });
    await expect(readKFactoryInstructions(db, store, ownerId, legacyId)).resolves.toBeNull();
    await expect(
      db.transaction(tx =>
        pinKFactoryInstructions(tx, ownerId, `attempt-legacy-${legacyId}`, legacyId)
      )
    ).rejects.toThrow('not ready');

    const pinnedLegacyId = randomUUID();
    const pinnedLegacyKey = `instructions/${pinnedLegacyId}`;
    const attemptId = `legacy-${pinnedLegacyId}`;
    objects.set(pinnedLegacyKey, 'pinned legacy');
    await db.insert(instructionVersions).values({
      id: pinnedLegacyId,
      objectKey: pinnedLegacyKey,
      state: 'pending',
      createdAt: new Date(0),
    });
    await db.insert(attemptInstructions).values({ attemptId, versionId: pinnedLegacyId });

    const abandonedLegacyId = randomUUID();
    const abandonedLegacyKey = `instructions/${abandonedLegacyId}`;
    objects.set(abandonedLegacyKey, 'abandoned legacy');
    await db.insert(instructionVersions).values({
      id: abandonedLegacyId,
      objectKey: abandonedLegacyKey,
      state: 'pending',
      createdAt: new Date(0),
    });

    await cleanAbandonedKFactoryInstructions(db, store);

    const remaining = await db
      .select()
      .from(instructionVersions)
      .where(eq(instructionVersions.id, pinnedLegacyId));
    expect(remaining).toHaveLength(1);
    expect(objects.get(pinnedLegacyKey)).toBe('pinned legacy');
    const pins = await db
      .select()
      .from(attemptInstructions)
      .where(eq(attemptInstructions.attemptId, attemptId));
    expect(pins).toEqual([{ attemptId, versionId: pinnedLegacyId }]);
    expect(
      await db
        .select()
        .from(instructionVersions)
        .where(eq(instructionVersions.id, abandonedLegacyId))
    ).toEqual([]);
    expect(objects.has(abandonedLegacyKey)).toBe(false);
    expect(
      await db.select().from(instructionVersions).where(eq(instructionVersions.id, legacyId))
    ).toHaveLength(1);
  });

  it('keeps instruction rows abandoned when blob deletion fails and retries later', async () => {
    const { objects, store: baseStore } = memoryStore();
    let failKey: string | undefined;
    const store: KFactoryBlobStore = {
      put: baseStore.put,
      get: baseStore.get,
      delete: async key => {
        if (key === failKey) throw new Error('Blob delete failed');
        await baseStore.delete(key);
      },
    };
    const ownerId = `owner-${randomUUID()}`;
    const id = randomUUID();
    const key = `instructions/${id}`;
    objects.set(key, 'stuck instruction');
    await db.insert(instructionVersions).values({
      id,
      ownerId,
      objectKey: key,
      state: 'pending',
      createdAt: new Date(0),
    });
    failKey = key;

    await expect(cleanAbandonedKFactoryInstructions(db, store)).rejects.toThrow(
      'Blob delete failed'
    );
    expect(
      await db
        .select({ id: instructionVersions.id, state: instructionVersions.state })
        .from(instructionVersions)
        .where(eq(instructionVersions.id, id))
    ).toEqual([{ id, state: 'abandoned' }]);
    expect(objects.has(key)).toBe(true);

    failKey = undefined;
    expect(await cleanAbandonedKFactoryInstructions(db, store)).toBe(1);
    expect(
      await db
        .select({ id: instructionVersions.id })
        .from(instructionVersions)
        .where(eq(instructionVersions.id, id))
    ).toEqual([]);
    expect(objects.has(key)).toBe(false);
  });

  it('pins an attempt idempotently and rejects a conflicting version without overwriting', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const first = await storeKFactoryInstructions(db, store, ownerId, 'first');
    const second = await storeKFactoryInstructions(db, store, ownerId, 'second');
    const attemptId = `attempt-${randomUUID()}`;
    const statements: string[] = [];
    const loggedDb = drizzle(db.$client, {
      logger: { logQuery: query => statements.push(query) },
    });
    const pinStatements = () =>
      statements.filter(statement => statement.includes('attempt_instructions'));

    await loggedDb.transaction(tx => pinKFactoryInstructions(tx, ownerId, attemptId, first));
    expect(pinStatements()).toHaveLength(1);
    await expect(
      loggedDb.transaction(tx => pinKFactoryInstructions(tx, ownerId, attemptId, first))
    ).resolves.toBeUndefined();
    expect(pinStatements()).toHaveLength(2);
    await expect(
      loggedDb.transaction(tx => pinKFactoryInstructions(tx, ownerId, attemptId, second))
    ).rejects.toThrow('another version');
    expect(pinStatements()).toHaveLength(3);
    expect(
      await db
        .select()
        .from(attemptInstructions)
        .where(eq(attemptInstructions.attemptId, attemptId))
    ).toEqual([{ attemptId, versionId: first }]);
  });

  it('stages owner-scoped content and publishes references atomically with accepted domain writes', async () => {
    const { objects, store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const versionId = await stageKFactoryContent(db, store, ownerId, 'draft one');

    expect(versionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(objects.get(`content/${versionId}`)).toBe('draft one');
    const [staged] = await db
      .select()
      .from(contentVersions)
      .where(eq(contentVersions.id, versionId));
    expect(staged).toMatchObject({
      ownerId,
      objectKey: `content/${versionId}`,
      state: 'pending',
    });
    expect(await readKFactoryContent(db, store, ownerId, versionId)).toBeNull();
    expect(await readKFactoryContent(db, store, otherOwnerId, versionId)).toBeNull();

    await expect(
      db.transaction(tx => publishKFactoryContent(tx, otherOwnerId, versionId))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    expect(await readKFactoryContent(db, store, ownerId, versionId)).toBeNull();

    const journalTarget = `content:${versionId}`;
    await expect(
      db.transaction(async tx => {
        await publishKFactoryContent(tx, ownerId, versionId);
        await appendKFactoryJournalEntry(tx, {
          ownerId,
          actor: { kind: 'user', userId: ownerId },
          action: 'publish',
          target: journalTarget,
          outcome: 'accepted',
        });
        throw new Error('stale domain write');
      })
    ).rejects.toThrow('stale domain write');
    expect(await readKFactoryContent(db, store, ownerId, versionId)).toBeNull();
    expect(
      await db.select().from(kfactoryJournal).where(eq(kfactoryJournal.target, journalTarget))
    ).toEqual([]);

    const entry = await db.transaction(async tx => {
      await publishKFactoryContent(tx, ownerId, versionId);
      await assertKFactoryContentReady(tx, ownerId, versionId);
      return appendKFactoryJournalEntry(tx, {
        ownerId,
        actor: { kind: 'user', userId: ownerId },
        action: 'publish',
        target: journalTarget,
        outcome: 'accepted',
      });
    });
    expect(entry.actor).toEqual({ kind: 'user', userId: ownerId });
    expect(entry.action).toBe('publish');
    expect(await responseText(await readKFactoryContent(db, store, ownerId, versionId))).toBe(
      'draft one'
    );
    expect(await readKFactoryContent(db, store, otherOwnerId, versionId)).toBeNull();
  });

  it('cancels resolved content streams when a parallel content read rejects', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const firstId = await stageKFactoryContent(db, memoryStore().store, ownerId, 'first');
    const secondId = await stageKFactoryContent(db, memoryStore().store, ownerId, 'second');
    await db.transaction(async tx => {
      await publishKFactoryContent(tx, ownerId, firstId);
      await publishKFactoryContent(tx, ownerId, secondId);
    });

    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const { store } = memoryStore({
      get: async key => {
        if (key === `content/${firstId}`) return stream;
        throw new Error('blob read failed');
      },
    });

    await expect(readKFactoryContents(db, store, ownerId, [firstId, secondId])).rejects.toThrow(
      'blob read failed'
    );
    expect(cancelled).toBe(true);
  });

  it('rejects stale, pending, abandoned, foreign and missing content references', async () => {
    const { store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const pendingId = await stageKFactoryContent(db, store, ownerId, 'pending');
    const foreignId = await stageKFactoryContent(db, store, otherOwnerId, 'foreign');
    await db.transaction(tx => publishKFactoryContent(tx, otherOwnerId, foreignId));

    await expect(
      db.transaction(tx => assertKFactoryContentReady(tx, ownerId, pendingId))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    await expect(
      db.transaction(tx => assertKFactoryContentReady(tx, ownerId, foreignId))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    await expect(
      db.transaction(tx => assertKFactoryContentReady(tx, ownerId, randomUUID()))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    await expect(
      db.transaction(tx => publishKFactoryContent(tx, ownerId, foreignId))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    await db.transaction(tx => publishKFactoryContent(tx, ownerId, pendingId));
    await expect(
      db.transaction(tx => publishKFactoryContent(tx, ownerId, pendingId))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);

    const abandonedId = await stageKFactoryContent(db, store, ownerId, 'abandoned');
    await db
      .update(contentVersions)
      .set({ createdAt: new Date(0) })
      .where(eq(contentVersions.id, abandonedId));
    expect(await cleanAbandonedKFactoryContent(db, store)).toBe(1);
    await expect(
      db.transaction(tx => assertKFactoryContentReady(tx, ownerId, abandonedId))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
    await expect(
      db.transaction(tx => publishKFactoryContent(tx, ownerId, abandonedId))
    ).rejects.toBeInstanceOf(KFactoryContentUnavailableError);
  });

  it('reclaims failed uploads and old pending content in bounded batches without touching ready content', async () => {
    const { objects, store } = memoryStore({
      put: async (key, text) => {
        if (text === 'failed upload') throw new Error('Blob upload failed');
        objects.set(key, text);
      },
    });
    const ownerId = `owner-${randomUUID()}`;

    for (let index = 0; index < 10; index++) {
      if ((await cleanAbandonedKFactoryContent(db, store)) === 0) break;
    }

    await expect(stageKFactoryContent(db, store, ownerId, 'failed upload')).rejects.toThrow(
      'Blob upload failed'
    );
    const [failedRow] = await db
      .select()
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(failedRow).toMatchObject({ ownerId, state: 'pending' });
    if (!failedRow) throw new Error('Expected a pending content row');
    expect(await readKFactoryContent(db, store, ownerId, failedRow.id)).toBeNull();

    const readyId = await stageKFactoryContent(db, store, ownerId, 'ready content');
    await db.transaction(tx => publishKFactoryContent(tx, ownerId, readyId));
    const recentId = await stageKFactoryContent(db, store, ownerId, 'recent pending');

    const pendingIds: string[] = [failedRow.id];
    for (let index = 0; index < 27; index++) {
      pendingIds.push(await stageKFactoryContent(db, store, ownerId, `pending ${index}`));
    }
    await db
      .update(contentVersions)
      .set({ createdAt: new Date(0) })
      .where(and(eq(contentVersions.ownerId, ownerId), sql`${contentVersions.id} <> ${recentId}`));

    expect(await cleanAbandonedKFactoryContent(db, store)).toBe(25);
    expect(await cleanAbandonedKFactoryContent(db, store)).toBe(3);
    expect(await cleanAbandonedKFactoryContent(db, store)).toBe(0);

    for (const id of pendingIds) {
      expect(objects.has(`content/${id}`)).toBe(false);
    }
    expect(objects.has(`content/${readyId}`)).toBe(true);
    expect(objects.has(`content/${recentId}`)).toBe(true);
    expect(await responseText(await readKFactoryContent(db, store, ownerId, readyId))).toBe(
      'ready content'
    );
    expect(await readKFactoryContent(db, store, ownerId, recentId)).toBeNull();
    const remaining = await db
      .select({ id: contentVersions.id })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(new Set(remaining.map(row => row.id))).toEqual(new Set([readyId, recentId]));
  });

  it('reads attributable journal entries by owner with stable cursor pagination', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const fixedTimestamp = new Date('2026-12-21T12:00:00.123Z');
    const appended = await db.transaction(async tx => {
      const entries = [];
      for (let index = 0; index < 5; index++) {
        entries.push(
          await appendKFactoryJournalEntry(tx, {
            ownerId,
            actor: index % 2 === 0 ? { kind: 'user', userId: ownerId } : { kind: 'factory' },
            action: `action-${index}`,
            target: `target-${index}`,
            outcome: 'ok',
            planId: index === 0 ? 'plan-1' : null,
          })
        );
      }
      return entries;
    });
    await db
      .update(kfactoryJournal)
      .set({ timestamp: sql`'2026-12-21T12:00:00.123456+00'::timestamptz` })
      .where(eq(kfactoryJournal.ownerId, ownerId));
    const otherEntry = await db.transaction(tx =>
      appendKFactoryJournalEntry(tx, {
        ownerId: otherOwnerId,
        actor: { kind: 'user', userId: otherOwnerId },
        action: 'other-action',
        target: 'other-target',
        outcome: 'ok',
      })
    );
    const legacyId = randomUUID();
    await db.insert(kfactoryJournal).values({
      id: legacyId,
      actor: 'legacy-actor',
      action: 'legacy-action',
      target: 'legacy-target',
      outcome: 'legacy-outcome',
    });

    const all = await readKFactoryJournalPage(db, { ownerId, limit: 100 });
    expect(all.entries).toHaveLength(5);
    expect(all.nextCursor).toBeNull();
    const expectedIds = all.entries.map(entry => entry.id);
    expect(new Set(expectedIds)).toEqual(new Set(appended.map(entry => entry.id)));
    expect(expectedIds.join(',')).not.toContain(otherEntry.id);
    expect(expectedIds).not.toContain(legacyId);
    for (let index = 1; index < all.entries.length; index++) {
      const previous = all.entries[index - 1];
      const current = all.entries[index];
      if (previous && current) {
        expect(previous.timestamp.getTime()).toBe(fixedTimestamp.getTime());
        expect(previous.id > current.id).toBe(true);
      }
    }
    expect(all.entries.find(entry => entry.action === 'action-0')).toMatchObject({
      actor: { kind: 'user', userId: ownerId },
      planId: 'plan-1',
    });
    expect(all.entries.find(entry => entry.action === 'action-1')).toMatchObject({
      actor: { kind: 'factory' },
      planId: null,
    });

    const firstPage = await readKFactoryJournalPage(db, { ownerId, limit: 2 });
    expect(firstPage.entries.map(entry => entry.id)).toEqual(expectedIds.slice(0, 2));
    expect(firstPage.nextCursor).toBe(expectedIds[1]);
    const secondPage = await readKFactoryJournalPage(db, {
      ownerId,
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.entries.map(entry => entry.id)).toEqual(expectedIds.slice(2, 4));
    expect(secondPage.nextCursor).toBe(expectedIds[3]);
    const thirdPage = await readKFactoryJournalPage(db, {
      ownerId,
      limit: 2,
      cursor: secondPage.nextCursor,
    });
    expect(thirdPage.entries.map(entry => entry.id)).toEqual(expectedIds.slice(4));
    expect(thirdPage.nextCursor).toBeNull();

    await expect(
      readKFactoryJournalPage(db, { ownerId, cursor: otherEntry.id })
    ).rejects.toBeInstanceOf(KFactoryJournalCursorError);
    await expect(readKFactoryJournalPage(db, { ownerId, cursor: legacyId })).rejects.toBeInstanceOf(
      KFactoryJournalCursorError
    );
    await expect(
      readKFactoryJournalPage(db, { ownerId, cursor: 'journal_11' })
    ).rejects.toBeInstanceOf(KFactoryJournalCursorError);
    await expect(readKFactoryJournalPage(db, { ownerId, limit: 0 })).rejects.toThrow(
      'limit is invalid'
    );
    await expect(readKFactoryJournalPage(db, { ownerId, limit: 101 })).rejects.toThrow(
      'limit is invalid'
    );
    await expect(
      db.transaction(tx =>
        appendKFactoryJournalEntry(tx, {
          ownerId,
          actor: { kind: 'user', userId: '' },
          action: 'empty',
          target: 'empty',
          outcome: 'rejected',
        })
      )
    ).rejects.toThrow('actor is required');
  });

  it('replays idempotent writes once, conflicts on changed payloads and isolates owners and scopes', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `owner-${randomUUID()}`;
    const key = `key-${randomUUID()}`;
    const scope = `scope-${randomUUID()}`;
    const responseSchema = z.object({ versionId: z.uuid(), count: z.number() });
    let calls = 0;
    const writeFor = (writerOwnerId: string) => async (tx: KFactoryTransaction) => {
      calls++;
      await appendKFactoryJournalEntry(tx, {
        ownerId: writerOwnerId,
        actor: { kind: 'user', userId: writerOwnerId },
        action: 'write',
        target: `idempotent:${scope}:${key}`,
        outcome: 'accepted',
      });
      return { versionId: randomUUID(), count: calls };
    };

    const first = await runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { text: 'secret payload text', options: { b: 2, a: 1 } },
      responseSchema,
      storedResponseSchema: responseSchema,
      write: writeFor(ownerId),
    });
    expect(first.status).toBe('applied');
    if (first.status !== 'applied') throw new Error('Expected an applied idempotent write');
    const replayed = await runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key: ` ${key}`.trim(),
      request: { options: { a: 1, b: 2 }, text: 'secret payload text' },
      responseSchema,
      storedResponseSchema: responseSchema,
      write: writeFor(ownerId),
    });
    expect(replayed).toEqual({ status: 'replayed', response: first.response });
    expect(calls).toBe(1);
    const journalRows = await db
      .select()
      .from(kfactoryJournal)
      .where(
        and(
          eq(kfactoryJournal.ownerId, ownerId),
          eq(kfactoryJournal.target, `idempotent:${scope}:${key}`)
        )
      );
    expect(journalRows).toHaveLength(1);

    const conflict = await runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { text: 'different payload' },
      responseSchema,
      storedResponseSchema: responseSchema,
      write: writeFor(ownerId),
    });
    expect(conflict).toEqual({ status: 'conflict' });
    expect(calls).toBe(1);

    const [record] = await db
      .select()
      .from(idempotencyRecords)
      .where(
        and(
          eq(idempotencyRecords.ownerId, ownerId),
          eq(idempotencyRecords.scope, kfactoryStoredIdempotencyScope(scope, ownerId)),
          eq(idempotencyRecords.key, key)
        )
      );
    expect(record?.requestHash).toBe(
      hashKFactoryRequest({ text: 'secret payload text', options: { b: 2, a: 1 } })
    );
    expect(JSON.stringify(record)).not.toContain('secret payload text');

    const otherOwner = await runKFactoryIdempotentWrite({
      db,
      ownerId: otherOwnerId,
      scope,
      key,
      request: { text: 'secret payload text', options: { b: 2, a: 1 } },
      responseSchema,
      storedResponseSchema: responseSchema,
      write: writeFor(otherOwnerId),
    });
    expect(otherOwner.status).toBe('applied');
    if (otherOwner.status === 'applied' && first.status === 'applied') {
      expect(otherOwner.response.versionId).not.toBe(first.response.versionId);
    }
    expect(calls).toBe(2);
    const otherOwnerJournalRows = await db
      .select()
      .from(kfactoryJournal)
      .where(
        and(
          eq(kfactoryJournal.ownerId, otherOwnerId),
          eq(kfactoryJournal.target, `idempotent:${scope}:${key}`)
        )
      );
    expect(otherOwnerJournalRows).toHaveLength(1);

    const otherScope = await runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope: `${scope}-other`,
      key,
      request: { ok: true },
      responseSchema: z.object({ ok: z.boolean() }),
      storedResponseSchema: z.object({ ok: z.boolean() }),
      write: async () => ({ ok: true }),
    });
    expect(otherScope.status).toBe('applied');
  });

  it('does not reapply response transforms on replay and hashes __proto__ payload fields', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const scope = `scope-${randomUUID()}`;
    const key = `key-${randomUUID()}`;
    const transformingSchema = z.string().transform(value => `${value}!`);
    const storedSchema = z.string();
    const first = await runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { value: 'ok' },
      responseSchema: transformingSchema,
      storedResponseSchema: storedSchema,
      write: async () => 'ok',
    });
    expect(first).toEqual({ status: 'applied', response: 'ok!' });
    const replayed = await runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { value: 'ok' },
      responseSchema: transformingSchema,
      storedResponseSchema: storedSchema,
      write: async () => 'ok again',
    });
    expect(replayed).toEqual({ status: 'replayed', response: 'ok!' });

    const protoKey = `proto-${randomUUID()}`;
    const protoPayload: unknown = JSON.parse('{"__proto__": 1, "value": 42}');
    const protoChanged: unknown = JSON.parse('{"__proto__": 2, "value": 42}');
    const protoSchema = z.object({ ok: z.boolean() });
    const protoFirst = await runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key: protoKey,
      request: protoPayload,
      responseSchema: protoSchema,
      storedResponseSchema: protoSchema,
      write: async () => ({ ok: true }),
    });
    expect(protoFirst.status).toBe('applied');
    const protoConflict = await runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key: protoKey,
      request: protoChanged,
      responseSchema: protoSchema,
      storedResponseSchema: protoSchema,
      write: async () => ({ ok: true }),
    });
    expect(protoConflict).toEqual({ status: 'conflict' });
    expect(hashKFactoryRequest(protoPayload)).not.toBe(hashKFactoryRequest(protoChanged));
    expect(hashKFactoryRequest(protoPayload)).not.toBe(hashKFactoryRequest({ value: 42 }));
  });

  it('serializes concurrent idempotent retries and rolls back failed writes for retry', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const scope = `scope-${randomUUID()}`;
    const key = `key-${randomUUID()}`;
    const responseSchema = z.object({ value: z.number() });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let calls = 0;
    const write = async (tx: KFactoryTransaction) => {
      calls++;
      if (calls === 1) {
        started.resolve();
        await release.promise;
      }
      await appendKFactoryJournalEntry(tx, {
        ownerId,
        actor: { kind: 'factory' },
        action: 'concurrent',
        target: `concurrent:${scope}:${key}`,
        outcome: 'accepted',
      });
      return { value: 42 };
    };

    const first = runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { value: 42 },
      responseSchema,
      storedResponseSchema: responseSchema,
      write,
    });
    await started.promise;
    const second = runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key,
      request: { value: 42 },
      responseSchema,
      storedResponseSchema: responseSchema,
      write,
    });
    release.resolve();
    const results = await Promise.all([first, second]);
    expect(results.map(result => result.status).sort()).toEqual(['applied', 'replayed']);
    expect(results[0].status === 'applied' && results[1].status === 'replayed').toBe(true);
    expect(calls).toBe(1);
    const concurrentJournal = await db
      .select()
      .from(kfactoryJournal)
      .where(eq(kfactoryJournal.target, `concurrent:${scope}:${key}`));
    expect(concurrentJournal).toHaveLength(1);

    const failedKey = `failed-${randomUUID()}`;
    let failedCalls = 0;
    await expect(
      runKFactoryIdempotentWrite({
        db,
        ownerId,
        scope,
        key: failedKey,
        request: { value: 1 },
        responseSchema,
        storedResponseSchema: responseSchema,
        write: async () => {
          failedCalls++;
          throw new Error('write failed');
        },
      })
    ).rejects.toThrow('write failed');
    expect(
      await db
        .select()
        .from(idempotencyRecords)
        .where(
          and(
            eq(idempotencyRecords.ownerId, ownerId),
            eq(idempotencyRecords.scope, kfactoryStoredIdempotencyScope(scope, ownerId)),
            eq(idempotencyRecords.key, failedKey)
          )
        )
    ).toEqual([]);
    const retried = await runKFactoryIdempotentWrite({
      db,
      ownerId,
      scope,
      key: failedKey,
      request: { value: 1 },
      responseSchema,
      storedResponseSchema: responseSchema,
      write: async () => {
        failedCalls++;
        return { value: 1 };
      },
    });
    expect(retried).toEqual({ status: 'applied', response: { value: 1 } });
    expect(failedCalls).toBe(2);

    const invalidKey = `invalid-${randomUUID()}`;
    await expect(
      runKFactoryIdempotentWrite({
        db,
        ownerId,
        scope,
        key: invalidKey,
        request: { value: 2 },
        responseSchema: z.object({ value: z.number().min(10) }),
        storedResponseSchema: z.object({ value: z.number() }),
        write: async () => ({ value: 2 }),
      })
    ).rejects.toThrow();
    expect(
      await db.select().from(idempotencyRecords).where(eq(idempotencyRecords.key, invalidKey))
    ).toEqual([]);

    expect(kfactoryIdempotencyKeySchema.safeParse('').success).toBe(false);
    expect(kfactoryIdempotencyKeySchema.safeParse('has space').success).toBe(false);
    expect(kfactoryIdempotencyKeySchema.safeParse('x'.repeat(201)).success).toBe(false);
    expect(hashKFactoryRequest({ b: 1, a: [1, 2] })).toBe(hashKFactoryRequest({ a: [1, 2], b: 1 }));
    expect(hashKFactoryRequest({ a: [1, 2] })).not.toBe(hashKFactoryRequest({ a: [2, 1] }));
    expect(hashKFactoryRequest({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });

  it('drives personal configurations through authenticated routes with real PostgreSQL and private Blob staging', async () => {
    const { objects, store } = memoryStore({
      put: async (key, text) => {
        objects.set(key, text);
        if (text === 'rejected skill text') throw new Error('Blob write confirmation failed');
      },
    });
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const freshOwnerToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherOwner);

      const [profile] = await cloudDb
        .insert(agent_environment_profiles)
        .values({
          owned_by_user_id: owner.id,
          created_by_user_id: owner.id,
          name: 'existing-profile',
        })
        .returning({ id: agent_environment_profiles.id });
      if (!profile) throw new Error('Expected profile');
      await cloudDb.insert(agent_environment_profile_instructions).values({
        profile_id: profile.id,
        name: 'existing-rule',
        content: 'existing instruction',
      });
      await cloudDb.insert(agent_environment_profile_skills).values({
        profile_id: profile.id,
        name: 'existing-skill',
        source_type: 'custom',
        raw_markdown: 'existing skill',
      });
      const profileSnapshot = async () => ({
        profiles: await cloudDb
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.owned_by_user_id, owner.id))
          .orderBy(asc(agent_environment_profiles.id)),
        instructions: await cloudDb
          .select()
          .from(agent_environment_profile_instructions)
          .where(eq(agent_environment_profile_instructions.profile_id, profile.id))
          .orderBy(asc(agent_environment_profile_instructions.id)),
        skills: await cloudDb
          .select()
          .from(agent_environment_profile_skills)
          .where(eq(agent_environment_profile_skills.profile_id, profile.id))
          .orderBy(asc(agent_environment_profile_skills.id)),
      });
      const profilesBefore = await profileSnapshot();

      const collection = await import('@/app/api/kfactory/configurations/route');
      const item = await import('@/app/api/kfactory/configurations/[configurationId]/route');
      const revisions =
        await import('@/app/api/kfactory/configurations/[configurationId]/revisions/[revisionId]/route');
      const journal =
        await import('@/app/api/kfactory/configurations/[configurationId]/journal/route');

      type Summary = {
        id: string;
        version: number;
        currentRevisionId: string;
        createdAt: string;
        updatedAt: string;
      };
      type RevisionBody = {
        id: string;
        configurationId: string;
        version: number;
        createdAt: string;
        prompt: string;
        skills: Array<{ name: string; text: string }>;
        workflow: KFactoryWorkflowDefinition;
      };
      type JournalBody = {
        entries: Array<{
          id: string;
          action: string;
          version: number;
          configurationId: string;
          revisionId: string;
          target: string;
          actor: { kind: 'user' | 'factory'; userId?: string };
        }>;
        nextCursor: string | null;
      };

      const baseUrl = 'https://app.kilo.ai/api/kfactory/configurations';
      const headers = (token: string, key?: string) => ({
        authorization: `Bearer ${token}`,
        ...(key !== undefined ? { 'idempotency-key': key } : {}),
      });
      const postConfiguration = (token: string, key: string, body?: unknown) =>
        collection.POST(
          new Request(baseUrl, {
            method: 'POST',
            headers: {
              ...headers(token, key),
              ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          })
        );
      const patchConfiguration = (token: string, id: string, key: string, body: unknown) =>
        item.PATCH(
          new Request(`${baseUrl}/${id}`, {
            method: 'PATCH',
            headers: { ...headers(token, key), 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          { params: Promise.resolve({ configurationId: id }) }
        );
      const listConfigurations = (token: string) =>
        collection.GET(new Request(baseUrl, { headers: headers(token) }));
      const getConfiguration = (token: string, id: string) =>
        item.GET(new Request(`${baseUrl}/${id}`, { headers: headers(token) }), {
          params: Promise.resolve({ configurationId: id }),
        });
      const getRevision = (token: string, configurationId: string, revisionId: string) =>
        revisions.GET(
          new Request(`${baseUrl}/${configurationId}/revisions/${revisionId}`, {
            headers: headers(token),
          }),
          { params: Promise.resolve({ configurationId, revisionId }) }
        );
      const getJournal = (token: string, configurationId: string, query = '') =>
        journal.GET(
          new Request(`${baseUrl}/${configurationId}/journal${query}`, {
            headers: headers(token),
          }),
          { params: Promise.resolve({ configurationId }) }
        );

      const createA = await postConfiguration(ownerToken, 'create-a');
      expect(createA.status).toBe(201);
      expect(createA.headers.get('cache-control')).toBe('private, no-store');
      expect(createA.headers.get('content-type')).toBe('application/json');
      expect(createA.headers.get('x-content-type-options')).toBe('nosniff');
      const summaryA1 = (await createA.json()) as Summary;
      expect(summaryA1.version).toBe(1);
      const createB = await postConfiguration(ownerToken, 'create-b', {
        workflow: quickFixWorkflow,
      });
      expect(createB.status).toBe(201);
      const summaryB1 = (await createB.json()) as Summary;
      expect(summaryB1.id).not.toBe(summaryA1.id);

      const list = await listConfigurations(freshOwnerToken);
      expect(list.status).toBe(200);
      const listed = (await list.json()) as { configurations: Summary[] };
      expect(listed.configurations.map(configuration => configuration.id).sort()).toEqual(
        [summaryA1.id, summaryB1.id].sort()
      );
      const reloadedA = await getConfiguration(freshOwnerToken, summaryA1.id);
      await expect(reloadedA.json()).resolves.toEqual(summaryA1);
      const reloadedB = await getConfiguration(freshOwnerToken, summaryB1.id);
      await expect(reloadedB.json()).resolves.toEqual(summaryB1);
      const initialRevisionA = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA1.currentRevisionId
      );
      expect(initialRevisionA.status).toBe(200);
      expect(initialRevisionA.headers.get('cache-control')).toBe('private, no-store');
      const initialRevisionABody = (await initialRevisionA.json()) as RevisionBody;
      expect(initialRevisionABody).toMatchObject({
        id: summaryA1.currentRevisionId,
        configurationId: summaryA1.id,
        version: 1,
        prompt: KFACTORY_STARTER_PROMPT,
        skills: [],
        workflow: DEFAULT_KFACTORY_WORKFLOW_DEFINITION,
      });
      const initialRevisionB = await getRevision(
        freshOwnerToken,
        summaryB1.id,
        summaryB1.currentRevisionId
      );
      await expect(initialRevisionB.json()).resolves.toMatchObject({
        prompt: KFACTORY_STARTER_PROMPT,
        workflow: quickFixWorkflow,
      });

      for (const denied of [
        await getConfiguration(otherToken, summaryA1.id),
        await getRevision(otherToken, summaryA1.id, summaryA1.currentRevisionId),
        await getJournal(otherToken, summaryA1.id),
        await patchConfiguration(otherToken, summaryA1.id, 'foreign-edit', {
          expectedVersion: 1,
          prompt: 'Intruder prompt',
        }),
      ]) {
        expect(denied.status).toBe(404);
        await expect(denied.json()).resolves.toEqual({ error: 'not_found' });
      }

      const editOne = await patchConfiguration(ownerToken, summaryA1.id, 'edit-1', {
        expectedVersion: 1,
        prompt: 'Updated orchestrator prompt',
        skills: [
          { name: 'beta-skill', text: 'Beta text' },
          { name: 'alpha-skill', text: 'Alpha text' },
        ],
        workflow: prdDrivenWorkflow,
      });
      expect(editOne.status).toBe(200);
      const summaryA2 = (await editOne.json()) as Summary;
      expect(summaryA2).toMatchObject({ id: summaryA1.id, version: 2 });
      expect(summaryA2.currentRevisionId).not.toBe(summaryA1.currentRevisionId);

      const editTwo = await patchConfiguration(ownerToken, summaryA1.id, 'edit-2', {
        expectedVersion: 2,
        skills: [
          { name: 'alpha-skill', text: 'Alpha updated' },
          { name: 'gamma-skill', text: 'Gamma text' },
        ],
      });
      expect(editTwo.status).toBe(200);
      const summaryA3 = (await editTwo.json()) as Summary;
      expect(summaryA3).toMatchObject({ id: summaryA1.id, version: 3 });

      const latestRevisionA = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA3.currentRevisionId
      );
      await expect(latestRevisionA.json()).resolves.toMatchObject({
        id: summaryA3.currentRevisionId,
        version: 3,
        prompt: 'Updated orchestrator prompt',
        skills: [
          { name: 'alpha-skill', text: 'Alpha updated' },
          { name: 'gamma-skill', text: 'Gamma text' },
        ],
        workflow: prdDrivenWorkflow,
      });
      const oldRevisionA = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA1.currentRevisionId
      );
      await expect(oldRevisionA.json()).resolves.toMatchObject({
        id: summaryA1.currentRevisionId,
        version: 1,
        prompt: KFACTORY_STARTER_PROMPT,
        skills: [],
        workflow: DEFAULT_KFACTORY_WORKFLOW_DEFINITION,
      });
      const middleRevisionA = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA2.currentRevisionId
      );
      await expect(middleRevisionA.json()).resolves.toMatchObject({
        id: summaryA2.currentRevisionId,
        version: 2,
        prompt: 'Updated orchestrator prompt',
        skills: [
          { name: 'alpha-skill', text: 'Alpha text' },
          { name: 'beta-skill', text: 'Beta text' },
        ],
        workflow: prdDrivenWorkflow,
      });
      const unchangedB = await getConfiguration(freshOwnerToken, summaryB1.id);
      await expect(unchangedB.json()).resolves.toEqual(summaryB1);

      const editBWorkflow = await patchConfiguration(ownerToken, summaryB1.id, 'edit-b-workflow', {
        expectedVersion: 1,
        workflow: maximumSafeParallelWorkflow,
      });
      expect(editBWorkflow.status).toBe(200);
      const summaryB2 = (await editBWorkflow.json()) as Summary;
      expect(summaryB2).toMatchObject({ id: summaryB1.id, version: 2 });
      const latestRevisionB = await getRevision(
        freshOwnerToken,
        summaryB1.id,
        summaryB2.currentRevisionId
      );
      await expect(latestRevisionB.json()).resolves.toMatchObject({
        version: 2,
        prompt: KFACTORY_STARTER_PROMPT,
        workflow: maximumSafeParallelWorkflow,
      });
      const oldRevisionB = await getRevision(
        freshOwnerToken,
        summaryB1.id,
        summaryB1.currentRevisionId
      );
      await expect(oldRevisionB.json()).resolves.toMatchObject({
        version: 1,
        workflow: quickFixWorkflow,
      });

      const duplicate = await patchConfiguration(ownerToken, summaryA1.id, 'duplicate-key', {
        expectedVersion: 3,
        skills: [
          { name: 'duplicate', text: 'one' },
          { name: 'duplicate', text: 'two' },
        ],
      });
      expect(duplicate.status).toBe(400);
      await expect(duplicate.json()).resolves.toEqual({ error: 'invalid_request' });

      const invalidWorkflow = await patchConfiguration(
        ownerToken,
        summaryA1.id,
        'invalid-workflow',
        {
          expectedVersion: 3,
          workflow: { ...quickFixWorkflow, safetyOverrides: { requireApproval: false } },
        }
      );
      expect(invalidWorkflow.status).toBe(400);
      await expect(invalidWorkflow.json()).resolves.toEqual({ error: 'invalid_request' });

      const stale = await patchConfiguration(ownerToken, summaryA1.id, 'stale-key', {
        expectedVersion: 2,
        prompt: 'Stale prompt',
      });
      expect(stale.status).toBe(409);
      await expect(stale.json()).resolves.toEqual({ error: 'stale_version' });

      const conflict = await patchConfiguration(ownerToken, summaryA1.id, 'edit-2', {
        expectedVersion: 2,
        prompt: 'Changed retry payload',
      });
      expect(conflict.status).toBe(409);
      await expect(conflict.json()).resolves.toEqual({ error: 'idempotency_conflict' });

      const replay = await patchConfiguration(ownerToken, summaryA1.id, 'edit-2', {
        expectedVersion: 2,
        skills: [
          { name: 'gamma-skill', text: 'Gamma text' },
          { name: 'alpha-skill', text: 'Alpha updated' },
        ],
      });
      expect(replay.status).toBe(200);
      await expect(replay.json()).resolves.toEqual(summaryA3);

      const failedUpload = await patchConfiguration(ownerToken, summaryA1.id, 'failed-upload', {
        expectedVersion: 3,
        prompt: 'Rejected upload prompt',
        skills: [{ name: 'rejected-skill', text: 'rejected skill text' }],
        workflow: maximumSafeParallelWorkflow,
      });
      expect(failedUpload.status).toBe(503);
      await expect(failedUpload.json()).resolves.toEqual({ error: 'unavailable' });
      const stillCurrent = await getConfiguration(freshOwnerToken, summaryA1.id);
      await expect(stillCurrent.json()).resolves.toEqual(summaryA3);
      const stillReadable = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA3.currentRevisionId
      );
      await expect(stillReadable.json()).resolves.toMatchObject({
        prompt: 'Updated orchestrator prompt',
        skills: [
          { name: 'alpha-skill', text: 'Alpha updated' },
          { name: 'gamma-skill', text: 'Gamma text' },
        ],
        workflow: prdDrivenWorkflow,
      });

      const journalFirst = await getJournal(freshOwnerToken, summaryA1.id, '?limit=2');
      expect(journalFirst.status).toBe(200);
      const journalPageOne = (await journalFirst.json()) as JournalBody;
      expect(journalPageOne.entries).toHaveLength(2);
      expect(journalPageOne.nextCursor).toBe(journalPageOne.entries[1]?.id);
      const journalSecond = await getJournal(
        ownerToken,
        summaryA1.id,
        `?limit=2&cursor=${journalPageOne.nextCursor}`
      );
      const journalPageTwo = (await journalSecond.json()) as JournalBody;
      expect(journalPageTwo.entries).toHaveLength(1);
      expect(journalPageTwo.nextCursor).toBeNull();
      const allJournal = await getJournal(ownerToken, summaryA1.id, '?limit=100');
      const allJournalBody = (await allJournal.json()) as JournalBody;
      expect(allJournalBody.entries).toHaveLength(3);
      expect(allJournalBody.entries.map(entry => entry.version).sort()).toEqual([1, 2, 3]);
      expect(
        allJournalBody.entries.every(
          entry =>
            entry.configurationId === summaryA1.id &&
            entry.actor.kind === 'user' &&
            entry.actor.userId === owner.id
        )
      ).toBe(true);
      const journalJson = JSON.stringify(allJournalBody);
      expect(journalJson).not.toContain(KFACTORY_STARTER_PROMPT);
      expect(journalJson).not.toContain('Updated orchestrator prompt');
      expect(journalJson).not.toContain('Alpha updated');
      expect(journalJson).not.toContain('prd-task');
      expect(journalJson).not.toContain('prd-present');

      const journalB = await getJournal(ownerToken, summaryB1.id, '?limit=100');
      const journalBBody = (await journalB.json()) as JournalBody;
      const cursorB = journalBBody.entries[0]?.id ?? '';
      const wrongCursor = await getJournal(ownerToken, summaryA1.id, `?cursor=${cursorB}`);
      expect(wrongCursor.status).toBe(400);
      await expect(wrongCursor.json()).resolves.toEqual({ error: 'invalid_cursor' });
      const invalidLimit = await getJournal(ownerToken, summaryA1.id, '?limit=0');
      expect(invalidLimit.status).toBe(400);
      await expect(invalidLimit.json()).resolves.toEqual({ error: 'invalid_request' });

      await expect(profileSnapshot()).resolves.toEqual(profilesBefore);

      await cloudDb
        .update(kilocode_users)
        .set({ can_access_factory: false })
        .where(eq(kilocode_users.id, owner.id));
      const revoked = await getRevision(ownerToken, summaryA1.id, summaryA3.currentRevisionId);
      expect(revoked.status).toBe(404);
      await expect(revoked.text()).resolves.toBe('');
    } finally {
      env.restore();
    }
  });

  it('binds personal profiles and publishes selected revisions idempotently with readback and reconciliation', async () => {
    const { store } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const freshOwnerToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherOwner);
      const routes = await loadKFactoryRoutes();
      const baseUrl = 'https://app.kilo.ai/api/kfactory/configurations';
      const params = (configurationId: string) => ({
        params: Promise.resolve({ configurationId }),
      });
      type Summary = { id: string; version: number; currentRevisionId: string };
      type Binding = {
        configurationId: string;
        profile: { id: string; name: string; created: boolean };
        status: 'connected';
      };
      type Publication = {
        configurationId: string;
        revisionId: string;
        profileId: string;
        status: 'confirmed' | 'partial';
        items: Array<{ kind: 'instruction' | 'skill'; name: string; id: string }>;
        confirmedRevisionId: string | null;
        confirmedAt: string | null;
        issues: Array<{ kind: string; name: string | null; reason: string }>;
      };
      const postConfig = (token: string, key: string) =>
        routes.collection.POST(
          kfactoryApiRequest(token, baseUrl, { method: 'POST', idempotencyKey: key })
        );
      const patchConfig = (token: string, id: string, key: string, body: unknown) =>
        routes.item.PATCH(
          kfactoryApiRequest(token, `${baseUrl}/${id}`, {
            method: 'PATCH',
            idempotencyKey: key,
            body,
          }),
          params(id)
        );
      const getConfig = (token: string, id: string) =>
        routes.item.GET(kfactoryApiRequest(token, `${baseUrl}/${id}`), params(id));
      const getRevision = (token: string, configurationId: string, revisionId: string) =>
        routes.revisions.GET(
          kfactoryApiRequest(token, `${baseUrl}/${configurationId}/revisions/${revisionId}`),
          { params: Promise.resolve({ configurationId, revisionId }) }
        );
      const bindProfile = (token: string, id: string, key: string, body: unknown) =>
        routes.profile.POST(
          kfactoryApiRequest(token, `${baseUrl}/${id}/profile`, {
            method: 'POST',
            idempotencyKey: key,
            body,
          }),
          params(id)
        );
      const publishRevision = (token: string, id: string, key: string, revisionId: string) =>
        routes.publish.POST(
          kfactoryApiRequest(token, `${baseUrl}/${id}/publish`, {
            method: 'POST',
            idempotencyKey: key,
            body: { revisionId },
          }),
          params(id)
        );
      const getJournal = (token: string, id: string) =>
        routes.journal.GET(
          kfactoryApiRequest(token, `${baseUrl}/${id}/journal?limit=100`),
          params(id)
        );

      const createA = await postConfig(ownerToken, 'profile-create-a');
      expect(createA.status).toBe(201);
      const summaryA1 = (await createA.json()) as Summary;
      const editA2 = await patchConfig(ownerToken, summaryA1.id, 'profile-edit-a2', {
        expectedVersion: 1,
        prompt: 'Published prompt v2',
        skills: [
          { name: 'beta-skill', text: 'Beta v2' },
          { name: 'alpha-skill', text: 'Alpha v2' },
        ],
      });
      expect(editA2.status).toBe(200);
      const summaryA2 = (await editA2.json()) as Summary;

      const createdProfileName = `Dedicated KFactory ${randomUUID()}`;
      const bindCreated = await bindProfile(ownerToken, summaryA1.id, 'bind-create-a', {
        create: { name: createdProfileName },
      });
      expect(createdProfileName.length).toBeLessThanOrEqual(100);
      expect(bindCreated.status).toBe(201);
      const createdBinding = (await bindCreated.json()) as Binding;
      expect(createdBinding).toMatchObject({
        configurationId: summaryA1.id,
        profile: { name: createdProfileName, created: true },
        status: 'connected',
      });
      const createdProfileId = createdBinding.profile.id;
      const [createdProfileRow] = await cloudDb
        .select()
        .from(agent_environment_profiles)
        .where(eq(agent_environment_profiles.id, createdProfileId));
      expect(createdProfileRow).toMatchObject({
        owned_by_user_id: owner.id,
        owned_by_organization_id: null,
        created_by_user_id: owner.id,
        name: createdProfileName,
        is_default: false,
      });
      await cloudDb
        .update(agent_environment_profiles)
        .set({ description: 'Keep created profile description' })
        .where(eq(agent_environment_profiles.id, createdProfileId));
      await cloudDb.insert(agent_environment_profile_instructions).values({
        profile_id: createdProfileId,
        name: 'user-rule',
        content: 'User rule must stay',
        enabled: true,
      });
      await cloudDb.insert(agent_environment_profile_skills).values({
        profile_id: createdProfileId,
        name: 'unrelated-skill',
        description: 'Unrelated description',
        source_type: 'custom',
        raw_markdown: 'Unrelated skill must stay',
        files: { 'notes.md': 'Keep companion file' },
        enabled: true,
      });

      const connectedProfileName = `Connected KFactory ${randomUUID()}`;
      const [connectedProfileRow] = await cloudDb
        .insert(agent_environment_profiles)
        .values({
          owned_by_user_id: owner.id,
          created_by_user_id: owner.id,
          name: connectedProfileName,
          description: 'Keep connected profile description',
          is_default: true,
        })
        .returning();
      if (!connectedProfileRow) throw new Error('Expected connected profile');
      await cloudDb.insert(agent_environment_profile_instructions).values({
        profile_id: connectedProfileRow.id,
        name: 'team-rule',
        content: 'Team rule must stay',
        enabled: true,
      });
      await cloudDb.insert(agent_environment_profile_skills).values({
        profile_id: connectedProfileRow.id,
        name: 'team-skill',
        source_type: 'custom',
        raw_markdown: 'Team skill must stay',
        enabled: true,
      });

      const createB = await postConfig(ownerToken, 'profile-create-b');
      const summaryB1 = (await createB.json()) as Summary;
      const bindConnected = await bindProfile(ownerToken, summaryB1.id, 'bind-connect-b', {
        connect: { profileId: connectedProfileRow.id },
      });
      expect(bindConnected.status).toBe(201);
      const connectedBinding = (await bindConnected.json()) as Binding;
      expect(connectedBinding).toMatchObject({
        configurationId: summaryB1.id,
        profile: { id: connectedProfileRow.id, name: connectedProfileName, created: false },
        status: 'connected',
      });

      const publishConnected = await publishRevision(
        ownerToken,
        summaryB1.id,
        'publish-b1',
        summaryB1.currentRevisionId
      );
      expect(publishConnected.status).toBe(200);
      const connectedPublication = (await publishConnected.json()) as Publication;
      expect(connectedPublication).toMatchObject({
        status: 'confirmed',
        confirmedRevisionId: summaryB1.currentRevisionId,
        issues: [],
      });
      const [connectedAfter] = await cloudDb
        .select()
        .from(agent_environment_profiles)
        .where(eq(agent_environment_profiles.id, connectedProfileRow.id));
      expect(connectedAfter).toMatchObject({
        name: connectedProfileName,
        description: 'Keep connected profile description',
        is_default: true,
      });
      const connectedInstructions = await cloudDb
        .select()
        .from(agent_environment_profile_instructions)
        .where(eq(agent_environment_profile_instructions.profile_id, connectedProfileRow.id))
        .orderBy(asc(agent_environment_profile_instructions.name));
      expect(connectedInstructions.map(row => [row.name, row.content])).toEqual([
        [KFACTORY_PROFILE_INSTRUCTION_NAME, KFACTORY_STARTER_PROMPT],
        ['team-rule', 'Team rule must stay'],
      ]);
      const connectedSkills = await cloudDb
        .select()
        .from(agent_environment_profile_skills)
        .where(eq(agent_environment_profile_skills.profile_id, connectedProfileRow.id))
        .orderBy(asc(agent_environment_profile_skills.name));
      expect(connectedSkills.map(row => [row.name, row.raw_markdown])).toEqual([
        ['team-skill', 'Team skill must stay'],
      ]);

      const alreadyBoundProfile = await bindProfile(ownerToken, summaryA1.id, 'bind-a-again', {
        connect: { profileId: connectedProfileRow.id },
      });
      expect(alreadyBoundProfile.status).toBe(409);
      await expect(alreadyBoundProfile.json()).resolves.toEqual({
        error: 'configuration_already_bound',
      });

      const publishA2 = await publishRevision(
        ownerToken,
        summaryA1.id,
        'publish-a2',
        summaryA2.currentRevisionId
      );
      expect(publishA2.status).toBe(200);
      const publicationA2 = (await publishA2.json()) as Publication;
      expect(publicationA2).toMatchObject({
        status: 'confirmed',
        revisionId: summaryA2.currentRevisionId,
        profileId: createdProfileId,
        confirmedRevisionId: summaryA2.currentRevisionId,
        issues: [],
      });
      const createdInstructionId = publicationA2.items.find(
        item => item.kind === 'instruction'
      )?.id;
      const alphaV2Id = publicationA2.items.find(item => item.name === 'alpha-skill')?.id;
      const betaV2Id = publicationA2.items.find(item => item.name === 'beta-skill')?.id;
      expect(createdInstructionId).toBeDefined();
      expect(alphaV2Id).toBeDefined();
      expect(betaV2Id).toBeDefined();

      const readCreatedProfile = async () => ({
        profile: (
          await cloudDb
            .select()
            .from(agent_environment_profiles)
            .where(eq(agent_environment_profiles.id, createdProfileId))
        )[0],
        instructions: await cloudDb
          .select()
          .from(agent_environment_profile_instructions)
          .where(eq(agent_environment_profile_instructions.profile_id, createdProfileId))
          .orderBy(asc(agent_environment_profile_instructions.name)),
        skills: await cloudDb
          .select()
          .from(agent_environment_profile_skills)
          .where(eq(agent_environment_profile_skills.profile_id, createdProfileId))
          .orderBy(asc(agent_environment_profile_skills.name)),
      });
      const afterA2 = await readCreatedProfile();
      expect(afterA2.profile).toMatchObject({
        name: createdProfileName,
        description: 'Keep created profile description',
        is_default: false,
      });
      expect(afterA2.instructions.map(row => [row.name, row.content, row.enabled])).toEqual([
        [KFACTORY_PROFILE_INSTRUCTION_NAME, 'Published prompt v2', true],
        ['user-rule', 'User rule must stay', true],
      ]);
      expect(
        afterA2.skills.map(row => [
          row.name,
          row.raw_markdown,
          row.source_type,
          row.enabled,
          row.files,
        ])
      ).toEqual([
        ['alpha-skill', 'Alpha v2', 'custom', true, {}],
        ['beta-skill', 'Beta v2', 'custom', true, {}],
        [
          'unrelated-skill',
          'Unrelated skill must stay',
          'custom',
          true,
          { 'notes.md': 'Keep companion file' },
        ],
      ]);

      const configARead = await getConfig(freshOwnerToken, summaryA1.id);
      await expect(configARead.json()).resolves.toEqual(summaryA2);
      const revisionA2Read = await getRevision(
        freshOwnerToken,
        summaryA1.id,
        summaryA2.currentRevisionId
      );
      await expect(revisionA2Read.json()).resolves.toMatchObject({
        id: summaryA2.currentRevisionId,
        prompt: 'Published prompt v2',
        skills: [
          { name: 'alpha-skill', text: 'Alpha v2' },
          { name: 'beta-skill', text: 'Beta v2' },
        ],
      });

      const editA3 = await patchConfig(ownerToken, summaryA1.id, 'profile-edit-a3', {
        expectedVersion: 2,
        prompt: 'Published prompt v3',
        skills: [
          { name: 'alpha-skill', text: 'Alpha v3' },
          { name: 'gamma-skill', text: 'Gamma v3' },
        ],
      });
      const summaryA3 = (await editA3.json()) as Summary;
      const publishA3 = await publishRevision(
        ownerToken,
        summaryA1.id,
        'publish-a3',
        summaryA3.currentRevisionId
      );
      expect(publishA3.status).toBe(200);
      const publicationA3 = (await publishA3.json()) as Publication;
      expect(publicationA3).toMatchObject({
        status: 'confirmed',
        confirmedRevisionId: summaryA3.currentRevisionId,
        issues: [],
      });
      expect(publicationA3.items.find(item => item.kind === 'instruction')?.id).toBe(
        createdInstructionId
      );
      expect(publicationA3.items.find(item => item.name === 'alpha-skill')?.id).toBe(alphaV2Id);
      expect(publicationA3.items.find(item => item.name === 'beta-skill')).toBeUndefined();
      expect(publicationA3.items.find(item => item.name === 'gamma-skill')?.id).toBeDefined();
      const afterA3 = await readCreatedProfile();
      expect(afterA3.profile).toMatchObject({
        description: 'Keep created profile description',
        is_default: false,
      });
      expect(afterA3.instructions.map(row => [row.name, row.content])).toEqual([
        [KFACTORY_PROFILE_INSTRUCTION_NAME, 'Published prompt v3'],
        ['user-rule', 'User rule must stay'],
      ]);
      expect(afterA3.skills.map(row => [row.name, row.raw_markdown, row.files])).toEqual([
        ['alpha-skill', 'Alpha v3', {}],
        ['gamma-skill', 'Gamma v3', {}],
        ['unrelated-skill', 'Unrelated skill must stay', { 'notes.md': 'Keep companion file' }],
      ]);

      const replayA3 = await publishRevision(
        ownerToken,
        summaryA1.id,
        'publish-a3',
        summaryA3.currentRevisionId
      );
      expect(replayA3.status).toBe(200);
      await expect(replayA3.json()).resolves.toEqual(publicationA3);
      const afterReplay = await readCreatedProfile();
      expect(afterReplay).toEqual(afterA3);
      const journalA3 = (await (await getJournal(freshOwnerToken, summaryA1.id)).json()) as {
        entries: Array<{ action: string; outcome: string; revisionId: string }>;
      };
      expect(
        journalA3.entries.filter(
          entry =>
            entry.action === 'publish_configuration_profile' &&
            entry.outcome === 'confirmed' &&
            entry.revisionId === summaryA3.currentRevisionId
        )
      ).toHaveLength(1);
      expect(JSON.stringify(journalA3)).not.toContain('Published prompt');
      expect(JSON.stringify(journalA3)).not.toContain('Gamma v3');

      const editA4 = await patchConfig(ownerToken, summaryA1.id, 'profile-edit-a4', {
        expectedVersion: 3,
        prompt: 'Published prompt v4',
        skills: [
          { name: 'alpha-skill', text: 'Alpha v4' },
          { name: 'delta-skill', text: 'Delta v4' },
        ],
      });
      const summaryA4 = (await editA4.json()) as Summary;
      await db
        .update(configurationProfilePublications)
        .set({ status: 'pending', revisionId: summaryA4.currentRevisionId, updatedAt: new Date() })
        .where(eq(configurationProfilePublications.configurationId, summaryA1.id));
      await cloudDb
        .update(agent_environment_profile_instructions)
        .set({ content: 'Published prompt v4' })
        .where(
          and(
            eq(agent_environment_profile_instructions.profile_id, createdProfileId),
            eq(agent_environment_profile_instructions.name, KFACTORY_PROFILE_INSTRUCTION_NAME)
          )
        );
      await cloudDb
        .update(agent_environment_profile_skills)
        .set({ raw_markdown: 'Alpha v4' })
        .where(
          and(
            eq(agent_environment_profile_skills.profile_id, createdProfileId),
            eq(agent_environment_profile_skills.name, 'alpha-skill')
          )
        );
      const [deltaRow] = await cloudDb
        .insert(agent_environment_profile_skills)
        .values({
          profile_id: createdProfileId,
          name: 'delta-skill',
          source_type: 'custom',
          raw_markdown: 'Delta v4',
          enabled: true,
        })
        .returning({ id: agent_environment_profile_skills.id });
      if (!deltaRow) throw new Error('Expected partial skill row');
      const reconcileA4 = await publishRevision(
        ownerToken,
        summaryA1.id,
        'publish-a4-reconcile',
        summaryA4.currentRevisionId
      );
      expect(reconcileA4.status).toBe(200);
      const publicationA4 = (await reconcileA4.json()) as Publication;
      expect(publicationA4).toMatchObject({
        status: 'confirmed',
        confirmedRevisionId: summaryA4.currentRevisionId,
        issues: [],
      });
      expect(publicationA4.items.find(item => item.kind === 'instruction')?.id).toBe(
        createdInstructionId
      );
      expect(publicationA4.items.find(item => item.name === 'alpha-skill')?.id).toBe(alphaV2Id);
      expect(publicationA4.items.find(item => item.name === 'delta-skill')?.id).toBe(deltaRow.id);
      expect(publicationA4.items.find(item => item.name === 'gamma-skill')).toBeUndefined();
      const afterA4 = await readCreatedProfile();
      expect(afterA4.instructions.map(row => [row.name, row.content])).toEqual([
        [KFACTORY_PROFILE_INSTRUCTION_NAME, 'Published prompt v4'],
        ['user-rule', 'User rule must stay'],
      ]);
      expect(afterA4.skills.map(row => [row.name, row.raw_markdown, row.enabled])).toEqual([
        ['alpha-skill', 'Alpha v4', true],
        ['delta-skill', 'Delta v4', true],
        ['unrelated-skill', 'Unrelated skill must stay', true],
      ]);
      const [publicationRow] = await db
        .select()
        .from(configurationProfilePublications)
        .where(eq(configurationProfilePublications.configurationId, summaryA1.id));
      expect(publicationRow).toMatchObject({
        status: 'confirmed',
        revisionId: summaryA4.currentRevisionId,
        confirmedRevisionId: summaryA4.currentRevisionId,
      });
      const managedRows = await db
        .select()
        .from(configurationProfileManagedItems)
        .where(eq(configurationProfileManagedItems.configurationId, summaryA1.id));
      expect(managedRows.map(row => [row.kind, row.name]).sort()).toEqual([
        ['instruction', KFACTORY_PROFILE_INSTRUCTION_NAME],
        ['skill', 'alpha-skill'],
        ['skill', 'delta-skill'],
      ]);
      const journalA4 = (await (await getJournal(freshOwnerToken, summaryA1.id)).json()) as {
        entries: Array<{ action: string; outcome: string; revisionId: string }>;
      };
      expect(
        journalA4.entries.filter(
          entry =>
            entry.action === 'publish_configuration_profile' &&
            entry.outcome === 'confirmed' &&
            entry.revisionId === summaryA4.currentRevisionId
        )
      ).toHaveLength(1);
      expect(
        journalA4.entries.filter(
          entry => entry.action === 'publish_configuration_profile' && entry.outcome === 'partial'
        )
      ).toEqual([]);
      const configA4Read = await getConfig(freshOwnerToken, summaryA1.id);
      await expect(configA4Read.json()).resolves.toEqual(summaryA4);
      const foreignConfigB = await getConfig(otherToken, summaryB1.id);
      expect(foreignConfigB.status).toBe(404);
    } finally {
      env.restore();
    }
  });

  it('surfaces profile collisions, outside edits, deletions and partial sync, and refuses unauthorized targets', async () => {
    const { store } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const routes = await loadKFactoryRoutes();
      const baseUrl = 'https://app.kilo.ai/api/kfactory/configurations';
      const params = (configurationId: string) => ({
        params: Promise.resolve({ configurationId }),
      });
      type Summary = { id: string; version: number; currentRevisionId: string };
      type Binding = {
        configurationId: string;
        profile: { id: string; name: string; created: boolean };
      };
      type Publication = {
        configurationId: string;
        revisionId: string;
        profileId: string;
        status: 'confirmed' | 'partial';
        items: Array<{ kind: 'instruction' | 'skill'; name: string; id: string }>;
        confirmedRevisionId: string | null;
        confirmedAt: string | null;
        issues: Array<{ kind: string; name: string | null; reason: string }>;
      };
      const postConfig = (token: string, key: string) =>
        routes.collection.POST(
          kfactoryApiRequest(token, baseUrl, { method: 'POST', idempotencyKey: key })
        );
      const patchConfig = (token: string, id: string, key: string, body: unknown) =>
        routes.item.PATCH(
          kfactoryApiRequest(token, `${baseUrl}/${id}`, {
            method: 'PATCH',
            idempotencyKey: key,
            body,
          }),
          params(id)
        );
      const bindProfile = (token: string, id: string, key: string, body: unknown) =>
        routes.profile.POST(
          kfactoryApiRequest(token, `${baseUrl}/${id}/profile`, {
            method: 'POST',
            idempotencyKey: key,
            body,
          }),
          params(id)
        );
      const publishRevision = (token: string, id: string, key: string, revisionId: string) =>
        routes.publish.POST(
          kfactoryApiRequest(token, `${baseUrl}/${id}/publish`, {
            method: 'POST',
            idempotencyKey: key,
            body: { revisionId },
          }),
          params(id)
        );
      const newConfig = async (token: string, key: string) => {
        const response = await postConfig(token, key);
        expect(response.status).toBe(201);
        return (await response.json()) as Summary;
      };
      const editConfig = async (token: string, id: string, key: string, body: unknown) => {
        const response = await patchConfig(token, id, key, body);
        expect(response.status).toBe(200);
        return (await response.json()) as Summary;
      };

      const collisionConfig = await newConfig(ownerToken, 'collision-config');
      const collisionRevision = await editConfig(ownerToken, collisionConfig.id, 'collision-edit', {
        expectedVersion: 1,
        prompt: 'Collision prompt',
        skills: [{ name: 'shared-skill', text: 'Collision skill' }],
      });
      const collisionProfileName = `Collision Profile ${randomUUID()}`;
      const [collisionProfile] = await cloudDb
        .insert(agent_environment_profiles)
        .values({
          owned_by_user_id: owner.id,
          created_by_user_id: owner.id,
          name: collisionProfileName,
        })
        .returning({ id: agent_environment_profiles.id });
      if (!collisionProfile) throw new Error('Expected collision profile');
      await cloudDb.insert(agent_environment_profile_instructions).values({
        profile_id: collisionProfile.id,
        name: KFACTORY_PROFILE_INSTRUCTION_NAME,
        content: 'Existing manual prompt',
        enabled: true,
      });
      await cloudDb.insert(agent_environment_profile_skills).values({
        profile_id: collisionProfile.id,
        name: 'shared-skill',
        source_type: 'custom',
        raw_markdown: 'Existing manual skill',
        enabled: true,
      });
      const bindCollision = await bindProfile(ownerToken, collisionConfig.id, 'collision-bind', {
        connect: { profileId: collisionProfile.id },
      });
      expect(bindCollision.status).toBe(201);
      const collisionPublish = await publishRevision(
        ownerToken,
        collisionConfig.id,
        'collision-publish',
        collisionRevision.currentRevisionId
      );
      expect(collisionPublish.status).toBe(409);
      const collisionBody = (await collisionPublish.json()) as {
        error: string;
        conflicts: Array<{ kind: string; name: string; reason: string }>;
      };
      expect(collisionBody.error).toBe('name_collision');
      expect(collisionBody.conflicts).toEqual(
        expect.arrayContaining([
          {
            kind: 'instruction',
            name: KFACTORY_PROFILE_INSTRUCTION_NAME,
            reason: 'existing_unmanaged',
          },
          { kind: 'skill', name: 'shared-skill', reason: 'existing_unmanaged' },
        ])
      );
      const collisionProfileInstructions = await cloudDb
        .select()
        .from(agent_environment_profile_instructions)
        .where(eq(agent_environment_profile_instructions.profile_id, collisionProfile.id));
      expect(collisionProfileInstructions).toHaveLength(1);
      expect(collisionProfileInstructions[0]).toMatchObject({
        name: KFACTORY_PROFILE_INSTRUCTION_NAME,
        content: 'Existing manual prompt',
      });
      const collisionProfileSkills = await cloudDb
        .select()
        .from(agent_environment_profile_skills)
        .where(eq(agent_environment_profile_skills.profile_id, collisionProfile.id));
      expect(collisionProfileSkills).toHaveLength(1);
      expect(collisionProfileSkills[0]).toMatchObject({
        name: 'shared-skill',
        raw_markdown: 'Existing manual skill',
      });
      expect(
        await db
          .select()
          .from(configurationProfilePublications)
          .where(eq(configurationProfilePublications.configurationId, collisionConfig.id))
      ).toEqual([]);

      const duplicateNameConfig = await newConfig(ownerToken, 'duplicate-name-config');
      const duplicateName = await bindProfile(
        ownerToken,
        duplicateNameConfig.id,
        'duplicate-name-bind',
        { create: { name: collisionProfileName } }
      );
      expect(duplicateName.status).toBe(409);
      await expect(duplicateName.json()).resolves.toEqual({ error: 'profile_name_conflict' });

      const managedConfig = await newConfig(ownerToken, 'managed-config');
      const managedV2 = await editConfig(ownerToken, managedConfig.id, 'managed-edit-v2', {
        expectedVersion: 1,
        prompt: 'Managed prompt',
        skills: [{ name: 'managed-skill', text: 'Managed v2' }],
      });
      const managedProfileName = `Managed Profile ${randomUUID()}`;
      const managedBind = await bindProfile(ownerToken, managedConfig.id, 'managed-bind', {
        create: { name: managedProfileName },
      });
      const managedBinding = (await managedBind.json()) as Binding;
      const managedProfileId = managedBinding.profile.id;
      const managedPublish = await publishRevision(
        ownerToken,
        managedConfig.id,
        'managed-publish-v2',
        managedV2.currentRevisionId
      );
      expect(managedPublish.status).toBe(200);
      const managedV2Publication = (await managedPublish.json()) as Publication;
      expect(managedV2Publication.status).toBe('confirmed');
      const managedSkillId = managedV2Publication.items.find(
        item => item.name === 'managed-skill'
      )?.id;
      const managedInstructionId = managedV2Publication.items.find(
        item => item.kind === 'instruction'
      )?.id;
      expect(managedSkillId).toBeDefined();
      expect(managedInstructionId).toBeDefined();
      if (!managedSkillId || !managedInstructionId) {
        throw new Error('Expected managed identities');
      }

      await cloudDb
        .update(agent_environment_profile_skills)
        .set({ raw_markdown: 'Edited outside KFactory' })
        .where(eq(agent_environment_profile_skills.id, managedSkillId));
      const outsidePublish = await publishRevision(
        ownerToken,
        managedConfig.id,
        'managed-publish-outside-edit',
        managedV2.currentRevisionId
      );
      expect(outsidePublish.status).toBe(409);
      await expect(outsidePublish.json()).resolves.toEqual({
        error: 'outside_edit',
        conflicts: [{ kind: 'skill', name: 'managed-skill', reason: 'modified' }],
      });
      const outsideSkillRows = await cloudDb
        .select()
        .from(agent_environment_profile_skills)
        .where(eq(agent_environment_profile_skills.id, managedSkillId));
      expect(outsideSkillRows[0]?.raw_markdown).toBe('Edited outside KFactory');
      const [managedPublicationAfterOutside] = await db
        .select()
        .from(configurationProfilePublications)
        .where(eq(configurationProfilePublications.configurationId, managedConfig.id));
      expect(managedPublicationAfterOutside).toMatchObject({
        status: 'confirmed',
        confirmedRevisionId: managedV2.currentRevisionId,
      });

      await cloudDb
        .update(agent_environment_profile_skills)
        .set({ raw_markdown: 'Managed v2' })
        .where(eq(agent_environment_profile_skills.id, managedSkillId));
      await cloudDb
        .delete(agent_environment_profile_instructions)
        .where(eq(agent_environment_profile_instructions.id, managedInstructionId));
      const missingPublish = await publishRevision(
        ownerToken,
        managedConfig.id,
        'managed-publish-missing-instruction',
        managedV2.currentRevisionId
      );
      expect(missingPublish.status).toBe(409);
      await expect(missingPublish.json()).resolves.toEqual({
        error: 'outside_edit',
        conflicts: [
          { kind: 'instruction', name: KFACTORY_PROFILE_INSTRUCTION_NAME, reason: 'missing' },
        ],
      });
      const [reAddedInstruction] = await cloudDb
        .insert(agent_environment_profile_instructions)
        .values({
          profile_id: managedProfileId,
          name: KFACTORY_PROFILE_INSTRUCTION_NAME,
          content: 'Managed prompt',
          enabled: true,
        })
        .returning({ id: agent_environment_profile_instructions.id });
      if (!reAddedInstruction) throw new Error('Expected re-added instruction');
      const recoveredInstructionPublish = await publishRevision(
        ownerToken,
        managedConfig.id,
        'managed-publish-readded-instruction',
        managedV2.currentRevisionId
      );
      expect(recoveredInstructionPublish.status).toBe(200);
      const recoveredInstructionPublication =
        (await recoveredInstructionPublish.json()) as Publication;
      expect(recoveredInstructionPublication).toMatchObject({
        status: 'confirmed',
        confirmedRevisionId: managedV2.currentRevisionId,
      });
      expect(
        recoveredInstructionPublication.items.find(item => item.kind === 'instruction')?.id
      ).toBe(reAddedInstruction.id);

      await cloudDb
        .delete(agent_environment_profiles)
        .where(eq(agent_environment_profiles.id, managedProfileId));
      const deletedProfilePublish = await publishRevision(
        ownerToken,
        managedConfig.id,
        'managed-publish-deleted-profile',
        managedV2.currentRevisionId
      );
      expect(deletedProfilePublish.status).toBe(409);
      await expect(deletedProfilePublish.json()).resolves.toEqual({
        error: 'profile_deleted',
      });
      const replacementName = `Replacement Profile ${randomUUID()}`;
      const replaceBind = await bindProfile(
        ownerToken,
        managedConfig.id,
        'managed-bind-replacement',
        { create: { name: replacementName } }
      );
      expect(replaceBind.status).toBe(201);
      const replacementBinding = (await replaceBind.json()) as Binding;
      expect(replacementBinding.profile.id).not.toBe(managedProfileId);
      expect(replacementBinding.profile.created).toBe(true);
      expect(
        await db
          .select()
          .from(configurationProfilePublications)
          .where(eq(configurationProfilePublications.configurationId, managedConfig.id))
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(configurationProfileManagedItems)
          .where(eq(configurationProfileManagedItems.configurationId, managedConfig.id))
      ).toEqual([]);
      const replacementPublish = await publishRevision(
        ownerToken,
        managedConfig.id,
        'managed-publish-replacement',
        managedV2.currentRevisionId
      );
      expect(replacementPublish.status).toBe(200);
      const replacementPublication = (await replacementPublish.json()) as Publication;
      expect(replacementPublication).toMatchObject({
        status: 'confirmed',
        profileId: replacementBinding.profile.id,
        confirmedRevisionId: managedV2.currentRevisionId,
      });

      const partialConfig = await newConfig(ownerToken, 'partial-config');
      const partialV2 = await editConfig(ownerToken, partialConfig.id, 'partial-edit-v2', {
        expectedVersion: 1,
        prompt: 'Partial prompt v2',
        skills: [{ name: 'partial-skill', text: 'Partial v2' }],
      });
      const partialBind = await bindProfile(ownerToken, partialConfig.id, 'partial-bind', {
        create: { name: `Partial Profile ${randomUUID()}` },
      });
      const partialBinding = (await partialBind.json()) as Binding;
      expect(partialBind.status).toBe(201);
      const partialV2Publish = await publishRevision(
        ownerToken,
        partialConfig.id,
        'partial-publish-v2',
        partialV2.currentRevisionId
      );
      expect(partialV2Publish.status).toBe(200);
      expect(((await partialV2Publish.json()) as Publication).status).toBe('confirmed');
      const partialV3 = await editConfig(ownerToken, partialConfig.id, 'partial-edit-v3', {
        expectedVersion: 2,
        prompt: 'Partial prompt v3',
        skills: [{ name: 'partial-skill', text: 'Partial v3' }],
      });
      const realProfileStore = createCloudProfileStore({
        db: cloudDb,
        ownerId: owner.id,
        encryption: '',
      });
      const failingProfileStore: KFactoryProfileStore = {
        ...realProfileStore,
        async syncSkills(profileId, plan) {
          const applied = await realProfileStore.syncSkills(profileId, {
            ...plan,
            updates: [],
          });
          return {
            ...applied,
            updates: plan.updates.map(item => ({ ...item, status: 'failed' as const })),
          };
        },
      };
      const partialResult = await publishKFactoryConfigurationProfile({
        db,
        store,
        profileStore: failingProfileStore,
        ownerId: personalWorkspace(owner.id),
        actorUserId: owner.id,
        configurationId: partialConfig.id,
        idempotencyKey: 'partial-v3-simulated-failure',
        revisionId: partialV3.currentRevisionId,
      });
      expect(partialResult.status).toBe('partial');
      if (partialResult.status !== 'partial') throw new Error('Expected partial result');
      expect(partialResult.response).toMatchObject({
        status: 'partial',
        revisionId: partialV3.currentRevisionId,
        confirmedRevisionId: partialV2.currentRevisionId,
      });
      expect(partialResult.response.issues).toContainEqual({
        kind: 'skill',
        name: 'partial-skill',
        reason: 'readback_mismatch',
      });
      const [partialPublicationRow] = await db
        .select()
        .from(configurationProfilePublications)
        .where(eq(configurationProfilePublications.configurationId, partialConfig.id));
      expect(partialPublicationRow).toMatchObject({
        status: 'partial',
        revisionId: partialV3.currentRevisionId,
        confirmedRevisionId: partialV2.currentRevisionId,
      });
      const partialJournalRows = await db
        .select()
        .from(kfactoryJournal)
        .where(
          and(
            eq(kfactoryJournal.configurationId, partialConfig.id),
            eq(kfactoryJournal.action, 'publish_configuration_profile')
          )
        );
      expect(partialJournalRows.map(row => row.outcome).sort()).toEqual(['confirmed', 'partial']);
      const partialProfileRows = await cloudDb
        .select()
        .from(agent_environment_profile_instructions)
        .where(eq(agent_environment_profile_instructions.profile_id, partialBinding.profile.id));
      expect(partialProfileRows[0]?.content).toBe('Partial prompt v3');
      const partialSkillRows = await cloudDb
        .select()
        .from(agent_environment_profile_skills)
        .where(
          and(
            eq(agent_environment_profile_skills.profile_id, partialBinding.profile.id),
            eq(agent_environment_profile_skills.name, 'partial-skill')
          )
        );
      expect(partialSkillRows[0]?.raw_markdown).toBe('Partial v2');

      const partialRetry = await publishRevision(
        ownerToken,
        partialConfig.id,
        'partial-v3-simulated-failure',
        partialV3.currentRevisionId
      );
      expect(partialRetry.status).toBe(200);
      const partialRetryBody = (await partialRetry.json()) as Publication;
      expect(partialRetryBody).toMatchObject({
        status: 'confirmed',
        confirmedRevisionId: partialV3.currentRevisionId,
        issues: [],
      });
      const retriedSkillRows = await cloudDb
        .select()
        .from(agent_environment_profile_skills)
        .where(
          and(
            eq(agent_environment_profile_skills.profile_id, partialBinding.profile.id),
            eq(agent_environment_profile_skills.name, 'partial-skill')
          )
        );
      expect(retriedSkillRows).toHaveLength(1);
      expect(retriedSkillRows[0]?.raw_markdown).toBe('Partial v3');
      const retriedJournalRows = await db
        .select()
        .from(kfactoryJournal)
        .where(
          and(
            eq(kfactoryJournal.configurationId, partialConfig.id),
            eq(kfactoryJournal.action, 'publish_configuration_profile')
          )
        );
      expect(retriedJournalRows.map(row => row.outcome).sort()).toEqual([
        'confirmed',
        'confirmed',
        'partial',
      ]);

      const recoverConfig = await newConfig(ownerToken, 'recover-create-config');
      const recoverName = `Recovered Profile ${randomUUID()}`;
      const recoverProfileId = randomUUID();
      await db.insert(configurationProfileBindings).values({
        configurationId: recoverConfig.id,
        ownerId: personalWorkspace(owner.id),
        profileId: recoverProfileId,
        status: 'pending_create',
        pendingProfileName: recoverName,
      });
      await cloudDb.insert(agent_environment_profiles).values({
        id: recoverProfileId,
        owned_by_user_id: owner.id,
        created_by_user_id: owner.id,
        name: recoverName,
      });
      const recoverBind = await bindProfile(ownerToken, recoverConfig.id, 'recover-create-bind', {
        create: { name: recoverName },
      });
      expect(recoverBind.status).toBe(201);
      const recoveredBinding = (await recoverBind.json()) as Binding;
      expect(recoveredBinding.profile).toEqual({
        id: recoverProfileId,
        name: recoverName,
        created: true,
      });
      const recoveredProfiles = await cloudDb
        .select()
        .from(agent_environment_profiles)
        .where(
          and(
            eq(agent_environment_profiles.owned_by_user_id, owner.id),
            eq(agent_environment_profiles.name, recoverName)
          )
        );
      expect(recoveredProfiles).toHaveLength(1);
      const recoverJournal = await db
        .select()
        .from(kfactoryJournal)
        .where(
          and(
            eq(kfactoryJournal.configurationId, recoverConfig.id),
            eq(kfactoryJournal.action, 'create_configuration_profile')
          )
        );
      expect(recoverJournal).toHaveLength(1);
      const recoverReplay = await bindProfile(ownerToken, recoverConfig.id, 'recover-create-bind', {
        create: { name: recoverName },
      });
      expect(recoverReplay.status).toBe(200);
      await expect(recoverReplay.json()).resolves.toEqual(recoveredBinding);
      expect(
        await db
          .select()
          .from(kfactoryJournal)
          .where(
            and(
              eq(kfactoryJournal.configurationId, recoverConfig.id),
              eq(kfactoryJournal.action, 'create_configuration_profile')
            )
          )
      ).toHaveLength(1);

      const refusalConfig = await newConfig(ownerToken, 'refusal-config');
      const [foreignProfile] = await cloudDb
        .insert(agent_environment_profiles)
        .values({
          owned_by_user_id: otherOwner.id,
          created_by_user_id: otherOwner.id,
          name: `Foreign Profile ${randomUUID()}`,
        })
        .returning({ id: agent_environment_profiles.id });
      if (!foreignProfile) throw new Error('Expected foreign profile');
      const foreignBind = await bindProfile(ownerToken, refusalConfig.id, 'foreign-profile-bind', {
        connect: { profileId: foreignProfile.id },
      });
      expect(foreignBind.status).toBe(404);
      await expect(foreignBind.json()).resolves.toEqual({ error: 'not_found' });

      const [organization] = await cloudDb
        .insert(organizations)
        .values({
          name: `Profile Org ${randomUUID()}`,
          created_by_kilo_user_id: owner.id,
          plan: 'enterprise',
          require_seats: false,
          settings: {},
        })
        .returning({ id: organizations.id });
      if (!organization) throw new Error('Expected organization');
      const [organizationProfile] = await cloudDb
        .insert(agent_environment_profiles)
        .values({
          owned_by_organization_id: organization.id,
          created_by_user_id: owner.id,
          name: `Organization Profile ${randomUUID()}`,
        })
        .returning({ id: agent_environment_profiles.id });
      if (!organizationProfile) throw new Error('Expected organization profile');
      const organizationBind = await bindProfile(
        ownerToken,
        refusalConfig.id,
        'organization-profile-bind',
        { connect: { profileId: organizationProfile.id } }
      );
      expect(organizationBind.status).toBe(409);
      await expect(organizationBind.json()).resolves.toEqual({
        error: 'profile_not_personal',
      });

      const alreadyBoundConfig = await newConfig(ownerToken, 'already-bound-config');
      const targetAlreadyBound = await bindProfile(
        ownerToken,
        alreadyBoundConfig.id,
        'already-bound-target-bind',
        { connect: { profileId: partialBinding.profile.id } }
      );
      expect(targetAlreadyBound.status).toBe(409);
      await expect(targetAlreadyBound.json()).resolves.toEqual({
        error: 'profile_already_bound',
      });

      const foreignActorBind = await bindProfile(
        await createDeviceToken(otherOwner),
        recoverConfig.id,
        'foreign-actor-bind',
        { connect: { profileId: recoverProfileId } }
      );
      expect(foreignActorBind.status).toBe(404);
      await expect(foreignActorBind.json()).resolves.toEqual({ error: 'not_found' });

      await cloudDb
        .update(kilocode_users)
        .set({ can_access_factory: false })
        .where(eq(kilocode_users.id, owner.id));
      const revokedBind = await bindProfile(ownerToken, recoverConfig.id, 'revoked-bind', {
        connect: { profileId: recoverProfileId },
      });
      expect(revokedBind.status).toBe(404);
      expect(await revokedBind.text()).toBe('');
      const revokedPublish = await publishRevision(
        ownerToken,
        recoverConfig.id,
        'revoked-publish',
        recoverConfig.currentRevisionId
      );
      expect(revokedPublish.status).toBe(404);
      expect(await revokedPublish.text()).toBe('');
    } finally {
      env.restore();
    }
  });

  it('re-plans publication claims after a concurrent confirmation instead of applying a stale snapshot', async () => {
    const { store } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const routes = await loadKFactoryRoutes();
      const baseUrl = 'https://app.kilo.ai/api/kfactory/configurations';
      const params = (configurationId: string) => ({
        params: Promise.resolve({ configurationId }),
      });
      type Summary = { id: string; version: number; currentRevisionId: string };
      const postConfig = async () => {
        const response = await routes.collection.POST(
          kfactoryApiRequest(ownerToken, baseUrl, {
            method: 'POST',
            idempotencyKey: 'stale-publication-config',
          })
        );
        expect(response.status).toBe(201);
        return (await response.json()) as Summary;
      };
      const config = await postConfig();
      const editConfig = async (key: string, body: unknown) => {
        const response = await routes.item.PATCH(
          kfactoryApiRequest(ownerToken, `${baseUrl}/${config.id}`, {
            method: 'PATCH',
            idempotencyKey: key,
            body,
          }),
          params(config.id)
        );
        expect(response.status).toBe(200);
        return (await response.json()) as Summary;
      };
      const bindResponse = await routes.profile.POST(
        kfactoryApiRequest(ownerToken, `${baseUrl}/${config.id}/profile`, {
          method: 'POST',
          idempotencyKey: 'stale-publication-bind',
          body: { create: { name: `Stale Publication ${randomUUID()}` } },
        }),
        params(config.id)
      );
      expect(bindResponse.status).toBe(201);
      const binding = (await bindResponse.json()) as { profile: { id: string } };

      const confirmedRevision = await editConfig('stale-edit-confirmed', {
        expectedVersion: 1,
        prompt: 'Confirmed prompt',
        skills: [{ name: 'skill-a', text: 'Skill A v1' }],
      });
      const confirmedPublish = await routes.publish.POST(
        kfactoryApiRequest(ownerToken, `${baseUrl}/${config.id}/publish`, {
          method: 'POST',
          idempotencyKey: 'stale-publish-confirmed',
          body: { revisionId: confirmedRevision.currentRevisionId },
        }),
        params(config.id)
      );
      expect(confirmedPublish.status).toBe(200);
      expect(((await confirmedPublish.json()) as { status: string }).status).toBe('confirmed');

      const concurrentRevision = await editConfig('stale-edit-concurrent', {
        expectedVersion: 2,
        prompt: 'Confirmed prompt',
        skills: [
          { name: 'skill-a', text: 'Skill A v1' },
          { name: 'skill-b', text: 'Skill B added concurrently' },
        ],
      });
      const delayedRevision = await editConfig('stale-edit-delayed', {
        expectedVersion: 3,
        prompt: 'Delayed prompt',
        skills: [{ name: 'skill-a', text: 'Skill A v1' }],
      });

      const realProfileStore = createCloudProfileStore({
        db: cloudDb,
        ownerId: owner.id,
        encryption: '',
      });
      let releaseDelayed!: () => void;
      const delayedReleased = new Promise<void>(resolve => {
        releaseDelayed = resolve;
      });
      let captureDelayedSnapshot!: () => void;
      const delayedSnapshotCaptured = new Promise<void>(resolve => {
        captureDelayedSnapshot = resolve;
      });
      let delayedBlocked = false;
      const delayedProfileStore: KFactoryProfileStore = {
        ...realProfileStore,
        async listSkills(profileId) {
          const result = await realProfileStore.listSkills(profileId);
          if (!delayedBlocked) {
            delayedBlocked = true;
            captureDelayedSnapshot();
            await delayedReleased;
          }
          return result;
        },
      };

      const delayedPublish = publishKFactoryConfigurationProfile({
        db,
        store,
        profileStore: delayedProfileStore,
        ownerId: personalWorkspace(owner.id),
        actorUserId: owner.id,
        configurationId: config.id,
        idempotencyKey: 'stale-publish-delayed',
        revisionId: delayedRevision.currentRevisionId,
      });
      await delayedSnapshotCaptured;
      let concurrentInstructionReads = 0;
      const concurrentProfileStore: KFactoryProfileStore = {
        ...realProfileStore,
        async listInstructions(profileId) {
          concurrentInstructionReads += 1;
          return realProfileStore.listInstructions(profileId);
        },
      };
      const concurrentPublish = await publishKFactoryConfigurationProfile({
        db,
        store,
        profileStore: concurrentProfileStore,
        ownerId: personalWorkspace(owner.id),
        actorUserId: owner.id,
        configurationId: config.id,
        idempotencyKey: 'stale-publish-concurrent',
        revisionId: concurrentRevision.currentRevisionId,
      });
      expect(concurrentPublish.status).toBe('applied');
      expect(concurrentInstructionReads).toBe(2);
      releaseDelayed();
      const delayedResult = await delayedPublish;
      expect(delayedResult.status).toBe('applied');
      if (delayedResult.status !== 'applied') throw new Error('Expected applied result');
      expect(delayedResult.response).toMatchObject({
        status: 'confirmed',
        revisionId: delayedRevision.currentRevisionId,
        confirmedRevisionId: delayedRevision.currentRevisionId,
      });

      const createdSkills = await cloudDb
        .select({ name: agent_environment_profile_skills.name })
        .from(agent_environment_profile_skills)
        .where(eq(agent_environment_profile_skills.profile_id, binding.profile.id))
        .orderBy(asc(agent_environment_profile_skills.name));
      expect(createdSkills).toEqual([{ name: 'skill-a' }]);
      const managedItems = await db
        .select({
          kind: configurationProfileManagedItems.kind,
          name: configurationProfileManagedItems.name,
        })
        .from(configurationProfileManagedItems)
        .where(eq(configurationProfileManagedItems.configurationId, config.id));
      expect(managedItems.map(row => [row.kind, row.name]).sort()).toEqual([
        ['instruction', KFACTORY_PROFILE_INSTRUCTION_NAME],
        ['skill', 'skill-a'],
      ]);
    } finally {
      env.restore();
    }
  });

  it('drops an unverified created instruction identity on partial publish so retry can recreate it', async () => {
    const { store } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const routes = await loadKFactoryRoutes();
      const baseUrl = 'https://app.kilo.ai/api/kfactory/configurations';
      const configResponse = await routes.collection.POST(
        kfactoryApiRequest(ownerToken, baseUrl, {
          method: 'POST',
          idempotencyKey: 'unverified-config',
        })
      );
      const config = (await configResponse.json()) as {
        id: string;
        currentRevisionId: string;
      };
      const bindResponse = await routes.profile.POST(
        kfactoryApiRequest(ownerToken, `${baseUrl}/${config.id}/profile`, {
          method: 'POST',
          idempotencyKey: 'unverified-bind',
          body: { create: { name: `Unverified Instruction ${randomUUID()}` } },
        }),
        { params: Promise.resolve({ configurationId: config.id }) }
      );
      expect(bindResponse.status).toBe(201);
      const binding = (await bindResponse.json()) as { profile: { id: string } };
      const realProfileStore = createCloudProfileStore({
        db: cloudDb,
        ownerId: owner.id,
        encryption: '',
      });
      let returnedBogusId = false;
      const unverifiedProfileStore: KFactoryProfileStore = {
        ...realProfileStore,
        async createInstruction(profileId, instruction) {
          if (!returnedBogusId) {
            returnedBogusId = true;
            return { id: randomUUID() };
          }
          return realProfileStore.createInstruction(profileId, instruction);
        },
      };
      const firstAttempt = await publishKFactoryConfigurationProfile({
        db,
        store,
        profileStore: unverifiedProfileStore,
        ownerId: personalWorkspace(owner.id),
        actorUserId: owner.id,
        configurationId: config.id,
        idempotencyKey: 'unverified-publish',
        revisionId: config.currentRevisionId,
      });
      expect(firstAttempt.status).toBe('partial');
      if (firstAttempt.status !== 'partial') throw new Error('Expected partial result');
      expect(firstAttempt.response.issues).toContainEqual({
        kind: 'instruction',
        name: KFACTORY_PROFILE_INSTRUCTION_NAME,
        reason: 'missing_after_sync',
      });
      expect(firstAttempt.response.items.find(item => item.kind === 'instruction')).toBeUndefined();
      expect(
        await db
          .select()
          .from(configurationProfileManagedItems)
          .where(eq(configurationProfileManagedItems.configurationId, config.id))
      ).toEqual([]);

      const retry = await publishKFactoryConfigurationProfile({
        db,
        store,
        profileStore: realProfileStore,
        ownerId: personalWorkspace(owner.id),
        actorUserId: owner.id,
        configurationId: config.id,
        idempotencyKey: 'unverified-publish',
        revisionId: config.currentRevisionId,
      });
      expect(retry.status).toBe('applied');
      if (retry.status !== 'applied') throw new Error('Expected applied retry');
      expect(retry.response).toMatchObject({
        status: 'confirmed',
        confirmedRevisionId: config.currentRevisionId,
        issues: [],
      });
      expect(retry.response.items.find(item => item.kind === 'instruction')?.id).toBeDefined();
      const instructions = await cloudDb
        .select({ name: agent_environment_profile_instructions.name })
        .from(agent_environment_profile_instructions)
        .where(eq(agent_environment_profile_instructions.profile_id, binding.profile.id));
      expect(instructions).toEqual([{ name: KFACTORY_PROFILE_INSTRUCTION_NAME }]);
    } finally {
      env.restore();
    }
  });

  it('replays concurrent duplicate profile creates and rejects stale binding replacement races', async () => {
    const { store } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const routes = await loadKFactoryRoutes();
      const baseUrl = 'https://app.kilo.ai/api/kfactory/configurations';
      const createConfig = async (key: string) => {
        const response = await routes.collection.POST(
          kfactoryApiRequest(ownerToken, baseUrl, { method: 'POST', idempotencyKey: key })
        );
        expect(response.status).toBe(201);
        return (await response.json()) as { id: string; currentRevisionId: string };
      };
      const realProfileStore = createCloudProfileStore({
        db: cloudDb,
        ownerId: owner.id,
        encryption: '',
      });

      const duplicateConfig = await createConfig('duplicate-create-config');
      const duplicateName = `Duplicate Create ${randomUUID()}`;
      let duplicateArrivals = 0;
      let releaseDuplicate!: () => void;
      const duplicateGate = new Promise<void>(resolve => {
        releaseDuplicate = resolve;
      });
      const duplicateStore = (): KFactoryProfileStore => ({
        ...realProfileStore,
        async findPersonalProfileByName(name) {
          const result = await realProfileStore.findPersonalProfileByName(name);
          duplicateArrivals += 1;
          if (duplicateArrivals === 2) releaseDuplicate();
          await duplicateGate;
          return result;
        },
      });
      const duplicateResults = await Promise.all([
        bindKFactoryConfigurationProfile({
          db,
          store: duplicateStore(),
          ownerId: personalWorkspace(owner.id),
          actorUserId: owner.id,
          configurationId: duplicateConfig.id,
          idempotencyKey: 'duplicate-create-key',
          choice: { create: { name: duplicateName } },
        }),
        bindKFactoryConfigurationProfile({
          db,
          store: duplicateStore(),
          ownerId: personalWorkspace(owner.id),
          actorUserId: owner.id,
          configurationId: duplicateConfig.id,
          idempotencyKey: 'duplicate-create-key',
          choice: { create: { name: duplicateName } },
        }),
      ]);
      expect(duplicateResults.map(result => result.status).sort()).toEqual(['applied', 'replayed']);
      const duplicateResponses = duplicateResults.map(result => {
        if (result.status === 'error') throw new Error(`Unexpected ${result.error}`);
        return result.response;
      });
      expect(duplicateResponses[0]).toEqual(duplicateResponses[1]);
      const duplicateProfiles = await cloudDb
        .select()
        .from(agent_environment_profiles)
        .where(
          and(
            eq(agent_environment_profiles.owned_by_user_id, owner.id),
            eq(agent_environment_profiles.name, duplicateName)
          )
        );
      expect(duplicateProfiles).toHaveLength(1);
      expect(duplicateProfiles[0]?.id).toBe(duplicateResponses[0]?.profile.id);
      expect(
        await db
          .select()
          .from(configurationProfileBindings)
          .where(eq(configurationProfileBindings.configurationId, duplicateConfig.id))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(kfactoryJournal)
          .where(
            and(
              eq(kfactoryJournal.configurationId, duplicateConfig.id),
              eq(kfactoryJournal.action, 'create_configuration_profile')
            )
          )
      ).toHaveLength(1);

      const duplicateConflict = await bindKFactoryConfigurationProfile({
        db,
        store: realProfileStore,
        ownerId: personalWorkspace(owner.id),
        actorUserId: owner.id,
        configurationId: duplicateConfig.id,
        idempotencyKey: 'duplicate-create-key',
        choice: { create: { name: `Duplicate Conflict ${randomUUID()}` } },
      });
      expect(duplicateConflict).toEqual({ status: 'error', error: 'idempotency_conflict' });

      const distinctConfig = await createConfig('distinct-duplicate-config');
      const distinctName = `Distinct Duplicate ${randomUUID()}`;
      let distinctArrivals = 0;
      let releaseDistinct!: () => void;
      const distinctGate = new Promise<void>(resolve => {
        releaseDistinct = resolve;
      });
      const distinctStore = (): KFactoryProfileStore => ({
        ...realProfileStore,
        async findPersonalProfileByName(name) {
          const result = await realProfileStore.findPersonalProfileByName(name);
          distinctArrivals += 1;
          if (distinctArrivals === 2) releaseDistinct();
          await distinctGate;
          return result;
        },
      });
      const distinctResults = await Promise.all([
        bindKFactoryConfigurationProfile({
          db,
          store: distinctStore(),
          ownerId: personalWorkspace(owner.id),
          actorUserId: owner.id,
          configurationId: distinctConfig.id,
          idempotencyKey: 'distinct-create-key-a',
          choice: { create: { name: distinctName } },
        }),
        bindKFactoryConfigurationProfile({
          db,
          store: distinctStore(),
          ownerId: personalWorkspace(owner.id),
          actorUserId: owner.id,
          configurationId: distinctConfig.id,
          idempotencyKey: 'distinct-create-key-b',
          choice: { create: { name: distinctName } },
        }),
      ]);
      const distinctWinners = distinctResults.filter(
        result => result.status === 'applied' || result.status === 'replayed'
      );
      const distinctErrors = distinctResults.filter(result => result.status === 'error');
      expect(distinctWinners).toHaveLength(1);
      expect(distinctErrors).toEqual([{ status: 'error', error: 'configuration_already_bound' }]);
      const distinctWinner = distinctWinners[0];
      if (!distinctWinner || distinctWinner.status === 'error') {
        throw new Error('Expected distinct winner');
      }
      const distinctProfiles = await cloudDb
        .select()
        .from(agent_environment_profiles)
        .where(
          and(
            eq(agent_environment_profiles.owned_by_user_id, owner.id),
            eq(agent_environment_profiles.name, distinctName)
          )
        );
      expect(distinctProfiles).toHaveLength(1);
      expect(distinctProfiles[0]?.id).toBe(distinctWinner.response.profile.id);
      expect(
        await db
          .select()
          .from(configurationProfileBindings)
          .where(eq(configurationProfileBindings.configurationId, distinctConfig.id))
      ).toHaveLength(1);
      expect(
        await db
          .select()
          .from(kfactoryJournal)
          .where(
            and(
              eq(kfactoryJournal.configurationId, distinctConfig.id),
              eq(kfactoryJournal.action, 'create_configuration_profile')
            )
          )
      ).toHaveLength(1);

      const staleConfig = await createConfig('stale-replace-config');
      const oldProfileId = randomUUID();
      const oldInstructionId = randomUUID();
      await db.insert(configurationProfileBindings).values({
        configurationId: staleConfig.id,
        ownerId: personalWorkspace(owner.id),
        profileId: oldProfileId,
        status: 'connected',
        pendingProfileName: null,
      });
      await db.insert(configurationProfileManagedItems).values({
        configurationId: staleConfig.id,
        kind: 'instruction',
        name: KFACTORY_PROFILE_INSTRUCTION_NAME,
        cloudId: oldInstructionId,
      });
      await db.insert(configurationProfilePublications).values({
        configurationId: staleConfig.id,
        ownerId: personalWorkspace(owner.id),
        revisionId: staleConfig.currentRevisionId,
        status: 'confirmed',
        confirmedRevisionId: staleConfig.currentRevisionId,
        confirmedAt: new Date(),
      });
      const staleNameA = `Stale Replacement A ${randomUUID()}`;
      const staleNameB = `Stale Replacement B ${randomUUID()}`;
      let staleArrivals = 0;
      let releaseStale!: () => void;
      const staleGate = new Promise<void>(resolve => {
        releaseStale = resolve;
      });
      const staleStore = (): KFactoryProfileStore => ({
        ...realProfileStore,
        async lookupPersonalProfile(profileId) {
          const result = await realProfileStore.lookupPersonalProfile(profileId);
          if (profileId === oldProfileId) {
            staleArrivals += 1;
            if (staleArrivals === 2) releaseStale();
            await staleGate;
          }
          return result;
        },
      });
      const staleResults = await Promise.all([
        bindKFactoryConfigurationProfile({
          db,
          store: staleStore(),
          ownerId: personalWorkspace(owner.id),
          actorUserId: owner.id,
          configurationId: staleConfig.id,
          idempotencyKey: 'stale-replace-a',
          choice: { create: { name: staleNameA } },
        }),
        bindKFactoryConfigurationProfile({
          db,
          store: staleStore(),
          ownerId: personalWorkspace(owner.id),
          actorUserId: owner.id,
          configurationId: staleConfig.id,
          idempotencyKey: 'stale-replace-b',
          choice: { create: { name: staleNameB } },
        }),
      ]);
      const staleApplied = staleResults.filter(
        result => result.status === 'applied' || result.status === 'replayed'
      );
      const staleErrors = staleResults.filter(result => result.status === 'error');
      expect(staleApplied).toHaveLength(1);
      expect(staleErrors).toEqual([{ status: 'error', error: 'configuration_already_bound' }]);
      const winner = staleApplied[0];
      if (!winner || winner.status === 'error') throw new Error('Expected winner');
      const [staleBinding] = await db
        .select()
        .from(configurationProfileBindings)
        .where(eq(configurationProfileBindings.configurationId, staleConfig.id));
      expect(staleBinding).toMatchObject({
        profileId: winner.response.profile.id,
        status: 'connected',
        pendingProfileName: null,
      });
      expect(
        await db
          .select()
          .from(configurationProfilePublications)
          .where(eq(configurationProfilePublications.configurationId, staleConfig.id))
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(configurationProfileManagedItems)
          .where(eq(configurationProfileManagedItems.configurationId, staleConfig.id))
      ).toEqual([]);
      const winnerName = winner.response.profile.name;
      const winnerProfiles = await cloudDb
        .select()
        .from(agent_environment_profiles)
        .where(
          and(
            eq(agent_environment_profiles.owned_by_user_id, owner.id),
            eq(agent_environment_profiles.name, winnerName)
          )
        );
      expect(winnerProfiles).toHaveLength(1);
      const staleSameConfig = await createConfig('stale-same-key-config');
      const staleSameOldProfileId = randomUUID();
      await db.insert(configurationProfileBindings).values({
        configurationId: staleSameConfig.id,
        ownerId: personalWorkspace(owner.id),
        profileId: staleSameOldProfileId,
        status: 'connected',
        pendingProfileName: null,
      });
      const staleSameName = `Stale Same Key ${randomUUID()}`;
      let staleSameArrivals = 0;
      let releaseStaleSame!: () => void;
      const staleSameGate = new Promise<void>(resolve => {
        releaseStaleSame = resolve;
      });
      const staleSameStore = (): KFactoryProfileStore => ({
        ...realProfileStore,
        async lookupPersonalProfile(profileId) {
          const result = await realProfileStore.lookupPersonalProfile(profileId);
          if (profileId === staleSameOldProfileId) {
            staleSameArrivals += 1;
            if (staleSameArrivals === 2) releaseStaleSame();
            await staleSameGate;
          }
          return result;
        },
      });
      const staleSameResults = await Promise.all([
        bindKFactoryConfigurationProfile({
          db,
          store: staleSameStore(),
          ownerId: personalWorkspace(owner.id),
          actorUserId: owner.id,
          configurationId: staleSameConfig.id,
          idempotencyKey: 'stale-same-key',
          choice: { create: { name: staleSameName } },
        }),
        bindKFactoryConfigurationProfile({
          db,
          store: staleSameStore(),
          ownerId: personalWorkspace(owner.id),
          actorUserId: owner.id,
          configurationId: staleSameConfig.id,
          idempotencyKey: 'stale-same-key',
          choice: { create: { name: staleSameName } },
        }),
      ]);
      expect(staleSameResults.map(result => result.status).sort()).toEqual(['applied', 'replayed']);
      const staleSameResponses = staleSameResults.map(result => {
        if (result.status === 'error') throw new Error(`Unexpected ${result.error}`);
        return result.response;
      });
      expect(staleSameResponses[0]).toEqual(staleSameResponses[1]);
      const staleSameProfiles = await cloudDb
        .select()
        .from(agent_environment_profiles)
        .where(
          and(
            eq(agent_environment_profiles.owned_by_user_id, owner.id),
            eq(agent_environment_profiles.name, staleSameName)
          )
        );
      expect(staleSameProfiles).toHaveLength(1);
      expect(staleSameProfiles[0]?.id).toBe(staleSameResponses[0]?.profile.id);
      expect(
        await db
          .select()
          .from(kfactoryJournal)
          .where(
            and(
              eq(kfactoryJournal.configurationId, staleSameConfig.id),
              eq(kfactoryJournal.action, 'create_configuration_profile')
            )
          )
      ).toHaveLength(1);
    } finally {
      env.restore();
    }
  });

  it('drives prompt-only direct-unit and branching tasks through authenticated routes with real PostgreSQL and private Blob staging', async () => {
    const { store } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const freshOwnerToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherOwner);

      const configurationResult = await createKFactoryConfiguration(db, store, {
        ownerId: personalWorkspace(owner.id),
        actorUserId: owner.id,
        idempotencyKey: 'task-e2e-config',
      });
      if (configurationResult.status !== 'applied') throw new Error('Expected configuration');
      const pin = {
        configurationId: configurationResult.response.id,
        configurationRevisionId: configurationResult.response.currentRevisionId,
      };

      const [profile] = await cloudDb
        .insert(agent_environment_profiles)
        .values({
          owned_by_user_id: owner.id,
          created_by_user_id: owner.id,
          name: 'task-profile',
        })
        .returning({ id: agent_environment_profiles.id });
      if (!profile) throw new Error('Expected profile');
      await cloudDb.insert(agent_environment_profile_instructions).values({
        profile_id: profile.id,
        name: 'task-rule',
        content: 'existing instruction',
      });
      const profilesBefore = await cloudDb
        .select()
        .from(agent_environment_profiles)
        .where(eq(agent_environment_profiles.owned_by_user_id, owner.id))
        .orderBy(asc(agent_environment_profiles.id));

      const collection = await import('@/app/api/kfactory/tasks/route');
      const item = await import('@/app/api/kfactory/tasks/[taskId]/route');
      const previewRoute = await import('@/app/api/kfactory/tasks/[taskId]/preview/route');
      const revisionRoute =
        await import('@/app/api/kfactory/tasks/[taskId]/revisions/[revisionId]/route');
      const journalRoute = await import('@/app/api/kfactory/tasks/[taskId]/journal/route');

      type Summary = {
        id: string;
        version: number;
        currentRevisionId: string;
        configurationId: string;
        configurationRevisionId: string;
        machineVersion: number;
        createdAt: string;
        updatedAt: string;
      };
      type TaskRead = Summary & {
        revisions: Array<{ id: string; version: number }>;
        prompt: string;
        milestones: Array<{
          id: string;
          plan: string | null;
          exitCriteria: string | null;
          outline: boolean;
        }>;
        units: Array<{
          id: string;
          milestoneId: string | null;
          description: string;
          state: string;
          checklist: Array<{
            id: string;
            label: string;
            done: boolean;
            completedBy: string | null;
            completedAt: string | null;
          }>;
          conditions: Array<{ condition: string; workItemId: string; state: string }>;
        }>;
        graph: {
          roots: string[];
          children: Record<string, string[]>;
          prerequisites: Record<string, string[]>;
          joins: string[];
          ready: string[];
          waiting: Record<string, unknown[]>;
        };
      };

      const baseUrl = 'https://app.kilo.ai/api/kfactory/tasks';
      const headers = (token: string, key?: string) => ({
        authorization: `Bearer ${token}`,
        ...(key !== undefined ? { 'idempotency-key': key } : {}),
      });
      const postTask = (token: string, key: string, body: unknown) =>
        collection.POST(
          new Request(baseUrl, {
            method: 'POST',
            headers: { ...headers(token, key), 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
        );
      const listTasks = (token: string) =>
        collection.GET(new Request(baseUrl, { headers: headers(token) }));
      const getTask = (token: string, id: string) =>
        item.GET(new Request(`${baseUrl}/${id}`, { headers: headers(token) }), {
          params: Promise.resolve({ taskId: id }),
        });
      const getRevision = (token: string, id: string, revisionId: string) =>
        revisionRoute.GET(
          new Request(`${baseUrl}/${id}/revisions/${revisionId}`, {
            headers: headers(token),
          }),
          { params: Promise.resolve({ taskId: id, revisionId }) }
        );
      const getJournal = (token: string, id: string, query = '') =>
        journalRoute.GET(
          new Request(`${baseUrl}/${id}/journal${query}`, { headers: headers(token) }),
          { params: Promise.resolve({ taskId: id }) }
        );
      expect(previewRoute.POST).toEqual(expect.any(Function));

      const promptOnlyResponse = await postTask(ownerToken, 'task-create-prompt-only', {
        ...pin,
        prompt: 'Prompt-only draft with no units.',
      });
      expect(promptOnlyResponse.status).toBe(201);
      expect(promptOnlyResponse.headers.get('cache-control')).toBe('private, no-store');
      expect(promptOnlyResponse.headers.get('content-type')).toBe('application/json');
      expect(promptOnlyResponse.headers.get('x-content-type-options')).toBe('nosniff');
      const promptOnlySummary = (await promptOnlyResponse.json()) as Summary;
      expect(promptOnlySummary).toMatchObject({
        version: 1,
        machineVersion: 1,
        ...pin,
      });
      const promptOnly = (await (
        await getTask(freshOwnerToken, promptOnlySummary.id)
      ).json()) as TaskRead;
      expect(promptOnly).toMatchObject({
        ...promptOnlySummary,
        prompt: 'Prompt-only draft with no units.',
        milestones: [],
        units: [],
      });
      expect(promptOnly.revisions).toHaveLength(1);

      const directResponse = await postTask(ownerToken, 'task-create-direct', {
        ...pin,
        prompt: 'Direct unit task with zero documents and groups.',
        units: [
          {
            id: 'only',
            description: 'Do the direct change.',
            checklist: [{ id: 'step', label: 'Direct checklist label.', done: true }],
          },
        ],
      });
      expect(directResponse.status).toBe(201);
      const directSummary = (await directResponse.json()) as Summary;
      const direct = (await (await getTask(freshOwnerToken, directSummary.id)).json()) as TaskRead;
      expect(direct.prompt).toBe('Direct unit task with zero documents and groups.');
      expect(direct.milestones).toEqual([]);
      expect(direct.units).toHaveLength(1);
      expect(direct.units[0]).toMatchObject({
        id: 'only',
        milestoneId: null,
        description: 'Do the direct change.',
        state: 'pending',
      });
      expect(direct.units[0]?.checklist[0]).toMatchObject({
        id: 'step',
        label: 'Direct checklist label.',
        done: true,
        completedBy: owner.id,
        completedAt: expect.any(String),
      });
      expect(direct.graph.roots).toEqual(['only']);

      const branchingResponse = await postTask(ownerToken, 'task-create-branching', {
        ...pin,
        prompt: 'Branching task prompt.',
        milestones: [
          {
            id: 'foundation',
            plan: 'Foundation plan text.',
            exitCriteria: 'Foundation exit text.',
          },
          { id: 'proof', outline: true },
        ],
        units: [
          { id: 'A', milestoneId: 'foundation', description: 'Branch A text.' },
          {
            id: 'B',
            milestoneId: 'foundation',
            description: 'Branch B text.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
          {
            id: 'C',
            milestoneId: 'foundation',
            description: 'Branch C text.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
          {
            id: 'D',
            milestoneId: 'proof',
            description: 'Join D text.',
            conditions: [
              { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
              { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
            ],
          },
        ],
      });
      expect(branchingResponse.status).toBe(201);
      const branchingSummary = (await branchingResponse.json()) as Summary;
      const branching = (await (
        await getTask(freshOwnerToken, branchingSummary.id)
      ).json()) as TaskRead;
      expect(branching.milestones).toEqual([
        {
          id: 'foundation',
          position: 0,
          plan: 'Foundation plan text.',
          exitCriteria: 'Foundation exit text.',
          outline: false,
        },
        { id: 'proof', position: 1, plan: null, exitCriteria: null, outline: true },
      ]);
      expect(branching.units.map(unit => unit.id)).toEqual(['A', 'B', 'C', 'D']);
      expect(branching.units.filter(unit => unit.id === 'D')).toHaveLength(1);
      expect(branching.units[3]?.conditions).toEqual([
        { condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' },
        { condition: 'builtin:work_item_state', workItemId: 'C', state: 'done' },
      ]);
      expect(branching.graph).toMatchObject({
        roots: ['A'],
        children: { A: ['B', 'C'], B: ['D'], C: ['D'], D: [] },
        prerequisites: { A: [], B: ['A'], C: ['A'], D: ['B', 'C'] },
        joins: ['D'],
        ready: ['A'],
      });
      expect(Object.keys(branching.graph.waiting).sort()).toEqual(['B', 'C', 'D']);

      const branchingRevisionResponse = await getRevision(
        freshOwnerToken,
        branchingSummary.id,
        branchingSummary.currentRevisionId
      );
      expect(branchingRevisionResponse.status).toBe(200);
      await expect(branchingRevisionResponse.json()).resolves.toMatchObject({
        id: branchingSummary.currentRevisionId,
        taskId: branchingSummary.id,
        version: 1,
        prompt: 'Branching task prompt.',
      });

      const listResponse = await listTasks(freshOwnerToken);
      expect(listResponse.status).toBe(200);
      const listed = (await listResponse.json()) as { tasks: Summary[] };
      expect(listed.tasks.map(task => task.id).sort()).toEqual(
        [promptOnlySummary.id, directSummary.id, branchingSummary.id].sort()
      );

      const journalResponse = await getJournal(freshOwnerToken, branchingSummary.id, '?limit=100');
      expect(journalResponse.status).toBe(200);
      const journalBody = (await journalResponse.json()) as {
        entries: Array<{
          action: string;
          taskId: string;
          taskRevisionId: string;
          version: number;
          actor: { kind: string; userId?: string };
        }>;
        nextCursor: string | null;
      };
      expect(journalBody.entries).toHaveLength(1);
      expect(journalBody.entries[0]).toMatchObject({
        action: 'create_task',
        taskId: branchingSummary.id,
        taskRevisionId: branchingSummary.currentRevisionId,
        version: 1,
        actor: { kind: 'user', userId: owner.id },
      });
      const journalJson = JSON.stringify(journalBody);
      expect(journalJson).not.toContain('Branching task prompt.');
      expect(journalJson).not.toContain('Foundation plan text.');
      expect(journalJson).not.toContain('Branch A text.');
      expect(journalJson).not.toContain('content/');
      expect(journalJson).not.toContain('https://');

      const otherList = (await (await listTasks(otherToken)).json()) as { tasks: Summary[] };
      expect(otherList.tasks).toEqual([]);
      await expect(
        cloudDb
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.owned_by_user_id, owner.id))
          .orderBy(asc(agent_environment_profiles.id))
      ).resolves.toEqual(profilesBefore);
    } finally {
      env.restore();
    }
  });

  it('enforces task preview edit repin stale retry failed upload validation and owner isolation through authenticated routes', async () => {
    const { objects, store } = memoryStore({
      put: async (key, text) => {
        objects.set(key, text);
        if (text === 'rejected task upload') throw new Error('Blob write confirmation failed');
      },
    });
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const freshOwnerToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherOwner);

      const createConfig = async (ownerId: string, key: string) => {
        const result = await createKFactoryConfiguration(db, store, {
          ownerId: personalWorkspace(ownerId),
          actorUserId: ownerId,
          idempotencyKey: key,
        });
        if (result.status !== 'applied') throw new Error('Expected configuration');
        return {
          configurationId: result.response.id,
          configurationRevisionId: result.response.currentRevisionId,
        };
      };
      const pin = await createConfig(owner.id, 'task-route-config-one');
      const secondPin = await createConfig(owner.id, 'task-route-config-two');
      const otherPin = await createConfig(otherOwner.id, 'task-route-config-other');

      const collection = await import('@/app/api/kfactory/tasks/route');
      const item = await import('@/app/api/kfactory/tasks/[taskId]/route');
      const previewRoute = await import('@/app/api/kfactory/tasks/[taskId]/preview/route');
      const revisionRoute =
        await import('@/app/api/kfactory/tasks/[taskId]/revisions/[revisionId]/route');
      const journalRoute = await import('@/app/api/kfactory/tasks/[taskId]/journal/route');

      type Summary = {
        id: string;
        version: number;
        currentRevisionId: string;
        configurationId: string;
        configurationRevisionId: string;
        machineVersion: number;
      };
      type TaskRead = Summary & {
        revisions: Array<{ id: string; version: number }>;
        prompt: string;
        milestones: Array<unknown>;
        units: Array<{
          id: string;
          description: string;
          milestoneId: string | null;
          conditions: Array<{ condition: string; workItemId: string; state: string }>;
        }>;
        graph: unknown;
      };

      const baseUrl = 'https://app.kilo.ai/api/kfactory/tasks';
      const headers = (token: string, key?: string) => ({
        authorization: `Bearer ${token}`,
        ...(key !== undefined ? { 'idempotency-key': key } : {}),
      });
      const postTask = (token: string, key: string, body: unknown) =>
        collection.POST(
          new Request(baseUrl, {
            method: 'POST',
            headers: { ...headers(token, key), 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
        );
      const listTasks = (token: string) =>
        collection.GET(new Request(baseUrl, { headers: headers(token) }));
      const getTask = (token: string, id: string) =>
        item.GET(new Request(`${baseUrl}/${id}`, { headers: headers(token) }), {
          params: Promise.resolve({ taskId: id }),
        });
      const patchTask = (token: string, id: string, key: string, body: unknown) =>
        item.PATCH(
          new Request(`${baseUrl}/${id}`, {
            method: 'PATCH',
            headers: { ...headers(token, key), 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          { params: Promise.resolve({ taskId: id }) }
        );
      const previewTask = (token: string, id: string, body: unknown) =>
        previewRoute.POST(
          new Request(`${baseUrl}/${id}/preview`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          { params: Promise.resolve({ taskId: id }) }
        );
      const getRevision = (token: string, id: string, revisionId: string) =>
        revisionRoute.GET(
          new Request(`${baseUrl}/${id}/revisions/${revisionId}`, {
            headers: headers(token),
          }),
          { params: Promise.resolve({ taskId: id, revisionId }) }
        );
      const getJournal = (token: string, id: string, query = '') =>
        journalRoute.GET(
          new Request(`${baseUrl}/${id}/journal${query}`, { headers: headers(token) }),
          { params: Promise.resolve({ taskId: id }) }
        );

      const taskAResponse = await postTask(ownerToken, 'task-route-create-a', {
        ...pin,
        prompt: 'Task A original prompt.',
        units: [
          { id: 'A', description: 'Task A unit text.' },
          {
            id: 'B',
            description: 'Task B unit text.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
        ],
      });
      expect(taskAResponse.status).toBe(201);
      const taskASummary = (await taskAResponse.json()) as Summary;
      const taskBResponse = await postTask(ownerToken, 'task-route-create-b', {
        ...pin,
        prompt: 'Task B original prompt.',
      });
      expect(taskBResponse.status).toBe(201);
      const taskBSummary = (await taskBResponse.json()) as Summary;
      const originalA = (await (
        await getTask(freshOwnerToken, taskASummary.id)
      ).json()) as TaskRead;
      const originalB = (await (
        await getTask(freshOwnerToken, taskBSummary.id)
      ).json()) as TaskRead;

      const previewResponse = await previewTask(ownerToken, taskASummary.id, {
        expectedVersion: 1,
        prompt: 'Task A previewed prompt.',
        units: [
          { id: 'A', description: 'Task A previewed unit.' },
          {
            id: 'B',
            description: 'Task B unit text.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
        ],
      });
      expect(previewResponse.status).toBe(200);
      await expect(previewResponse.json()).resolves.toMatchObject({
        taskId: taskASummary.id,
        currentVersion: 1,
        proposedVersion: 2,
        changed: true,
      });
      expect(await (await getTask(freshOwnerToken, taskASummary.id)).json()).toEqual(originalA);
      const journalAfterPreview = (await (
        await getJournal(ownerToken, taskASummary.id, '?limit=100')
      ).json()) as { entries: unknown[] };
      expect(journalAfterPreview.entries).toHaveLength(1);

      const editPayload = {
        expectedVersion: 1,
        prompt: 'Task A edit one prompt.',
        units: [
          { id: 'A', description: 'Task A edit one unit.' },
          {
            id: 'B',
            description: 'Task B unit text.',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
        ],
      };
      const editOne = await patchTask(ownerToken, taskASummary.id, 'task-a-edit-one', editPayload);
      expect(editOne.status).toBe(200);
      const taskAEditOne = (await editOne.json()) as Summary;
      expect(taskAEditOne).toMatchObject({ id: taskASummary.id, version: 2 });
      const replay = await patchTask(ownerToken, taskASummary.id, 'task-a-edit-one', editPayload);
      expect(replay.status).toBe(200);
      await expect(replay.json()).resolves.toEqual(taskAEditOne);
      const conflict = await patchTask(ownerToken, taskASummary.id, 'task-a-edit-one', {
        expectedVersion: 1,
        prompt: 'Task A conflicting retry.',
      });
      expect(conflict.status).toBe(409);
      await expect(conflict.json()).resolves.toEqual({ error: 'idempotency_conflict' });

      const stalePreview = await previewTask(ownerToken, taskASummary.id, {
        expectedVersion: 1,
        prompt: 'Stale preview prompt.',
      });
      expect(stalePreview.status).toBe(409);
      await expect(stalePreview.json()).resolves.toEqual({ error: 'stale_version' });
      const stalePatch = await patchTask(ownerToken, taskASummary.id, 'task-a-stale', {
        expectedVersion: 1,
        prompt: 'Stale edit prompt.',
      });
      expect(stalePatch.status).toBe(409);
      await expect(stalePatch.json()).resolves.toEqual({ error: 'stale_version' });
      const retriedEdit = await patchTask(ownerToken, taskASummary.id, 'task-a-edit-two', {
        expectedVersion: 2,
        prompt: 'Task A edit two prompt.',
      });
      expect(retriedEdit.status).toBe(200);
      const taskAEditTwo = (await retriedEdit.json()) as Summary;
      expect(taskAEditTwo.version).toBe(3);
      const afterRetry = (await (
        await getTask(freshOwnerToken, taskASummary.id)
      ).json()) as TaskRead;
      expect(afterRetry.units.map(unit => unit.id)).toEqual(['A', 'B']);
      expect(afterRetry.revisions.map(entry => entry.version)).toEqual([1, 2, 3]);
      const journalAfterRetry = (await (
        await getJournal(ownerToken, taskASummary.id, '?limit=100')
      ).json()) as { entries: Array<{ version: number }> };
      expect(journalAfterRetry.entries).toHaveLength(3);
      expect(journalAfterRetry.entries.map(entry => entry.version).sort()).toEqual([1, 2, 3]);

      const repin = await patchTask(ownerToken, taskASummary.id, 'task-a-repin', {
        expectedVersion: 3,
        ...secondPin,
      });
      expect(repin.status).toBe(200);
      const taskARepinned = (await repin.json()) as Summary;
      expect(taskARepinned).toMatchObject({ version: 4, ...secondPin });
      expect(await (await getTask(freshOwnerToken, taskBSummary.id)).json()).toEqual(originalB);
      const revisionOne = await getRevision(
        freshOwnerToken,
        taskASummary.id,
        taskASummary.currentRevisionId
      );
      await expect(revisionOne.json()).resolves.toMatchObject({
        id: taskASummary.currentRevisionId,
        version: 1,
        prompt: 'Task A original prompt.',
        ...pin,
      });
      const revisionThree = await getRevision(
        freshOwnerToken,
        taskASummary.id,
        taskAEditTwo.currentRevisionId
      );
      await expect(revisionThree.json()).resolves.toMatchObject({
        version: 3,
        prompt: 'Task A edit two prompt.',
        ...pin,
      });
      const revisionFour = await getRevision(
        freshOwnerToken,
        taskASummary.id,
        taskARepinned.currentRevisionId
      );
      await expect(revisionFour.json()).resolves.toMatchObject({
        version: 4,
        prompt: 'Task A edit two prompt.',
        ...secondPin,
      });
      const repinnedRead = (await (
        await getTask(freshOwnerToken, taskASummary.id)
      ).json()) as TaskRead;
      expect(repinnedRead.units.map(unit => unit.id)).toEqual(['A', 'B']);

      const duplicateCreate = await postTask(ownerToken, 'task-route-duplicate', {
        ...pin,
        prompt: 'Duplicate IDs.',
        units: [
          { id: 'A', description: 'One.' },
          { id: 'A', description: 'Two.' },
        ],
      });
      expect(duplicateCreate.status).toBe(400);
      await expect(duplicateCreate.json()).resolves.toEqual({ error: 'invalid_request' });
      const cycleCreate = await postTask(ownerToken, 'task-route-cycle', {
        ...pin,
        prompt: 'Cycle.',
        units: [
          {
            id: 'A',
            description: 'A',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' }],
          },
          {
            id: 'B',
            description: 'B',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
          },
        ],
      });
      expect(cycleCreate.status).toBe(400);
      await expect(cycleCreate.json()).resolves.toEqual({ error: 'invalid_request' });
      const forwardCreate = await postTask(ownerToken, 'task-route-forward', {
        ...pin,
        prompt: 'Forward milestone.',
        milestones: [{ id: 'm1' }, { id: 'm2' }],
        units: [
          {
            id: 'A',
            milestoneId: 'm1',
            description: 'A',
            conditions: [{ condition: 'builtin:work_item_state', workItemId: 'B', state: 'done' }],
          },
          { id: 'B', milestoneId: 'm2', description: 'B' },
        ],
      });
      expect(forwardCreate.status).toBe(400);
      await expect(forwardCreate.json()).resolves.toEqual({ error: 'invalid_request' });
      const foreignTaskLink = await patchTask(ownerToken, taskASummary.id, 'task-a-foreign-task', {
        expectedVersion: 4,
        units: [
          {
            id: 'A',
            description: 'Task A unit text.',
            conditions: [
              {
                condition: 'builtin:work_item_state',
                workItemId: 'A',
                state: 'done',
                taskId: taskBSummary.id,
              },
            ],
          },
        ],
      });
      expect(foreignTaskLink.status).toBe(400);
      await expect(foreignTaskLink.json()).resolves.toEqual({ error: 'invalid_request' });
      const otherOwnerPin = await postTask(ownerToken, 'task-route-other-pin', {
        ...otherPin,
        prompt: 'Cross-owner pin.',
      });
      expect(otherOwnerPin.status).toBe(400);
      await expect(otherOwnerPin.json()).resolves.toEqual({ error: 'invalid_request' });

      const failedUpload = await patchTask(ownerToken, taskASummary.id, 'task-a-failed-upload', {
        expectedVersion: 4,
        prompt: 'rejected task upload',
      });
      expect(failedUpload.status).toBe(503);
      await expect(failedUpload.json()).resolves.toEqual({ error: 'unavailable' });
      const afterFailed = await getTask(freshOwnerToken, taskASummary.id);
      await expect(afterFailed.json()).resolves.toEqual(repinnedRead);
      expect([...objects.values()]).not.toContain('rejected task upload');
      const pendingRows = await db
        .select()
        .from(contentVersions)
        .where(and(eq(contentVersions.ownerId, owner.id), eq(contentVersions.state, 'pending')));
      expect(pendingRows).toEqual([]);
      const journalAfterFailed = (await (
        await getJournal(ownerToken, taskASummary.id, '?limit=100')
      ).json()) as { entries: unknown[] };
      expect(journalAfterFailed.entries).toHaveLength(4);

      for (const denied of [
        await getTask(otherToken, taskASummary.id),
        await patchTask(otherToken, taskASummary.id, 'task-a-foreign-edit', {
          expectedVersion: 4,
          prompt: 'Intruder prompt.',
        }),
        await previewTask(otherToken, taskASummary.id, {
          expectedVersion: 4,
          prompt: 'Intruder preview.',
        }),
        await getRevision(otherToken, taskASummary.id, taskASummary.currentRevisionId),
        await getJournal(otherToken, taskASummary.id),
      ]) {
        expect(denied.status).toBe(404);
        await expect(denied.json()).resolves.toEqual({ error: 'not_found' });
      }
      const otherList = (await (await listTasks(otherToken)).json()) as {
        tasks: Summary[];
      };
      expect(otherList.tasks).toEqual([]);

      const pageOne = (await (
        await getJournal(freshOwnerToken, taskASummary.id, '?limit=2')
      ).json()) as {
        entries: Array<{
          id: string;
          version: number;
          taskId: string;
          taskRevisionId: string;
          action: string;
        }>;
        nextCursor: string | null;
      };
      expect(pageOne.entries).toHaveLength(2);
      expect(pageOne.nextCursor).toBe(pageOne.entries[1]?.id);
      const pageTwo = (await (
        await getJournal(ownerToken, taskASummary.id, `?limit=2&cursor=${pageOne.nextCursor}`)
      ).json()) as typeof pageOne;
      expect(pageTwo.entries).toHaveLength(2);
      expect(pageTwo.nextCursor).toBeNull();
      expect(
        [...pageOne.entries, ...pageTwo.entries].every(
          entry =>
            entry.taskId === taskASummary.id &&
            entry.taskRevisionId.length > 0 &&
            ['create_task', 'revise_task'].includes(entry.action)
        )
      ).toBe(true);
      const fullJournal = JSON.stringify([...pageOne.entries, ...pageTwo.entries]);
      for (const secret of [
        'Task A original prompt.',
        'Task A edit one prompt.',
        'Task A edit two prompt.',
        'Task A unit text.',
        'content/',
        'https://',
      ]) {
        expect(fullJournal).not.toContain(secret);
      }
      const journalB = (await (
        await getJournal(freshOwnerToken, taskBSummary.id, '?limit=100')
      ).json()) as { entries: Array<{ id: string }> };
      const wrongCursor = await getJournal(
        freshOwnerToken,
        taskASummary.id,
        `?cursor=${journalB.entries[0]?.id ?? ''}`
      );
      expect(wrongCursor.status).toBe(400);
      await expect(wrongCursor.json()).resolves.toEqual({ error: 'invalid_cursor' });
      const invalidLimit = await getJournal(freshOwnerToken, taskASummary.id, '?limit=0');
      expect(invalidLimit.status).toBe(400);
      await expect(invalidLimit.json()).resolves.toEqual({ error: 'invalid_request' });
    } finally {
      env.restore();
    }
  });

  it('drives versioned task and unit documents through authenticated routes with real PostgreSQL and private Blob staging', async () => {
    const failureText = 'Document content whose upload fails.';
    const baseMemory = memoryStore();
    const store: KFactoryBlobStore = {
      ...baseMemory.store,
      put: async (key, text) => {
        if (text === failureText) throw new Error('Blob write confirmation failed');
        await baseMemory.store.put(key, text);
      },
    };
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const ownerToken = await createDeviceToken(owner);
      const freshOwnerToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherOwner);

      const configurationResult = await createKFactoryConfiguration(db, store, {
        ownerId: personalWorkspace(owner.id),
        actorUserId: owner.id,
        idempotencyKey: 'doc-e2e-config',
        workflow: prdDrivenWorkflow,
      });
      if (configurationResult.status !== 'applied') throw new Error('Expected configuration');
      const pin = {
        configurationId: configurationResult.response.id,
        configurationRevisionId: configurationResult.response.currentRevisionId,
      };
      const createTaskForOwner = async (key: string, unitIds: string[]) => {
        const result = await createKFactoryTask(db, store, {
          ownerId: personalWorkspace(owner.id),
          actorUserId: owner.id,
          idempotencyKey: key,
          input: {
            ...pin,
            prompt: `Task for ${key}.`,
            units: unitIds.map(id => ({ id, description: `Unit ${id}.` })),
          },
        });
        if (result.status !== 'applied') throw new Error('Expected task');
        return result.response;
      };
      const task = await createTaskForOwner('doc-e2e-task', ['A', 'B']);
      const emptyTask = await createTaskForOwner('doc-e2e-empty-task', ['A']);
      const otherTask = await createTaskForOwner('doc-e2e-other-task', ['A']);
      const baselineContentCount = (
        await db
          .select({ id: contentVersions.id })
          .from(contentVersions)
          .where(eq(contentVersions.ownerId, personalWorkspace(owner.id)))
      ).length;

      const collection = await import('@/app/api/kfactory/tasks/[taskId]/documents/route');
      const item = await import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/route');
      const retireRoute =
        await import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/retire/route');
      const revisionRoute =
        await import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/route');
      const downloadRoute =
        await import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/download/route');
      const taskItem = await import('@/app/api/kfactory/tasks/[taskId]/route');
      const journalRoute = await import('@/app/api/kfactory/tasks/[taskId]/journal/route');

      type DocumentSummary = {
        id: string;
        taskId: string;
        scope: 'task' | 'unit';
        unitId: string | null;
        name: string;
        version: number;
        currentRevision: {
          id: string;
          version: number;
          role: string | null;
          mediaType: string;
          createdBy: string;
          createdAt: string;
        };
        retiredAt: string | null;
        createdAt: string;
        updatedAt: string;
      };
      type DocumentRead = DocumentSummary & {
        revisions: Array<{
          id: string;
          version: number;
          role: string | null;
          mediaType: string;
          createdBy: string;
          createdAt: string;
        }>;
        content: string;
      };
      type DocumentRevision = {
        id: string;
        documentId: string;
        taskId: string;
        version: number;
        role: string | null;
        mediaType: string;
        content: string;
        createdBy: string;
        createdAt: string;
      };

      const documentUrl = (taskId: string, suffix = '') =>
        `https://app.kilo.ai/api/kfactory/tasks/${taskId}/documents${suffix}`;
      const headers = (token: string, key?: string) => ({
        authorization: `Bearer ${token}`,
        ...(key !== undefined ? { 'idempotency-key': key } : {}),
      });
      const createDocument = (token: string, taskId: string, key: string, body: unknown) =>
        collection.POST(
          new Request(documentUrl(taskId), {
            method: 'POST',
            headers: { ...headers(token, key), 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          { params: Promise.resolve({ taskId }) }
        );
      const listDocuments = (token: string, taskId: string, query = '') =>
        collection.GET(new Request(`${documentUrl(taskId)}${query}`, { headers: headers(token) }), {
          params: Promise.resolve({ taskId }),
        });
      const getDocument = (token: string, taskId: string, documentId: string) =>
        item.GET(new Request(documentUrl(taskId, `/${documentId}`), { headers: headers(token) }), {
          params: Promise.resolve({ taskId, documentId }),
        });
      const reviseDocument = (
        token: string,
        taskId: string,
        documentId: string,
        key: string,
        body: unknown
      ) =>
        item.PATCH(
          new Request(documentUrl(taskId, `/${documentId}`), {
            method: 'PATCH',
            headers: { ...headers(token, key), 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          { params: Promise.resolve({ taskId, documentId }) }
        );
      const retireDocument = (
        token: string,
        taskId: string,
        documentId: string,
        key: string,
        body: unknown
      ) =>
        retireRoute.POST(
          new Request(documentUrl(taskId, `/${documentId}/retire`), {
            method: 'POST',
            headers: { ...headers(token, key), 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
          { params: Promise.resolve({ taskId, documentId }) }
        );
      const getRevision = (token: string, taskId: string, documentId: string, revisionId: string) =>
        revisionRoute.GET(
          new Request(documentUrl(taskId, `/${documentId}/revisions/${revisionId}`), {
            headers: headers(token),
          }),
          { params: Promise.resolve({ taskId, documentId, revisionId }) }
        );
      const downloadRevision = (
        token: string,
        taskId: string,
        documentId: string,
        revisionId: string,
        method: 'GET' | 'HEAD' = 'GET'
      ) =>
        downloadRoute[method](
          new Request(documentUrl(taskId, `/${documentId}/revisions/${revisionId}/download`), {
            method,
            headers: headers(token),
          }),
          { params: Promise.resolve({ taskId, documentId, revisionId }) }
        );
      const getTask = (token: string, taskId: string) =>
        taskItem.GET(
          new Request(`https://app.kilo.ai/api/kfactory/tasks/${taskId}`, {
            headers: headers(token),
          }),
          { params: Promise.resolve({ taskId }) }
        );
      const getJournal = (token: string, taskId: string, query = '') =>
        journalRoute.GET(
          new Request(`https://app.kilo.ai/api/kfactory/tasks/${taskId}/journal${query}`, {
            headers: headers(token),
          }),
          { params: Promise.resolve({ taskId }) }
        );

      const documentA = await createDocument(ownerToken, task.id, 'doc-create-prd', {
        name: 'docs/prd.md',
        role: 'prd',
        mediaType: 'text/markdown',
        content: '# PRD\n\nПривет, мир.\n',
      });
      expect(documentA.status).toBe(201);
      const prdSummary = (await documentA.json()) as DocumentSummary;
      expect(prdSummary).toMatchObject({
        taskId: task.id,
        scope: 'task',
        unitId: null,
        name: 'docs/prd.md',
        version: 1,
        currentRevision: { version: 1, role: 'prd', mediaType: 'text/markdown' },
        retiredAt: null,
      });
      expect(prdSummary).not.toHaveProperty('content');
      expect(JSON.stringify(prdSummary)).not.toContain('Привет');

      const yamlResponse = await createDocument(ownerToken, task.id, 'doc-create-yaml', {
        name: 'contract.yaml',
        unitId: 'A',
        role: 'contract',
        mediaType: 'application/yaml',
        content: 'openapi: 3.1.0\ninfo:\n  title: Contract\n',
      });
      expect(yamlResponse.status).toBe(201);
      const yamlSummary = (await yamlResponse.json()) as DocumentSummary;
      expect(yamlSummary).toMatchObject({
        scope: 'unit',
        unitId: 'A',
        currentRevision: { role: 'contract', mediaType: 'application/yaml' },
      });
      const jsonResponse = await createDocument(ownerToken, task.id, 'doc-create-json', {
        name: 'data/config.json',
        mediaType: 'application/json',
        content: '{"version":1,"enabled":true}',
      });
      expect(jsonResponse.status).toBe(201);
      const jsonSummary = (await jsonResponse.json()) as DocumentSummary;
      const freeTextOriginal = 'Validation note:\nall checks passed.\n';
      const textResponse = await createDocument(ownerToken, task.id, 'doc-create-text', {
        name: 'validation.txt',
        unitId: 'B',
        role: 'validation-note',
        content: freeTextOriginal,
      });
      expect(textResponse.status).toBe(201);
      const textSummary = (await textResponse.json()) as DocumentSummary;
      expect(textSummary.currentRevision.mediaType).toBe('text/plain');

      const emptyTaskResponse = await getTask(freshOwnerToken, emptyTask.id);
      expect(emptyTaskResponse.status).toBe(200);
      const emptyTaskRead = (await emptyTaskResponse.json()) as { prompt: string };
      expect(emptyTaskRead.prompt).toBe('Task for doc-e2e-empty-task.');
      await expect((await listDocuments(freshOwnerToken, emptyTask.id)).json()).resolves.toEqual({
        documents: [],
        nextCursor: null,
      });
      await expect(
        (await listDocuments(freshOwnerToken, emptyTask.id, '?unitId=A')).json()
      ).resolves.toEqual({ documents: [], nextCursor: null });
      expect((await getTask(freshOwnerToken, task.id)).status).toBe(200);

      const listPageOne = (await (await listDocuments(ownerToken, task.id, '?limit=2')).json()) as {
        documents: DocumentSummary[];
        nextCursor: string | null;
      };
      expect(listPageOne.documents.map(entry => entry.name)).toEqual([
        'contract.yaml',
        'data/config.json',
      ]);
      expect(listPageOne.nextCursor).toBe(listPageOne.documents[1]?.id);
      const listPageTwo = (await (
        await listDocuments(ownerToken, task.id, `?limit=2&cursor=${listPageOne.nextCursor}`)
      ).json()) as typeof listPageOne;
      expect(listPageTwo.documents.map(entry => entry.name)).toEqual([
        'docs/prd.md',
        'validation.txt',
      ]);
      expect(listPageTwo.nextCursor).toBeNull();
      await expect(
        (await listDocuments(freshOwnerToken, task.id, '?unitId=A')).json()
      ).resolves.toEqual({
        documents: [yamlSummary],
        nextCursor: null,
      });
      await expect(
        (await listDocuments(freshOwnerToken, task.id, '?role=prd')).json()
      ).resolves.toEqual({
        documents: [prdSummary],
        nextCursor: null,
      });

      const cursorCases: Array<{
        token: string;
        taskId: string;
        query: string;
        status: number;
        error: string;
      }> = [
        {
          token: freshOwnerToken,
          taskId: otherTask.id,
          query: `?cursor=${listPageOne.nextCursor}`,
          status: 400,
          error: 'invalid_cursor',
        },
        {
          token: freshOwnerToken,
          taskId: emptyTask.id,
          query: `?cursor=${listPageOne.nextCursor}`,
          status: 400,
          error: 'invalid_cursor',
        },
        {
          token: freshOwnerToken,
          taskId: task.id,
          query: `?unitId=B&cursor=${prdSummary.id}`,
          status: 400,
          error: 'invalid_cursor',
        },
        {
          token: freshOwnerToken,
          taskId: task.id,
          query: `?role=contract&cursor=${prdSummary.id}`,
          status: 400,
          error: 'invalid_cursor',
        },
        {
          token: freshOwnerToken,
          taskId: task.id,
          query: `?status=retired&cursor=${prdSummary.id}`,
          status: 400,
          error: 'invalid_cursor',
        },
        {
          token: freshOwnerToken,
          taskId: task.id,
          query: '?cursor=not-a-uuid',
          status: 400,
          error: 'invalid_cursor',
        },
        {
          token: freshOwnerToken,
          taskId: task.id,
          query: '?limit=0',
          status: 400,
          error: 'invalid_request',
        },
        {
          token: freshOwnerToken,
          taskId: task.id,
          query: '?status=deleted',
          status: 400,
          error: 'invalid_request',
        },
        {
          token: freshOwnerToken,
          taskId: emptyTask.id,
          query: '?unitId=missing',
          status: 404,
          error: 'not_found',
        },
      ];
      for (const cursorCase of cursorCases) {
        const response = await listDocuments(cursorCase.token, cursorCase.taskId, cursorCase.query);
        expect(response.status).toBe(cursorCase.status);
        await expect(response.json()).resolves.toEqual({ error: cursorCase.error });
      }

      const prdOriginal = '# PRD\n\nПривет, мир.\n';
      const prdUpdated = '# PRD\n\nRevised private body.\n';
      const prdReviseResponse = await reviseDocument(
        ownerToken,
        task.id,
        prdSummary.id,
        'doc-revise-prd',
        { expectedVersion: 1, content: prdUpdated }
      );
      expect(prdReviseResponse.status).toBe(200);
      const prdV2 = (await prdReviseResponse.json()) as DocumentSummary;
      expect(prdV2).toMatchObject({
        version: 2,
        currentRevision: { version: 2, role: 'prd', mediaType: 'text/markdown' },
      });
      const freshPrdReadResponse = await getDocument(freshOwnerToken, task.id, prdSummary.id);
      expect(freshPrdReadResponse.status).toBe(200);
      const freshPrdRead = (await freshPrdReadResponse.json()) as DocumentRead;
      expect(freshPrdRead).toMatchObject({
        version: 2,
        content: prdUpdated,
        retiredAt: null,
      });
      expect(freshPrdRead.revisions.map(entry => entry.version)).toEqual([1, 2]);
      const oldPrdRevision = (await (
        await getRevision(freshOwnerToken, task.id, prdSummary.id, prdSummary.currentRevision.id)
      ).json()) as DocumentRevision;
      expect(oldPrdRevision.content).toBe(prdOriginal);
      const newPrdRevision = (await (
        await getRevision(freshOwnerToken, task.id, prdSummary.id, prdV2.currentRevision.id)
      ).json()) as DocumentRevision;
      expect(newPrdRevision.content).toBe(prdUpdated);
      const oldDownload = await downloadRevision(
        freshOwnerToken,
        task.id,
        prdSummary.id,
        prdSummary.currentRevision.id
      );
      expect(oldDownload.status).toBe(200);
      expect(oldDownload.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
      expect(oldDownload.headers.get('content-disposition')).toBe('attachment; filename="prd.md"');
      expect(oldDownload.headers.get('cache-control')).toBe('private, no-store');
      expect(oldDownload.headers.get('x-content-type-options')).toBe('nosniff');
      expect(Buffer.from(await oldDownload.arrayBuffer())).toEqual(
        Buffer.from(prdOriginal, 'utf8')
      );
      const newDownload = await downloadRevision(
        freshOwnerToken,
        task.id,
        prdSummary.id,
        prdV2.currentRevision.id
      );
      expect(Buffer.from(await newDownload.arrayBuffer())).toEqual(Buffer.from(prdUpdated, 'utf8'));
      const headDownload = await downloadRevision(
        freshOwnerToken,
        task.id,
        prdSummary.id,
        prdV2.currentRevision.id,
        'HEAD'
      );
      expect(headDownload.status).toBe(200);
      expect(headDownload.headers.get('content-disposition')).toBe('attachment; filename="prd.md"');
      await expect(headDownload.text()).resolves.toBe('');

      const yamlUpdated = 'openapi: 3.1.0\ninfo:\n  title: Revised contract\n';
      const yamlV2 = (await (
        await reviseDocument(ownerToken, task.id, yamlSummary.id, 'doc-revise-yaml', {
          expectedVersion: 1,
          content: yamlUpdated,
        })
      ).json()) as DocumentSummary;
      expect(yamlV2).toMatchObject({
        version: 2,
        currentRevision: { role: 'contract', mediaType: 'application/yaml' },
      });
      const jsonUpdated = '{"version":2,"enabled":false}';
      const jsonV2 = (await (
        await reviseDocument(ownerToken, task.id, jsonSummary.id, 'doc-revise-json', {
          expectedVersion: 1,
          content: jsonUpdated,
        })
      ).json()) as DocumentSummary;
      expect(jsonV2).toMatchObject({ version: 2 });
      const freeTextUpdated = 'Validation note:\nrerun completed.\n';
      const textV2 = (await (
        await reviseDocument(ownerToken, task.id, textSummary.id, 'doc-revise-text', {
          expectedVersion: 1,
          content: freeTextUpdated,
        })
      ).json()) as DocumentSummary;
      expect(textV2.currentRevision).toMatchObject({
        version: 2,
        role: 'validation-note',
        mediaType: 'text/plain',
      });

      const replayCreateBody = { name: 'replay.txt', content: 'Replay body.' };
      const replayCreateFirst = await createDocument(
        ownerToken,
        task.id,
        'doc-replay-create',
        replayCreateBody
      );
      expect(replayCreateFirst.status).toBe(201);
      const replayCreateSummary = (await replayCreateFirst.json()) as DocumentSummary;
      const replayCreateSecond = await createDocument(
        ownerToken,
        task.id,
        'doc-replay-create',
        replayCreateBody
      );
      expect(replayCreateSecond.status).toBe(200);
      await expect(replayCreateSecond.json()).resolves.toEqual(replayCreateSummary);
      const replayCreateConflict = await createDocument(ownerToken, task.id, 'doc-replay-create', {
        ...replayCreateBody,
        content: 'Changed replay body.',
      });
      expect(replayCreateConflict.status).toBe(409);
      await expect(replayCreateConflict.json()).resolves.toEqual({
        error: 'idempotency_conflict',
      });

      const prdV3Content = '# PRD\n\nIdempotent third revision.\n';
      const prdV3Response = await reviseDocument(
        ownerToken,
        task.id,
        prdSummary.id,
        'doc-revise-idempotent',
        {
          expectedVersion: 2,
          content: prdV3Content,
        }
      );
      expect(prdV3Response.status).toBe(200);
      const prdV3 = (await prdV3Response.json()) as DocumentSummary;
      const prdV3Replay = await reviseDocument(
        ownerToken,
        task.id,
        prdSummary.id,
        'doc-revise-idempotent',
        { expectedVersion: 2, content: prdV3Content }
      );
      expect(prdV3Replay.status).toBe(200);
      await expect(prdV3Replay.json()).resolves.toEqual(prdV3);
      const prdAfterReplay = (await (
        await getDocument(freshOwnerToken, task.id, prdSummary.id)
      ).json()) as DocumentRead;
      expect(prdAfterReplay.version).toBe(3);
      expect(prdAfterReplay.revisions.map(entry => entry.version)).toEqual([1, 2, 3]);
      const prdReplayConflict = await reviseDocument(
        ownerToken,
        task.id,
        prdSummary.id,
        'doc-revise-idempotent',
        { expectedVersion: 2, content: 'Different idempotent content.' }
      );
      expect(prdReplayConflict.status).toBe(409);
      await expect(prdReplayConflict.json()).resolves.toEqual({
        error: 'idempotency_conflict',
      });

      const retireResponse = await retireDocument(
        ownerToken,
        task.id,
        textSummary.id,
        'doc-retire-text',
        { expectedVersion: 2 }
      );
      expect(retireResponse.status).toBe(200);
      const retiredText = (await retireResponse.json()) as DocumentSummary;
      expect(retiredText).toMatchObject({
        id: textSummary.id,
        version: 3,
        retiredAt: expect.any(String),
        currentRevision: { id: textV2.currentRevision.id, version: 2 },
      });
      const retireReplay = await retireDocument(
        ownerToken,
        task.id,
        textSummary.id,
        'doc-retire-text',
        { expectedVersion: 2 }
      );
      expect(retireReplay.status).toBe(200);
      await expect(retireReplay.json()).resolves.toEqual(retiredText);
      const retireConflict = await retireDocument(
        ownerToken,
        task.id,
        textSummary.id,
        'doc-retire-text',
        { expectedVersion: 1 }
      );
      expect(retireConflict.status).toBe(409);
      await expect(retireConflict.json()).resolves.toEqual({ error: 'idempotency_conflict' });

      const listedActive = (await (
        await listDocuments(freshOwnerToken, task.id, '?limit=100')
      ).json()) as { documents: DocumentSummary[] };
      expect(listedActive.documents.some(entry => entry.id === textSummary.id)).toBe(false);
      const listedRetired = (await (
        await listDocuments(freshOwnerToken, task.id, '?status=retired')
      ).json()) as { documents: DocumentSummary[] };
      expect(listedRetired.documents).toEqual([retiredText]);
      const listedAll = (await (
        await listDocuments(freshOwnerToken, task.id, '?status=all&limit=100')
      ).json()) as { documents: DocumentSummary[] };
      expect(listedAll.documents.some(entry => entry.id === textSummary.id)).toBe(true);
      const retiredRead = (await (
        await getDocument(freshOwnerToken, task.id, textSummary.id)
      ).json()) as DocumentRead;
      expect(retiredRead).toMatchObject({
        version: 3,
        retiredAt: retiredText.retiredAt,
        content: freeTextUpdated,
      });
      const retiredOldDownload = await downloadRevision(
        freshOwnerToken,
        task.id,
        textSummary.id,
        textSummary.currentRevision.id
      );
      expect(Buffer.from(await retiredOldDownload.arrayBuffer())).toEqual(
        Buffer.from(freeTextOriginal, 'utf8')
      );
      const retiredNewDownload = await downloadRevision(
        freshOwnerToken,
        task.id,
        textSummary.id,
        textV2.currentRevision.id
      );
      expect(Buffer.from(await retiredNewDownload.arrayBuffer())).toEqual(
        Buffer.from(freeTextUpdated, 'utf8')
      );
      const retiredRevise = await reviseDocument(
        ownerToken,
        task.id,
        textSummary.id,
        'doc-retire-revise',
        { expectedVersion: 3, content: 'Should not apply.' }
      );
      expect(retiredRevise.status).toBe(409);
      await expect(retiredRevise.json()).resolves.toEqual({ error: 'document_retired' });
      const retiredAgain = await retireDocument(
        ownerToken,
        task.id,
        textSummary.id,
        'doc-retire-again',
        { expectedVersion: 3 }
      );
      expect(retiredAgain.status).toBe(409);
      await expect(retiredAgain.json()).resolves.toEqual({ error: 'document_retired' });

      const failedRevise = await reviseDocument(
        ownerToken,
        task.id,
        prdSummary.id,
        'doc-fail-revise',
        { expectedVersion: 3, content: failureText }
      );
      expect(failedRevise.status).toBe(503);
      await expect(failedRevise.json()).resolves.toEqual({ error: 'unavailable' });
      const prdAfterFailure = (await (
        await getDocument(freshOwnerToken, task.id, prdSummary.id)
      ).json()) as DocumentRead;
      expect(prdAfterFailure).toMatchObject({ version: 3, content: prdV3Content });
      expect(prdAfterFailure.revisions).toHaveLength(3);
      expect([...baseMemory.objects.values()]).not.toContain(failureText);
      const recoveredRevise = await reviseDocument(
        ownerToken,
        task.id,
        prdSummary.id,
        'doc-recover-revise',
        { expectedVersion: 3, content: '# PRD\n\nRecovered revision.\n' }
      );
      expect(recoveredRevise.status).toBe(200);
      const prdRecovered = (await recoveredRevise.json()) as DocumentSummary;
      expect(prdRecovered.version).toBe(4);

      const [raceResponseA, raceResponseB] = await Promise.all([
        reviseDocument(ownerToken, task.id, jsonSummary.id, 'doc-race-a', {
          expectedVersion: 2,
          content: '{"version":2,"race":"a"}',
        }),
        reviseDocument(ownerToken, task.id, jsonSummary.id, 'doc-race-b', {
          expectedVersion: 2,
          content: '{"version":2,"race":"b"}',
        }),
      ]);
      const raceStatuses = [raceResponseA.status, raceResponseB.status].sort();
      expect(raceStatuses).toEqual([200, 409]);
      const staleResponse = raceResponseA.status === 409 ? raceResponseA : raceResponseB;
      await expect(staleResponse.json()).resolves.toEqual({ error: 'stale_version' });
      const winnerResponse = raceResponseA.status === 200 ? raceResponseA : raceResponseB;
      const jsonWinner = (await winnerResponse.json()) as DocumentSummary;
      const jsonRaceRead = (await (
        await getDocument(freshOwnerToken, task.id, jsonSummary.id)
      ).json()) as DocumentRead;
      expect(jsonRaceRead).toMatchObject({
        version: 3,
        currentRevision: { id: jsonWinner.currentRevision.id, version: 3 },
      });
      expect(jsonRaceRead.revisions.map(entry => entry.version)).toEqual([1, 2, 3]);
      expect(
        await (
          await getRevision(
            freshOwnerToken,
            task.id,
            jsonSummary.id,
            jsonSummary.currentRevision.id
          )
        ).json()
      ).toMatchObject({ content: '{"version":1,"enabled":true}' });

      const forbiddenRequests = [
        listDocuments(otherToken, task.id),
        createDocument(otherToken, task.id, 'doc-foreign-create', {
          name: 'foreign.txt',
          content: 'Denied.',
        }),
        getDocument(otherToken, task.id, prdSummary.id),
        reviseDocument(otherToken, task.id, prdSummary.id, 'doc-foreign-revise', {
          expectedVersion: prdRecovered.version,
          content: 'Denied.',
        }),
        retireDocument(otherToken, task.id, prdSummary.id, 'doc-foreign-retire', {
          expectedVersion: prdRecovered.version,
        }),
        getRevision(otherToken, task.id, prdSummary.id, prdRecovered.currentRevision.id),
        downloadRevision(otherToken, task.id, prdSummary.id, prdRecovered.currentRevision.id),
        downloadRevision(
          otherToken,
          task.id,
          prdSummary.id,
          prdRecovered.currentRevision.id,
          'HEAD'
        ),
      ];
      for (const response of await Promise.all(forbiddenRequests)) {
        expect(response.status).toBe(404);
      }
      for (const response of [
        await getDocument(freshOwnerToken, otherTask.id, prdSummary.id),
        await reviseDocument(freshOwnerToken, otherTask.id, prdSummary.id, 'wrong-task-revise', {
          expectedVersion: prdRecovered.version,
          content: 'Wrong task.',
        }),
        await retireDocument(freshOwnerToken, otherTask.id, prdSummary.id, 'wrong-task-retire', {
          expectedVersion: prdRecovered.version,
        }),
        await getRevision(
          freshOwnerToken,
          otherTask.id,
          prdSummary.id,
          prdSummary.currentRevision.id
        ),
        await downloadRevision(
          freshOwnerToken,
          otherTask.id,
          prdSummary.id,
          prdSummary.currentRevision.id
        ),
        await downloadRevision(
          freshOwnerToken,
          otherTask.id,
          textSummary.id,
          textSummary.currentRevision.id,
          'HEAD'
        ),
        await getRevision(freshOwnerToken, task.id, prdSummary.id, yamlSummary.currentRevision.id),
        await downloadRevision(
          freshOwnerToken,
          task.id,
          prdSummary.id,
          yamlSummary.currentRevision.id
        ),
      ]) {
        expect(response.status).toBe(404);
      }

      const journalResponse = await getJournal(freshOwnerToken, task.id, '?limit=100');
      expect(journalResponse.status).toBe(200);
      const journal = (await journalResponse.json()) as {
        entries: Array<{
          action: string;
          documentId?: string;
          documentRevisionId?: string;
          version?: number;
        }>;
        nextCursor: string | null;
      };
      const documentEntries = journal.entries.filter(entry => entry.documentId !== undefined);
      expect(documentEntries.length).toBeGreaterThanOrEqual(12);
      const knownDocumentIds = new Set([
        prdSummary.id,
        yamlSummary.id,
        jsonSummary.id,
        textSummary.id,
        replayCreateSummary.id,
      ]);
      expect(
        documentEntries.every(
          entry =>
            ['create_document', 'revise_document', 'retire_document'].includes(entry.action) &&
            entry.documentId !== undefined &&
            knownDocumentIds.has(entry.documentId)
        )
      ).toBe(true);
      expect(
        documentEntries.some(
          entry => entry.action === 'retire_document' && entry.documentRevisionId === undefined
        )
      ).toBe(true);
      const serializedJournal = JSON.stringify(journal.entries);
      const contentRows = await db
        .select({ id: contentVersions.id, state: contentVersions.state })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, personalWorkspace(owner.id)));
      expect(contentRows).toHaveLength(baselineContentCount + 12);
      expect(contentRows.every(row => row.state === 'ready')).toBe(true);
      for (const secret of [
        prdOriginal,
        prdUpdated,
        prdV3Content,
        yamlUpdated,
        '{"version":2,"enabled":false}',
        freeTextOriginal,
        freeTextUpdated,
        failureText,
        'content/',
        'https://',
      ]) {
        expect(serializedJournal).not.toContain(secret);
      }
      for (const row of contentRows) {
        expect(serializedJournal).not.toContain(row.id);
      }

      const finalPrdDownload = await downloadRevision(
        freshOwnerToken,
        task.id,
        prdSummary.id,
        prdRecovered.currentRevision.id
      );
      expect(Buffer.from(await finalPrdDownload.arrayBuffer())).toEqual(
        Buffer.from('# PRD\n\nRecovered revision.\n', 'utf8')
      );
      const finalEmptyTask = await getTask(freshOwnerToken, emptyTask.id);
      expect(finalEmptyTask.status).toBe(200);
      await expect((await listDocuments(freshOwnerToken, emptyTask.id)).json()).resolves.toEqual({
        documents: [],
        nextCursor: null,
      });
    } finally {
      env.restore();
    }
  });

  it('keeps outline milestone files separate from task, unit and other milestone files through the API', async () => {
    const { store, objects } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const access = { is_admin: true, can_access_factory: true };
      const owner = await insertTestUser(access);
      const token = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(await insertTestUser(access));
      const config = await createKFactoryConfiguration(db, store, {
        ownerId: personalWorkspace(owner.id),
        actorUserId: owner.id,
        idempotencyKey: 'milestone-config',
        workflow: prdDrivenWorkflow,
      });
      if (config.status !== 'applied') throw new Error('Expected configuration');
      const tasks = await import('@/app/api/kfactory/tasks/route');
      const taskUrl = 'https://app.kilo.ai/api/kfactory/tasks';
      const task = await tasks.POST(
        kfactoryApiRequest(token, taskUrl, {
          method: 'POST',
          idempotencyKey: 'milestone-task',
          body: {
            configurationId: config.response.id,
            configurationRevisionId: config.response.currentRevisionId,
            prompt: 'Plan two milestones.',
            milestones: [
              { id: 'A', outline: true },
              { id: 'B', plan: 'Build.' },
            ],
            units: [{ id: 'A', milestoneId: 'B', description: 'Build unit.' }],
          },
        })
      );
      expect(task.status).toBe(201);
      const { id: taskId } = z.object({ id: z.uuid() }).parse(await task.json());
      const base = `${taskUrl}/${taskId}`;
      const url = `${base}/documents`;
      const context = { params: Promise.resolve({ taskId }) };
      const collection = await import('@/app/api/kfactory/tasks/[taskId]/documents/route');
      const create = (idempotencyKey: string, body: unknown, bearer = token) =>
        collection.POST(
          kfactoryApiRequest(bearer, url, { method: 'POST', idempotencyKey, body }),
          context
        );
      const list = (query = '', bearer = token) =>
        collection.GET(kfactoryApiRequest(bearer, `${url}${query}`), context);
      const createSummary = async (key: string, body: unknown) => {
        const response = await create(key, body);
        expect(response.status).toBe(201);
        return kfactoryDocumentSummarySchema.parse(await response.json());
      };
      const expectPage = async (
        query: string,
        documents: KFactoryDocumentSummary[],
        nextCursor: string | null = null
      ) => {
        const response = await list(query);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ documents, nextCursor });
      };
      const expectError = async (response: Response, status: number, error: string) => {
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({ error });
      };
      const file = {
        name: 'docs/plan.md',
        content: 'Outline plan.',
        role: 'prd',
        milestoneId: 'A',
      };
      const before = objects.size;
      for (const milestoneId of ['', 'bad/id', 'x'.repeat(101)]) {
        await expectError(
          await create('invalid', { ...file, milestoneId }),
          400,
          'invalid_request'
        );
        await expectError(await list(`?milestoneId=${milestoneId}`), 400, 'invalid_request');
      }
      await expectError(
        await create('unknown', { ...file, milestoneId: 'missing' }),
        400,
        'invalid_request'
      );
      await expectError(await list('?milestoneId=missing'), 404, 'not_found');
      await expectError(await create('mixed', { ...file, unitId: 'A' }), 400, 'invalid_request');
      await expectError(await list('?milestoneId=A&unitId=A'), 400, 'invalid_request');
      await expectError(await create('foreign', file, otherToken), 404, 'not_found');
      await expectError(await list('?milestoneId=A', otherToken), 404, 'not_found');
      expect(objects.size).toBe(before);

      const outline = await createSummary('outline', file);
      const scope = { scope: 'milestone', milestoneId: 'A', unitId: null };
      expect(outline).toMatchObject({ ...scope, name: file.name, taskId, version: 1 });
      await expectError(
        await create('outline', { ...file, milestoneId: 'B' }),
        409,
        'idempotency_conflict'
      );
      await expectError(await create('duplicate', file), 409, 'name_conflict');
      const transitions = await import('@/app/api/kfactory/tasks/[taskId]/transitions/route');
      const state = await transitions.GET(
        kfactoryApiRequest(token, `${base}/transitions`),
        context
      );
      const missing = {
        waitingReasons: [{ conditionId: 'prd-present', reason: 'document_role_missing' }],
      };
      expect(await state.json()).toMatchObject({ task: missing, units: [missing] });
      const artifacts = await import('@/app/api/kfactory/tasks/[taskId]/artifacts/route');
      const publish = await artifacts.POST(
        kfactoryApiRequest(token, `${base}/artifacts`, {
          method: 'POST',
          idempotencyKey: 'publish-outline',
          body: { producerUnitId: 'A', documentRevisionId: outline.currentRevision.id },
        }),
        context
      );
      await expectError(publish, 400, 'invalid_request');

      const sameName = { name: file.name, content: 'Separate plan.' };
      const taskFile = await createSummary('task', sameName);
      const unit = await createSummary('unit', { ...sameName, unitId: 'A' });
      const other = await createSummary('other', { ...file, milestoneId: 'B' });
      const second = await createSummary('second', { ...file, name: 'notes.md' });
      expect(taskFile).not.toHaveProperty('milestoneId');
      expect(unit).not.toHaveProperty('milestoneId');
      expect(await (await list()).json()).toEqual({
        documents: expect.arrayContaining([taskFile, unit, outline, other, second]),
        nextCursor: null,
      });
      await expectPage('?unitId=A', [unit]);
      await expectPage('?milestoneId=B', [other]);
      await expectPage('?milestoneId=A&role=prd&limit=1', [outline], outline.id);
      await expectPage(`?milestoneId=A&cursor=${outline.id}`, [second]);
      await expectError(await list(`?milestoneId=B&cursor=${outline.id}`), 400, 'invalid_cursor');
      await expectError(await list(`?milestoneId=A&cursor=${taskFile.id}`), 400, 'invalid_cursor');

      const item = await import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/route');
      const retire =
        await import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/retire/route');
      const download =
        await import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/download/route');
      const itemUrl = `${url}/${outline.id}`;
      const revisionId = outline.currentRevision.id;
      const params = { params: Promise.resolve({ taskId, documentId: outline.id, revisionId }) };
      const revised = await item.PATCH(
        kfactoryApiRequest(token, itemUrl, {
          method: 'PATCH',
          idempotencyKey: 'revise',
          body: { expectedVersion: 1, content: 'Updated plan.' },
        }),
        params
      );
      expect(await revised.json()).toMatchObject({ ...scope, version: 2 });
      const retired = await retire.POST(
        kfactoryApiRequest(token, `${itemUrl}/retire`, {
          method: 'POST',
          idempotencyKey: 'retire',
          body: { expectedVersion: 2 },
        }),
        params
      );
      const summary = kfactoryDocumentSummarySchema.parse(await retired.json());
      expect(summary).toMatchObject({ ...scope, version: 3, retiredAt: expect.any(String) });
      await expectPage('?milestoneId=A', [second]);
      await expectPage('?milestoneId=A&status=retired', [summary]);
      await expectError(await create('reserved', file), 409, 'name_conflict');
      const replay = await create('outline', { ...file, unitId: null });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual(outline);
      const detail = await item.GET(kfactoryApiRequest(token, itemUrl), params);
      expect(await detail.json()).toEqual({
        ...summary,
        content: 'Updated plan.',
        revisions: [outline.currentRevision, summary.currentRevision],
      });
      const downloadUrl = `${itemUrl}/revisions/${revisionId}/download`;
      expect(
        await (await download.GET(kfactoryApiRequest(token, downloadUrl), params)).text()
      ).toBe(file.content);
      expect((await download.GET(kfactoryApiRequest(otherToken, downloadUrl), params)).status).toBe(
        404
      );
    } finally {
      env.restore();
    }
  });

  it('applies the documented factory_app grants with least privilege', async () => {
    const docs = readFileSync(
      path.resolve(__dirname, '../../../../..', 'docs/kfactory-operations.md'),
      'utf8'
    );
    const block = docs.match(/```sql\n([\s\S]*?)```/);
    if (!block?.[1]) throw new Error('KFactory grants SQL block is missing');
    const role = `factory_app_test_${randomUUID().replaceAll('-', '')}`;
    const statements = block[1]
      .split(';')
      .map(statement => statement.trim())
      .filter(Boolean)
      .filter(statement => !statement.includes('DATABASE'))
      .filter(statement => !statement.includes('SCHEMA public'))
      .map(statement => statement.replaceAll('factory_app', role));
    expect(statements.length).toBeGreaterThan(5);

    await client!.query(`CREATE ROLE ${role} NOLOGIN`);
    try {
      for (const statement of statements) await client!.query(statement);
      await client!.query(`SET ROLE ${role}`);
      try {
        const instructionId = randomUUID();
        const secondInstructionId = randomUUID();
        await client!.query(
          'insert into factory.instruction_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [instructionId, 'grant-owner', `instructions/${instructionId}`]
        );
        await client!.query(
          'insert into factory.instruction_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [secondInstructionId, 'grant-owner', `instructions/${secondInstructionId}`]
        );
        await client!.query(
          "update factory.instruction_versions set state = 'ready' where id = $1",
          [instructionId]
        );
        await client!.query(
          'insert into factory.attempt_instructions (attempt_id, version_id) values ($1, $2)',
          [`attempt-${instructionId}`, instructionId]
        );
        await client!.query(
          'update factory.attempt_instructions set version_id = $1 where attempt_id = $2',
          [secondInstructionId, `attempt-${instructionId}`]
        );
        const deletableInstructionId = randomUUID();
        await client!.query(
          'insert into factory.instruction_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [deletableInstructionId, 'grant-owner', `instructions/${deletableInstructionId}`]
        );
        await client!.query('delete from factory.instruction_versions where id = $1', [
          deletableInstructionId,
        ]);

        const contentId = randomUUID();
        await client!.query(
          'insert into factory.content_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [contentId, 'grant-owner', `content/${contentId}`]
        );
        await client!.query("update factory.content_versions set state = 'ready' where id = $1", [
          contentId,
        ]);
        const content = await client!.query(
          'select object_key from factory.content_versions where id = $1 and owner_id = $2',
          [contentId, 'grant-owner']
        );
        expect(content.rows).toEqual([{ object_key: `content/${contentId}` }]);
        await client!.query('delete from factory.content_versions where id = $1', [contentId]);

        const journalDocumentId = randomUUID();
        const journalDocumentRevisionId = randomUUID();
        const journal = await client!.query(
          `insert into factory.journal
             (owner_id, actor, actor_kind, action, target, outcome, document_id, document_revision_id)
           values ($1, $2, 'user', 'action', 'target', 'ok', $3, $4) returning id`,
          ['grant-owner', 'grant-owner', journalDocumentId, journalDocumentRevisionId]
        );
        expect(journal.rows).toHaveLength(1);
        await client!.query('select id from factory.journal where owner_id = $1', ['grant-owner']);

        await client!.query(
          `insert into factory.idempotency_records (owner_id, scope, key, request_hash)
           values ($1, 'scope', 'key', $2)`,
          ['grant-owner', 'a'.repeat(64)]
        );
        await client!.query(
          `update factory.idempotency_records set response = '{"ok":true}'::jsonb
           where owner_id = $1 and scope = 'scope' and key = 'key'`,
          ['grant-owner']
        );

        const configurationId = randomUUID();
        const revisionId = randomUUID();
        const promptContentId = randomUUID();
        const skillContentId = randomUUID();
        await client!.query(
          'insert into factory.content_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [promptContentId, 'grant-owner', `content/${promptContentId}`]
        );
        await client!.query("update factory.content_versions set state = 'ready' where id = $1", [
          promptContentId,
        ]);
        await client!.query(
          'insert into factory.content_versions (id, owner_id, object_key) values ($1, $2, $3)',
          [skillContentId, 'grant-owner', `content/${skillContentId}`]
        );
        await client!.query("update factory.content_versions set state = 'ready' where id = $1", [
          skillContentId,
        ]);
        await client!.query('begin');
        await client!.query(
          `insert into factory.configurations (id, owner_id, version, current_revision_id)
           values ($1, 'grant-owner', 1, $2)`,
          [configurationId, revisionId]
        );
        await client!.query(
          `insert into factory.configuration_revisions (id, configuration_id, version, prompt_content_id, workflow)
           values ($1, $2, 1, $3, $4::jsonb)`,
          [revisionId, configurationId, promptContentId, JSON.stringify(quickFixWorkflow)]
        );
        await client!.query(
          `insert into factory.configuration_revision_skills (revision_id, name, content_id)
           values ($1, 'planning', $2)`,
          [revisionId, skillContentId]
        );
        await client!.query(
          `update factory.configurations
           set version = 2, current_revision_id = $1, updated_at = now()
           where id = $2`,
          [revisionId, configurationId]
        );
        await client!.query('commit');
        const configurations = await client!.query(
          'select id, version, current_revision_id from factory.configurations where owner_id = $1',
          ['grant-owner']
        );
        expect(configurations.rows).toEqual([
          { id: configurationId, version: 2, current_revision_id: revisionId },
        ]);
        const revisions = await client!.query(
          'select id, prompt_content_id, workflow from factory.configuration_revisions where configuration_id = $1',
          [configurationId]
        );
        expect(revisions.rows).toEqual([
          { id: revisionId, prompt_content_id: promptContentId, workflow: quickFixWorkflow },
        ]);
        const skills = await client!.query(
          'select name, content_id from factory.configuration_revision_skills where revision_id = $1',
          [revisionId]
        );
        expect(skills.rows).toEqual([{ name: 'planning', content_id: skillContentId }]);

        const taskContentIds = Array.from({ length: 5 }, () => randomUUID());
        for (const taskContentId of taskContentIds) {
          await client!.query(
            'insert into factory.content_versions (id, owner_id, object_key) values ($1, $2, $3)',
            [taskContentId, 'grant-owner', `content/${taskContentId}`]
          );
          await client!.query("update factory.content_versions set state = 'ready' where id = $1", [
            taskContentId,
          ]);
        }
        const documentContentIds = Array.from({ length: 2 }, () => randomUUID());
        for (const documentContentId of documentContentIds) {
          await client!.query(
            'insert into factory.content_versions (id, owner_id, object_key) values ($1, $2, $3)',
            [documentContentId, 'grant-owner', `content/${documentContentId}`]
          );
          await client!.query("update factory.content_versions set state = 'ready' where id = $1", [
            documentContentId,
          ]);
        }
        const taskId = randomUUID();
        const taskRevisionId = randomUUID();
        const secondTaskRevisionId = randomUUID();
        const [taskPromptContentId, planContentId, exitContentId, unitContentId, labelContentId] =
          taskContentIds;
        await client!.query('begin');
        await client!.query(
          `insert into factory.tasks (id, owner_id, version, current_revision_id)
           values ($1, 'grant-owner', 1, $2)`,
          [taskId, taskRevisionId]
        );
        await client!.query(
          `insert into factory.task_revisions
             (id, task_id, version, prompt_content_id, configuration_id, configuration_revision_id)
           values ($1, $2, 1, $3, $4, $5)`,
          [taskRevisionId, taskId, taskPromptContentId, configurationId, revisionId]
        );
        await client!.query(
          `insert into factory.task_revision_milestones
             (revision_id, milestone_id, position, plan_content_id, exit_criteria_content_id, outline)
           values ($1, 'm1', 0, $2, $3, false)`,
          [taskRevisionId, planContentId, exitContentId]
        );
        await client!.query(
          `insert into factory.task_revision_units
             (revision_id, unit_id, milestone_id, position, description_content_id)
           values ($1, 'A', 'm1', 0, $2), ($1, 'B', 'm1', 1, $2)`,
          [taskRevisionId, unitContentId]
        );
        await client!.query(
          `insert into factory.task_revision_unit_conditions
             (revision_id, unit_id, position, condition, prerequisite_unit_id, prerequisite_state)
           values ($1, 'B', 0, 'builtin:work_item_state', 'A', 'done')`,
          [taskRevisionId]
        );
        await client!.query(
          `insert into factory.task_revision_unit_checklist
             (revision_id, unit_id, checklist_item_id, position, label_content_id)
           values ($1, 'A', 'c1', 0, $2)`,
          [taskRevisionId, labelContentId]
        );
        await client!.query(
          `insert into factory.task_revisions
             (id, task_id, version, prompt_content_id, configuration_id, configuration_revision_id)
           values ($1, $2, 2, $3, $4, $5)`,
          [secondTaskRevisionId, taskId, taskPromptContentId, configurationId, revisionId]
        );
        await client!.query(
          `update factory.tasks
           set version = 2, current_revision_id = $1, updated_at = now()
           where id = $2`,
          [secondTaskRevisionId, taskId]
        );
        await client!.query('commit');
        const tasks = await client!.query(
          'select id, version, current_revision_id from factory.tasks where owner_id = $1',
          ['grant-owner']
        );
        expect(tasks.rows).toEqual([
          { id: taskId, version: 2, current_revision_id: secondTaskRevisionId },
        ]);
        const taskRevisionsRows = await client!.query(
          'select id, prompt_content_id from factory.task_revisions where task_id = $1 order by version',
          [taskId]
        );
        expect(taskRevisionsRows.rows).toEqual([
          { id: taskRevisionId, prompt_content_id: taskPromptContentId },
          { id: secondTaskRevisionId, prompt_content_id: taskPromptContentId },
        ]);
        const taskMilestones = await client!.query(
          'select milestone_id, plan_content_id from factory.task_revision_milestones where revision_id = $1',
          [taskRevisionId]
        );
        expect(taskMilestones.rows).toEqual([
          { milestone_id: 'm1', plan_content_id: planContentId },
        ]);
        const taskUnits = await client!.query(
          'select unit_id, description_content_id from factory.task_revision_units where revision_id = $1 order by position',
          [taskRevisionId]
        );
        expect(taskUnits.rows).toEqual([
          { unit_id: 'A', description_content_id: unitContentId },
          { unit_id: 'B', description_content_id: unitContentId },
        ]);
        const taskConditions = await client!.query(
          'select unit_id, prerequisite_unit_id from factory.task_revision_unit_conditions where revision_id = $1',
          [taskRevisionId]
        );
        expect(taskConditions.rows).toEqual([{ unit_id: 'B', prerequisite_unit_id: 'A' }]);
        const taskChecklist = await client!.query(
          'select checklist_item_id, label_content_id from factory.task_revision_unit_checklist where revision_id = $1',
          [taskRevisionId]
        );
        expect(taskChecklist.rows).toEqual([
          { checklist_item_id: 'c1', label_content_id: labelContentId },
        ]);

        const documentId = randomUUID();
        const documentRevisionId = randomUUID();
        const secondDocumentRevisionId = randomUUID();
        await client!.query('begin');
        await client!.query(
          `insert into factory.documents
             (id, owner_id, task_id, unit_id, name, version, current_revision_id)
           values ($1, 'grant-owner', $2, 'A', 'docs/contract.yaml', 1, $3)`,
          [documentId, taskId, documentRevisionId]
        );
        await client!.query(
          `insert into factory.document_revisions
             (id, document_id, task_id, version, content_id, role, media_type, created_by)
           values ($1, $2, $3, 1, $4, 'contract', 'application/yaml', 'grant-owner')`,
          [documentRevisionId, documentId, taskId, documentContentIds[0]]
        );
        await client!.query(
          `insert into factory.document_revisions
             (id, document_id, task_id, version, content_id, role, media_type, created_by)
           values ($1, $2, $3, 2, $4, null, 'text/yaml', 'grant-owner')`,
          [secondDocumentRevisionId, documentId, taskId, documentContentIds[1]]
        );
        await client!.query(
          `update factory.documents
             set version = 2, current_revision_id = $1, retired_at = now(), updated_at = now()
           where id = $2`,
          [secondDocumentRevisionId, documentId]
        );
        await client!.query('commit');
        const storedDocuments = await client!.query(
          'select id, version, current_revision_id, retired_at from factory.documents where owner_id = $1',
          ['grant-owner']
        );
        expect(storedDocuments.rows).toEqual([
          {
            id: documentId,
            version: 2,
            current_revision_id: secondDocumentRevisionId,
            retired_at: expect.any(Date),
          },
        ]);
        const storedDocumentRevisions = await client!.query(
          'select id, version, content_id, role from factory.document_revisions where document_id = $1 order by version',
          [documentId]
        );
        expect(storedDocumentRevisions.rows).toEqual([
          {
            id: documentRevisionId,
            version: 1,
            content_id: documentContentIds[0],
            role: 'contract',
          },
          {
            id: secondDocumentRevisionId,
            version: 2,
            content_id: documentContentIds[1],
            role: null,
          },
        ]);

        const profileId = randomUUID();
        const cloudInstructionId = randomUUID();
        const cloudSkillId = randomUUID();
        await client!.query(
          `insert into factory.configuration_profile_bindings
             (configuration_id, owner_id, profile_id, status, pending_profile_name)
           values ($1, 'grant-owner', $2, 'pending_create', 'Grant Profile')`,
          [configurationId, profileId]
        );
        await client!.query(
          `update factory.configuration_profile_bindings
             set status = 'connected', pending_profile_name = null, updated_at = now()
           where configuration_id = $1`,
          [configurationId]
        );
        await client!.query(
          `insert into factory.configuration_profile_managed_items
             (configuration_id, kind, name, cloud_id)
           values ($1, 'instruction', 'factory-prompt', $2), ($1, 'skill', 'planning', $3)`,
          [configurationId, cloudInstructionId, cloudSkillId]
        );
        await client!.query(
          `insert into factory.configuration_profile_publications
             (configuration_id, owner_id, revision_id, status, confirmed_revision_id, confirmed_at)
           values ($1, 'grant-owner', $2, 'confirmed', $2, now())`,
          [configurationId, revisionId]
        );
        await client!.query(
          `update factory.configuration_profile_publications
             set status = 'partial', last_attempt_at = now(), updated_at = now()
           where configuration_id = $1`,
          [configurationId]
        );
        await client!.query(
          `update factory.configuration_profile_publications
             set status = 'confirmed', revision_id = $2, confirmed_revision_id = $2,
                 confirmed_at = now(), updated_at = now()
           where configuration_id = $1`,
          [configurationId, revisionId]
        );
        const profileBindings = await client!.query(
          `select profile_id, status from factory.configuration_profile_bindings where configuration_id = $1`,
          [configurationId]
        );
        expect(profileBindings.rows).toEqual([{ profile_id: profileId, status: 'connected' }]);
        await client!.query(
          'delete from factory.configuration_profile_managed_items where configuration_id = $1',
          [configurationId]
        );
        await client!.query(
          'delete from factory.configuration_profile_publications where configuration_id = $1',
          [configurationId]
        );
        await client!.query(
          'delete from factory.configuration_profile_bindings where configuration_id = $1',
          [configurationId]
        );

        await expect(client!.query('select * from factory.access_grants')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            "insert into factory.access_grants (user_id, role) values ('grant-owner', 'factory_user')"
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.access_grants set role = 'factory_user'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.access_grants')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            'update factory.attempt_instructions set attempt_id = $1 where attempt_id = $2',
            ['changed', `attempt-${instructionId}`]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.journal set outcome = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.journal')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query("update factory.content_versions set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query(
            'update factory.idempotency_records set request_hash = $1 where owner_id = $2',
            ['b'.repeat(64), 'grant-owner']
          )
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.idempotency_records')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query("update factory.instruction_versions set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.configurations set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.configurations')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            'update factory.configuration_revisions set prompt_content_id = $1 where id = $2',
            [skillContentId, revisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query(
            'update factory.configuration_revisions set workflow = $1::jsonb where id = $2',
            ['{}', revisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.configuration_revisions')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            "update factory.configuration_revision_skills set name = 'changed' where revision_id = $1",
            [revisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('delete from factory.configuration_revision_skills')
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.configuration_profile_bindings set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('update factory.configuration_profile_bindings set profile_id = $1', [
            randomUUID(),
          ])
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('update factory.configuration_profile_managed_items set cloud_id = $1', [
            randomUUID(),
          ])
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query(
            "update factory.configuration_profile_publications set owner_id = 'changed'"
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query(
            'update factory.configuration_profile_publications set configuration_id = $1',
            [randomUUID()]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.tasks set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.tasks')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query('update factory.task_revisions set prompt_content_id = $1 where id = $2', [
            skillContentId,
            taskRevisionId,
          ])
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.task_revisions')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            "update factory.task_revision_milestones set milestone_id = 'changed' where revision_id = $1",
            [taskRevisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.task_revision_milestones')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            "update factory.task_revision_units set unit_id = 'changed' where revision_id = $1",
            [taskRevisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.task_revision_units')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            "update factory.task_revision_unit_conditions set condition = 'builtin:unknown' where revision_id = $1",
            [taskRevisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('delete from factory.task_revision_unit_conditions')
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query(
            "update factory.task_revision_unit_checklist set checklist_item_id = 'changed' where revision_id = $1",
            [taskRevisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('delete from factory.task_revision_unit_checklist')
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.documents set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('update factory.documents set task_id = $1', [randomUUID()])
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.documents set unit_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.documents set milestone_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.documents set name = 'changed.md'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.documents')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            "update factory.document_revisions set media_type = 'text/plain' where id = $1",
            [documentRevisionId]
          )
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query("update factory.document_revisions set role = 'prd' where id = $1", [
            documentRevisionId,
          ])
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('update factory.document_revisions set content_id = $1 where id = $2', [
            documentContentIds[0],
            secondDocumentRevisionId,
          ])
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.document_revisions')).rejects.toThrow(
          /permission denied/
        );
        const handoffContentIds = [randomUUID(), randomUUID()];
        for (const handoffContentId of handoffContentIds) {
          await client!.query(
            'insert into factory.content_versions (id, owner_id, object_key) values ($1, $2, $3)',
            [handoffContentId, 'grant-owner', `content/${handoffContentId}`]
          );
        }
        const artifactPublicationId = randomUUID();
        const artifactConsumptionId = randomUUID();
        const handoffId = randomUUID();
        const handoffRevisionId = randomUUID();
        const contextLinkId = randomUUID();
        await client!.query('begin');
        await client!.query(
          `insert into factory.artifact_publications
             (id, owner_id, task_id, producer_unit_id, document_id, document_revision_id, version, created_by)
           values ($1, 'grant-owner', $2, 'A', $3, $4, 1, 'grant-owner')`,
          [artifactPublicationId, taskId, documentId, documentRevisionId]
        );
        await client!.query(
          `insert into factory.artifact_acceptances
             (id, owner_id, task_id, publication_id, action, actor, version)
           values ($1, 'grant-owner', $2, $3, 'accept', 'grant-owner', 1)`,
          [randomUUID(), taskId, artifactPublicationId]
        );
        await client!.query(
          `insert into factory.artifact_consumptions
             (id, owner_id, task_id, consumer_unit_id, publication_id, document_id, document_revision_id, version, created_by)
           values ($1, 'grant-owner', $2, 'B', $3, $4, $5, 1, 'grant-owner')`,
          [artifactConsumptionId, taskId, artifactPublicationId, documentId, documentRevisionId]
        );
        await client!.query(
          `insert into factory.artifact_acknowledgments
             (id, owner_id, task_id, consumption_id, consumer_unit_id, publication_id, document_id, document_revision_id, actor)
           values ($1, 'grant-owner', $2, $3, 'B', $4, $5, $6, 'grant-owner')`,
          [
            randomUUID(),
            taskId,
            artifactConsumptionId,
            artifactPublicationId,
            documentId,
            documentRevisionId,
          ]
        );
        await client!.query(
          `insert into factory.handoffs
             (id, owner_id, task_id, producer_unit_id, version, current_revision_id)
           values ($1, 'grant-owner', $2, 'A', 1, $3)`,
          [handoffId, taskId, handoffRevisionId]
        );
        await client!.query(
          `insert into factory.handoff_revisions
             (id, handoff_id, task_id, producer_unit_id, version, kind, summary_content_id, notes_content_id, implementation_refs, created_by)
           values ($1, $2, $3, 'A', 1, 'intermediate', $4, $5, '[]'::jsonb, 'grant-owner')`,
          [handoffRevisionId, handoffId, taskId, handoffContentIds[0], handoffContentIds[1]]
        );
        await client!.query(
          `update factory.handoffs
             set version = 2, current_revision_id = $1, updated_at = now()
           where id = $2`,
          [handoffRevisionId, handoffId]
        );
        await client!.query(
          `insert into factory.handoff_revision_outputs
             (revision_id, task_id, producer_unit_id, position, publication_id, document_id, document_revision_id)
           values ($1, $2, 'A', 0, $3, $4, $5)`,
          [handoffRevisionId, taskId, artifactPublicationId, documentId, documentRevisionId]
        );
        await client!.query(
          `insert into factory.context_links
             (id, owner_id, task_id, source_unit_id, target_kind, target_unit_id, created_by)
           values ($1, 'grant-owner', $2, 'A', 'unit', 'B', 'grant-owner')`,
          [contextLinkId, taskId]
        );
        await client!.query('commit');
        const storedPublication = await client!.query(
          'select id, version from factory.artifact_publications where id = $1',
          [artifactPublicationId]
        );
        expect(storedPublication.rows).toEqual([{ id: artifactPublicationId, version: 1 }]);
        const storedHandoff = await client!.query(
          'select id, version from factory.handoffs where id = $1',
          [handoffId]
        );
        expect(storedHandoff.rows).toEqual([{ id: handoffId, version: 2 }]);
        await expect(
          client!.query('select id from factory.artifact_publications where id = $1 for update', [
            artifactPublicationId,
          ])
        ).rejects.toThrow(/permission denied/);
        const taskLock = await client!.query(
          'select id from factory.tasks where id = $1 for update',
          [taskId]
        );
        expect(taskLock.rows).toHaveLength(1);
        const grantDb = drizzle(client!) as unknown as KFactoryDatabase;
        const withdrawal = await withdrawKFactoryArtifact(grantDb, {
          ownerId: 'grant-owner',
          taskId,
          publicationId: artifactPublicationId,
          idempotencyKey: `grant-withdraw-${randomUUID()}`,
          input: { expectedVersion: 1 },
        });
        expect(withdrawal.status).toBe('applied');
        const storedAcceptances = await client!.query(
          'select action, version from factory.artifact_acceptances where publication_id = $1 order by version',
          [artifactPublicationId]
        );
        expect(storedAcceptances.rows).toEqual([
          { action: 'accept', version: 1 },
          { action: 'withdraw', version: 2 },
        ]);
        const secondArtifactPublicationId = randomUUID();
        await client!.query(
          `insert into factory.artifact_publications
             (id, owner_id, task_id, producer_unit_id, document_id, document_revision_id, version, created_by)
           values ($1, 'grant-owner', $2, 'A', $3, $4, 2, 'grant-owner')`,
          [secondArtifactPublicationId, taskId, documentId, documentRevisionId]
        );
        const acknowledgment = await acknowledgeKFactoryArtifactConsumption(grantDb, {
          ownerId: 'grant-owner',
          taskId,
          consumptionId: artifactConsumptionId,
          idempotencyKey: `grant-ack-${randomUUID()}`,
          input: { publicationId: secondArtifactPublicationId, expectedConsumptionVersion: 1 },
        });
        expect(acknowledgment.status).toBe('applied');
        const assertionId = randomUUID();
        await client!.query(
          `insert into factory.manual_assertions
             (id, owner_id, task_id, target_kind, condition_id, asserted, version, actor)
           values ($1, 'grant-owner', $2, 'task', 'gate', true, 1, 'grant-owner')`,
          [assertionId, taskId]
        );
        const storedAssertions = await client!.query(
          'select asserted from factory.manual_assertions where id = $1',
          [assertionId]
        );
        expect(storedAssertions.rows).toEqual([{ asserted: true }]);
        await expect(
          client!.query('update factory.manual_assertions set asserted = false')
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.manual_assertions')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query(
            `insert into factory.context_links
               (id, owner_id, task_id, source_unit_id, target_kind, target_unit_id, created_by)
             values ($1, 'grant-owner', $2, 'A', 'unit', '', 'grant-owner')`,
            [randomUUID(), taskId]
          )
        ).rejects.toThrow(/factory_context_link_target/);
        await expect(
          client!.query("update factory.artifact_publications set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.artifact_publications')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query("update factory.artifact_acceptances set action = 'withdraw'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.artifact_acceptances')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query("update factory.artifact_consumptions set consumer_unit_id = 'C'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.artifact_consumptions')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query("update factory.artifact_acknowledgments set actor = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.artifact_acknowledgments')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query("update factory.handoffs set owner_id = 'changed'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.handoffs')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query("update factory.handoff_revisions set kind = 'final'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.handoff_revisions')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query('update factory.handoff_revision_outputs set position = 1')
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.handoff_revision_outputs')).rejects.toThrow(
          /permission denied/
        );
        await expect(
          client!.query("update factory.context_links set source_unit_id = 'B'")
        ).rejects.toThrow(/permission denied/);
        await expect(client!.query('delete from factory.context_links')).rejects.toThrow(
          /permission denied/
        );
        const erasurePrivilege = await client!.query<{ allowed: boolean }>(
          "select has_function_privilege(current_user, 'factory.erase_owner_data(text)', 'EXECUTE') as allowed"
        );
        expect(erasurePrivilege.rows[0]?.allowed).toBe(true);
        await expect(
          client!.query('select * from factory_migrations.__drizzle_migrations')
        ).rejects.toThrow(/permission denied/);
        await expect(
          client!.query('create table factory.unauthorized_test (id int)')
        ).rejects.toThrow(/permission denied/);
      } finally {
        await client!.query('RESET ROLE');
      }
    } finally {
      await client!.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA factory FROM ${role}`);
      await client!.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA factory FROM ${role}`);
      await client!.query(`REVOKE ALL PRIVILEGES ON SCHEMA factory FROM ${role}`);
      await client!.query(
        `REVOKE ALL PRIVILEGES ON FUNCTION factory.erase_owner_data(text) FROM ${role}`
      );
      await client!.query(`DROP ROLE ${role}`);
    }
  });
});

it('uses verified TLS remotely without trusting parameters that can redirect the KFactory connection', () => {
  const url = new URL('postgres://neon.example/factory?sslmode=disable&host=other');
  url.username = 'fixture-user';
  url.password = 'fixture-password';

  expect(kfactoryPgConfig(url.toString())).toMatchObject({
    host: 'neon.example',
    database: 'factory',
    ssl: { minVersion: 'TLSv1.3', rejectUnauthorized: true },
  });
  expect(() => kfactoryPgConfig(undefined)).toThrow('dedicated factory database');
});
