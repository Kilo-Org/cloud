import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { PgTable } from 'drizzle-orm/pg-core';
import pg from 'pg';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import { UserDeletionStepKey, UserDeletionStepStatus } from '@kilocode/db/schema-types';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { openKFactoryDatabase, type KFactoryDatabase } from '@/lib/kfactory/database';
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
import {
  attemptInstructions,
  configurationProfileBindings,
  configurationProfileManagedItems,
  configurationProfilePublications,
  configurationRevisions,
  configurationRevisionSkills,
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
import { manualAssertions } from '@/lib/kfactory/transition-schema';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleKfactory } from '@/lib/user/deletion-queue/handlers/kfactory';

jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('@/lib/kfactory/database', () => ({
  ...jest.requireActual('@/lib/kfactory/database'),
  openKFactoryDatabase: jest.fn(),
}));

jest.setTimeout(120_000);

const deleteBlobMock = jest.mocked(kfactoryBlobStore);

function handlerContext(): DeletionHandlerContext {
  return {
    requestId: 'req-kfactory',
    stepKey: UserDeletionStepKey.Kfactory,
    claimToken: crypto.randomUUID(),
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
}

function handlerInput(userId: string) {
  return {
    request: { user_id: userId } as UserDeletionRequest,
    step: {
      step_key: UserDeletionStepKey.Kfactory,
      status: UserDeletionStepStatus.Running,
      progress_json: {},
    } as UserDeletionStep,
    context: handlerContext(),
  };
}

describe('handleKfactory', () => {
  const databaseName = `kfactory_deletion_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let testPool: pg.Pool | undefined;
  let testDb: KFactoryDatabase;
  let baseUrl: URL;
  function connectionUrl(database: string): string {
    const url = new URL(baseUrl.href);
    url.pathname = `/${database}`;
    return url.href;
  }
  let created = false;
  const originalFactoryDatabaseUrl = process.env.FACTORY_DATABASE_URL;

  async function populateFactoryGraph(ownerId: string) {
    return testDb.transaction(async tx => {
      const testDb = tx;
      const contentId = randomUUID();
      const contentKey = `content/${contentId}`;
      await testDb.insert(contentVersions).values({
        id: contentId,
        ownerId,
        objectKey: contentKey,
        state: 'ready',
      });

      const instructionId = randomUUID();
      const instructionKey = `instructions/${instructionId}`;
      await testDb.insert(instructionVersions).values({
        id: instructionId,
        ownerId,
        objectKey: instructionKey,
        state: 'ready',
      });
      await testDb.insert(attemptInstructions).values({
        attemptId: `attempt-${randomUUID()}`,
        versionId: instructionId,
      });

      const configurationId = randomUUID();
      const configurationRevisionId = randomUUID();
      await testDb.insert(configurations).values({
        id: configurationId,
        ownerId,
        currentRevisionId: configurationRevisionId,
      });
      await testDb.insert(configurationRevisions).values({
        id: configurationRevisionId,
        configurationId,
        version: 1,
        promptContentId: contentId,
      });
      await testDb.insert(configurationRevisionSkills).values({
        revisionId: configurationRevisionId,
        name: 'skill-1',
        contentId,
      });
      await testDb.insert(configurationProfileBindings).values({
        configurationId,
        ownerId,
        profileId: randomUUID(),
        status: 'pending_create',
        pendingProfileName: 'Profile',
      });
      await testDb.insert(configurationProfileManagedItems).values({
        configurationId,
        kind: 'skill',
        name: 'skill-1',
        cloudId: randomUUID(),
      });
      await testDb.insert(configurationProfilePublications).values({
        configurationId,
        ownerId,
        revisionId: configurationRevisionId,
        status: 'pending',
      });

      const taskId = randomUUID();
      const taskRevisionId = randomUUID();
      await testDb.insert(tasks).values({ id: taskId, ownerId, currentRevisionId: taskRevisionId });
      await testDb.insert(taskRevisions).values({
        id: taskRevisionId,
        taskId,
        version: 1,
        promptContentId: contentId,
        configurationId,
        configurationRevisionId,
      });
      await testDb.insert(taskRevisionMilestones).values({
        revisionId: taskRevisionId,
        milestoneId: 'M1',
        position: 0,
        planContentId: contentId,
        exitCriteriaContentId: contentId,
      });
      await testDb.insert(taskRevisionUnits).values({
        revisionId: taskRevisionId,
        unitId: 'U1',
        milestoneId: 'M1',
        position: 0,
        descriptionContentId: contentId,
      });
      await testDb.insert(taskRevisionUnitConditions).values({
        revisionId: taskRevisionId,
        unitId: 'U1',
        position: 0,
        prerequisiteUnitId: 'U1',
        prerequisiteState: 'done',
      });
      await testDb.insert(taskRevisionUnitChecklist).values({
        revisionId: taskRevisionId,
        unitId: 'U1',
        checklistItemId: 'C1',
        position: 0,
        labelContentId: contentId,
      });

      const documentId = randomUUID();
      const documentRevisionId = randomUUID();
      await testDb.insert(documents).values({
        id: documentId,
        ownerId,
        taskId,
        name: 'doc',
        version: 1,
        currentRevisionId: documentRevisionId,
      });
      await testDb.insert(documentRevisions).values({
        id: documentRevisionId,
        documentId,
        taskId,
        version: 1,
        contentId,
        mediaType: 'text/markdown',
        createdBy: 'user',
      });

      const messageId = randomUUID();
      await testDb.insert(kfactoryMessages).values({
        id: messageId,
        ownerId,
        taskId,
        kind: 'update',
        actorKind: 'user',
        actorId: 'user',
        threadId: messageId,
        bodyContentId: contentId,
      });

      const publicationId = randomUUID();
      await testDb.insert(artifactPublications).values({
        id: publicationId,
        ownerId,
        taskId,
        producerUnitId: 'U1',
        documentId,
        documentRevisionId,
        version: 1,
        createdBy: 'user',
      });
      await testDb.insert(artifactAcceptances).values({
        id: randomUUID(),
        ownerId,
        taskId,
        publicationId,
        action: 'accept',
        actor: 'user',
        version: 1,
      });
      const consumptionId = randomUUID();
      await testDb.insert(artifactConsumptions).values({
        id: consumptionId,
        ownerId,
        taskId,
        consumerUnitId: 'U2',
        publicationId,
        documentId,
        documentRevisionId,
        version: 1,
        createdBy: 'user',
      });
      await testDb.insert(artifactAcknowledgments).values({
        id: randomUUID(),
        ownerId,
        taskId,
        consumptionId,
        consumerUnitId: 'U2',
        publicationId,
        documentId,
        documentRevisionId,
        actor: 'user',
      });

      const handoffId = randomUUID();
      const handoffRevisionId = randomUUID();
      await testDb.insert(handoffs).values({
        id: handoffId,
        ownerId,
        taskId,
        producerUnitId: 'U1',
        version: 1,
        currentRevisionId: handoffRevisionId,
      });
      await testDb.insert(handoffRevisions).values({
        id: handoffRevisionId,
        handoffId,
        taskId,
        producerUnitId: 'U1',
        version: 1,
        kind: 'final',
        summaryContentId: contentId,
        notesContentId: contentId,
        createdBy: 'user',
      });
      await testDb.insert(handoffRevisionOutputs).values({
        revisionId: handoffRevisionId,
        taskId,
        producerUnitId: 'U1',
        position: 0,
        publicationId,
        documentId,
        documentRevisionId,
      });

      await testDb.insert(contextLinks).values({
        id: randomUUID(),
        ownerId,
        taskId,
        sourceUnitId: 'U1',
        targetKind: 'artifact',
        targetPublicationId: publicationId,
        targetDocumentId: documentId,
        targetDocumentRevisionId: documentRevisionId,
        createdBy: 'user',
      });
      await testDb.insert(manualAssertions).values({
        id: randomUUID(),
        ownerId,
        taskId,
        targetKind: 'task',
        conditionId: 'C1',
        asserted: true,
        version: 1,
        actor: 'user',
      });
      await testDb.insert(idempotencyRecords).values({
        ownerId,
        scope: 'test',
        key: 'k1',
        requestHash: 'a'.repeat(64),
      });
      await testDb.insert(kfactoryJournal).values({
        ownerId,
        actor: 'user',
        actorKind: 'user',
        action: 'test',
        target: 'test',
        outcome: 'ok',
      });
      await testDb.insert(kfactoryAccessGrants).values({ userId: ownerId });

      return { contentId, contentKey, instructionId, instructionKey };
    });
  }

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory deletion tests require loopback PostgreSQL');
    }
    baseUrl = url;
    admin = new pg.Client({
      connectionString: connectionUrl('postgres'),
      query_timeout: 0,
    });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    created = true;
    client = new pg.Client({ connectionString: connectionUrl(databaseName) });
    await client.connect();
    await applyKFactoryMigrations(client);
    testPool = new pg.Pool({ connectionString: connectionUrl(databaseName) });
    testPool.on('error', () => undefined);
    testDb = drizzle(testPool);
  });

  afterAll(async () => {
    await testPool?.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
    if (originalFactoryDatabaseUrl === undefined) delete process.env.FACTORY_DATABASE_URL;
    else process.env.FACTORY_DATABASE_URL = originalFactoryDatabaseUrl;
  });

  beforeEach(() => {
    process.env.FACTORY_DATABASE_URL = 'postgresql://localhost:5432/factory';
    jest.mocked(openKFactoryDatabase).mockImplementation(() => {
      const pool = new pg.Pool({ connectionString: connectionUrl(databaseName) });
      pool.on('error', () => undefined);
      return { db: drizzle(pool), pool };
    });
  });

  afterEach(() => {
    deleteBlobMock.mockReset();
  });

  function memoryStore(
    entries: Map<string, string>,
    onDelete?: (key: string) => void | Promise<void>
  ): KFactoryBlobStore {
    return {
      put: async (key, text) => {
        entries.set(key, text);
      },
      get: async key => {
        const text = entries.get(key);
        return text === undefined ? null : new Response(text).body;
      },
      delete: async key => {
        await onDelete?.(key);
        entries.delete(key);
      },
    };
  }

  it('deletes blobs before metadata rows in FK order and leaves other users untouched', async () => {
    const ownerId = `oauth/factory-owner-${randomUUID()}`;
    const otherOwnerId = `oauth/factory-other-${randomUUID()}`;
    const graph = await populateFactoryGraph(ownerId);
    const otherContentId = randomUUID();
    const otherContentKey = `content/${otherContentId}`;
    const otherInstructionId = randomUUID();
    const otherInstructionKey = `instructions/${otherInstructionId}`;
    await testDb.insert(contentVersions).values({
      id: otherContentId,
      ownerId: otherOwnerId,
      objectKey: otherContentKey,
      state: 'ready',
    });
    await testDb.insert(instructionVersions).values({
      id: otherInstructionId,
      ownerId: otherOwnerId,
      objectKey: otherInstructionKey,
      state: 'ready',
    });
    await testDb.insert(kfactoryAccessGrants).values({ userId: otherOwnerId });
    const deletedKeys: string[] = [];
    const entries = new Map([
      [graph.contentKey, 'synthetic content'],
      [graph.instructionKey, 'synthetic instructions'],
      [otherContentKey, 'other content'],
      [otherInstructionKey, 'other instructions'],
    ]);
    const store = memoryStore(entries, async key => {
      deletedKeys.push(key);
      if (key === graph.contentKey) {
        const rows = await testDb
          .select({ id: contentVersions.id })
          .from(contentVersions)
          .where(eq(contentVersions.id, graph.contentId));
        expect(rows).toHaveLength(1);
      }
      if (key === graph.instructionKey) {
        const rows = await testDb
          .select({ id: instructionVersions.id })
          .from(instructionVersions)
          .where(eq(instructionVersions.id, graph.instructionId));
        expect(rows).toHaveLength(1);
      }
    });
    deleteBlobMock.mockResolvedValue(store);

    const outcome = await handleKfactory(handlerInput(ownerId));

    expect(outcome.kind).toBe('succeeded');
    expect(deletedKeys).toEqual(expect.arrayContaining([graph.contentKey, graph.instructionKey]));
    expect(deletedKeys).not.toContain(otherContentKey);
    expect(deletedKeys).not.toContain(otherInstructionKey);
    expect([...entries.keys()].sort()).toEqual([otherContentKey, otherInstructionKey].sort());

    const emptyTables: PgTable[] = [
      attemptInstructions,
      configurations,
      configurationRevisions,
      configurationRevisionSkills,
      configurationProfileBindings,
      configurationProfileManagedItems,
      configurationProfilePublications,
      tasks,
      taskRevisions,
      taskRevisionMilestones,
      taskRevisionUnits,
      taskRevisionUnitConditions,
      taskRevisionUnitChecklist,
      documents,
      documentRevisions,
      kfactoryMessages,
      artifactPublications,
      artifactAcceptances,
      artifactConsumptions,
      artifactAcknowledgments,
      handoffs,
      handoffRevisions,
      handoffRevisionOutputs,
      contextLinks,
      manualAssertions,
      idempotencyRecords,
      kfactoryJournal,
    ];
    for (const table of emptyTables) {
      const rows = await testDb.select().from(table);
      expect(rows).toHaveLength(0);
    }
    expect(
      await testDb.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(0);
    expect(
      await testDb
        .select()
        .from(instructionVersions)
        .where(eq(instructionVersions.ownerId, ownerId))
    ).toHaveLength(0);
    expect(
      await testDb
        .select()
        .from(kfactoryAccessGrants)
        .where(eq(kfactoryAccessGrants.userId, ownerId))
    ).toHaveLength(0);

    expect(
      await testDb.select().from(contentVersions).where(eq(contentVersions.ownerId, otherOwnerId))
    ).toHaveLength(1);
    expect(
      await testDb
        .select()
        .from(instructionVersions)
        .where(eq(instructionVersions.ownerId, otherOwnerId))
    ).toHaveLength(1);
    expect(
      await testDb
        .select()
        .from(kfactoryAccessGrants)
        .where(eq(kfactoryAccessGrants.userId, otherOwnerId))
    ).toHaveLength(1);
  });

  it('retries without deleting the content row when blob storage fails and redacts identifiers', async () => {
    const ownerId = `oauth/factory-retry-${randomUUID()}`;
    const graph = await populateFactoryGraph(ownerId);
    const canary = 'SYNTHETIC_CANARY_3c9a71';
    const entries = new Map([[graph.contentKey, 'synthetic content']]);
    deleteBlobMock.mockResolvedValue(
      memoryStore(entries, key => {
        if (key === graph.contentKey) {
          throw new Error(`blob failure ${canary} ${ownerId} ${key}`);
        }
      })
    );

    const first = await handleKfactory(handlerInput(ownerId));

    expect(first).toMatchObject({
      kind: 'retry',
      errorCode: 'kfactory_blob_delete_failed',
      httpStatusClass: 'error',
    });
    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain(ownerId);
    expect(serialized).not.toContain(graph.contentKey);
    expect(
      await testDb.select().from(contentVersions).where(eq(contentVersions.id, graph.contentId))
    ).toHaveLength(1);

    deleteBlobMock.mockResolvedValue(memoryStore(entries));
    const second = await handleKfactory(handlerInput(ownerId));

    expect(second.kind).toBe('succeeded');
    expect(
      await testDb.select().from(contentVersions).where(eq(contentVersions.id, graph.contentId))
    ).toHaveLength(0);
  });

  it('is idempotent when the user has no Factory data', async () => {
    const ownerId = `oauth/factory-empty-${randomUUID()}`;
    deleteBlobMock.mockResolvedValue(memoryStore(new Map()));

    const outcome = await handleKfactory(handlerInput(ownerId));

    expect(outcome).toEqual({ kind: 'succeeded' });
  });
});
