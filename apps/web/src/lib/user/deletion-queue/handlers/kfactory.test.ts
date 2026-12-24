import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq } from 'drizzle-orm';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import {
  UserDeletionStepKey,
  UserDeletionStepStatus,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { kfactoryPgConfig, type KFactoryDatabase } from '@/lib/kfactory/database';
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
import { handleKFactoryData } from '@/lib/user/deletion-queue/handlers/kfactory';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

jest.mock('@/lib/kfactory/runtime', () => ({
  kfactoryEnabled: jest.fn(),
  withKFactoryDatabase: jest.fn(),
}));

jest.mock('@/lib/kfactory/blob', () => ({
  kfactoryBlobStore: jest.fn(),
}));

const enabledMock = jest.mocked(kfactoryEnabled);
const withDatabaseMock = jest.mocked(withKFactoryDatabase);
const blobStoreMock = jest.mocked(kfactoryBlobStore);

function handlerContext(overrides: Partial<DeletionHandlerContext> = {}): DeletionHandlerContext {
  return {
    requestId: 'request-1',
    stepKey: UserDeletionStepKey.KfactoryData,
    claimToken: 'claim-1',
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function runHandler(
  userId: string,
  progress: UserDeletionTaskProgress = {},
  context = handlerContext()
) {
  return handleKFactoryData({
    request: { user_id: userId } as UserDeletionRequest,
    step: {
      step_key: UserDeletionStepKey.KfactoryData,
      status: UserDeletionStepStatus.Running,
      progress_json: progress,
    } as UserDeletionStep,
    context,
  });
}

type SeededIds = {
  attemptId: string;
  configurationId: string;
  configurationRevisionId: string;
  taskId: string;
  taskRevisionId: string;
  documentId: string;
  documentRevisionId: string;
  handoffId: string;
  handoffRevisionId: string;
  publicationId: string;
  consumptionId: string;
  contentKeys: string[];
  instructionKeys: string[];
};

async function seedFactoryUser(db: KFactoryDatabase, ownerId: string): Promise<SeededIds> {
  const id = () => randomUUID();
  const instructionId = id();
  const contentIds = [id(), id()];
  const contentKeys = contentIds.map(value => `content/${value}`);
  const instructionKey = `instructions/${instructionId}`;
  const attemptId = `attempt-${id()}`;
  const configurationId = id();
  const configurationRevisionId = id();
  const taskId = id();
  const taskRevisionId = id();
  const documentId = id();
  const documentRevisionId = id();
  const messageId = id();
  const publicationId = id();
  const consumptionId = id();
  const handoffId = id();
  const handoffRevisionId = id();

  await db.transaction(async tx => {
    await tx.insert(kfactoryAccessGrants).values({ userId: ownerId });
    await tx.insert(kfactoryJournal).values({
      ownerId,
      actor: ownerId,
      actorKind: 'user',
      action: 'test.action',
      target: 'test',
      outcome: 'success',
    });
    await tx.insert(instructionVersions).values({
      id: instructionId,
      ownerId,
      objectKey: instructionKey,
    });
    await tx.insert(contentVersions).values(
      contentIds.map((contentId, index) => ({
        id: contentId,
        ownerId,
        objectKey: `content/${contentId}`,
        state: index === 0 ? ('ready' as const) : ('pending' as const),
      }))
    );
    await tx.insert(attemptInstructions).values({ attemptId, versionId: instructionId });
    await tx.insert(idempotencyRecords).values({
      ownerId,
      scope: 'test',
      key: id(),
      requestHash: 'a'.repeat(64),
    });
    await tx.insert(configurations).values({
      id: configurationId,
      ownerId,
      currentRevisionId: configurationRevisionId,
    });
    await tx.insert(configurationRevisions).values({
      id: configurationRevisionId,
      configurationId,
      version: 1,
      promptContentId: contentIds[0]!,
    });
    await tx.insert(configurationRevisionSkills).values({
      revisionId: configurationRevisionId,
      name: 'skill',
      contentId: contentIds[1]!,
    });
    await tx.insert(configurationProfileBindings).values({
      configurationId,
      ownerId,
      profileId: id(),
      status: 'connected',
    });
    await tx.insert(configurationProfileManagedItems).values({
      configurationId,
      kind: 'skill',
      name: 'skill',
      cloudId: id(),
    });
    await tx.insert(configurationProfilePublications).values({
      configurationId,
      ownerId,
      revisionId: configurationRevisionId,
      status: 'pending',
    });
    await tx.insert(tasks).values({ id: taskId, ownerId, currentRevisionId: taskRevisionId });
    await tx.insert(taskRevisions).values({
      id: taskRevisionId,
      taskId,
      version: 1,
      promptContentId: contentIds[0]!,
      configurationId,
      configurationRevisionId,
    });
    await tx.insert(taskRevisionMilestones).values({
      revisionId: taskRevisionId,
      milestoneId: 'm1',
      position: 0,
      planContentId: contentIds[0]!,
      exitCriteriaContentId: contentIds[1]!,
    });
    await tx.insert(taskRevisionUnits).values([
      {
        revisionId: taskRevisionId,
        unitId: 'u1',
        milestoneId: 'm1',
        position: 0,
        descriptionContentId: contentIds[0]!,
      },
      {
        revisionId: taskRevisionId,
        unitId: 'u2',
        position: 1,
        descriptionContentId: contentIds[1]!,
      },
    ]);
    await tx.insert(taskRevisionUnitConditions).values({
      revisionId: taskRevisionId,
      unitId: 'u1',
      position: 0,
      prerequisiteUnitId: 'u2',
      prerequisiteState: 'done',
    });
    await tx.insert(taskRevisionUnitChecklist).values({
      revisionId: taskRevisionId,
      unitId: 'u1',
      checklistItemId: 'item-1',
      position: 0,
      labelContentId: contentIds[0]!,
    });
    await tx.insert(documents).values({
      id: documentId,
      ownerId,
      taskId,
      name: 'notes.txt',
      currentRevisionId: documentRevisionId,
    });
    await tx.insert(documentRevisions).values({
      id: documentRevisionId,
      documentId,
      taskId,
      version: 1,
      contentId: contentIds[1]!,
      mediaType: 'text/plain',
      createdBy: ownerId,
    });
    await tx.insert(kfactoryMessages).values({
      id: messageId,
      ownerId,
      taskId,
      kind: 'update',
      actorKind: 'user',
      actorId: ownerId,
      threadId: messageId,
      bodyContentId: contentIds[0]!,
    });
    await tx.insert(artifactPublications).values({
      id: publicationId,
      ownerId,
      taskId,
      producerUnitId: 'u1',
      documentId,
      documentRevisionId,
      version: 1,
      createdBy: ownerId,
    });
    await tx.insert(artifactAcceptances).values({
      id: id(),
      ownerId,
      taskId,
      publicationId,
      action: 'accept',
      actor: ownerId,
      version: 1,
    });
    await tx.insert(artifactConsumptions).values({
      id: consumptionId,
      ownerId,
      taskId,
      consumerUnitId: 'u2',
      publicationId,
      documentId,
      documentRevisionId,
      version: 1,
      createdBy: ownerId,
    });
    await tx.insert(artifactAcknowledgments).values({
      id: id(),
      ownerId,
      taskId,
      consumptionId,
      consumerUnitId: 'u2',
      publicationId,
      documentId,
      documentRevisionId,
      actor: ownerId,
    });
    await tx.insert(handoffs).values({
      id: handoffId,
      ownerId,
      taskId,
      producerUnitId: 'u1',
      currentRevisionId: handoffRevisionId,
    });
    await tx.insert(handoffRevisions).values({
      id: handoffRevisionId,
      handoffId,
      taskId,
      producerUnitId: 'u1',
      version: 1,
      kind: 'final',
      summaryContentId: contentIds[0]!,
      notesContentId: contentIds[1]!,
      createdBy: ownerId,
    });
    await tx.insert(handoffRevisionOutputs).values({
      revisionId: handoffRevisionId,
      taskId,
      producerUnitId: 'u1',
      position: 0,
      publicationId,
      documentId,
      documentRevisionId,
    });
    await tx.insert(contextLinks).values({
      id: id(),
      ownerId,
      taskId,
      sourceUnitId: 'u2',
      targetKind: 'unit',
      targetUnitId: 'u1',
      createdBy: ownerId,
    });
  });

  return {
    attemptId,
    configurationId,
    configurationRevisionId,
    taskId,
    taskRevisionId,
    documentId,
    documentRevisionId,
    handoffId,
    handoffRevisionId,
    publicationId,
    consumptionId,
    contentKeys,
    instructionKeys: [instructionKey],
  };
}

async function loadFactoryRowCounts(
  db: KFactoryDatabase,
  ownerId: string,
  ids: SeededIds
): Promise<Record<string, number>> {
  const count = async (query: Promise<unknown[]>): Promise<number> => (await query).length;
  const [
    accessGrants,
    journal,
    idempotency,
    configs,
    bindings,
    managedItems,
    publications,
    configRevisions,
    configSkills,
    taskRows,
    taskRevisionsRows,
    milestones,
    units,
    conditions,
    checklist,
    documentRows,
    documentRevisionsRows,
    messages,
    artifactPubs,
    artifactAccepts,
    artifactConsumes,
    artifactAcks,
    handoffRows,
    handoffRevisionsRows,
    handoffOutputs,
    contextLinkRows,
    contents,
    instructions,
    attempts,
  ] = await Promise.all([
    count(db.select().from(kfactoryAccessGrants).where(eq(kfactoryAccessGrants.userId, ownerId))),
    count(db.select().from(kfactoryJournal).where(eq(kfactoryJournal.ownerId, ownerId))),
    count(db.select().from(idempotencyRecords).where(eq(idempotencyRecords.ownerId, ownerId))),
    count(db.select().from(configurations).where(eq(configurations.ownerId, ownerId))),
    count(
      db
        .select()
        .from(configurationProfileBindings)
        .where(eq(configurationProfileBindings.ownerId, ownerId))
    ),
    count(
      db
        .select()
        .from(configurationProfileManagedItems)
        .where(eq(configurationProfileManagedItems.configurationId, ids.configurationId))
    ),
    count(
      db
        .select()
        .from(configurationProfilePublications)
        .where(eq(configurationProfilePublications.ownerId, ownerId))
    ),
    count(
      db
        .select()
        .from(configurationRevisions)
        .where(eq(configurationRevisions.configurationId, ids.configurationId))
    ),
    count(
      db
        .select()
        .from(configurationRevisionSkills)
        .where(eq(configurationRevisionSkills.revisionId, ids.configurationRevisionId))
    ),
    count(db.select().from(tasks).where(eq(tasks.ownerId, ownerId))),
    count(db.select().from(taskRevisions).where(eq(taskRevisions.taskId, ids.taskId))),
    count(
      db
        .select()
        .from(taskRevisionMilestones)
        .where(eq(taskRevisionMilestones.revisionId, ids.taskRevisionId))
    ),
    count(
      db
        .select()
        .from(taskRevisionUnits)
        .where(eq(taskRevisionUnits.revisionId, ids.taskRevisionId))
    ),
    count(
      db
        .select()
        .from(taskRevisionUnitConditions)
        .where(eq(taskRevisionUnitConditions.revisionId, ids.taskRevisionId))
    ),
    count(
      db
        .select()
        .from(taskRevisionUnitChecklist)
        .where(eq(taskRevisionUnitChecklist.revisionId, ids.taskRevisionId))
    ),
    count(db.select().from(documents).where(eq(documents.ownerId, ownerId))),
    count(
      db.select().from(documentRevisions).where(eq(documentRevisions.documentId, ids.documentId))
    ),
    count(db.select().from(kfactoryMessages).where(eq(kfactoryMessages.ownerId, ownerId))),
    count(db.select().from(artifactPublications).where(eq(artifactPublications.ownerId, ownerId))),
    count(db.select().from(artifactAcceptances).where(eq(artifactAcceptances.ownerId, ownerId))),
    count(db.select().from(artifactConsumptions).where(eq(artifactConsumptions.ownerId, ownerId))),
    count(
      db.select().from(artifactAcknowledgments).where(eq(artifactAcknowledgments.ownerId, ownerId))
    ),
    count(db.select().from(handoffs).where(eq(handoffs.ownerId, ownerId))),
    count(db.select().from(handoffRevisions).where(eq(handoffRevisions.handoffId, ids.handoffId))),
    count(
      db
        .select()
        .from(handoffRevisionOutputs)
        .where(eq(handoffRevisionOutputs.revisionId, ids.handoffRevisionId))
    ),
    count(db.select().from(contextLinks).where(eq(contextLinks.ownerId, ownerId))),
    count(db.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))),
    count(db.select().from(instructionVersions).where(eq(instructionVersions.ownerId, ownerId))),
    count(
      db.select().from(attemptInstructions).where(eq(attemptInstructions.attemptId, ids.attemptId))
    ),
  ]);

  return {
    accessGrants,
    journal,
    idempotency,
    configs,
    bindings,
    managedItems,
    publications,
    configRevisions,
    configSkills,
    taskRows,
    taskRevisionsRows,
    milestones,
    units,
    conditions,
    checklist,
    documentRows,
    documentRevisionsRows,
    messages,
    artifactPubs,
    artifactAccepts,
    artifactConsumes,
    artifactAcks,
    handoffRows,
    handoffRevisionsRows,
    handoffOutputs,
    contextLinkRows,
    contents,
    instructions,
    attempts,
  };
}

describe('handleKFactoryData', () => {
  const databaseName = `factory_erasure_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;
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
    db = drizzle(pool) as KFactoryDatabase;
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
    enabledMock.mockReset();
    enabledMock.mockReturnValue(true);
    withDatabaseMock.mockReset();
    withDatabaseMock.mockImplementation(operation => operation(db));
    blobStoreMock.mockReset();
  });

  it('erases every user-owned Factory row and deletes private blobs before rows', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000011';
    const otherOwnerId = '00000000-0000-4000-8000-000000000012';
    const ids = await seedFactoryUser(db, ownerId);
    const otherIds = await seedFactoryUser(db, otherOwnerId);
    const deleted: string[] = [];
    const existedAtDelete = new Map<string, boolean>();
    const store = {
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async (key: string) => {
        const contentRows = await db
          .select({ id: contentVersions.id })
          .from(contentVersions)
          .where(eq(contentVersions.objectKey, key));
        const instructionRows = await db
          .select({ id: instructionVersions.id })
          .from(instructionVersions)
          .where(eq(instructionVersions.objectKey, key));
        existedAtDelete.set(key, contentRows.length + instructionRows.length === 1);
        deleted.push(key);
      }),
    };
    blobStoreMock.mockResolvedValue(store);

    const outcome = await runHandler(ownerId);

    expect(outcome).toMatchObject({ kind: 'succeeded' });
    expect(deleted).toHaveLength(ids.contentKeys.length + ids.instructionKeys.length);
    expect(new Set(deleted)).toEqual(new Set([...ids.contentKeys, ...ids.instructionKeys]));
    for (const key of deleted) expect(existedAtDelete.get(key)).toBe(true);

    const remaining = await loadFactoryRowCounts(db, ownerId, ids);
    for (const [table, count] of Object.entries(remaining)) {
      expect({ table, count }).toEqual({ table, count: 0 });
    }
    const otherRemaining = await loadFactoryRowCounts(db, otherOwnerId, otherIds);
    expect(Object.entries(otherRemaining).filter(([, count]) => count === 0)).toEqual([]);
  });

  it('returns not_applicable when Factory is disabled', async () => {
    enabledMock.mockReturnValue(false);

    const outcome = await runHandler('00000000-0000-4000-8000-000000000013');

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(withDatabaseMock).not.toHaveBeenCalled();
    expect(blobStoreMock).not.toHaveBeenCalled();
  });

  it('returns not_applicable when the user has no Factory data', async () => {
    const outcome = await runHandler('00000000-0000-4000-8000-000000000014');

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(blobStoreMock).not.toHaveBeenCalled();
  });

  it('does not require blob configuration when only non-blob records exist', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000015';
    await db.insert(kfactoryAccessGrants).values({ userId: ownerId });

    const outcome = await runHandler(ownerId);

    expect(outcome).toEqual({ kind: 'succeeded', progress: { processed_count: 1 } });
    expect(blobStoreMock).not.toHaveBeenCalled();
    expect(
      await db.select().from(kfactoryAccessGrants).where(eq(kfactoryAccessGrants.userId, ownerId))
    ).toHaveLength(0);
  });

  it('fails closed when data exists and blob configuration is missing', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000016';
    const contentId = randomUUID();
    await db.insert(contentVersions).values({
      id: contentId,
      ownerId,
      objectKey: `content/${contentId}`,
    });
    blobStoreMock.mockRejectedValue(
      new Error('KFactory Blob requires a dedicated store ID and managed OIDC')
    );

    const outcome = await runHandler(ownerId);

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
    expect(
      await db.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(1);
  });

  it('fails closed when the Factory database configuration is missing', async () => {
    withDatabaseMock.mockRejectedValue(
      new Error('KFactory requires a PostgreSQL connection to the dedicated factory database')
    );

    const outcome = await runHandler('00000000-0000-4000-8000-000000000017');

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
  });

  it('retries when the blob store fails to initialize transiently', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000020';
    const contentId = randomUUID();
    await db.insert(contentVersions).values({
      id: contentId,
      ownerId,
      objectKey: `content/${contentId}`,
    });
    blobStoreMock.mockRejectedValue(new Error('OIDC token service unavailable'));

    const outcome = await runHandler(ownerId);

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'kfactory_erasure_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(
      await db.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(1);
  });

  it('retries blob deletion failures without removing database rows', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000018';
    const contentId = randomUUID();
    await db.insert(contentVersions).values({
      id: contentId,
      ownerId,
      objectKey: `content/${contentId}`,
    });
    const deleteMock = jest
      .fn()
      .mockRejectedValueOnce(new Error('storage unavailable'))
      .mockResolvedValue(undefined);
    blobStoreMock.mockResolvedValue({
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: deleteMock,
    });

    const failed = await runHandler(ownerId);

    expect(failed).toMatchObject({
      kind: 'retry',
      errorCode: 'kfactory_blob_delete_failed',
      progress: {},
    });
    expect(
      await db.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(1);

    const retried = await runHandler(ownerId);

    expect(retried).toMatchObject({ kind: 'succeeded' });
    expect(deleteMock).toHaveBeenCalledTimes(2);
    expect(
      await db.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(0);
  });

  it('continues when approaching the worker deadline without starting erasure', async () => {
    const outcome = await runHandler(
      '00000000-0000-4000-8000-000000000019',
      { processed_count: 2 },
      handlerContext({ remainingMs: () => 0 })
    );

    expect(outcome).toEqual({ kind: 'continue', progress: { processed_count: 2 } });
    expect(withDatabaseMock).not.toHaveBeenCalled();
    expect(blobStoreMock).not.toHaveBeenCalled();
  });

  it('checkpoints blob deletion progress before the deadline and resumes without repeating deleted blobs', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000021';
    const contentKeys = [
      'content/00000000-0000-4000-8000-000000000024',
      'content/00000000-0000-4000-8000-000000000023',
    ];
    const instructionKey = 'instructions/00000000-0000-4000-8000-000000000022';
    const sortedKeys = [...contentKeys, instructionKey].sort();
    await db.insert(contentVersions).values(
      contentKeys.map(objectKey => ({
        id: objectKey.slice('content/'.length),
        ownerId,
        objectKey,
      }))
    );
    await db.insert(instructionVersions).values({
      id: instructionKey.slice('instructions/'.length),
      ownerId,
      objectKey: instructionKey,
    });

    let remainingMs = 60_000;
    const deleted: string[] = [];
    const deleteMock = jest.fn(async (key: string) => {
      deleted.push(key);
      remainingMs = 0;
    });
    blobStoreMock.mockResolvedValue({
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: deleteMock,
    });

    const first = await runHandler(ownerId, {}, handlerContext({ remainingMs: () => remainingMs }));

    expect(first).toEqual({ kind: 'continue', progress: { processed_count: 1 } });
    expect(deleted).toEqual(sortedKeys.slice(0, 1));
    expect(
      await db.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(1);
    expect(
      await db.select().from(instructionVersions).where(eq(instructionVersions.ownerId, ownerId))
    ).toHaveLength(1);

    remainingMs = 60_000;
    const nextProgress = first.kind === 'continue' ? first.progress : {};
    const second = await runHandler(ownerId, nextProgress);

    expect(second).toEqual({ kind: 'succeeded', progress: { processed_count: 3 } });
    expect(deleted).toEqual(sortedKeys);
    expect(
      await db.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(0);
    expect(
      await db.select().from(instructionVersions).where(eq(instructionVersions.ownerId, ownerId))
    ).toHaveLength(0);
  });

  it('does not orphan blobs for rows inserted between runs whose key sorts before the checkpoint', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000031';
    const contentId = '00000000-0000-4000-8000-000000000032';
    const instructionId = '00000000-0000-4000-8000-000000000033';
    const insertedContentId = '00000000-0000-4000-8000-000000000030';
    const contentKey = `content/${contentId}`;
    const instructionKey = `instructions/${instructionId}`;
    const insertedKey = `content/${insertedContentId}`;
    await db.insert(contentVersions).values({ id: contentId, ownerId, objectKey: contentKey });
    await db
      .insert(instructionVersions)
      .values({ id: instructionId, ownerId, objectKey: instructionKey });

    let remainingMs = 60_000;
    const deleted: string[] = [];
    blobStoreMock.mockResolvedValue({
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async (key: string) => {
        deleted.push(key);
        remainingMs = 0;
      }),
    });

    const first = await runHandler(ownerId, {}, handlerContext({ remainingMs: () => remainingMs }));

    expect(first).toMatchObject({ kind: 'continue' });
    expect(deleted).toEqual([contentKey]);

    await db.insert(contentVersions).values({
      id: insertedContentId,
      ownerId,
      objectKey: insertedKey,
    });

    remainingMs = 60_000;
    const nextProgress = first.kind === 'continue' ? first.progress : {};
    const second = await runHandler(ownerId, nextProgress);

    expect(second).toMatchObject({ kind: 'succeeded' });
    expect(new Set(deleted)).toEqual(new Set([contentKey, instructionKey, insertedKey]));
    expect(
      await db.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(0);
    expect(
      await db.select().from(instructionVersions).where(eq(instructionVersions.ownerId, ownerId))
    ).toHaveLength(0);
  });

  it('does not orphan a blob for a row inserted while blob deletion is running', async () => {
    const ownerId = '00000000-0000-4000-8000-000000000041';
    const contentId = '00000000-0000-4000-8000-000000000042';
    const insertedContentId = '00000000-0000-4000-8000-000000000040';
    const contentKey = `content/${contentId}`;
    const insertedKey = `content/${insertedContentId}`;
    await db.insert(contentVersions).values({ id: contentId, ownerId, objectKey: contentKey });

    const deleted: string[] = [];
    let inserted = false;
    blobStoreMock.mockResolvedValue({
      put: jest.fn(async () => undefined),
      get: jest.fn(async () => null),
      delete: jest.fn(async (key: string) => {
        deleted.push(key);
        if (!inserted) {
          inserted = true;
          await db.insert(contentVersions).values({
            id: insertedContentId,
            ownerId,
            objectKey: insertedKey,
          });
        }
      }),
    });

    const first = await runHandler(ownerId);

    expect(first).toMatchObject({ kind: 'continue' });
    expect(
      await db.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(1);

    const second = await runHandler(ownerId, first.kind === 'continue' ? first.progress : {});

    expect(second).toMatchObject({ kind: 'succeeded', progress: { processed_count: 2 } });
    expect(deleted).toEqual([contentKey, insertedKey]);
    expect(
      await db.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(0);
  });
});
