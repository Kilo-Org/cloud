import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import pg from 'pg';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import { type KFactoryDatabase } from '@/lib/kfactory/database';
import type * as DeleteOwnerDataModule from '@/lib/kfactory/delete-owner-data';
import * as kfactoryHandoffSchema from '@/lib/kfactory/handoff-schema';
import {
  deleteKFactoryOwnerData,
  KFACTORY_OWNER_DELETION_TABLES,
} from '@/lib/kfactory/delete-owner-data';
import { applyKFactoryMigrations } from '@/lib/kfactory/migrate';
import * as kfactorySchema from '@/lib/kfactory/schema';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import { handleFactoryData } from '@/lib/user/deletion-queue/handlers/factory-data';

jest.mock('@/lib/kfactory/runtime', () => ({
  kfactoryEnabled: jest.fn(),
  withKFactoryDatabase: jest.fn(),
}));
jest.mock('@/lib/kfactory/blob', () => ({
  kfactoryBlobStore: jest.fn(),
}));
jest.mock('@/lib/kfactory/delete-owner-data', () => {
  const actual = jest.requireActual<typeof DeleteOwnerDataModule>(
    '@/lib/kfactory/delete-owner-data'
  );
  return { ...actual, deleteKFactoryOwnerData: jest.fn() };
});

const kfactoryEnabledMock = jest.mocked(kfactoryEnabled);
const withKFactoryDatabaseMock = withKFactoryDatabase as unknown as jest.Mock;
const kfactoryBlobStoreMock = jest.mocked(kfactoryBlobStore);
const deleteKFactoryOwnerDataMock = jest.mocked(deleteKFactoryOwnerData);
const realDeleteKFactoryOwnerData = jest.requireActual<typeof DeleteOwnerDataModule>(
  '@/lib/kfactory/delete-owner-data'
).deleteKFactoryOwnerData;

jest.setTimeout(120_000);

function handlerContext(remainingMs = 60_000): DeletionHandlerContext {
  return {
    requestId: '00000000-0000-4000-8000-000000000001',
    stepKey: UserDeletionStepKey.FactoryData,
    claimToken: 'claim-token',
    deadlineAt: Date.now() + remainingMs,
    remainingMs: () => remainingMs,
    signal: new AbortController().signal,
  };
}

function stepWithProgress(progress: UserDeletionStep['progress_json'] = {}): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.FactoryData,
    status: UserDeletionStepStatus.Running,
    progress_json: progress,
  } as UserDeletionStep;
}

describe('handleFactoryData', () => {
  beforeEach(() => {
    kfactoryEnabledMock.mockReset().mockReturnValue(true);
    withKFactoryDatabaseMock
      .mockReset()
      .mockImplementation(async (operation: (db: unknown) => Promise<unknown>) => operation({}));
    kfactoryBlobStoreMock.mockReset().mockResolvedValue({
      put: jest.fn(),
      get: jest.fn(),
      delete: jest.fn(),
    });
    deleteKFactoryOwnerDataMock.mockReset().mockResolvedValue({ done: true, deleted: 0 });
  });

  it('returns not_applicable for an authoritative absence without opening Factory', async () => {
    const outcome = await handleFactoryData({
      request: {
        user_id: null,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      } as UserDeletionRequest,
      step: stepWithProgress(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(withKFactoryDatabaseMock).not.toHaveBeenCalled();
  });

  it('returns not_applicable when Factory is disabled', async () => {
    kfactoryEnabledMock.mockReturnValue(false);

    const outcome = await handleFactoryData({
      request: { user_id: 'oauth/user-canary-0001' } as UserDeletionRequest,
      step: stepWithProgress(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(withKFactoryDatabaseMock).not.toHaveBeenCalled();
  });

  it('returns not_applicable when the owner has no Factory data', async () => {
    const outcome = await handleFactoryData({
      request: { user_id: 'oauth/user-canary-0002' } as UserDeletionRequest,
      step: stepWithProgress(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(deleteKFactoryOwnerDataMock).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 'oauth/user-canary-0002' })
    );
  });

  it('persists deleted counts across a bounded continue outcome', async () => {
    deleteKFactoryOwnerDataMock.mockImplementation(async ({ onDeleted }) => {
      onDeleted?.(7);
      return { done: false, deleted: 7 };
    });

    const outcome = await handleFactoryData({
      request: { user_id: 'oauth/user-canary-0003' } as UserDeletionRequest,
      step: stepWithProgress({ processed_count: 2 }),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'continue', progress: { processed_count: 9 } });
  });

  it('reports success once Factory data is drained', async () => {
    deleteKFactoryOwnerDataMock.mockImplementation(async ({ onDeleted }) => {
      onDeleted?.(3);
      return { done: true, deleted: 3 };
    });

    const outcome = await handleFactoryData({
      request: { user_id: 'oauth/user-canary-0004' } as UserDeletionRequest,
      step: stepWithProgress(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 3 } });
  });

  it('maps a storage failure to retry without logging user data', async () => {
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    deleteKFactoryOwnerDataMock.mockRejectedValue(
      new Error('canary@example.com synthetic-canary-marker')
    );

    try {
      const outcome = await handleFactoryData({
        request: { user_id: 'oauth/user-canary-0005' } as UserDeletionRequest,
        step: stepWithProgress(),
        context: handlerContext(),
      });
      expect(outcome).toEqual({
        kind: 'retry',
        errorCode: 'factory_data_delete_failed',
        httpStatusClass: 'error',
        progress: {},
      });
      expect(consoleSpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      consoleSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

let nextFixtureUuid = 0;
function syntheticUuid() {
  nextFixtureUuid += 1;
  return `00000000-0000-4000-8000-${nextFixtureUuid.toString(16).padStart(12, '0')}`;
}

function memoryStore(onDelete?: (key: string) => Promise<void> | void) {
  const objects = new Map<string, string>();
  const deletes: string[] = [];
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      deletes.push(key);
      await onDelete?.(key);
      objects.delete(key);
    },
  };
  return { store, objects, deletes };
}

async function seedOwnerFixture(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string
): Promise<{ blobKeys: string[] }> {
  const cv1 = syntheticUuid();
  const cv2 = syntheticUuid();
  const iv1 = syntheticUuid();
  const iv2 = syntheticUuid();
  const cv1Key = `content/${cv1}`;
  const cv2Key = `content/${cv2}`;
  const iv1Key = `instructions/${iv1}`;
  const iv2Key = `instructions/${iv2}`;
  const blobKeys = [cv1Key, cv2Key, iv1Key, iv2Key];
  for (const key of blobKeys) {
    await store.put(key, `synthetic-blob-${key}`);
  }

  const configRevId = syntheticUuid();
  const configId = syntheticUuid();
  const profileId = syntheticUuid();
  const cloudId = syntheticUuid();
  const taskRevId = syntheticUuid();
  const taskId = syntheticUuid();
  const docRevId = syntheticUuid();
  const docId = syntheticUuid();
  const msgId = syntheticUuid();
  const pubId = syntheticUuid();
  const acceptanceId = syntheticUuid();
  const consumptionId = syntheticUuid();
  const ackId = syntheticUuid();
  const handoffRevId = syntheticUuid();
  const handoffId = syntheticUuid();
  const contextUnitLinkId = syntheticUuid();
  const contextArtifactLinkId = syntheticUuid();

  await db.transaction(async tx => {
    await tx.insert(kfactorySchema.contentVersions).values([
      { id: cv1, ownerId, objectKey: cv1Key, state: 'ready' },
      { id: cv2, ownerId, objectKey: cv2Key, state: 'ready' },
    ]);
    await tx.insert(kfactorySchema.instructionVersions).values([
      { id: iv1, ownerId, objectKey: iv1Key, state: 'ready' },
      { id: iv2, ownerId, objectKey: iv2Key, state: 'ready' },
    ]);
    await tx.insert(kfactorySchema.configurations).values({
      id: configId,
      ownerId,
      version: 1,
      currentRevisionId: configRevId,
    });
    await tx.insert(kfactorySchema.configurationRevisions).values({
      id: configRevId,
      configurationId: configId,
      version: 1,
      promptContentId: cv1,
      workflow: null,
    });
    await tx.insert(kfactorySchema.configurationRevisionSkills).values({
      revisionId: configRevId,
      name: 'synthetic-skill',
      contentId: cv2,
    });
    await tx.insert(kfactorySchema.configurationProfileBindings).values({
      configurationId: configId,
      ownerId,
      profileId,
      status: 'connected',
      pendingProfileName: null,
    });
    await tx.insert(kfactorySchema.configurationProfileManagedItems).values({
      configurationId: configId,
      kind: 'instruction',
      name: 'synthetic-item',
      cloudId,
    });
    await tx.insert(kfactorySchema.configurationProfilePublications).values({
      configurationId: configId,
      ownerId,
      revisionId: configRevId,
      status: 'pending',
      confirmedRevisionId: null,
      confirmedAt: null,
    });
    await tx.insert(kfactorySchema.tasks).values({
      id: taskId,
      ownerId,
      version: 1,
      currentRevisionId: taskRevId,
    });
    await tx.insert(kfactorySchema.taskRevisions).values({
      id: taskRevId,
      taskId,
      version: 1,
      promptContentId: cv1,
      configurationId: configId,
      configurationRevisionId: configRevId,
      machineVersion: 1,
    });
    await tx.insert(kfactorySchema.taskRevisionMilestones).values({
      revisionId: taskRevId,
      milestoneId: 'milestone-1',
      position: 0,
      planContentId: cv1,
      exitCriteriaContentId: cv2,
      outline: false,
    });
    await tx.insert(kfactorySchema.taskRevisionUnits).values([
      {
        revisionId: taskRevId,
        unitId: 'unit-a',
        milestoneId: 'milestone-1',
        position: 0,
        descriptionContentId: cv1,
        machineVersion: 1,
        state: 'pending',
      },
      {
        revisionId: taskRevId,
        unitId: 'unit-b',
        milestoneId: 'milestone-1',
        position: 1,
        descriptionContentId: cv2,
        machineVersion: 1,
        state: 'pending',
      },
    ]);
    await tx.insert(kfactorySchema.taskRevisionUnitConditions).values({
      revisionId: taskRevId,
      unitId: 'unit-b',
      position: 0,
      condition: 'builtin:work_item_state',
      prerequisiteUnitId: 'unit-a',
      prerequisiteState: 'done',
    });
    await tx.insert(kfactorySchema.taskRevisionUnitChecklist).values({
      revisionId: taskRevId,
      unitId: 'unit-a',
      checklistItemId: 'checklist-1',
      position: 0,
      labelContentId: cv2,
      done: false,
      completedBy: null,
      completedAt: null,
    });
    await tx.insert(kfactorySchema.documents).values({
      id: docId,
      ownerId,
      taskId,
      unitId: null,
      name: 'contract.md',
      version: 1,
      currentRevisionId: docRevId,
      retiredAt: null,
    });
    await tx.insert(kfactorySchema.documentRevisions).values({
      id: docRevId,
      documentId: docId,
      taskId,
      version: 1,
      contentId: cv1,
      role: 'contract',
      mediaType: 'text/markdown',
      createdBy: ownerId,
    });
    await tx.insert(kfactorySchema.kfactoryMessages).values({
      id: msgId,
      ownerId,
      taskId,
      kind: 'update',
      actorKind: 'user',
      actorId: ownerId,
      sourceUnitId: null,
      targetUnitId: null,
      replyToMessageId: null,
      threadId: msgId,
      documentId: null,
      documentRevisionId: null,
      bodyContentId: cv2,
      version: 1,
    });
    await tx.insert(kfactoryHandoffSchema.artifactPublications).values({
      id: pubId,
      ownerId,
      taskId,
      producerUnitId: 'unit-a',
      documentId: docId,
      documentRevisionId: docRevId,
      version: 1,
      supersedesPublicationId: null,
      createdBy: ownerId,
    });
    await tx.insert(kfactoryHandoffSchema.artifactAcceptances).values({
      id: acceptanceId,
      ownerId,
      taskId,
      publicationId: pubId,
      action: 'accept',
      actor: ownerId,
      version: 1,
    });
    await tx.insert(kfactoryHandoffSchema.artifactConsumptions).values({
      id: consumptionId,
      ownerId,
      taskId,
      consumerUnitId: 'unit-b',
      publicationId: pubId,
      documentId: docId,
      documentRevisionId: docRevId,
      version: 1,
      attemptId: null,
      createdBy: ownerId,
    });
    await tx.insert(kfactoryHandoffSchema.artifactAcknowledgments).values({
      id: ackId,
      ownerId,
      taskId,
      consumptionId,
      consumerUnitId: 'unit-b',
      publicationId: pubId,
      documentId: docId,
      documentRevisionId: docRevId,
      actor: ownerId,
    });
    await tx.insert(kfactoryHandoffSchema.handoffs).values({
      id: handoffId,
      ownerId,
      taskId,
      producerUnitId: 'unit-a',
      version: 1,
      currentRevisionId: handoffRevId,
    });
    await tx.insert(kfactoryHandoffSchema.handoffRevisions).values({
      id: handoffRevId,
      handoffId,
      taskId,
      producerUnitId: 'unit-a',
      version: 1,
      kind: 'intermediate',
      attemptId: null,
      summaryContentId: cv1,
      notesContentId: cv2,
      implementationRefs: [],
      createdBy: ownerId,
    });
    await tx.insert(kfactoryHandoffSchema.handoffRevisionOutputs).values({
      revisionId: handoffRevId,
      taskId,
      producerUnitId: 'unit-a',
      position: 0,
      publicationId: pubId,
      documentId: docId,
      documentRevisionId: docRevId,
    });
    await tx.insert(kfactoryHandoffSchema.contextLinks).values([
      {
        id: contextUnitLinkId,
        ownerId,
        taskId,
        sourceUnitId: 'unit-a',
        targetKind: 'unit',
        targetUnitId: 'unit-b',
        targetPublicationId: null,
        targetDocumentId: null,
        targetDocumentRevisionId: null,
        createdBy: ownerId,
      },
      {
        id: contextArtifactLinkId,
        ownerId,
        taskId,
        sourceUnitId: 'unit-b',
        targetKind: 'artifact',
        targetUnitId: null,
        targetPublicationId: pubId,
        targetDocumentId: docId,
        targetDocumentRevisionId: docRevId,
        createdBy: ownerId,
      },
    ]);
    await tx.insert(kfactorySchema.attemptInstructions).values({
      attemptId: `attempt-${ownerId}`,
      versionId: iv1,
    });
    await tx.insert(kfactorySchema.idempotencyRecords).values({
      ownerId,
      scope: 'synthetic-scope',
      key: 'synthetic-key',
      requestHash: 'a'.repeat(64),
      response: { ok: true },
    });
    await tx.insert(kfactorySchema.kfactoryJournal).values({
      ownerId,
      actor: ownerId,
      actorKind: 'user',
      action: 'synthetic-action',
      target: 'synthetic-target',
      outcome: 'ok',
      configurationId: configId,
      revisionId: configRevId,
      taskId,
      taskRevisionId: taskRevId,
      documentId: docId,
      documentRevisionId: docRevId,
      version: 1,
    });
    await tx.insert(kfactorySchema.kfactoryAccessGrants).values({ userId: ownerId });
  });

  return { blobKeys };
}

describe('deleteKFactoryOwnerData with PostgreSQL', () => {
  const databaseName = `factory_owner_delete_${process.pid}_${Date.now()}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory deletion tests require loopback PostgreSQL');
    }
    const config = {
      host: url.hostname.replace(/^\[|\]$/g, ''),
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
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => undefined);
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
    await db.execute(
      sql`TRUNCATE TABLE ${sql.raw(KFACTORY_OWNER_DELETION_TABLES.join(', '))} RESTART IDENTITY CASCADE`
    );
  });

  async function tableCounts() {
    const counts: Record<string, number> = {};
    for (const table of KFACTORY_OWNER_DELETION_TABLES) {
      const result = await db.execute(sql`SELECT count(*)::int AS count FROM ${sql.raw(table)}`);
      const rows = (result as unknown as { rows?: { count?: number }[] }).rows ?? [];
      counts[table] = rows[0]?.count ?? 0;
    }
    return counts;
  }

  it('erases every owner-scoped table row and private blob while preserving other owners', async () => {
    const ownerA = 'oauth/factory-owner-canary-0001';
    const ownerB = 'oauth/factory-owner-canary-0002';
    const blobs = memoryStore();
    await seedOwnerFixture(db, blobs.store, ownerA);
    const fixtureB = await seedOwnerFixture(db, blobs.store, ownerB);

    const beforeCounts = await tableCounts();
    for (const table of KFACTORY_OWNER_DELETION_TABLES) {
      expect(beforeCounts[table]).toBeGreaterThan(0);
      expect((beforeCounts[table] ?? 0) % 2).toBe(0);
    }
    const expectedDeleted = KFACTORY_OWNER_DELETION_TABLES.reduce(
      (sum, table) => sum + (beforeCounts[table] ?? 0) / 2,
      0
    );

    const result = await realDeleteKFactoryOwnerData({
      db,
      store: blobs.store,
      ownerId: ownerA,
      batchSize: 2,
    });

    expect(result).toEqual({ done: true, deleted: expectedDeleted });
    const afterCounts = await tableCounts();
    for (const table of KFACTORY_OWNER_DELETION_TABLES) {
      expect(afterCounts[table]).toBe((beforeCounts[table] ?? 0) / 2);
      expect(afterCounts[table]).toBeGreaterThan(0);
    }
    expect([...blobs.objects.keys()].sort()).toEqual([...fixtureB.blobKeys].sort());
  });

  it('deletes a blob before its index row and keeps the row when blob deletion fails', async () => {
    const owner = 'oauth/factory-owner-canary-0003';
    const cv = syntheticUuid();
    const iv = syntheticUuid();
    const contentKey = `content/${cv}`;
    const instructionKey = `instructions/${iv}`;
    await db.insert(kfactorySchema.contentVersions).values({
      id: cv,
      ownerId: owner,
      objectKey: contentKey,
      state: 'ready',
    });
    await db.insert(kfactorySchema.instructionVersions).values({
      id: iv,
      ownerId: owner,
      objectKey: instructionKey,
      state: 'ready',
    });

    let failContentOnce = true;
    const observed: { key: string; rowExists: boolean }[] = [];
    const blobs = memoryStore(async key => {
      const rowExists =
        key === contentKey
          ? (
              await db
                .select({ id: kfactorySchema.contentVersions.id })
                .from(kfactorySchema.contentVersions)
                .where(eq(kfactorySchema.contentVersions.id, cv))
            ).length === 1
          : (
              await db
                .select({ id: kfactorySchema.instructionVersions.id })
                .from(kfactorySchema.instructionVersions)
                .where(eq(kfactorySchema.instructionVersions.id, iv))
            ).length === 1;
      observed.push({ key, rowExists });
      if (key === contentKey && failContentOnce) {
        failContentOnce = false;
        throw new Error('synthetic-canary-marker');
      }
    });
    await blobs.store.put(contentKey, 'synthetic-content');
    await blobs.store.put(instructionKey, 'synthetic-instruction');

    await expect(
      realDeleteKFactoryOwnerData({ db, store: blobs.store, ownerId: owner })
    ).rejects.toThrow('synthetic-canary-marker');

    expect(blobs.objects.has(contentKey)).toBe(true);
    expect(blobs.objects.has(instructionKey)).toBe(true);
    expect(
      await db
        .select({ id: kfactorySchema.contentVersions.id })
        .from(kfactorySchema.contentVersions)
        .where(eq(kfactorySchema.contentVersions.id, cv))
    ).toEqual([{ id: cv }]);
    expect(
      await db
        .select({ id: kfactorySchema.instructionVersions.id })
        .from(kfactorySchema.instructionVersions)
        .where(eq(kfactorySchema.instructionVersions.id, iv))
    ).toEqual([{ id: iv }]);

    const result = await realDeleteKFactoryOwnerData({ db, store: blobs.store, ownerId: owner });

    expect(result).toEqual({ done: true, deleted: 2 });
    expect(observed).toEqual([
      { key: contentKey, rowExists: true },
      { key: contentKey, rowExists: true },
      { key: instructionKey, rowExists: true },
    ]);
    expect(blobs.objects.size).toBe(0);
    expect(
      await db
        .select({ id: kfactorySchema.contentVersions.id })
        .from(kfactorySchema.contentVersions)
        .where(eq(kfactorySchema.contentVersions.ownerId, owner))
    ).toEqual([]);
    expect(
      await db
        .select({ id: kfactorySchema.instructionVersions.id })
        .from(kfactorySchema.instructionVersions)
        .where(eq(kfactorySchema.instructionVersions.ownerId, owner))
    ).toEqual([]);
  });

  it('stops between blob rows so completed rows persist for the next attempt', async () => {
    const owner = 'oauth/factory-owner-canary-0004';
    const contentIds = [syntheticUuid(), syntheticUuid(), syntheticUuid()];
    await db.insert(kfactorySchema.contentVersions).values(
      contentIds.map(id => ({
        id,
        ownerId: owner,
        objectKey: `content/${id}`,
        state: 'ready' as const,
      }))
    );
    const blobs = memoryStore();
    for (const id of contentIds) {
      await blobs.store.put(`content/${id}`, 'synthetic-content');
    }
    let processed = 0;

    const first = await realDeleteKFactoryOwnerData({
      db,
      store: blobs.store,
      ownerId: owner,
      batchSize: 10,
      shouldStop: () => processed >= 1,
      onDeleted: count => {
        processed += count;
      },
    });

    expect(first).toEqual({ done: false, deleted: 1 });
    expect(processed).toBe(1);
    expect(
      await db
        .select({ id: kfactorySchema.contentVersions.id })
        .from(kfactorySchema.contentVersions)
        .where(eq(kfactorySchema.contentVersions.ownerId, owner))
    ).toHaveLength(2);
    expect(blobs.objects.size).toBe(2);

    const second = await realDeleteKFactoryOwnerData({
      db,
      store: blobs.store,
      ownerId: owner,
      batchSize: 10,
    });

    expect(second).toEqual({ done: true, deleted: 2 });
    expect(
      await db
        .select({ id: kfactorySchema.contentVersions.id })
        .from(kfactorySchema.contentVersions)
        .where(eq(kfactorySchema.contentVersions.ownerId, owner))
    ).toEqual([]);
    expect(blobs.objects.size).toBe(0);
  });
});

describe('KFactory owner deletion table coverage', () => {
  it('enumerates every table in the factory schema in deletion order', () => {
    const tables = [
      ...Object.values(kfactorySchema),
      ...Object.values(kfactoryHandoffSchema),
    ].flatMap(value => {
      try {
        const config = getTableConfig(value as PgTable);
        return config.schema === 'factory' ? [`${config.schema}.${config.name}`] : [];
      } catch {
        return [];
      }
    });

    expect(tables).toHaveLength(29);
    expect(new Set(tables).size).toBe(29);
    expect([...KFACTORY_OWNER_DELETION_TABLES].sort()).toEqual([...tables].sort());
  });
});
