jest.mock('@/lib/kfactory/runtime', () => ({
  kfactoryEnabled: jest.fn(),
  withKFactoryDatabase: jest.fn(),
}));

jest.mock('@/lib/kfactory/blob', () => ({
  kfactoryBlobStore: jest.fn(),
}));

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import { UserDeletionCloudSubjectResolution, UserDeletionStepKey } from '@kilocode/db/schema-types';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { kfactoryPgConfig, type KFactoryDatabase } from '@/lib/kfactory/database';
import {
  artifactAcknowledgments,
  artifactAcceptances,
  artifactConsumptions,
  artifactPublications,
  contextLinks,
  handoffRevisionOutputs,
  handoffRevisions,
  handoffs,
} from '@/lib/kfactory/handoff-schema';
import { applyKFactoryMigrations } from '@/lib/kfactory/migrate';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
import {
  attemptInstructions,
  configurationProfileBindings,
  configurationProfileManagedItems,
  configurationProfilePublications,
  configurationRevisionSkills,
  configurationRevisions,
  configurations,
  contentVersions,
  documentRevisions,
  documents,
  idempotencyRecords,
  instructionVersions,
  kfactoryAccessGrants,
  kfactoryJournal,
  kfactoryMessages,
  taskRevisionMilestones,
  taskRevisionUnitChecklist,
  taskRevisionUnitConditions,
  taskRevisionUnits,
  taskRevisions,
  tasks,
} from '@/lib/kfactory/schema';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleKfactoryData } from '@/lib/user/deletion-queue/handlers/kfactory';

const FACTORY_TABLES = [
  'access_grants',
  'journal',
  'idempotency_records',
  'instruction_versions',
  'content_versions',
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

const kfactoryEnabledMock = kfactoryEnabled as unknown as jest.Mock;
const withKFactoryDatabaseMock = withKFactoryDatabase as unknown as jest.Mock;
const kfactoryBlobStoreMock = kfactoryBlobStore as unknown as jest.Mock;

function createMemoryStore() {
  const objects = new Map<string, string>();
  const deletedKeys: string[] = [];
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async () => null,
    delete: async key => {
      deletedKeys.push(key);
      objects.delete(key);
    },
  };
  return { objects, deletedKeys, store };
}

async function countTableRows(db: KFactoryDatabase) {
  const counts: Record<string, number> = {};
  for (const table of FACTORY_TABLES) {
    const result = await db.execute<{ count: number }>(
      sql.raw(`select count(*)::int as count from factory.${table}`)
    );
    counts[table] = result.rows[0]?.count ?? -1;
  }
  return counts;
}

async function insertFixture(db: KFactoryDatabase, ownerId: string) {
  const ids = {
    instruction: randomUUID(),
    content: randomUUID(),
    configuration: randomUUID(),
    configurationRevision: randomUUID(),
    task: randomUUID(),
    taskRevision: randomUUID(),
    document: randomUUID(),
    documentRevision: randomUUID(),
    message: randomUUID(),
    publication: randomUUID(),
    consumption: randomUUID(),
    handoff: randomUUID(),
    handoffRevision: randomUUID(),
  };
  await db.transaction(async tx => {
    await tx.insert(kfactoryAccessGrants).values({ userId: ownerId });
    await tx.insert(kfactoryJournal).values({
      ownerId,
      actor: ownerId,
      action: 'factory.erasure.test',
      target: 'factory.erasure',
      outcome: 'succeeded',
    });
    await tx.insert(idempotencyRecords).values({
      ownerId,
      scope: 'erasure-test',
      key: 'key',
      requestHash: 'a'.repeat(64),
    });
    await tx.insert(instructionVersions).values({
      id: ids.instruction,
      ownerId,
      objectKey: `instructions/${ids.instruction}`,
      state: 'ready',
    });
    await tx.insert(attemptInstructions).values({
      attemptId: randomUUID(),
      versionId: ids.instruction,
    });
    await tx.insert(contentVersions).values({
      id: ids.content,
      ownerId,
      objectKey: `content/${ids.content}`,
      state: 'ready',
    });
    await tx.insert(configurations).values({
      id: ids.configuration,
      ownerId,
      version: 1,
      currentRevisionId: ids.configurationRevision,
    });
    await tx.insert(configurationRevisions).values({
      id: ids.configurationRevision,
      configurationId: ids.configuration,
      version: 1,
      promptContentId: ids.content,
    });
    await tx.insert(configurationRevisionSkills).values({
      revisionId: ids.configurationRevision,
      name: 'skill',
      contentId: ids.content,
    });
    await tx.insert(configurationProfileBindings).values({
      configurationId: ids.configuration,
      ownerId,
      profileId: randomUUID(),
      status: 'connected',
    });
    await tx.insert(configurationProfileManagedItems).values({
      configurationId: ids.configuration,
      kind: 'instruction',
      name: 'instruction',
      cloudId: randomUUID(),
    });
    await tx.insert(configurationProfilePublications).values({
      configurationId: ids.configuration,
      ownerId,
      revisionId: ids.configurationRevision,
      status: 'confirmed',
      confirmedRevisionId: ids.configurationRevision,
      confirmedAt: new Date(),
    });
    await tx.insert(tasks).values({
      id: ids.task,
      ownerId,
      version: 1,
      currentRevisionId: ids.taskRevision,
    });
    await tx.insert(taskRevisions).values({
      id: ids.taskRevision,
      taskId: ids.task,
      version: 1,
      promptContentId: ids.content,
      configurationId: ids.configuration,
      configurationRevisionId: ids.configurationRevision,
    });
    await tx.insert(taskRevisionMilestones).values({
      revisionId: ids.taskRevision,
      milestoneId: 'milestone-1',
      position: 0,
      outline: false,
    });
    await tx.insert(taskRevisionUnits).values({
      revisionId: ids.taskRevision,
      unitId: 'unit-1',
      milestoneId: 'milestone-1',
      position: 0,
      descriptionContentId: ids.content,
      state: 'pending',
    });
    await tx.insert(taskRevisionUnitConditions).values({
      revisionId: ids.taskRevision,
      unitId: 'unit-1',
      position: 0,
      prerequisiteUnitId: 'unit-1',
      prerequisiteState: 'pending',
    });
    await tx.insert(taskRevisionUnitChecklist).values({
      revisionId: ids.taskRevision,
      unitId: 'unit-1',
      checklistItemId: 'item-1',
      position: 0,
      labelContentId: ids.content,
      done: false,
    });
    await tx.insert(documents).values({
      id: ids.document,
      ownerId,
      taskId: ids.task,
      name: 'document',
      version: 1,
      currentRevisionId: ids.documentRevision,
    });
    await tx.insert(documentRevisions).values({
      id: ids.documentRevision,
      documentId: ids.document,
      taskId: ids.task,
      version: 1,
      contentId: ids.content,
      mediaType: 'text/plain',
      createdBy: ownerId,
    });
    await tx.insert(kfactoryMessages).values({
      id: ids.message,
      ownerId,
      taskId: ids.task,
      kind: 'update',
      actorKind: 'user',
      actorId: ownerId,
      threadId: ids.message,
      bodyContentId: ids.content,
      version: 1,
    });
    await tx.insert(artifactPublications).values({
      id: ids.publication,
      ownerId,
      taskId: ids.task,
      producerUnitId: 'unit-1',
      documentId: ids.document,
      documentRevisionId: ids.documentRevision,
      version: 1,
      createdBy: ownerId,
    });
    await tx.insert(artifactAcceptances).values({
      id: randomUUID(),
      ownerId,
      taskId: ids.task,
      publicationId: ids.publication,
      action: 'accept',
      actor: ownerId,
      version: 1,
    });
    await tx.insert(artifactConsumptions).values({
      id: ids.consumption,
      ownerId,
      taskId: ids.task,
      consumerUnitId: 'unit-1',
      publicationId: ids.publication,
      documentId: ids.document,
      documentRevisionId: ids.documentRevision,
      version: 1,
      createdBy: ownerId,
    });
    await tx.insert(artifactAcknowledgments).values({
      id: randomUUID(),
      ownerId,
      taskId: ids.task,
      consumptionId: ids.consumption,
      consumerUnitId: 'unit-1',
      publicationId: ids.publication,
      documentId: ids.document,
      documentRevisionId: ids.documentRevision,
      actor: ownerId,
    });
    await tx.insert(handoffs).values({
      id: ids.handoff,
      ownerId,
      taskId: ids.task,
      producerUnitId: 'unit-1',
      version: 1,
      currentRevisionId: ids.handoffRevision,
    });
    await tx.insert(handoffRevisions).values({
      id: ids.handoffRevision,
      handoffId: ids.handoff,
      taskId: ids.task,
      producerUnitId: 'unit-1',
      version: 1,
      kind: 'intermediate',
      summaryContentId: ids.content,
      notesContentId: ids.content,
      createdBy: ownerId,
    });
    await tx.insert(handoffRevisionOutputs).values({
      revisionId: ids.handoffRevision,
      taskId: ids.task,
      producerUnitId: 'unit-1',
      position: 0,
      publicationId: ids.publication,
      documentId: ids.document,
      documentRevisionId: ids.documentRevision,
    });
    await tx.insert(contextLinks).values({
      id: randomUUID(),
      ownerId,
      taskId: ids.task,
      sourceUnitId: 'unit-1',
      targetKind: 'unit',
      targetUnitId: 'unit-1',
      createdBy: ownerId,
    });
  });
  return {
    instructionKey: `instructions/${ids.instruction}`,
    contentKey: `content/${ids.content}`,
  };
}

function handlerArgs(ownerId: string) {
  const request = {
    id: 'request-id',
    user_id: ownerId,
    cloud_subject_resolution: UserDeletionCloudSubjectResolution.CurrentUser,
  } as UserDeletionRequest;
  const step = {
    step_key: UserDeletionStepKey.KfactoryData,
    progress_json: {},
  } as UserDeletionStep;
  const context: DeletionHandlerContext = {
    requestId: request.id,
    stepKey: UserDeletionStepKey.KfactoryData,
    claimToken: 'claim-token',
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
  return { request, step, context };
}

describe('handleKfactoryData', () => {
  const databaseName = `factory_erasure_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase | undefined;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory erasure tests require loopback PostgreSQL');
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
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory erasure test connection failed'));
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

  beforeEach(async () => {
    if (!db) throw new Error('Expected the KFactory test database');
    await db.execute(
      sql.raw(
        `TRUNCATE TABLE ${FACTORY_TABLES.map(table => `factory.${table}`).join(', ')} RESTART IDENTITY CASCADE`
      )
    );
    kfactoryEnabledMock.mockReset().mockReturnValue(true);
    withKFactoryDatabaseMock
      .mockReset()
      .mockImplementation((operation: (database: KFactoryDatabase) => Promise<unknown>) =>
        operation(db!)
      );
    kfactoryBlobStoreMock.mockReset().mockResolvedValue(createMemoryStore().store);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('erases all 29 user-owned Factory tables and deletes blobs before version rows', async () => {
    if (!db) throw new Error('Expected the KFactory test database');
    const testDb = db;
    const ownerId = `canary-factory-owner-${randomUUID()}`;
    const otherOwnerId = `oauth/factory-other-${randomUUID()}`;
    const ownerFixture = await insertFixture(testDb, ownerId);
    await insertFixture(testDb, otherOwnerId);
    const memory = createMemoryStore();
    const store: KFactoryBlobStore = {
      ...memory.store,
      delete: async key => {
        const instructionRows = await testDb
          .select({ id: instructionVersions.id })
          .from(instructionVersions)
          .where(eq(instructionVersions.ownerId, ownerId));
        const contentRows = await testDb
          .select({ id: contentVersions.id })
          .from(contentVersions)
          .where(eq(contentVersions.ownerId, ownerId));
        expect(instructionRows.length + contentRows.length).toBeGreaterThan(0);
        await memory.store.delete(key);
      },
    };
    kfactoryBlobStoreMock.mockResolvedValue(store);
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(await countTableRows(testDb)).toEqual(
      Object.fromEntries(FACTORY_TABLES.map(table => [table, 2]))
    );

    const outcome = await handleKfactoryData(handlerArgs(ownerId));

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 29 } });
    expect(await countTableRows(testDb)).toEqual(
      Object.fromEntries(FACTORY_TABLES.map(table => [table, 1]))
    );
    expect(memory.deletedKeys.sort()).toEqual(
      [ownerFixture.instructionKey, ownerFixture.contentKey].sort()
    );
    expect(JSON.stringify(outcome)).not.toContain(ownerId);
    expect(consoleSpy).not.toHaveBeenCalled();
  });

  it('retries idempotently after a partial blob deletion failure', async () => {
    if (!db) throw new Error('Expected the KFactory test database');
    const testDb = db;
    const ownerId = `oauth/factory-retry-${randomUUID()}`;
    const otherOwnerId = `oauth/factory-retry-other-${randomUUID()}`;
    const fixture = await insertFixture(testDb, ownerId);
    await insertFixture(testDb, otherOwnerId);
    const memory = createMemoryStore();
    let calls = 0;
    const failingDelete = jest.fn(async (key: string) => {
      calls++;
      if (calls === 2) throw new Error('blob storage unavailable');
      await memory.store.delete(key);
    });
    kfactoryBlobStoreMock.mockResolvedValue({ ...memory.store, delete: failingDelete });

    const first = await handleKfactoryData(handlerArgs(ownerId));
    expect(first).toMatchObject({
      kind: 'retry',
      errorCode: 'kfactory_data_delete_failed',
      httpStatusClass: 'error',
    });
    expect(await countTableRows(testDb)).toEqual(
      Object.fromEntries(FACTORY_TABLES.map(table => [table, 2]))
    );
    expect(memory.deletedKeys).toEqual([fixture.instructionKey]);

    const second = await handleKfactoryData(handlerArgs(ownerId));
    expect(second).toEqual({ kind: 'succeeded', progress: { processed_count: 29 } });
    expect(await countTableRows(testDb)).toEqual(
      Object.fromEntries(FACTORY_TABLES.map(table => [table, 1]))
    );
  });

  it('returns not_applicable when Factory is disabled without touching storage', async () => {
    kfactoryEnabledMock.mockReturnValue(false);

    const outcome = await handleKfactoryData(handlerArgs(`oauth/factory-disabled-${randomUUID()}`));

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(withKFactoryDatabaseMock).not.toHaveBeenCalled();
    expect(kfactoryBlobStoreMock).not.toHaveBeenCalled();
  });

  it('returns not_applicable when the user has no Factory records', async () => {
    if (!db) throw new Error('Expected the KFactory test database');
    const memory = createMemoryStore();
    kfactoryBlobStoreMock.mockResolvedValue(memory.store);

    const outcome = await handleKfactoryData(handlerArgs(`oauth/factory-empty-${randomUUID()}`));

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(memory.deletedKeys).toEqual([]);
  });
});
