import { randomUUID } from 'node:crypto';
import { count, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import { UserDeletionCloudSubjectResolution, UserDeletionStepKey } from '@kilocode/db/schema-types';
import { kfactoryPgConfig, type KFactoryDatabase } from '@/lib/kfactory/database';
import { applyKFactoryMigrations } from '@/lib/kfactory/migrate';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { createKFactoryConfiguration } from '@/lib/kfactory/configurations';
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
import {
  artifactAcceptances,
  artifactAcknowledgments,
  artifactConsumptions,
  artifactPublications,
  contextLinks,
  handoffRevisionOutputs,
  handoffRevisions,
  handoffs,
} from '@/lib/kfactory/handoff-schema';
import { manualAssertions } from '@/lib/kfactory/transition-schema';
import { createKFactoryTask } from '@/lib/kfactory/tasks';
import { handleKfactory } from '@/lib/user/deletion-queue/handlers/kfactory';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

jest.mock('@/lib/kfactory/runtime', () => ({
  kfactoryEnabled: jest.fn(),
  withKFactoryDatabase: jest.fn(),
}));
jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));

const kfactoryEnabledMock = jest.mocked(kfactoryEnabled);
const withKFactoryDatabaseMock = jest.mocked(withKFactoryDatabase);
const kfactoryBlobStoreMock = jest.mocked(kfactoryBlobStore);

function handlerContext(): DeletionHandlerContext {
  return {
    requestId: randomUUID(),
    stepKey: UserDeletionStepKey.Kfactory,
    claimToken: randomUUID(),
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
}

function requestFor(userId: string): UserDeletionRequest {
  return { id: randomUUID(), user_id: userId } as UserDeletionRequest;
}

function stepFor(progress: Record<string, unknown> = {}): UserDeletionStep {
  return { step_key: UserDeletionStepKey.Kfactory, progress_json: progress } as UserDeletionStep;
}

function memoryStore(
  objects: Map<string, string>,
  hooks?: { onDelete?: (key: string) => Promise<void> | void }
) {
  const store: KFactoryBlobStore = {
    async put(key, text) {
      objects.set(key, text);
    },
    async get(key) {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    async delete(key) {
      await hooks?.onDelete?.(key);
      objects.delete(key);
    },
  };
  return store;
}

async function seedCompleteKFactoryGraph(
  database: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string
) {
  const contentId = randomUUID();
  const contentKey = `content/${contentId}`;
  const instructionId = randomUUID();
  const instructionKey = `instructions/${instructionId}`;
  const configurationId = randomUUID();
  const configurationRevisionId = randomUUID();
  const taskId = randomUUID();
  const taskRevisionId = randomUUID();
  const documentId = randomUUID();
  const documentRevisionId = randomUUID();
  const rootMessageId = randomUUID();
  const replyMessageId = randomUUID();
  const firstPublicationId = randomUUID();
  const secondPublicationId = randomUUID();
  const consumptionId = randomUUID();
  const handoffId = randomUUID();
  const handoffRevisionId = randomUUID();

  await database.transaction(async db => {
    await db.insert(contentVersions).values({
      id: contentId,
      ownerId,
      objectKey: contentKey,
      state: 'ready',
    });
    await store.put(contentKey, 'synthetic content');
    await db.insert(instructionVersions).values({
      id: instructionId,
      ownerId,
      objectKey: instructionKey,
      state: 'ready',
    });
    await store.put(instructionKey, 'synthetic instructions');
    await db.insert(attemptInstructions).values({
      attemptId: `attempt-${randomUUID()}`,
      versionId: instructionId,
    });

    await db.insert(configurations).values({
      id: configurationId,
      ownerId,
      version: 1,
      currentRevisionId: configurationRevisionId,
    });
    await db.insert(configurationRevisions).values({
      id: configurationRevisionId,
      configurationId,
      version: 1,
      promptContentId: contentId,
    });
    await db.insert(configurationRevisionSkills).values({
      revisionId: configurationRevisionId,
      name: 'synthetic-skill',
      contentId,
    });
    await db.insert(configurationProfileBindings).values({
      configurationId,
      ownerId,
      profileId: randomUUID(),
      status: 'connected',
    });
    await db.insert(configurationProfileManagedItems).values({
      configurationId,
      kind: 'instruction',
      name: 'synthetic-item',
      cloudId: randomUUID(),
    });
    await db.insert(configurationProfilePublications).values({
      configurationId,
      ownerId,
      revisionId: configurationRevisionId,
      status: 'pending',
    });

    await db.insert(tasks).values({
      id: taskId,
      ownerId,
      version: 1,
      currentRevisionId: taskRevisionId,
    });
    await db.insert(taskRevisions).values({
      id: taskRevisionId,
      taskId,
      version: 1,
      promptContentId: contentId,
      configurationId,
      configurationRevisionId,
    });
    await db.insert(taskRevisionMilestones).values({
      revisionId: taskRevisionId,
      milestoneId: 'M1',
      position: 0,
      planContentId: contentId,
      exitCriteriaContentId: contentId,
    });
    await db.insert(taskRevisionUnits).values({
      revisionId: taskRevisionId,
      unitId: 'U1',
      milestoneId: 'M1',
      position: 0,
      descriptionContentId: contentId,
    });
    await db.insert(taskRevisionUnitConditions).values({
      revisionId: taskRevisionId,
      unitId: 'U1',
      position: 0,
      prerequisiteUnitId: 'U1',
      prerequisiteState: 'pending',
    });
    await db.insert(taskRevisionUnitChecklist).values({
      revisionId: taskRevisionId,
      unitId: 'U1',
      checklistItemId: 'C1',
      position: 0,
      labelContentId: contentId,
    });

    await db.insert(documents).values({
      id: documentId,
      ownerId,
      taskId,
      name: 'synthetic-document',
      version: 1,
      currentRevisionId: documentRevisionId,
    });
    await db.insert(documentRevisions).values({
      id: documentRevisionId,
      documentId,
      taskId,
      version: 1,
      contentId,
      mediaType: 'text/plain',
      createdBy: 'synthetic-user',
    });

    await db.insert(kfactoryMessages).values({
      id: rootMessageId,
      ownerId,
      taskId,
      kind: 'update',
      actorKind: 'user',
      actorId: 'synthetic-user',
      threadId: rootMessageId,
      documentId,
      documentRevisionId,
      bodyContentId: contentId,
    });
    await db.insert(kfactoryMessages).values({
      id: replyMessageId,
      ownerId,
      taskId,
      kind: 'reply',
      actorKind: 'factory',
      actorId: 'synthetic-factory',
      sourceUnitId: 'U1',
      replyToMessageId: rootMessageId,
      threadId: rootMessageId,
      bodyContentId: contentId,
    });

    await db.insert(artifactPublications).values({
      id: firstPublicationId,
      ownerId,
      taskId,
      producerUnitId: 'U1',
      documentId,
      documentRevisionId,
      version: 1,
      createdBy: 'synthetic-user',
    });
    await db.insert(artifactPublications).values({
      id: secondPublicationId,
      ownerId,
      taskId,
      producerUnitId: 'U1',
      documentId,
      documentRevisionId,
      version: 2,
      supersedesPublicationId: firstPublicationId,
      createdBy: 'synthetic-user',
    });
    await db.insert(artifactAcceptances).values({
      id: randomUUID(),
      ownerId,
      taskId,
      publicationId: firstPublicationId,
      action: 'accept',
      actor: 'synthetic-user',
      version: 1,
    });
    await db.insert(artifactConsumptions).values({
      id: consumptionId,
      ownerId,
      taskId,
      consumerUnitId: 'U1',
      publicationId: firstPublicationId,
      documentId,
      documentRevisionId,
      version: 1,
      createdBy: 'synthetic-user',
    });
    await db.insert(artifactAcknowledgments).values({
      id: randomUUID(),
      ownerId,
      taskId,
      consumptionId,
      consumerUnitId: 'U1',
      publicationId: firstPublicationId,
      documentId,
      documentRevisionId,
      actor: 'synthetic-user',
    });

    await db.insert(handoffs).values({
      id: handoffId,
      ownerId,
      taskId,
      producerUnitId: 'U1',
      version: 1,
      currentRevisionId: handoffRevisionId,
    });
    await db.insert(handoffRevisions).values({
      id: handoffRevisionId,
      handoffId,
      taskId,
      producerUnitId: 'U1',
      version: 1,
      kind: 'final',
      summaryContentId: contentId,
      notesContentId: contentId,
      createdBy: 'synthetic-user',
    });
    await db.insert(handoffRevisionOutputs).values({
      revisionId: handoffRevisionId,
      taskId,
      producerUnitId: 'U1',
      position: 0,
      publicationId: secondPublicationId,
      documentId,
      documentRevisionId,
    });
    await db.insert(contextLinks).values({
      id: randomUUID(),
      ownerId,
      taskId,
      sourceUnitId: 'U1',
      targetKind: 'artifact',
      targetPublicationId: firstPublicationId,
      targetDocumentId: documentId,
      targetDocumentRevisionId: documentRevisionId,
      createdBy: 'synthetic-user',
    });
    await db.insert(manualAssertions).values({
      id: randomUUID(),
      ownerId,
      taskId,
      targetKind: 'task',
      conditionId: 'synthetic-condition',
      asserted: true,
      version: 1,
      actor: 'synthetic-user',
    });

    await db.insert(kfactoryJournal).values({
      ownerId,
      actor: 'synthetic-user',
      actorKind: 'user',
      action: 'synthetic_action',
      target: 'synthetic_target',
      outcome: 'succeeded',
    });
    await db.insert(idempotencyRecords).values({
      ownerId,
      scope: 'synthetic',
      key: `synthetic-${randomUUID()}`,
      requestHash: 'a'.repeat(64),
    });
    await db.insert(kfactoryAccessGrants).values({ userId: ownerId });
  });

  return {
    contentId,
    contentKey,
    instructionId,
    instructionKey,
    configurationId,
    configurationRevisionId,
    taskId,
    taskRevisionId,
  };
}

describe('handleKfactory', () => {
  const databaseName = `factory_deletion_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory deletion tests require loopback PostgreSQL');
    }
    url.pathname = '/factory';
    const config = kfactoryPgConfig(url.toString());
    admin = new pg.Client({ ...config, database: 'postgres', query_timeout: 0 });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    client = new pg.Client({ ...config, database: databaseName });
    await client.connect();
    await applyKFactoryMigrations(client);
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory test connection failed'));
    db = drizzle(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await client?.end();
    try {
      if (admin) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
    } finally {
      await admin?.end();
    }
  });

  beforeEach(() => {
    kfactoryEnabledMock.mockReset();
    withKFactoryDatabaseMock.mockReset();
    kfactoryBlobStoreMock.mockReset();
    kfactoryEnabledMock.mockReturnValue(true);
    withKFactoryDatabaseMock.mockImplementation((async (
      operation: (database: KFactoryDatabase) => Promise<unknown>
    ) => operation(db)) as unknown as typeof withKFactoryDatabase);
  });

  it('returns not_applicable when Factory is disabled', async () => {
    kfactoryEnabledMock.mockReturnValue(false);
    const userId = `user-${randomUUID()}`;

    await expect(
      handleKfactory({
        request: requestFor(userId),
        step: stepFor(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'not_applicable' });
    expect(withKFactoryDatabaseMock).not.toHaveBeenCalled();
  });

  it('returns needs_attention when Factory is disabled after partial progress', async () => {
    kfactoryEnabledMock.mockReturnValue(false);
    const userId = `user-${randomUUID()}`;
    const progress = { processed_count: 3, scanned_count: 4 };

    await expect(
      handleKfactory({
        request: requestFor(userId),
        step: stepFor(progress),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'needs_attention', errorCode: 'kfactory_unavailable', progress });
  });

  it('returns the absence reason when the user identity was authoritatively absent', async () => {
    const request = {
      id: randomUUID(),
      user_id: null,
      cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
    } as UserDeletionRequest;

    await expect(
      handleKfactory({
        request,
        step: stepFor(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
  });

  it('deletes private blobs before rows and removes only the target user records', async () => {
    const ownerId = `user-${randomUUID()}`;
    const otherOwnerId = `user-${randomUUID()}`;
    const objects = new Map<string, string>();
    let ownerRowsDuringDelete = 0;
    const store = memoryStore(objects, {
      onDelete: async () => {
        const [contentCount] = await db
          .select({ count: count() })
          .from(contentVersions)
          .where(eq(contentVersions.ownerId, ownerId));
        const [instructionCount] = await db
          .select({ count: count() })
          .from(instructionVersions)
          .where(eq(instructionVersions.ownerId, ownerId));
        ownerRowsDuringDelete = Math.max(
          ownerRowsDuringDelete,
          (contentCount?.count ?? 0) + (instructionCount?.count ?? 0)
        );
      },
    });
    kfactoryBlobStoreMock.mockResolvedValue(store);

    const configuration = await createKFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: `create-${randomUUID()}`,
    });
    if (configuration.status !== 'applied') throw new Error('expected configuration create');
    const task = await createKFactoryTask(db, store, {
      ownerId,
      idempotencyKey: `task-${randomUUID()}`,
      input: {
        configurationId: configuration.response.id,
        configurationRevisionId: configuration.response.currentRevisionId,
        prompt: 'Synthetic task prompt',
        units: [{ id: 'U1', description: 'Synthetic unit' }],
      },
    });
    if (task.status !== 'applied') throw new Error('expected task create');

    const instructionId = randomUUID();
    const instructionKey = `instructions/${instructionId}`;
    await db.insert(instructionVersions).values({
      id: instructionId,
      ownerId,
      objectKey: instructionKey,
      state: 'ready',
    });
    await store.put(instructionKey, 'synthetic instructions');
    await db.insert(attemptInstructions).values({
      attemptId: `attempt-${randomUUID()}`,
      versionId: instructionId,
    });
    await db.insert(kfactoryAccessGrants).values({ userId: ownerId });

    const otherConfiguration = await createKFactoryConfiguration(db, store, {
      ownerId: otherOwnerId,
      idempotencyKey: `other-create-${randomUUID()}`,
    });
    if (otherConfiguration.status !== 'applied') throw new Error('expected other config create');
    const otherKeys = new Set(
      (
        await db
          .select({ objectKey: contentVersions.objectKey })
          .from(contentVersions)
          .where(eq(contentVersions.ownerId, otherOwnerId))
      ).map(row => row.objectKey)
    );

    const targetContentKeys = (
      await db
        .select({ objectKey: contentVersions.objectKey })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId))
    ).map(row => row.objectKey);

    const outcome = await handleKfactory({
      request: requestFor(ownerId),
      step: stepFor(),
      context: handlerContext(),
    });

    expect(outcome).toMatchObject({ kind: 'succeeded' });
    expect(ownerRowsDuringDelete).toBeGreaterThan(0);

    for (const key of [...targetContentKeys, instructionKey]) {
      expect(objects.has(key)).toBe(false);
    }
    for (const key of otherKeys) {
      expect(objects.has(key)).toBe(true);
    }

    const ownConfigurationCount = await db
      .select({ count: count() })
      .from(configurations)
      .where(eq(configurations.ownerId, ownerId));
    const ownTaskCount = await db
      .select({ count: count() })
      .from(tasks)
      .where(eq(tasks.ownerId, ownerId));
    const ownContentCount = await db
      .select({ count: count() })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    const ownInstructionCount = await db
      .select({ count: count() })
      .from(instructionVersions)
      .where(eq(instructionVersions.ownerId, ownerId));
    const ownAttemptCount = await db
      .select({ count: count() })
      .from(attemptInstructions)
      .where(eq(attemptInstructions.versionId, instructionId));
    const ownJournalCount = await db
      .select({ count: count() })
      .from(kfactoryJournal)
      .where(eq(kfactoryJournal.ownerId, ownerId));
    const ownIdempotencyCount = await db
      .select({ count: count() })
      .from(idempotencyRecords)
      .where(eq(idempotencyRecords.ownerId, ownerId));
    const ownGrantCount = await db
      .select({ count: count() })
      .from(kfactoryAccessGrants)
      .where(eq(kfactoryAccessGrants.userId, ownerId));

    for (const result of [
      ownConfigurationCount,
      ownTaskCount,
      ownContentCount,
      ownInstructionCount,
      ownAttemptCount,
      ownJournalCount,
      ownIdempotencyCount,
      ownGrantCount,
    ]) {
      expect(result).toEqual([{ count: 0 }]);
    }

    const otherConfigurationCount = await db
      .select({ count: count() })
      .from(configurations)
      .where(eq(configurations.ownerId, otherOwnerId));
    expect(otherConfigurationCount).toEqual([{ count: 1 }]);
  });

  it('retries without deleting rows when blob storage fails, then succeeds on retry', async () => {
    const ownerId = `user-${randomUUID()}`;
    const objects = new Map<string, string>();
    let failDelete = true;
    const store = memoryStore(objects, {
      onDelete: () => {
        if (failDelete) throw new Error('storage unavailable');
      },
    });
    kfactoryBlobStoreMock.mockResolvedValue(store);
    const configuration = await createKFactoryConfiguration(db, store, {
      ownerId,
      idempotencyKey: `retry-create-${randomUUID()}`,
    });
    if (configuration.status !== 'applied') throw new Error('expected configuration create');

    const first = await handleKfactory({
      request: requestFor(ownerId),
      step: stepFor(),
      context: handlerContext(),
    });
    expect(first).toEqual({
      kind: 'retry',
      errorCode: 'kfactory_blob_delete_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    const remaining = await db
      .select({ count: count() })
      .from(configurations)
      .where(eq(configurations.ownerId, ownerId));
    expect(remaining).toEqual([{ count: 1 }]);

    failDelete = false;
    const second = await handleKfactory({
      request: requestFor(ownerId),
      step: stepFor(),
      context: handlerContext(),
    });
    expect(second).toMatchObject({ kind: 'succeeded' });
    const afterRetry = await db
      .select({ count: count() })
      .from(configurations)
      .where(eq(configurations.ownerId, ownerId));
    expect(afterRetry).toEqual([{ count: 0 }]);
  });

  it('keeps rows and retries when a later blob delete fails after earlier deletes', async () => {
    const ownerId = `user-${randomUUID()}`;
    const firstId = randomUUID();
    const secondId = randomUUID();
    const firstKey = `content/${firstId}`;
    const secondKey = `content/${secondId}`;
    const objects = new Map<string, string>([
      [firstKey, 'synthetic first'],
      [secondKey, 'synthetic second'],
    ]);
    await db.insert(contentVersions).values([
      {
        id: firstId,
        ownerId,
        objectKey: firstKey,
        state: 'ready',
        createdAt: new Date('2026-02-01T00:00:00Z'),
      },
      {
        id: secondId,
        ownerId,
        objectKey: secondKey,
        state: 'ready',
        createdAt: new Date('2026-02-02T00:00:00Z'),
      },
    ]);

    let failSecondDelete = true;
    const store: KFactoryBlobStore = {
      async put(key, text) {
        objects.set(key, text);
      },
      async get(key) {
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      },
      async delete(key) {
        if (key === secondKey && failSecondDelete) {
          failSecondDelete = false;
          throw new Error('storage unavailable');
        }
        objects.delete(key);
        if (key === firstKey && failSecondDelete) {
          // Simulate an upload writing the earlier key after its first delete.
          objects.set(key, 'synthetic late upload');
        }
      },
    };
    kfactoryBlobStoreMock.mockResolvedValue(store);

    const first = await handleKfactory({
      request: requestFor(ownerId),
      step: stepFor(),
      context: handlerContext(),
    });
    expect(first).toEqual({
      kind: 'retry',
      errorCode: 'kfactory_blob_delete_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(objects.has(firstKey)).toBe(true);
    expect(objects.has(secondKey)).toBe(true);
    const rowsAfterFailure = await db
      .select({ count: count() })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(rowsAfterFailure).toEqual([{ count: 2 }]);

    const second = await handleKfactory({
      request: requestFor(ownerId),
      step: stepFor(),
      context: handlerContext(),
    });
    expect(second).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(objects.size).toBe(0);
    const rowsAfterRetry = await db
      .select({ count: count() })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(rowsAfterRetry).toEqual([{ count: 0 }]);
  });

  it('deletes every user-owned Factory table and scoped blobs while preserving another owner', async () => {
    const ownerId = `user-${randomUUID()}`;
    const otherOwnerId = `user-${randomUUID()}`;
    const objects = new Map<string, string>();
    const store = memoryStore(objects);
    kfactoryBlobStoreMock.mockResolvedValue(store);
    const target = await seedCompleteKFactoryGraph(db, store, ownerId);
    const other = await seedCompleteKFactoryGraph(db, store, otherOwnerId);

    const outcome = await handleKfactory({
      request: requestFor(ownerId),
      step: stepFor(),
      context: handlerContext(),
    });

    expect(outcome).toMatchObject({ kind: 'succeeded' });
    expect(objects.has(target.contentKey)).toBe(false);
    expect(objects.has(target.instructionKey)).toBe(false);
    expect(objects.has(other.contentKey)).toBe(true);
    expect(objects.has(other.instructionKey)).toBe(true);

    const targetCounts = await Promise.all([
      db
        .select({ count: count() })
        .from(kfactoryAccessGrants)
        .where(eq(kfactoryAccessGrants.userId, ownerId)),
      db
        .select({ count: count() })
        .from(kfactoryJournal)
        .where(eq(kfactoryJournal.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(instructionVersions)
        .where(eq(instructionVersions.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(idempotencyRecords)
        .where(eq(idempotencyRecords.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(attemptInstructions)
        .where(eq(attemptInstructions.versionId, target.instructionId)),
      db.select({ count: count() }).from(configurations).where(eq(configurations.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(configurationRevisions)
        .where(eq(configurationRevisions.configurationId, target.configurationId)),
      db
        .select({ count: count() })
        .from(configurationRevisionSkills)
        .where(eq(configurationRevisionSkills.revisionId, target.configurationRevisionId)),
      db
        .select({ count: count() })
        .from(configurationProfileBindings)
        .where(eq(configurationProfileBindings.configurationId, target.configurationId)),
      db
        .select({ count: count() })
        .from(configurationProfileManagedItems)
        .where(eq(configurationProfileManagedItems.configurationId, target.configurationId)),
      db
        .select({ count: count() })
        .from(configurationProfilePublications)
        .where(eq(configurationProfilePublications.configurationId, target.configurationId)),
      db.select({ count: count() }).from(tasks).where(eq(tasks.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(taskRevisions)
        .where(eq(taskRevisions.taskId, target.taskId)),
      db
        .select({ count: count() })
        .from(taskRevisionMilestones)
        .where(eq(taskRevisionMilestones.revisionId, target.taskRevisionId)),
      db
        .select({ count: count() })
        .from(taskRevisionUnits)
        .where(eq(taskRevisionUnits.revisionId, target.taskRevisionId)),
      db
        .select({ count: count() })
        .from(taskRevisionUnitConditions)
        .where(eq(taskRevisionUnitConditions.revisionId, target.taskRevisionId)),
      db
        .select({ count: count() })
        .from(taskRevisionUnitChecklist)
        .where(eq(taskRevisionUnitChecklist.revisionId, target.taskRevisionId)),
      db.select({ count: count() }).from(documents).where(eq(documents.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(documentRevisions)
        .where(eq(documentRevisions.taskId, target.taskId)),
      db
        .select({ count: count() })
        .from(kfactoryMessages)
        .where(eq(kfactoryMessages.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(artifactPublications)
        .where(eq(artifactPublications.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(artifactAcceptances)
        .where(eq(artifactAcceptances.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(artifactConsumptions)
        .where(eq(artifactConsumptions.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(artifactAcknowledgments)
        .where(eq(artifactAcknowledgments.ownerId, ownerId)),
      db.select({ count: count() }).from(handoffs).where(eq(handoffs.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(handoffRevisions)
        .where(eq(handoffRevisions.taskId, target.taskId)),
      db
        .select({ count: count() })
        .from(handoffRevisionOutputs)
        .where(eq(handoffRevisionOutputs.taskId, target.taskId)),
      db.select({ count: count() }).from(contextLinks).where(eq(contextLinks.ownerId, ownerId)),
      db
        .select({ count: count() })
        .from(manualAssertions)
        .where(eq(manualAssertions.ownerId, ownerId)),
    ]);
    for (const [row] of targetCounts) {
      expect(row?.count).toBe(0);
    }

    const otherCounts = await Promise.all([
      db
        .select({ count: count() })
        .from(kfactoryAccessGrants)
        .where(eq(kfactoryAccessGrants.userId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(kfactoryJournal)
        .where(eq(kfactoryJournal.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(instructionVersions)
        .where(eq(instructionVersions.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(idempotencyRecords)
        .where(eq(idempotencyRecords.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(attemptInstructions)
        .where(eq(attemptInstructions.versionId, other.instructionId)),
      db
        .select({ count: count() })
        .from(configurations)
        .where(eq(configurations.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(configurationRevisions)
        .where(eq(configurationRevisions.configurationId, other.configurationId)),
      db
        .select({ count: count() })
        .from(configurationRevisionSkills)
        .where(eq(configurationRevisionSkills.revisionId, other.configurationRevisionId)),
      db
        .select({ count: count() })
        .from(configurationProfileBindings)
        .where(eq(configurationProfileBindings.configurationId, other.configurationId)),
      db
        .select({ count: count() })
        .from(configurationProfileManagedItems)
        .where(eq(configurationProfileManagedItems.configurationId, other.configurationId)),
      db
        .select({ count: count() })
        .from(configurationProfilePublications)
        .where(eq(configurationProfilePublications.configurationId, other.configurationId)),
      db.select({ count: count() }).from(tasks).where(eq(tasks.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(taskRevisions)
        .where(eq(taskRevisions.taskId, other.taskId)),
      db
        .select({ count: count() })
        .from(taskRevisionMilestones)
        .where(eq(taskRevisionMilestones.revisionId, other.taskRevisionId)),
      db
        .select({ count: count() })
        .from(taskRevisionUnits)
        .where(eq(taskRevisionUnits.revisionId, other.taskRevisionId)),
      db
        .select({ count: count() })
        .from(taskRevisionUnitConditions)
        .where(eq(taskRevisionUnitConditions.revisionId, other.taskRevisionId)),
      db
        .select({ count: count() })
        .from(taskRevisionUnitChecklist)
        .where(eq(taskRevisionUnitChecklist.revisionId, other.taskRevisionId)),
      db.select({ count: count() }).from(documents).where(eq(documents.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(documentRevisions)
        .where(eq(documentRevisions.taskId, other.taskId)),
      db
        .select({ count: count() })
        .from(kfactoryMessages)
        .where(eq(kfactoryMessages.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(artifactPublications)
        .where(eq(artifactPublications.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(artifactAcceptances)
        .where(eq(artifactAcceptances.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(artifactConsumptions)
        .where(eq(artifactConsumptions.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(artifactAcknowledgments)
        .where(eq(artifactAcknowledgments.ownerId, otherOwnerId)),
      db.select({ count: count() }).from(handoffs).where(eq(handoffs.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(handoffRevisions)
        .where(eq(handoffRevisions.taskId, other.taskId)),
      db
        .select({ count: count() })
        .from(handoffRevisionOutputs)
        .where(eq(handoffRevisionOutputs.taskId, other.taskId)),
      db
        .select({ count: count() })
        .from(contextLinks)
        .where(eq(contextLinks.ownerId, otherOwnerId)),
      db
        .select({ count: count() })
        .from(manualAssertions)
        .where(eq(manualAssertions.ownerId, otherOwnerId)),
    ]);
    for (const [row] of otherCounts) {
      expect(row?.count ?? 0).toBeGreaterThan(0);
    }
  });

  it('deletes rows inserted during blob teardown only after their blobs are deleted', async () => {
    const ownerId = `user-${randomUUID()}`;
    const objects = new Map<string, string>();
    const initialId = randomUUID();
    const initialKey = `content/${initialId}`;
    await db.insert(contentVersions).values({
      id: initialId,
      ownerId,
      objectKey: initialKey,
      state: 'ready',
    });
    objects.set(initialKey, 'synthetic initial');

    const concurrentId = randomUUID();
    const concurrentKey = `content/${concurrentId}`;
    let inserted = false;
    const store = memoryStore(objects, {
      onDelete: async () => {
        if (inserted) return;
        inserted = true;
        objects.set(concurrentKey, 'synthetic concurrent');
        await db.insert(contentVersions).values({
          id: concurrentId,
          ownerId,
          objectKey: concurrentKey,
          state: 'ready',
        });
      },
    });
    kfactoryBlobStoreMock.mockResolvedValue(store);

    const outcome = await handleKfactory({
      request: requestFor(ownerId),
      step: stepFor(),
      context: handlerContext(),
    });

    expect(outcome).toMatchObject({ kind: 'succeeded' });
    expect(inserted).toBe(true);
    expect(objects.has(initialKey)).toBe(false);
    expect(objects.has(concurrentKey)).toBe(false);
    const remaining = await db
      .select({ count: count() })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(remaining).toEqual([{ count: 0 }]);
  });

  it('re-deletes a blob written after the first delete before completing row teardown', async () => {
    const ownerId = `user-${randomUUID()}`;
    const contentId = randomUUID();
    const contentKey = `content/${contentId}`;
    const objects = new Map<string, string>();
    await db.insert(contentVersions).values({
      id: contentId,
      ownerId,
      objectKey: contentKey,
      state: 'ready',
    });
    objects.set(contentKey, 'synthetic original');

    let lateWrite = true;
    const store: KFactoryBlobStore = {
      async put(key, text) {
        objects.set(key, text);
      },
      async get(key) {
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      },
      async delete(key) {
        objects.delete(key);
        if (lateWrite) {
          lateWrite = false;
          objects.set(key, 'synthetic late upload');
        }
      },
    };
    kfactoryBlobStoreMock.mockResolvedValue(store);

    const outcome = await handleKfactory({
      request: requestFor(ownerId),
      step: stepFor(),
      context: handlerContext(),
    });

    expect(outcome).toMatchObject({ kind: 'succeeded' });
    expect(lateWrite).toBe(false);
    expect(objects.has(contentKey)).toBe(false);
    const remaining = await db
      .select({ count: count() })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(remaining).toEqual([{ count: 0 }]);
  });

  it('does not initialize blob storage when the user has no Factory blobs', async () => {
    kfactoryBlobStoreMock.mockRejectedValue(new Error('blob unavailable'));
    const userId = `user-${randomUUID()}`;

    await expect(
      handleKfactory({
        request: requestFor(userId),
        step: stepFor(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'not_applicable' });
    expect(kfactoryBlobStoreMock).not.toHaveBeenCalled();

    await db.insert(kfactoryJournal).values({
      ownerId: userId,
      actor: 'synthetic-user',
      actorKind: 'user',
      action: 'synthetic_action',
      target: 'synthetic_target',
      outcome: 'succeeded',
    });

    await expect(
      handleKfactory({
        request: requestFor(userId),
        step: stepFor(),
        context: handlerContext(),
      })
    ).resolves.toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(kfactoryBlobStoreMock).not.toHaveBeenCalled();
  });

  it('checkpoints progress and yields when remaining time is low during blob deletion', async () => {
    const ownerId = `user-${randomUUID()}`;
    const objects = new Map<string, string>();
    const firstId = randomUUID();
    const firstKey = `content/${firstId}`;
    const secondId = randomUUID();
    const secondKey = `content/${secondId}`;
    await db.insert(contentVersions).values([
      { id: firstId, ownerId, objectKey: firstKey, state: 'ready' },
      { id: secondId, ownerId, objectKey: secondKey, state: 'ready' },
    ]);
    objects.set(firstKey, 'synthetic first');
    objects.set(secondKey, 'synthetic second');

    let remaining = 60_000;
    const store = memoryStore(objects, {
      onDelete: () => {
        remaining = 1_000;
      },
    });
    kfactoryBlobStoreMock.mockResolvedValue(store);

    const first = await handleKfactory({
      request: requestFor(ownerId),
      step: stepFor(),
      context: { ...handlerContext(), remainingMs: () => remaining },
    });
    expect(first).toEqual({ kind: 'continue', progress: { processed_count: 1 } });
    expect(objects.size).toBe(1);
    const remainingRows = await db
      .select({ count: count() })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(remainingRows).toEqual([{ count: 1 }]);

    const second = await handleKfactory({
      request: requestFor(ownerId),
      step: stepFor({ processed_count: 1 }),
      context: handlerContext(),
    });
    expect(second).toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(objects.size).toBe(0);
    const afterSecond = await db
      .select({ count: count() })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, ownerId));
    expect(afterSecond).toEqual([{ count: 0 }]);
  });

  it('reports database failures before blob teardown as Factory database failures', async () => {
    withKFactoryDatabaseMock.mockRejectedValueOnce(new Error('database unavailable'));

    await expect(
      handleKfactory({
        request: requestFor(`user-${randomUUID()}`),
        step: stepFor(),
        context: handlerContext(),
      })
    ).resolves.toEqual({
      kind: 'retry',
      errorCode: 'kfactory_delete_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(kfactoryBlobStoreMock).not.toHaveBeenCalled();
  });
});
