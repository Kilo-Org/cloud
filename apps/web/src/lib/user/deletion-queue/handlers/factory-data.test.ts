import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import { UserDeletionCloudSubjectResolution, UserDeletionStepKey } from '@kilocode/db/schema-types';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import type { KFactoryDatabase } from '@/lib/kfactory/database';
import { applyKFactoryMigrations } from '@/lib/kfactory/migrate';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { withKFactoryDeletionDatabase } from '@/lib/kfactory/runtime';
import { handleFactoryData } from '@/lib/user/deletion-queue/handlers/factory-data';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

jest.mock('@/lib/kfactory/runtime', () => ({
  withKFactoryDeletionDatabase: jest.fn(),
}));
jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));

const mockedWithKFactoryDeletionDatabase = jest.mocked(withKFactoryDeletionDatabase);
const mockedKfactoryBlobStore = jest.mocked(kfactoryBlobStore);

const CANARY = 'CANARY_FACTORY_CONTENT_5b1e9d';
const OWNER_ID = 'owner-factory-deletion';
const OTHER_OWNER_ID = 'owner-factory-other';
const ALL_FACTORY_TABLES = [
  'access_grants',
  'journal',
  'instruction_versions',
  'content_versions',
  'idempotency_records',
  'attempt_instructions',
  'configurations',
  'configuration_revisions',
  'configuration_revision_skills',
  'configuration_profile_bindings',
  'configuration_profile_managed_items',
  'configuration_profile_publications',
  'tasks',
  'task_revisions',
  'task_revision_milestones',
  'task_revision_units',
  'task_revision_unit_conditions',
  'task_revision_unit_checklist',
  'documents',
  'document_revisions',
  'messages',
  'artifact_publications',
  'artifact_acceptances',
  'artifact_consumptions',
  'artifact_acknowledgments',
  'handoffs',
  'handoff_revisions',
  'handoff_revision_outputs',
  'context_links',
] as const;

function syntheticUuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function requestFor(userId = OWNER_ID): UserDeletionRequest {
  return {
    id: syntheticUuid(900),
    user_id: userId,
    cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
  } as UserDeletionRequest;
}

function stepFor(): UserDeletionStep {
  return { progress_json: {} } as UserDeletionStep;
}

function contextFor(remainingMs = 60_000): DeletionHandlerContext {
  return {
    requestId: syntheticUuid(900),
    stepKey: UserDeletionStepKey.FactoryData,
    claimToken: 'claim-token',
    deadlineAt: Date.now() + remainingMs,
    remainingMs: () => remainingMs,
    signal: new AbortController().signal,
  };
}

function createStore(options?: {
  failDelete?: (key: string) => boolean;
  onDelete?: (key: string) => void;
}) {
  const objects = new Map<string, string>();
  const deletedKeys: string[] = [];
  const deleteSignals: Array<AbortSignal | undefined> = [];
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async (key, deleteOptions) => {
      deleteSignals.push(deleteOptions?.signal);
      options?.onDelete?.(key);
      if (options?.failDelete?.(key)) throw new Error('Blob delete failed');
      deletedKeys.push(key);
      objects.delete(key);
    },
  };
  return { objects, deletedKeys, deleteSignals, store };
}

const databaseName = `factory_deletion_test_${randomUUID().replaceAll('-', '')}`;
let admin: pg.Client;
let client: pg.Client;
let pool: pg.Pool;
let deletionPool: pg.Pool;
let deletionDb: KFactoryDatabase;
let deletionRole = '';
let created = false;
let store: ReturnType<typeof createStore>;

async function seedOwnerGraph() {
  const ids = {
    prompt: syntheticUuid(1),
    plan: syntheticUuid(2),
    exit: syntheticUuid(3),
    unit: syntheticUuid(4),
    label: syntheticUuid(5),
    doc: syntheticUuid(6),
    message: syntheticUuid(7),
    summary: syntheticUuid(8),
    notes: syntheticUuid(9),
    skill: syntheticUuid(10),
    instruction: syntheticUuid(11),
    unreferencedInstruction: syntheticUuid(12),
    unreferencedInstruction2: syntheticUuid(13),
    configuration: syntheticUuid(20),
    configurationRevision: syntheticUuid(21),
    profile: syntheticUuid(22),
    cloudItem: syntheticUuid(23),
    task: syntheticUuid(30),
    taskRevision: syntheticUuid(31),
    document: syntheticUuid(40),
    documentRevision: syntheticUuid(41),
    messageRow: syntheticUuid(42),
    publication: syntheticUuid(50),
    consumption: syntheticUuid(51),
    acknowledgment: syntheticUuid(52),
    acceptance: syntheticUuid(53),
    handoff: syntheticUuid(60),
    handoffRevision: syntheticUuid(61),
    contextLink: syntheticUuid(62),
    journal: syntheticUuid(70),
    otherContent: syntheticUuid(90),
    otherInstruction: syntheticUuid(91),
  };
  const contentIds = [
    ids.prompt,
    ids.plan,
    ids.exit,
    ids.unit,
    ids.label,
    ids.doc,
    ids.message,
    ids.summary,
    ids.notes,
    ids.skill,
  ];

  const seedClient = await pool.connect();
  try {
    await seedClient.query('BEGIN');
    for (const id of contentIds) {
      await seedClient.query(
        'INSERT INTO factory.content_versions (id, owner_id, object_key, state) VALUES ($1, $2, $3, $4)',
        [id, OWNER_ID, `content/${id}`, 'ready']
      );
      store.objects.set(`content/${id}`, CANARY);
    }
    await seedClient.query(
      'INSERT INTO factory.instruction_versions (id, owner_id, object_key, state) VALUES ($1, $2, $3, $4)',
      [ids.instruction, OWNER_ID, `instructions/${ids.instruction}`, 'ready']
    );
    store.objects.set(`instructions/${ids.instruction}`, CANARY);
    for (const instructionId of [ids.unreferencedInstruction, ids.unreferencedInstruction2]) {
      await seedClient.query(
        'INSERT INTO factory.instruction_versions (id, owner_id, object_key, state) VALUES ($1, $2, $3, $4)',
        [instructionId, OWNER_ID, `instructions/${instructionId}`, 'ready']
      );
      store.objects.set(`instructions/${instructionId}`, CANARY);
    }
    await seedClient.query('INSERT INTO factory.access_grants (user_id) VALUES ($1)', [OWNER_ID]);
    await seedClient.query(
      'INSERT INTO factory.journal (id, owner_id, actor, action, target, outcome) VALUES ($1, $2, $3, $4, $5, $6)',
      [ids.journal, OWNER_ID, 'user', 'create', 'task', 'ok']
    );
    await seedClient.query(
      'INSERT INTO factory.idempotency_records (owner_id, scope, key, request_hash) VALUES ($1, $2, $3, $4)',
      [OWNER_ID, 'tasks.create', 'key-1', 'a'.repeat(64)]
    );
    await seedClient.query(
      'INSERT INTO factory.attempt_instructions (attempt_id, version_id) VALUES ($1, $2)',
      ['attempt-1', ids.instruction]
    );

    await seedClient.query(
      'INSERT INTO factory.configurations (id, owner_id, version, current_revision_id) VALUES ($1, $2, 1, $3)',
      [ids.configuration, OWNER_ID, ids.configurationRevision]
    );
    await seedClient.query(
      'INSERT INTO factory.configuration_revisions (id, configuration_id, version, prompt_content_id, workflow) VALUES ($1, $2, 1, $3, NULL)',
      [ids.configurationRevision, ids.configuration, ids.prompt]
    );
    await seedClient.query(
      'INSERT INTO factory.configuration_revision_skills (revision_id, name, content_id) VALUES ($1, $2, $3)',
      [ids.configurationRevision, 'skill-a', ids.skill]
    );
    await seedClient.query(
      'INSERT INTO factory.configuration_profile_bindings (configuration_id, owner_id, profile_id, status) VALUES ($1, $2, $3, $4)',
      [ids.configuration, OWNER_ID, ids.profile, 'connected']
    );
    await seedClient.query(
      'INSERT INTO factory.configuration_profile_managed_items (configuration_id, kind, name, cloud_id) VALUES ($1, $2, $3, $4)',
      [ids.configuration, 'instruction', 'item-a', ids.cloudItem]
    );
    await seedClient.query(
      'INSERT INTO factory.configuration_profile_publications (configuration_id, owner_id, revision_id, status, confirmed_revision_id, confirmed_at) VALUES ($1, $2, $3, $4, $5, now())',
      [
        ids.configuration,
        OWNER_ID,
        ids.configurationRevision,
        'confirmed',
        ids.configurationRevision,
      ]
    );

    await seedClient.query(
      'INSERT INTO factory.tasks (id, owner_id, version, current_revision_id) VALUES ($1, $2, 1, $3)',
      [ids.task, OWNER_ID, ids.taskRevision]
    );
    await seedClient.query(
      'INSERT INTO factory.task_revisions (id, task_id, version, prompt_content_id, configuration_id, configuration_revision_id) VALUES ($1, $2, 1, $3, $4, $5)',
      [ids.taskRevision, ids.task, ids.prompt, ids.configuration, ids.configurationRevision]
    );
    await seedClient.query(
      'INSERT INTO factory.task_revision_milestones (revision_id, milestone_id, position, plan_content_id, exit_criteria_content_id, outline) VALUES ($1, $2, 0, $3, $4, false)',
      [ids.taskRevision, 'M1', ids.plan, ids.exit]
    );
    await seedClient.query(
      'INSERT INTO factory.task_revision_units (revision_id, unit_id, milestone_id, position, description_content_id, state) VALUES ($1, $2, $3, 0, $4, $5)',
      [ids.taskRevision, 'U1', 'M1', ids.unit, 'pending']
    );
    await seedClient.query(
      'INSERT INTO factory.task_revision_unit_conditions (revision_id, unit_id, position, condition, prerequisite_unit_id, prerequisite_state) VALUES ($1, $2, 0, $3, $4, $5)',
      [ids.taskRevision, 'U1', 'builtin:work_item_state', 'U1', 'pending']
    );
    await seedClient.query(
      'INSERT INTO factory.task_revision_unit_checklist (revision_id, unit_id, checklist_item_id, position, label_content_id, done) VALUES ($1, $2, $3, 0, $4, false)',
      [ids.taskRevision, 'U1', 'C1', ids.label]
    );

    await seedClient.query(
      'INSERT INTO factory.documents (id, owner_id, task_id, unit_id, name, version, current_revision_id) VALUES ($1, $2, $3, $4, $5, 1, $6)',
      [ids.document, OWNER_ID, ids.task, 'U1', 'PRD', ids.documentRevision]
    );
    await seedClient.query(
      'INSERT INTO factory.document_revisions (id, document_id, task_id, version, content_id, media_type, created_by) VALUES ($1, $2, $3, 1, $4, $5, $6)',
      [ids.documentRevision, ids.document, ids.task, ids.doc, 'text/plain', 'user']
    );
    await seedClient.query(
      'INSERT INTO factory.messages (id, owner_id, task_id, kind, actor_kind, actor_id, thread_id, document_id, document_revision_id, body_content_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [
        ids.messageRow,
        OWNER_ID,
        ids.task,
        'update',
        'user',
        'actor-1',
        ids.messageRow,
        ids.document,
        ids.documentRevision,
        ids.message,
      ]
    );

    await seedClient.query(
      'INSERT INTO factory.artifact_publications (id, owner_id, task_id, producer_unit_id, document_id, document_revision_id, version, created_by) VALUES ($1, $2, $3, $4, $5, $6, 1, $7)',
      [ids.publication, OWNER_ID, ids.task, 'U1', ids.document, ids.documentRevision, 'user']
    );
    await seedClient.query(
      'INSERT INTO factory.artifact_acceptances (id, owner_id, task_id, publication_id, action, actor, version) VALUES ($1, $2, $3, $4, $5, $6, 1)',
      [ids.acceptance, OWNER_ID, ids.task, ids.publication, 'accept', 'user']
    );
    await seedClient.query(
      'INSERT INTO factory.artifact_consumptions (id, owner_id, task_id, consumer_unit_id, publication_id, document_id, document_revision_id, version, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8)',
      [
        ids.consumption,
        OWNER_ID,
        ids.task,
        'U1',
        ids.publication,
        ids.document,
        ids.documentRevision,
        'user',
      ]
    );
    await seedClient.query(
      'INSERT INTO factory.artifact_acknowledgments (id, owner_id, task_id, consumption_id, consumer_unit_id, publication_id, document_id, document_revision_id, actor) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [
        ids.acknowledgment,
        OWNER_ID,
        ids.task,
        ids.consumption,
        'U1',
        ids.publication,
        ids.document,
        ids.documentRevision,
        'user',
      ]
    );

    await seedClient.query(
      'INSERT INTO factory.handoffs (id, owner_id, task_id, producer_unit_id, version, current_revision_id) VALUES ($1, $2, $3, $4, 1, $5)',
      [ids.handoff, OWNER_ID, ids.task, 'U1', ids.handoffRevision]
    );
    await seedClient.query(
      'INSERT INTO factory.handoff_revisions (id, handoff_id, task_id, producer_unit_id, version, kind, summary_content_id, notes_content_id, created_by) VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8)',
      [ids.handoffRevision, ids.handoff, ids.task, 'U1', 'final', ids.summary, ids.notes, 'user']
    );
    await seedClient.query(
      'INSERT INTO factory.handoff_revision_outputs (revision_id, task_id, producer_unit_id, position, publication_id, document_id, document_revision_id) VALUES ($1, $2, $3, 0, $4, $5, $6)',
      [ids.handoffRevision, ids.task, 'U1', ids.publication, ids.document, ids.documentRevision]
    );
    await seedClient.query(
      'INSERT INTO factory.context_links (id, owner_id, task_id, source_unit_id, target_kind, target_publication_id, target_document_id, target_document_revision_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [
        ids.contextLink,
        OWNER_ID,
        ids.task,
        'U1',
        'artifact',
        ids.publication,
        ids.document,
        ids.documentRevision,
        'user',
      ]
    );

    await seedClient.query(
      'INSERT INTO factory.content_versions (id, owner_id, object_key, state) VALUES ($1, $2, $3, $4)',
      [ids.otherContent, OTHER_OWNER_ID, `content/${ids.otherContent}`, 'ready']
    );
    await seedClient.query(
      'INSERT INTO factory.instruction_versions (id, owner_id, object_key, state) VALUES ($1, $2, $3, $4)',
      [ids.otherInstruction, OTHER_OWNER_ID, `instructions/${ids.otherInstruction}`, 'ready']
    );
    await seedClient.query('INSERT INTO factory.access_grants (user_id) VALUES ($1)', [
      OTHER_OWNER_ID,
    ]);
    store.objects.set(`content/${ids.otherContent}`, 'other owner content');
    store.objects.set(`instructions/${ids.otherInstruction}`, 'other owner instructions');
    await seedClient.query('COMMIT');
  } catch (error) {
    await seedClient.query('ROLLBACK');
    throw error;
  } finally {
    seedClient.release();
  }

  return ids;
}

async function countRows(table: (typeof ALL_FACTORY_TABLES)[number]): Promise<number> {
  const result = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM factory.${table}`
  );
  return result.rows[0]?.count ?? 0;
}

beforeAll(async () => {
  const url = new URL(process.env.POSTGRES_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Factory deletion tests require loopback PostgreSQL');
  }
  const config = {
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
  admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  created = true;
  client = new pg.Client({ ...config, database: databaseName });
  await client.connect();
  await applyKFactoryMigrations(client);

  deletionRole = `factory_deletion_test_${randomUUID().replaceAll('-', '')}`;
  const deletionPassword = `deletion_${randomUUID().replaceAll('-', '')}`;
  await client.query(`CREATE ROLE ${deletionRole} LOGIN PASSWORD '${deletionPassword}'`);
  const docs = readFileSync(
    path.resolve(__dirname, '../../../../../../../docs/kfactory-operations.md'),
    'utf8'
  );
  const grantBlock = [...docs.matchAll(/```sql\n([\s\S]*?)```/g)]
    .map(match => match[1])
    .find(candidate => candidate?.includes('TO factory_deletion'));
  if (!grantBlock) throw new Error('KFactory factory_deletion grants SQL block is missing');
  const statements = grantBlock
    .split(';')
    .map(statement => statement.trim())
    .filter(Boolean)
    .filter(statement => !statement.includes('DATABASE'))
    .filter(statement => !statement.includes('SCHEMA public'))
    .map(statement => statement.replaceAll('factory_deletion', deletionRole));
  expect(statements.length).toBeGreaterThan(10);
  for (const statement of statements) await client.query(statement);

  pool = new pg.Pool({ ...config, database: databaseName });
  pool.on('error', () => console.error('Idle factory deletion test connection failed'));
  deletionPool = new pg.Pool({
    host: config.host,
    port: config.port,
    database: databaseName,
    user: deletionRole,
    password: deletionPassword,
  });
  deletionPool.on('error', () => console.error('Idle factory deletion role connection failed'));
  deletionDb = drizzle(deletionPool) as KFactoryDatabase;
});

afterAll(async () => {
  await deletionPool?.end();
  await pool?.end();
  await client?.end();
  try {
    if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
  } finally {
    if (deletionRole) await admin?.query(`DROP ROLE IF EXISTS ${deletionRole}`);
    await admin?.end();
  }
});

beforeEach(async () => {
  await pool.query(
    `TRUNCATE TABLE ${ALL_FACTORY_TABLES.map(table => `factory.${table}`).join(', ')} RESTART IDENTITY CASCADE`
  );
  store = createStore();
  mockedKfactoryBlobStore.mockResolvedValue(store.store);
  mockedWithKFactoryDeletionDatabase.mockImplementation(
    async (operation: (database: KFactoryDatabase) => Promise<unknown>) => operation(deletionDb)
  );
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('handleFactoryData', () => {
  it('erases Factory records even when the runtime feature flag is off', async () => {
    const previous = process.env.FACTORY_ENABLED;
    process.env.FACTORY_ENABLED = 'false';
    try {
      await seedOwnerGraph();

      const outcome = await handleFactoryData({
        request: requestFor(),
        step: stepFor(),
        context: contextFor(),
      });

      expect(outcome).toMatchObject({ kind: 'succeeded' });
      expect(await countRows('tasks')).toBe(0);
      expect(await countRows('journal')).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.FACTORY_ENABLED;
      else process.env.FACTORY_ENABLED = previous;
    }
  });

  it('needs attention when deletion database credentials are unavailable', async () => {
    mockedWithKFactoryDeletionDatabase.mockRejectedValueOnce(new Error('missing secret'));

    const outcome = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
  });

  it('needs attention when Factory blob credentials are unavailable for existing records', async () => {
    await pool.query('INSERT INTO factory.access_grants (user_id) VALUES ($1)', [OWNER_ID]);
    mockedKfactoryBlobStore.mockRejectedValueOnce(new Error('missing blob config'));

    const outcome = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
    expect(await countRows('access_grants')).toBe(1);
  });

  it('returns not_applicable when the user has no Factory records', async () => {
    const outcome = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(mockedKfactoryBlobStore).not.toHaveBeenCalled();
  });

  it('applies the documented factory_deletion grants with least privilege', async () => {
    await expect(
      deletionPool.query("UPDATE factory.access_grants SET role = 'factory_user'")
    ).rejects.toThrow(/permission denied/);
    await expect(
      deletionPool.query(
        "INSERT INTO factory.access_grants (user_id, role) VALUES ('grant-owner', 'factory_user')"
      )
    ).rejects.toThrow(/permission denied/);
    await expect(deletionPool.query('DELETE FROM factory.journal')).rejects.toThrow(
      /permission denied/
    );
    await expect(
      deletionPool.query(
        "UPDATE factory.attempt_instructions SET attempt_id = 'changed' WHERE attempt_id = 'attempt-1'"
      )
    ).rejects.toThrow(/permission denied/);
    await expect(
      deletionPool.query('SELECT * FROM factory_migrations.__drizzle_migrations')
    ).rejects.toThrow(/permission denied/);
  });

  it('erases user-owned relational rows and unreferenced blobs, preserving journal and pinned history', async () => {
    const ids = await seedOwnerGraph();
    const consoleSpies = (['log', 'warn', 'error', 'info', 'debug'] as const).map(method =>
      jest.spyOn(console, method).mockImplementation(() => undefined)
    );
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const context = contextFor();

    const outcome = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context,
    });

    expect(outcome).toMatchObject({ kind: 'succeeded' });
    for (const table of ALL_FACTORY_TABLES) {
      let expected = 0;
      if (
        table === 'access_grants' ||
        table === 'content_versions' ||
        table === 'journal' ||
        table === 'attempt_instructions'
      ) {
        expected = 1;
      } else if (table === 'instruction_versions') {
        expected = 2;
      }
      expect({ table, count: await countRows(table) }).toEqual({ table, count: expected });
    }
    for (const contentId of [
      ids.prompt,
      ids.plan,
      ids.exit,
      ids.unit,
      ids.label,
      ids.doc,
      ids.message,
      ids.summary,
      ids.notes,
      ids.skill,
    ]) {
      expect(store.objects.has(`content/${contentId}`)).toBe(false);
    }
    expect(store.objects.has(`instructions/${ids.instruction}`)).toBe(true);
    expect(store.objects.has(`instructions/${ids.unreferencedInstruction}`)).toBe(false);
    expect(store.objects.has(`instructions/${ids.unreferencedInstruction2}`)).toBe(false);
    expect(store.objects.has(`content/${ids.otherContent}`)).toBe(true);
    expect(store.objects.has(`instructions/${ids.otherInstruction}`)).toBe(true);
    expect(store.deleteSignals.length).toBeGreaterThan(0);
    for (const signal of store.deleteSignals) expect(signal).toBe(context.signal);
    expect(fetchSpy).not.toHaveBeenCalled();
    for (const spy of consoleSpies) {
      expect(spy.mock.calls.flat().join(' ')).not.toContain(CANARY);
    }
  });

  it('deletes a publication owned by the user even when its bound configuration belongs to another owner', async () => {
    const contentId = syntheticUuid(201);
    const configurationId = syntheticUuid(202);
    const revisionId = syntheticUuid(203);
    const profileId = syntheticUuid(205);
    const seedClient = await pool.connect();
    try {
      await seedClient.query('BEGIN');
      await seedClient.query(
        'INSERT INTO factory.content_versions (id, owner_id, object_key, state) VALUES ($1, $2, $3, $4)',
        [contentId, OTHER_OWNER_ID, `content/${contentId}`, 'ready']
      );
      await seedClient.query(
        'INSERT INTO factory.configurations (id, owner_id, version, current_revision_id) VALUES ($1, $2, 1, $3)',
        [configurationId, OTHER_OWNER_ID, revisionId]
      );
      await seedClient.query(
        'INSERT INTO factory.configuration_revisions (id, configuration_id, version, prompt_content_id, workflow) VALUES ($1, $2, 1, $3, NULL)',
        [revisionId, configurationId, contentId]
      );
      await seedClient.query(
        'INSERT INTO factory.configuration_profile_bindings (configuration_id, owner_id, profile_id, status) VALUES ($1, $2, $3, $4)',
        [configurationId, OTHER_OWNER_ID, profileId, 'connected']
      );
      await seedClient.query(
        'INSERT INTO factory.configuration_profile_managed_items (configuration_id, kind, name, cloud_id) VALUES ($1, $2, $3, $4)',
        [configurationId, 'instruction', 'other-owner-item', syntheticUuid(206)]
      );
      await seedClient.query(
        'INSERT INTO factory.configuration_profile_publications (configuration_id, owner_id, revision_id, status, confirmed_revision_id, confirmed_at) VALUES ($1, $2, $3, $4, $5, now())',
        [configurationId, OWNER_ID, revisionId, 'confirmed', revisionId]
      );
      await seedClient.query('COMMIT');
    } catch (error) {
      await seedClient.query('ROLLBACK');
      throw error;
    } finally {
      seedClient.release();
    }
    expect(
      await pool.query(
        'SELECT 1 FROM factory.configuration_profile_publications WHERE configuration_id = $1',
        [configurationId]
      )
    ).toHaveProperty('rowCount', 1);

    const outcome = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toMatchObject({ kind: 'succeeded' });
    expect(
      await pool.query(
        'SELECT 1 FROM factory.configuration_profile_publications WHERE configuration_id = $1',
        [configurationId]
      )
    ).toHaveProperty('rowCount', 0);
    expect(await countRows('configurations')).toBe(1);
    expect(await countRows('configuration_profile_bindings')).toBe(1);
    expect(await countRows('configuration_profile_managed_items')).toBe(1);
  });

  it('keeps another owner managed items and publications when only the binding owner matches', async () => {
    const contentId = syntheticUuid(211);
    const configurationId = syntheticUuid(212);
    const revisionId = syntheticUuid(213);
    const profileId = syntheticUuid(215);
    const seedClient = await pool.connect();
    try {
      await seedClient.query('BEGIN');
      await seedClient.query(
        'INSERT INTO factory.content_versions (id, owner_id, object_key, state) VALUES ($1, $2, $3, $4)',
        [contentId, OTHER_OWNER_ID, `content/${contentId}`, 'ready']
      );
      await seedClient.query(
        'INSERT INTO factory.configurations (id, owner_id, version, current_revision_id) VALUES ($1, $2, 1, $3)',
        [configurationId, OTHER_OWNER_ID, revisionId]
      );
      await seedClient.query(
        'INSERT INTO factory.configuration_revisions (id, configuration_id, version, prompt_content_id, workflow) VALUES ($1, $2, 1, $3, NULL)',
        [revisionId, configurationId, contentId]
      );
      await seedClient.query(
        'INSERT INTO factory.configuration_profile_bindings (configuration_id, owner_id, profile_id, status) VALUES ($1, $2, $3, $4)',
        [configurationId, OWNER_ID, profileId, 'connected']
      );
      await seedClient.query(
        'INSERT INTO factory.configuration_profile_managed_items (configuration_id, kind, name, cloud_id) VALUES ($1, $2, $3, $4)',
        [configurationId, 'instruction', 'other-owner-item', syntheticUuid(216)]
      );
      await seedClient.query(
        'INSERT INTO factory.configuration_profile_publications (configuration_id, owner_id, revision_id, status, confirmed_revision_id, confirmed_at) VALUES ($1, $2, $3, $4, $5, now())',
        [configurationId, OTHER_OWNER_ID, revisionId, 'confirmed', revisionId]
      );
      await seedClient.query('COMMIT');
    } catch (error) {
      await seedClient.query('ROLLBACK');
      throw error;
    } finally {
      seedClient.release();
    }

    const outcome = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toMatchObject({ kind: 'not_applicable' });
    expect(await countRows('configurations')).toBe(1);
    expect(await countRows('configuration_profile_bindings')).toBe(1);
    expect(await countRows('configuration_profile_managed_items')).toBe(1);
    expect(await countRows('configuration_profile_publications')).toBe(1);
  });

  it('retains content versions still referenced by another owner records', async () => {
    const referencedContentId = syntheticUuid(221);
    const unreferencedContentId = syntheticUuid(222);
    const configurationId = syntheticUuid(223);
    const revisionId = syntheticUuid(224);
    const seedClient = await pool.connect();
    try {
      await seedClient.query('BEGIN');
      for (const contentId of [referencedContentId, unreferencedContentId]) {
        await seedClient.query(
          'INSERT INTO factory.content_versions (id, owner_id, object_key, state) VALUES ($1, $2, $3, $4)',
          [contentId, OWNER_ID, `content/${contentId}`, 'ready']
        );
        store.objects.set(`content/${contentId}`, CANARY);
      }
      await seedClient.query(
        'INSERT INTO factory.configurations (id, owner_id, version, current_revision_id) VALUES ($1, $2, 1, $3)',
        [configurationId, OTHER_OWNER_ID, revisionId]
      );
      await seedClient.query(
        'INSERT INTO factory.configuration_revisions (id, configuration_id, version, prompt_content_id, workflow) VALUES ($1, $2, 1, $3, NULL)',
        [revisionId, configurationId, referencedContentId]
      );
      await seedClient.query('COMMIT');
    } catch (error) {
      await seedClient.query('ROLLBACK');
      throw error;
    } finally {
      seedClient.release();
    }

    const outcome = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(outcome).toMatchObject({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(await countRows('content_versions')).toBe(1);
    expect(store.objects.has(`content/${referencedContentId}`)).toBe(true);
    expect(store.objects.has(`content/${unreferencedContentId}`)).toBe(false);
  });

  it('retries a blob failure and keeps version rows until storage deletion succeeds', async () => {
    await seedOwnerGraph();
    let attempts = 0;
    store = createStore({
      failDelete: () => {
        attempts += 1;
        return attempts === 1;
      },
    });
    mockedKfactoryBlobStore.mockResolvedValue(store.store);

    const first = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(first).toMatchObject({ kind: 'retry', errorCode: 'factory_data_blob_delete_failed' });
    expect(await countRows('content_versions')).toBe(11);
    expect(await countRows('instruction_versions')).toBe(4);
    expect(await countRows('tasks')).toBe(0);

    const second = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(),
    });

    expect(second).toMatchObject({ kind: 'succeeded' });
    expect(await countRows('content_versions')).toBe(1);
    expect(await countRows('instruction_versions')).toBe(2);
    expect(await countRows('tasks')).toBe(0);
  });

  it('returns continue before touching Factory when little time remains', async () => {
    await seedOwnerGraph();

    const outcome = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context: contextFor(5_000),
    });

    expect(outcome.kind).toBe('continue');
    expect(mockedWithKFactoryDeletionDatabase).not.toHaveBeenCalled();
    expect(await countRows('tasks')).toBe(1);
  });

  it('checks the deadline between blob deletes in a version batch', async () => {
    await seedOwnerGraph();
    let remaining = 60_000;
    let blobDeleteCalls = 0;
    store = createStore({
      onDelete: () => {
        blobDeleteCalls += 1;
        if (blobDeleteCalls === 1) remaining = 5_000;
      },
    });
    mockedKfactoryBlobStore.mockResolvedValue(store.store);
    const controller = new AbortController();
    const context = {
      ...contextFor(),
      remainingMs: () => remaining,
      signal: controller.signal,
    };

    const outcome = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context,
    });

    expect(outcome).toMatchObject({ kind: 'continue' });
    expect(blobDeleteCalls).toBe(1);
    expect(store.deleteSignals[0]).toBe(controller.signal);
    expect(await countRows('tasks')).toBe(0);
    expect(await countRows('instruction_versions')).toBe(4);
  });

  it('rolls back relational deletes and continues when the deadline is near', async () => {
    await seedOwnerGraph();
    let remainingChecks = 0;
    const context = {
      ...contextFor(),
      remainingMs: () => {
        remainingChecks += 1;
        return remainingChecks >= 4 ? 5_000 : 60_000;
      },
    };

    const outcome = await handleFactoryData({
      request: requestFor(),
      step: stepFor(),
      context,
    });

    expect(outcome).toEqual({ kind: 'continue', progress: {} });
    expect(await countRows('handoffs')).toBe(1);
    expect(await countRows('handoff_revisions')).toBe(1);
    expect(await countRows('handoff_revision_outputs')).toBe(1);
    expect(await countRows('tasks')).toBe(1);
    expect(await countRows('journal')).toBe(1);
  });
});
