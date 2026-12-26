import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import { UserDeletionCloudSubjectResolution, UserDeletionStepKey } from '@kilocode/db/schema-types';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { kfactoryPgConfig, openKFactoryDatabase } from '@/lib/kfactory/database';
import { applyKFactoryMigrations } from '@/lib/kfactory/migrate';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleFactoryData } from '@/lib/user/deletion-queue/handlers/factory-data';

jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('@/lib/kfactory/database', () => ({
  ...jest.requireActual('@/lib/kfactory/database'),
  openKFactoryDatabase: jest.fn(),
}));

const FACTORY_TABLES = [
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
  'manual_assertions',
] as const;

type FactoryTable = (typeof FACTORY_TABLES)[number];

type SeededOwner = {
  ownerId: string;
  instructionId: string;
  configurationId: string;
  configurationRevisionId: string;
  taskId: string;
  blobKeys: string[];
};

function memoryStore(options: { onDelete?: (key: string) => Promise<void> } = {}) {
  const objects = new Map<string, string>();
  const deletedKeys: string[] = [];
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      deletedKeys.push(key);
      await options.onDelete?.(key);
      objects.delete(key);
    },
  };
  return { objects, deletedKeys, store };
}

describe('handleFactoryData', () => {
  const databaseName = `factory_deletion_test_${randomUUID().replaceAll('-', '')}`;
  let admin!: pg.Client;
  let client!: pg.Client;
  let pool!: pg.Pool;
  let db!: ReturnType<typeof openKFactoryDatabase>['db'];
  let created = false;
  let envRestore: { restore(): void } | undefined;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('Factory deletion tests require loopback PostgreSQL');
    }
    url.pathname = '/factory';
    const config = kfactoryPgConfig(url.toString());
    admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ ...config, database: databaseName, query_timeout: 0 });
    await client.connect();
    await applyKFactoryMigrations(client);
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory deletion test connection failed'));
    db = drizzle(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  beforeEach(() => {
    jest.resetAllMocks();
    globalThis.__kilocodeServerSecretRead = undefined;
    envRestore = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_ENABLED: 'false',
      FACTORY_DATABASE_URL: 'factory-runtime-test',
      FACTORY_DELETION_DATABASE_URL: 'factory-deletion-test',
      FACTORY_BLOB_STORE_ID: 'store_fixture',
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool });
  });

  afterEach(() => {
    envRestore?.restore();
  });

  function requestFor(ownerId: string | null): UserDeletionRequest {
    return {
      id: `request-${ownerId ?? 'missing'}`,
      user_id: ownerId,
      cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
    } as UserDeletionRequest;
  }

  function step(progress = {}): UserDeletionStep {
    return {
      step_key: UserDeletionStepKey.FactoryData,
      progress_json: progress,
    } as UserDeletionStep;
  }

  function handlerContext(overrides: Partial<DeletionHandlerContext> = {}): DeletionHandlerContext {
    return {
      requestId: 'request',
      stepKey: UserDeletionStepKey.FactoryData,
      claimToken: 'claim',
      deadlineAt: Date.now() + 60_000,
      remainingMs: () => 60_000,
      signal: new AbortController().signal,
      ...overrides,
    };
  }

  async function insertContent(ownerId: string, id: string, keys: string[]) {
    await client.query(
      'insert into factory.content_versions (id, owner_id, object_key, state) values ($1, $2, $3, $4)',
      [id, ownerId, `content/${id}`, 'ready']
    );
    keys.push(`content/${id}`);
  }

  async function seedOwner(ownerId: string): Promise<SeededOwner> {
    const instructionId = randomUUID();
    const contentIds = Array.from({ length: 11 }, () => randomUUID());
    const configurationId = randomUUID();
    const configurationRevisionId = randomUUID();
    const taskId = randomUUID();
    const taskRevisionId = randomUUID();
    const documentId = randomUUID();
    const documentRevisionId = randomUUID();
    const publicationOneId = randomUUID();
    const publicationTwoId = randomUUID();
    const consumptionId = randomUUID();
    const handoffId = randomUUID();
    const handoffRevisionId = randomUUID();
    const messageRootId = randomUUID();
    const messageReplyId = randomUUID();
    const blobKeys: string[] = [];

    const [
      configPromptContentId,
      configSkillContentId,
      taskPromptContentId,
      planContentId,
      exitContentId,
      unitDescriptionContentId,
      checklistLabelContentId,
      documentContentId,
      handoffSummaryContentId,
      handoffNotesContentId,
      messageBodyContentId,
    ] = contentIds;
    if (!configPromptContentId || !messageBodyContentId) throw new Error('Expected content ids');

    await client.query('begin');
    try {
      await client.query(
        "insert into factory.access_grants (user_id, role) values ($1, 'factory_user')",
        [ownerId]
      );
      await client.query(
        'insert into factory.instruction_versions (id, owner_id, object_key, state) values ($1, $2, $3, $4)',
        [instructionId, ownerId, `instructions/${instructionId}`, 'ready']
      );
      blobKeys.push(`instructions/${instructionId}`);
      await client.query(
        'insert into factory.attempt_instructions (attempt_id, version_id) values ($1, $2)',
        [`attempt-${instructionId}`, instructionId]
      );
      for (const contentId of contentIds) {
        await insertContent(ownerId, contentId, blobKeys);
      }
      await client.query(
        "insert into factory.idempotency_records (owner_id, scope, key, request_hash) values ($1, 'scope', 'key', $2)",
        [ownerId, 'a'.repeat(64)]
      );
      await client.query(
        `insert into factory.journal (owner_id, actor, actor_kind, action, target, outcome)
         values ($1, $1, 'user', 'action', 'target', 'ok'),
                (null, $1, 'user', 'legacy_action', 'legacy_target', 'ok')`,
        [ownerId]
      );
      await client.query(
        'insert into factory.configurations (id, owner_id, version, current_revision_id) values ($1, $2, 1, $3)',
        [configurationId, ownerId, configurationRevisionId]
      );
      await client.query(
        `insert into factory.configuration_revisions
           (id, configuration_id, version, prompt_content_id, workflow)
         values ($1, $2, 1, $3, null)`,
        [configurationRevisionId, configurationId, configPromptContentId]
      );
      await client.query(
        `insert into factory.configuration_revision_skills (revision_id, name, content_id)
         values ($1, 'planning', $2)`,
        [configurationRevisionId, configSkillContentId]
      );
      await client.query(
        `insert into factory.configuration_profile_bindings
           (configuration_id, owner_id, profile_id, status, pending_profile_name)
         values ($1, $2, $3, 'pending_create', 'Profile')`,
        [configurationId, ownerId, randomUUID()]
      );
      await client.query(
        `insert into factory.configuration_profile_managed_items
           (configuration_id, kind, name, cloud_id)
         values ($1, 'instruction', 'factory-prompt', $2)`,
        [configurationId, randomUUID()]
      );
      await client.query(
        `insert into factory.configuration_profile_publications
           (configuration_id, owner_id, revision_id, status, confirmed_revision_id, confirmed_at)
         values ($1, $2, $3, 'confirmed', $3, now())`,
        [configurationId, ownerId, configurationRevisionId]
      );
      await client.query(
        'insert into factory.tasks (id, owner_id, version, current_revision_id) values ($1, $2, 1, $3)',
        [taskId, ownerId, taskRevisionId]
      );
      await client.query(
        `insert into factory.task_revisions
           (id, task_id, version, prompt_content_id, configuration_id, configuration_revision_id)
         values ($1, $2, 1, $3, $4, $5)`,
        [taskRevisionId, taskId, taskPromptContentId, configurationId, configurationRevisionId]
      );
      await client.query(
        `insert into factory.task_revision_milestones
           (revision_id, milestone_id, position, plan_content_id, exit_criteria_content_id, outline)
         values ($1, 'm1', 0, $2, $3, false)`,
        [taskRevisionId, planContentId, exitContentId]
      );
      await client.query(
        `insert into factory.task_revision_units
           (revision_id, unit_id, milestone_id, position, description_content_id)
         values ($1, 'A', 'm1', 0, $2), ($1, 'B', 'm1', 1, $2)`,
        [taskRevisionId, unitDescriptionContentId]
      );
      await client.query(
        `insert into factory.task_revision_unit_conditions
           (revision_id, unit_id, position, condition, prerequisite_unit_id, prerequisite_state)
         values ($1, 'B', 0, 'builtin:work_item_state', 'A', 'done')`,
        [taskRevisionId]
      );
      await client.query(
        `insert into factory.task_revision_unit_checklist
           (revision_id, unit_id, checklist_item_id, position, label_content_id)
         values ($1, 'A', 'c1', 0, $2)`,
        [taskRevisionId, checklistLabelContentId]
      );
      await client.query(
        `insert into factory.documents
           (id, owner_id, task_id, unit_id, name, version, current_revision_id)
         values ($1, $2, $3, 'A', 'docs/contract.yaml', 1, $4)`,
        [documentId, ownerId, taskId, documentRevisionId]
      );
      await client.query(
        `insert into factory.document_revisions
           (id, document_id, task_id, version, content_id, role, media_type, created_by)
         values ($1, $2, $3, 1, $4, 'contract', 'application/yaml', $5)`,
        [documentRevisionId, documentId, taskId, documentContentId, ownerId]
      );
      await client.query(
        `insert into factory.messages
           (id, owner_id, task_id, kind, actor_kind, actor_id, thread_id, body_content_id)
         values ($1, $2, $3, 'update', 'user', $2, $1, $4)`,
        [messageRootId, ownerId, taskId, messageBodyContentId]
      );
      await client.query(
        `insert into factory.messages
           (id, owner_id, task_id, kind, actor_kind, actor_id, reply_to_message_id, thread_id, body_content_id)
         values ($1, $2, $3, 'reply', 'user', $2, $4, $4, $5)`,
        [messageReplyId, ownerId, taskId, messageRootId, messageBodyContentId]
      );
      await client.query(
        `insert into factory.artifact_publications
           (id, owner_id, task_id, producer_unit_id, document_id, document_revision_id, version, created_by)
         values ($1, $2, $3, 'A', $4, $5, 1, $2),
                ($6, $2, $3, 'A', $4, $5, 2, $2)`,
        [publicationOneId, ownerId, taskId, documentId, documentRevisionId, publicationTwoId]
      );
      await client.query(
        `update factory.artifact_publications set supersedes_publication_id = $1 where id = $2`,
        [publicationOneId, publicationTwoId]
      );
      await client.query(
        `insert into factory.artifact_acceptances
           (id, owner_id, task_id, publication_id, action, actor, version)
         values ($1, $2, $3, $4, 'accept', $2, 1)`,
        [randomUUID(), ownerId, taskId, publicationOneId]
      );
      await client.query(
        `insert into factory.artifact_consumptions
           (id, owner_id, task_id, consumer_unit_id, publication_id, document_id, document_revision_id, version, created_by)
         values ($1, $2, $3, 'B', $4, $5, $6, 1, $2)`,
        [consumptionId, ownerId, taskId, publicationOneId, documentId, documentRevisionId]
      );
      await client.query(
        `insert into factory.artifact_acknowledgments
           (id, owner_id, task_id, consumption_id, consumer_unit_id, publication_id, document_id, document_revision_id, actor)
         values ($1, $2, $3, $4, 'B', $5, $6, $7, $2)`,
        [
          randomUUID(),
          ownerId,
          taskId,
          consumptionId,
          publicationTwoId,
          documentId,
          documentRevisionId,
        ]
      );
      await client.query(
        `insert into factory.handoffs
           (id, owner_id, task_id, producer_unit_id, version, current_revision_id)
         values ($1, $2, $3, 'A', 1, $4)`,
        [handoffId, ownerId, taskId, handoffRevisionId]
      );
      await client.query(
        `insert into factory.handoff_revisions
           (id, handoff_id, task_id, producer_unit_id, version, kind, summary_content_id, notes_content_id, implementation_refs, created_by)
         values ($1, $2, $3, 'A', 1, 'intermediate', $4, $5, '[]'::jsonb, $6)`,
        [
          handoffRevisionId,
          handoffId,
          taskId,
          handoffSummaryContentId,
          handoffNotesContentId,
          ownerId,
        ]
      );
      await client.query(
        `insert into factory.handoff_revision_outputs
           (revision_id, task_id, producer_unit_id, position, publication_id, document_id, document_revision_id)
         values ($1, $2, 'A', 0, $3, $4, $5)`,
        [handoffRevisionId, taskId, publicationOneId, documentId, documentRevisionId]
      );
      await client.query(
        `insert into factory.context_links
           (id, owner_id, task_id, source_unit_id, target_kind, target_unit_id, created_by)
         values ($1, $2, $3, 'A', 'unit', 'B', $2)`,
        [randomUUID(), ownerId, taskId]
      );
      await client.query(
        `insert into factory.manual_assertions
           (id, owner_id, task_id, target_kind, condition_id, asserted, version, actor)
         values ($1, $2, $3, 'task', 'gate', true, 1, $2)`,
        [randomUUID(), ownerId, taskId]
      );
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    }

    return {
      ownerId,
      instructionId,
      configurationId,
      configurationRevisionId,
      taskId,
      blobKeys,
    };
  }

  async function countOwnerRows(seeded: SeededOwner): Promise<Record<FactoryTable, number>> {
    const scopes: Record<FactoryTable, { where: string; params: unknown[] }> = {
      access_grants: { where: 'user_id = $1', params: [seeded.ownerId] },
      journal: {
        where: "owner_id = $1 OR (actor_kind = 'user' AND actor = $1)",
        params: [seeded.ownerId],
      },
      instruction_versions: { where: 'owner_id = $1', params: [seeded.ownerId] },
      content_versions: { where: 'owner_id = $1', params: [seeded.ownerId] },
      idempotency_records: { where: 'owner_id = $1', params: [seeded.ownerId] },
      attempt_instructions: {
        where: 'version_id = $1',
        params: [seeded.instructionId],
      },
      configurations: { where: 'owner_id = $1', params: [seeded.ownerId] },
      configuration_revisions: {
        where: 'configuration_id = $1',
        params: [seeded.configurationId],
      },
      configuration_revision_skills: {
        where: 'revision_id = $1',
        params: [seeded.configurationRevisionId],
      },
      configuration_profile_bindings: {
        where: 'owner_id = $1',
        params: [seeded.ownerId],
      },
      configuration_profile_managed_items: {
        where: 'configuration_id = $1',
        params: [seeded.configurationId],
      },
      configuration_profile_publications: {
        where: 'owner_id = $1',
        params: [seeded.ownerId],
      },
      tasks: { where: 'owner_id = $1', params: [seeded.ownerId] },
      task_revisions: { where: 'task_id = $1', params: [seeded.taskId] },
      task_revision_milestones: {
        where: 'revision_id in (select id from factory.task_revisions where task_id = $1)',
        params: [seeded.taskId],
      },
      task_revision_units: {
        where: 'revision_id in (select id from factory.task_revisions where task_id = $1)',
        params: [seeded.taskId],
      },
      task_revision_unit_conditions: {
        where: 'revision_id in (select id from factory.task_revisions where task_id = $1)',
        params: [seeded.taskId],
      },
      task_revision_unit_checklist: {
        where: 'revision_id in (select id from factory.task_revisions where task_id = $1)',
        params: [seeded.taskId],
      },
      documents: { where: 'owner_id = $1', params: [seeded.ownerId] },
      document_revisions: { where: 'task_id = $1', params: [seeded.taskId] },
      messages: { where: 'owner_id = $1', params: [seeded.ownerId] },
      artifact_publications: { where: 'owner_id = $1', params: [seeded.ownerId] },
      artifact_acceptances: { where: 'owner_id = $1', params: [seeded.ownerId] },
      artifact_consumptions: { where: 'owner_id = $1', params: [seeded.ownerId] },
      artifact_acknowledgments: { where: 'owner_id = $1', params: [seeded.ownerId] },
      handoffs: { where: 'owner_id = $1', params: [seeded.ownerId] },
      handoff_revisions: { where: 'task_id = $1', params: [seeded.taskId] },
      handoff_revision_outputs: { where: 'task_id = $1', params: [seeded.taskId] },
      context_links: { where: 'owner_id = $1', params: [seeded.ownerId] },
      manual_assertions: { where: 'owner_id = $1', params: [seeded.ownerId] },
    };
    const counts = {} as Record<FactoryTable, number>;
    for (const table of FACTORY_TABLES) {
      const scope = scopes[table];
      const result = await client.query<{ count: number }>(
        `select count(*)::int as count from factory.${table} where ${scope.where}`,
        scope.params
      );
      counts[table] = result.rows[0]?.count ?? 0;
    }
    return counts;
  }

  it('returns configuration_missing when Factory configuration is incomplete', async () => {
    const memory = memoryStore();
    jest
      .mocked(kfactoryBlobStore)
      .mockRejectedValueOnce(
        new Error('KFactory Blob requires a dedicated store ID and managed OIDC')
      );
    jest.mocked(kfactoryBlobStore).mockResolvedValue(memory.store);
    const ownerId = `missing-config-${randomUUID()}`;

    delete process.env.FACTORY_BLOB_STORE_ID;
    await expect(
      handleFactoryData({ request: requestFor(ownerId), step: step(), context: handlerContext() })
    ).resolves.toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
    expect(openKFactoryDatabase).not.toHaveBeenCalled();

    process.env.FACTORY_BLOB_STORE_ID = 'store_fixture';
    process.env.FACTORY_DELETION_DATABASE_URL = '';
    await expect(
      handleFactoryData({ request: requestFor(ownerId), step: step(), context: handlerContext() })
    ).resolves.toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
    expect(openKFactoryDatabase).not.toHaveBeenCalled();
  });

  it('returns configuration_missing when managed Blob identity is unavailable', async () => {
    jest
      .mocked(kfactoryBlobStore)
      .mockRejectedValueOnce(new Error('KFactory Blob requires managed OIDC'));

    await expect(
      handleFactoryData({
        request: requestFor(`missing-oidc-${randomUUID()}`),
        step: step(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
  });

  it('returns not_applicable for an authoritative absence without touching storage', async () => {
    const request = {
      ...requestFor(null),
      cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
    } as UserDeletionRequest;

    await expect(
      handleFactoryData({ request, step: step(), context: handlerContext() })
    ).resolves.toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(kfactoryBlobStore).not.toHaveBeenCalled();
    expect(openKFactoryDatabase).not.toHaveBeenCalled();
  });

  it('erases every Factory table and private blob for one owner even when traffic is disabled', async () => {
    process.env.FACTORY_ENABLED = 'false';
    const owner = await seedOwner(`owner-${randomUUID()}`);
    const other = await seedOwner(`other-${randomUUID()}`);
    const memory = memoryStore();
    for (const key of [...owner.blobKeys, ...other.blobKeys]) {
      memory.objects.set(key, 'sensitive factory content');
    }
    jest.mocked(kfactoryBlobStore).mockResolvedValue(memory.store);
    const ownerBefore = await countOwnerRows(owner);
    const otherBefore = await countOwnerRows(other);
    expect(Object.values(ownerBefore).every(count => count > 0)).toBe(true);
    expect(Object.values(otherBefore).every(count => count > 0)).toBe(true);

    const outcome = await handleFactoryData({
      request: requestFor(owner.ownerId),
      step: step(),
      context: handlerContext(),
    });

    const ownerRows = Object.values(ownerBefore).reduce((sum, count) => sum + count, 0);
    expect(outcome).toEqual({
      kind: 'succeeded',
      progress: { processed_count: ownerRows },
    });
    const ownerAfter = await countOwnerRows(owner);
    expect(ownerAfter).toEqual(Object.fromEntries(FACTORY_TABLES.map(table => [table, 0])));
    await expect(countOwnerRows(other)).resolves.toEqual(otherBefore);
    for (const key of owner.blobKeys) {
      expect(memory.objects.has(key)).toBe(false);
    }
    for (const key of other.blobKeys) {
      expect(memory.objects.has(key)).toBe(true);
    }
    expect(memory.deletedKeys).toEqual(expect.arrayContaining(owner.blobKeys));
    for (const key of other.blobKeys) {
      expect(memory.deletedKeys).not.toContain(key);
    }
  });

  it('keeps blob metadata rows when a blob delete fails and completes on retry', async () => {
    const owner = await seedOwner(`retry-${randomUUID()}`);
    const firstKey = owner.blobKeys[0];
    if (!firstKey) throw new Error('Expected a Factory blob key');
    let deleteAttempts = 0;
    let failed = false;
    const memory = memoryStore({
      onDelete: async () => {
        deleteAttempts++;
        if (!failed && deleteAttempts === 2) {
          failed = true;
          throw new Error('Blob delete unavailable');
        }
      },
    });
    for (const key of owner.blobKeys) memory.objects.set(key, 'sensitive factory content');
    jest.mocked(kfactoryBlobStore).mockResolvedValue(memory.store);
    const before = await countOwnerRows(owner);

    const beforeRows = Object.values(before).reduce((sum, count) => sum + count, 0);
    const first = await handleFactoryData({
      request: requestFor(owner.ownerId),
      step: step(),
      context: handlerContext(),
    });
    expect(first).toMatchObject({
      kind: 'retry',
      errorCode: 'factory_blob_delete_failed',
      httpStatusClass: 'error',
    });
    if (first.kind !== 'retry') throw new Error('Expected retry outcome');
    expect(first.progress?.processed_count ?? 0).toBeGreaterThan(0);
    expect(JSON.stringify(first)).not.toContain(owner.ownerId);
    expect(memory.objects.has(firstKey)).toBe(false);
    const afterFailure = await countOwnerRows(owner);
    expect(afterFailure.instruction_versions).toBe(0);
    expect(afterFailure.attempt_instructions).toBe(0);
    expect(afterFailure.content_versions).toBeGreaterThan(0);

    const retry = await handleFactoryData({
      request: requestFor(owner.ownerId),
      step: step(first.progress ?? {}),
      context: handlerContext(),
    });
    expect(retry).toEqual({
      kind: 'succeeded',
      progress: { processed_count: beforeRows },
    });
    await expect(countOwnerRows(owner)).resolves.toEqual(
      Object.fromEntries(FACTORY_TABLES.map(table => [table, 0]))
    );
    for (const key of owner.blobKeys) {
      expect(memory.objects.has(key)).toBe(false);
    }
  });

  it('treats already-missing private blobs as idempotent success', async () => {
    const owner = await seedOwner(`missing-blob-${randomUUID()}`);
    const memory = memoryStore({
      onDelete: async () => {
        throw Object.assign(new Error('Not found'), { name: 'NotFound' });
      },
    });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(memory.store);

    const outcome = await handleFactoryData({
      request: requestFor(owner.ownerId),
      step: step(),
      context: handlerContext(),
    });

    expect(outcome.kind).toBe('succeeded');
    await expect(countOwnerRows(owner)).resolves.toEqual(
      Object.fromEntries(FACTORY_TABLES.map(table => [table, 0]))
    );
  });

  it('does not treat a generic not-found error as an already-missing private blob', async () => {
    const owner = await seedOwner(`not-found-blob-${randomUUID()}`);
    const memory = memoryStore({
      onDelete: async () => {
        throw Object.assign(new Error('Blob not found'), { statusCode: 404 });
      },
    });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(memory.store);

    const outcome = await handleFactoryData({
      request: requestFor(owner.ownerId),
      step: step(),
      context: handlerContext(),
    });

    expect(outcome).toMatchObject({
      kind: 'retry',
      errorCode: 'factory_blob_delete_failed',
      httpStatusClass: 'error',
    });
    if (outcome.kind !== 'retry') throw new Error('Expected retry outcome');
    expect(outcome.progress?.processed_count ?? 0).toBeGreaterThan(0);
    const afterFailure = await countOwnerRows(owner);
    expect(afterFailure.content_versions).toBeGreaterThan(0);
    expect(afterFailure.instruction_versions).toBeGreaterThan(0);
  });

  it('commits bounded batches and continues when the handler signal fires', async () => {
    const owner = await seedOwner(`batching-${randomUUID()}`);
    const allBlobKeys = [...owner.blobKeys];
    for (let index = 0; index < 100; index++) {
      await insertContent(owner.ownerId, randomUUID(), allBlobKeys);
    }
    const memory = memoryStore();
    for (const key of allBlobKeys) memory.objects.set(key, 'sensitive factory content');
    jest.mocked(kfactoryBlobStore).mockResolvedValue(memory.store);
    const before = await countOwnerRows(owner);
    const beforeRows = Object.values(before).reduce((sum, count) => sum + count, 0);

    const controller = new AbortController();
    let deleteCalls = 0;
    const originalDelete = memory.store.delete;
    memory.store.delete = async key => {
      await originalDelete(key);
      deleteCalls++;
      if (deleteCalls === 100) controller.abort();
    };

    const first = await handleFactoryData({
      request: requestFor(owner.ownerId),
      step: step(),
      context: handlerContext({ signal: controller.signal }),
    });
    expect(first).toMatchObject({ kind: 'continue' });
    if (first.kind !== 'continue') throw new Error('Expected continue outcome');
    expect(first.progress?.processed_count ?? 0).toBeGreaterThan(0);
    expect(first.progress?.processed_count ?? 0).toBeLessThan(beforeRows);
    expect(JSON.stringify(first)).not.toContain(owner.ownerId);

    const retry = await handleFactoryData({
      request: requestFor(owner.ownerId),
      step: step(first.progress ?? {}),
      context: handlerContext(),
    });
    expect(retry).toEqual({
      kind: 'succeeded',
      progress: { processed_count: beforeRows },
    });
    await expect(countOwnerRows(owner)).resolves.toEqual(
      Object.fromEntries(FACTORY_TABLES.map(table => [table, 0]))
    );
    for (const key of allBlobKeys) {
      expect(memory.objects.has(key)).toBe(false);
    }
  });

  it('returns not_applicable when the user has no Factory data', async () => {
    const memory = memoryStore();
    jest.mocked(kfactoryBlobStore).mockResolvedValue(memory.store);

    await expect(
      handleFactoryData({
        request: requestFor(`empty-${randomUUID()}`),
        step: step(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'not_applicable' });
  });
});
