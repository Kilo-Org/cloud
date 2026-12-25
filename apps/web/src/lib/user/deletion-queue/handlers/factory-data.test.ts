import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import {
  USER_DELETION_RESOURCE_BATCH_SIZE,
  USER_DELETION_STOP_STARTING_RESERVE_MS,
} from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import type { KFactoryDatabase } from '@/lib/kfactory/database';
import { kfactoryPgConfig } from '@/lib/kfactory/database';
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

jest.setTimeout(120_000);

jest.mock('@/lib/kfactory/runtime', () => ({
  kfactoryEnabled: jest.fn(),
  withKFactoryEraseDatabase: jest.fn(),
}));
jest.mock('@/lib/kfactory/blob', () => ({
  kfactoryBlobStore: jest.fn(),
}));

import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { KFactoryConfigurationError } from '@/lib/kfactory/errors';
import { kfactoryEnabled, withKFactoryEraseDatabase } from '@/lib/kfactory/runtime';
import { handleFactoryData } from '@/lib/user/deletion-queue/handlers/factory-data';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

const mockKfactoryEnabled = jest.mocked(kfactoryEnabled);
const mockWithKFactoryEraseDatabase = jest.mocked(withKFactoryEraseDatabase) as jest.Mock;
const mockKfactoryBlobStore = jest.mocked(kfactoryBlobStore);
const BATCH = USER_DELETION_RESOURCE_BATCH_SIZE;

const FACTORY_TABLE_NAMES = [
  'access_grants',
  'artifact_acceptances',
  'artifact_acknowledgments',
  'artifact_consumptions',
  'artifact_publications',
  'attempt_instructions',
  'configuration_profile_bindings',
  'configuration_profile_managed_items',
  'configuration_profile_publications',
  'configuration_revision_skills',
  'configuration_revisions',
  'configurations',
  'content_versions',
  'context_links',
  'document_revisions',
  'documents',
  'handoff_revision_outputs',
  'handoff_revisions',
  'handoffs',
  'idempotency_records',
  'instruction_versions',
  'journal',
  'messages',
  'task_revision_milestones',
  'task_revision_unit_checklist',
  'task_revision_unit_conditions',
  'task_revision_units',
  'task_revisions',
  'tasks',
] as const;

function memoryStore() {
  const objects = new Map<string, string>();
  let failKey: string | undefined;
  const store: KFactoryBlobStore = {
    async put(key, text) {
      objects.set(key, text);
    },
    async get(key) {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    async delete(key) {
      if (failKey !== undefined && key === failKey) throw new Error('Blob delete failed');
      objects.delete(key);
    },
  };
  return {
    objects,
    store,
    setFailKey(key: string | undefined) {
      failKey = key;
    },
  };
}

const databaseName = `factory_purge_test_${randomUUID().replaceAll('-', '')}`;
let admin: pg.Client | undefined;
let client: pg.Client | undefined;
let pool: pg.Pool | undefined;
let factoryDb: KFactoryDatabase;
let eraserDb: KFactoryDatabase;
let eraserRole: string | undefined;
let created = false;

async function factoryCounts(): Promise<Record<string, number>> {
  const query = FACTORY_TABLE_NAMES.map(
    table => `SELECT '${table}' AS table_name, count(*)::int AS count FROM factory."${table}"`
  ).join(' UNION ALL ');
  const result = await factoryDb.execute(sql.raw(`${query} ORDER BY table_name`));
  const rows = result.rows as Array<{ table_name: string; count: number }>;
  return Object.fromEntries(rows.map(row => [row.table_name, row.count]));
}

async function seedFactoryUser(ownerId: string) {
  const contentId = randomUUID();
  const instructionId = randomUUID();
  const unpinnedInstructionId = randomUUID();
  const configurationId = randomUUID();
  const configurationRevisionId = randomUUID();
  const taskId = randomUUID();
  const taskRevisionId = randomUUID();
  const documentId = randomUUID();
  const documentRevisionId = randomUUID();
  const messageId = randomUUID();
  const publicationId = randomUUID();
  const supersedingPublicationId = randomUUID();
  const consumptionId = randomUUID();
  const handoffId = randomUUID();
  const handoffRevisionId = randomUUID();
  const contentKey = `content/${contentId}`;
  const instructionKey = `instructions/${instructionId}`;
  const unpinnedInstructionKey = `instructions/${unpinnedInstructionId}`;

  await factoryDb.transaction(async tx => {
    await tx.insert(kfactoryAccessGrants).values({ userId: ownerId });
    await tx.insert(kfactoryJournal).values({
      ownerId,
      actor: ownerId,
      actorKind: 'user',
      action: 'test',
      target: taskId,
      outcome: 'ok',
    });
    await tx.insert(idempotencyRecords).values({
      ownerId,
      scope: 'test',
      key: randomUUID(),
      requestHash: randomUUID().replaceAll('-', '').padEnd(64, '0').slice(0, 64),
    });
    await tx.insert(instructionVersions).values([
      {
        id: instructionId,
        ownerId,
        objectKey: instructionKey,
      },
      {
        id: unpinnedInstructionId,
        ownerId,
        objectKey: unpinnedInstructionKey,
      },
    ]);
    await tx.insert(contentVersions).values({
      id: contentId,
      ownerId,
      objectKey: contentKey,
    });
    await tx.insert(attemptInstructions).values({
      attemptId: `attempt-${randomUUID()}`,
      versionId: instructionId,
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
      promptContentId: contentId,
    });
    await tx.insert(configurationRevisionSkills).values({
      revisionId: configurationRevisionId,
      name: 'skill-1',
      contentId,
    });
    await tx.insert(configurationProfileBindings).values({
      configurationId,
      ownerId,
      profileId: randomUUID(),
      status: 'connected',
    });
    await tx.insert(configurationProfileManagedItems).values({
      configurationId,
      kind: 'instruction',
      name: 'profile-item',
      cloudId: randomUUID(),
    });
    await tx.insert(configurationProfilePublications).values({
      configurationId,
      ownerId,
      revisionId: configurationRevisionId,
      status: 'pending',
    });
    await tx.insert(tasks).values({
      id: taskId,
      ownerId,
      currentRevisionId: taskRevisionId,
    });
    await tx.insert(taskRevisions).values({
      id: taskRevisionId,
      taskId,
      version: 1,
      promptContentId: contentId,
      configurationId,
      configurationRevisionId,
    });
    await tx.insert(taskRevisionMilestones).values({
      revisionId: taskRevisionId,
      milestoneId: 'milestone-1',
      position: 0,
      planContentId: contentId,
      exitCriteriaContentId: contentId,
      outline: false,
    });
    await tx.insert(taskRevisionUnits).values([
      {
        revisionId: taskRevisionId,
        unitId: 'unit-a',
        milestoneId: 'milestone-1',
        position: 0,
        descriptionContentId: contentId,
      },
      {
        revisionId: taskRevisionId,
        unitId: 'unit-b',
        milestoneId: 'milestone-1',
        position: 1,
        descriptionContentId: contentId,
      },
    ]);
    await tx.insert(taskRevisionUnitConditions).values({
      revisionId: taskRevisionId,
      unitId: 'unit-b',
      position: 0,
      prerequisiteUnitId: 'unit-a',
      prerequisiteState: 'done',
    });
    await tx.insert(taskRevisionUnitChecklist).values({
      revisionId: taskRevisionId,
      unitId: 'unit-a',
      checklistItemId: 'item-1',
      position: 0,
      labelContentId: contentId,
    });
    await tx.insert(documents).values({
      id: documentId,
      ownerId,
      taskId,
      name: 'doc.txt',
      currentRevisionId: documentRevisionId,
    });
    await tx.insert(documentRevisions).values({
      id: documentRevisionId,
      documentId,
      taskId,
      version: 1,
      contentId,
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
      bodyContentId: contentId,
    });
    await tx.insert(kfactoryMessages).values({
      id: randomUUID(),
      ownerId,
      taskId,
      kind: 'reply',
      actorKind: 'user',
      actorId: ownerId,
      replyToMessageId: messageId,
      threadId: messageId,
      bodyContentId: contentId,
    });
    await tx.insert(artifactPublications).values({
      id: publicationId,
      ownerId,
      taskId,
      producerUnitId: 'unit-a',
      documentId,
      documentRevisionId,
      version: 1,
      createdBy: ownerId,
    });
    await tx.insert(artifactPublications).values({
      id: supersedingPublicationId,
      ownerId,
      taskId,
      producerUnitId: 'unit-a',
      documentId,
      documentRevisionId,
      version: 2,
      supersedesPublicationId: publicationId,
      createdBy: ownerId,
    });
    await tx.insert(artifactAcceptances).values({
      id: randomUUID(),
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
      consumerUnitId: 'unit-b',
      publicationId,
      documentId,
      documentRevisionId,
      version: 1,
      createdBy: ownerId,
    });
    await tx.insert(artifactAcknowledgments).values({
      id: randomUUID(),
      ownerId,
      taskId,
      consumptionId,
      consumerUnitId: 'unit-b',
      publicationId,
      documentId,
      documentRevisionId,
      actor: ownerId,
    });
    await tx.insert(handoffs).values({
      id: handoffId,
      ownerId,
      taskId,
      producerUnitId: 'unit-a',
      currentRevisionId: handoffRevisionId,
    });
    await tx.insert(handoffRevisions).values({
      id: handoffRevisionId,
      handoffId,
      taskId,
      producerUnitId: 'unit-a',
      version: 1,
      kind: 'final',
      summaryContentId: contentId,
      notesContentId: contentId,
      createdBy: ownerId,
    });
    await tx.insert(handoffRevisionOutputs).values({
      revisionId: handoffRevisionId,
      taskId,
      producerUnitId: 'unit-a',
      position: 0,
      publicationId,
      documentId,
      documentRevisionId,
    });
    await tx.insert(contextLinks).values({
      id: randomUUID(),
      ownerId,
      taskId,
      sourceUnitId: 'unit-b',
      targetKind: 'artifact',
      targetPublicationId: publicationId,
      targetDocumentId: documentId,
      targetDocumentRevisionId: documentRevisionId,
      createdBy: ownerId,
    });
  });

  return {
    contentKey,
    instructionKey,
    unpinnedInstructionKey,
    configurationId,
    taskId,
    documentId,
    handoffId,
    publicationId,
  };
}

function requestFor(userId: string | null, resolution?: UserDeletionCloudSubjectResolution) {
  return {
    user_id: userId,
    cloud_subject_resolution: resolution ?? UserDeletionCloudSubjectResolution.CurrentUser,
  } as UserDeletionRequest;
}

function stepFor(progress_json: UserDeletionTaskProgress = {}) {
  return {
    step_key: UserDeletionStepKey.FactoryData,
    progress_json,
  } as UserDeletionStep;
}

function context(remaining = 60_000): DeletionHandlerContext {
  return {
    requestId: randomUUID(),
    stepKey: UserDeletionStepKey.FactoryData,
    claimToken: 'claim',
    deadlineAt: Date.now() + remaining,
    remainingMs: () => remaining,
    signal: new AbortController().signal,
  };
}

async function runFactoryToCompletion(
  request: UserDeletionRequest,
  handlerContext: DeletionHandlerContext,
  initialProgress: UserDeletionTaskProgress = {}
) {
  let progress = initialProgress;
  const outcomes = [];
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const outcome = await handleFactoryData({
      request,
      step: stepFor(progress),
      context: handlerContext,
    });
    outcomes.push(outcome);
    if (outcome.kind === 'continue') {
      progress = outcome.progress ?? progress;
      continue;
    }
    return { outcome, outcomes };
  }
  throw new Error('Factory purge did not finish within the test budget');
}

function readEraserGrantsSql(): string {
  const docs = readFileSync(
    path.resolve(__dirname, '../../../../../../../docs/kfactory-operations.md'),
    'utf8'
  );
  const block = [...docs.matchAll(/```sql\n([\s\S]*?)```/g)].find(match =>
    match[1]?.includes('factory_eraser')
  );
  if (!block?.[1]) throw new Error('KFactory eraser grants SQL block is missing');
  return block[1];
}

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
  client = new pg.Client({ ...config, database: databaseName });
  await client.connect();
  await applyKFactoryMigrations(client);

  eraserRole = `factory_eraser_test_${randomUUID().replaceAll('-', '')}`;
  const statements = readEraserGrantsSql()
    .split(';')
    .map(statement => statement.trim())
    .filter(Boolean)
    .filter(statement => !statement.includes('DATABASE'))
    .map(statement => statement.replaceAll('factory_eraser', eraserRole!));
  await client.query(`CREATE ROLE ${eraserRole} NOLOGIN`);
  for (const statement of statements) await client.query(statement);
  eraserDb = drizzle(client!) as unknown as KFactoryDatabase;

  pool = new pg.Pool({ ...config, database: databaseName });
  pool.on('error', () => console.error('Idle Factory purge test connection failed'));
  factoryDb = drizzle(pool);
});

afterAll(async () => {
  await pool?.end();
  if (client) {
    try {
      await client.query('RESET ROLE');
    } catch {
      console.warn('Factory purge test role reset failed');
    }
    await client.end();
  }
  try {
    if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
  } finally {
    try {
      if (eraserRole) await admin?.query(`DROP ROLE ${eraserRole}`);
    } finally {
      await admin?.end();
    }
  }
});

beforeEach(async () => {
  await client!.query('RESET ROLE');
  await client!.query(
    `TRUNCATE TABLE ${FACTORY_TABLE_NAMES.map(name => `factory."${name}"`).join(', ')} CASCADE`
  );
  mockKfactoryEnabled.mockReset().mockReturnValue(true);
  mockKfactoryBlobStore.mockReset();
  mockWithKFactoryEraseDatabase
    .mockReset()
    .mockImplementation(async (operation: (db: KFactoryDatabase) => Promise<unknown>) => {
      await client!.query(`SET ROLE ${eraserRole}`);
      try {
        return await operation(eraserDb);
      } finally {
        await client!.query('RESET ROLE');
      }
    });
});

const PRIVILEGED_PRESERVED_TABLE_NAMES = new Set([
  'attempt_instructions',
  'instruction_versions',
  'journal',
]);

describe('handleFactoryData', () => {
  it('deletes unreferenced user-owned Factory records and blobs while preserving journal, pinned instructions, and other users', async () => {
    const targetOwner = `owner-${randomUUID()}`;
    const otherOwner = `owner-${randomUUID()}`;
    const storage = memoryStore();
    mockKfactoryBlobStore.mockResolvedValue(storage.store);
    const target = await seedFactoryUser(targetOwner);
    const other = await seedFactoryUser(otherOwner);
    for (const key of [
      target.contentKey,
      target.instructionKey,
      target.unpinnedInstructionKey,
      other.contentKey,
      other.instructionKey,
      other.unpinnedInstructionKey,
    ]) {
      storage.objects.set(key, 'private factory content');
    }
    const before = await factoryCounts();

    const { outcome } = await runFactoryToCompletion(requestFor(targetOwner), context());

    expect(outcome).toMatchObject({
      kind: 'succeeded',
      progress: expect.objectContaining({ processed_count: expect.any(Number) }),
    });
    const processed = outcome.kind === 'succeeded' ? (outcome.progress?.processed_count ?? 0) : 0;
    expect(processed).toBeGreaterThan(0);
    const after = await factoryCounts();
    for (const table of FACTORY_TABLE_NAMES) {
      if (PRIVILEGED_PRESERVED_TABLE_NAMES.has(table)) continue;
      expect(after[table]).toBe(before[table] / 2);
      expect(after[table]).toBeGreaterThan(0);
    }
    expect(after.journal).toBe(before.journal);
    expect(after.attempt_instructions).toBe(before.attempt_instructions);
    expect(after.instruction_versions).toBe(before.instruction_versions - 1);
    expect(storage.objects.has(target.contentKey)).toBe(false);
    expect(storage.objects.has(target.unpinnedInstructionKey)).toBe(false);
    expect(storage.objects.has(target.instructionKey)).toBe(true);
    expect(storage.objects.has(other.contentKey)).toBe(true);
    expect(storage.objects.has(other.instructionKey)).toBe(true);
    expect(storage.objects.has(other.unpinnedInstructionKey)).toBe(true);
    expect(
      await factoryDb
        .select()
        .from(configurations)
        .where(eq(configurations.id, target.configurationId))
    ).toHaveLength(0);
    expect(
      await factoryDb
        .select()
        .from(configurations)
        .where(eq(configurations.id, other.configurationId))
    ).toHaveLength(1);
    expect(
      await factoryDb
        .select()
        .from(artifactPublications)
        .where(eq(artifactPublications.id, other.publicationId))
    ).toHaveLength(1);
    expect(
      await factoryDb.select().from(kfactoryJournal).where(eq(kfactoryJournal.ownerId, targetOwner))
    ).toHaveLength(1);
    expect(
      await factoryDb
        .select()
        .from(kfactoryAccessGrants)
        .where(eq(kfactoryAccessGrants.userId, targetOwner))
    ).toHaveLength(0);
    expect(
      await factoryDb
        .select()
        .from(attemptInstructions)
        .where(
          eq(attemptInstructions.versionId, target.instructionKey.replace('instructions/', ''))
        )
    ).toHaveLength(1);
  });

  it('keeps the owning version row and Blob when blob deletion fails, then retries safely', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const storage = memoryStore();
    mockKfactoryBlobStore.mockResolvedValue(storage.store);
    const seeded = await seedFactoryUser(ownerId);
    storage.objects.set(seeded.contentKey, 'private factory content');
    storage.objects.set(seeded.instructionKey, 'private factory instructions');
    storage.objects.set(seeded.unpinnedInstructionKey, 'private factory instructions');
    storage.setFailKey(seeded.unpinnedInstructionKey);
    const request = requestFor(ownerId);

    const failed = await handleFactoryData({
      request,
      step: stepFor(),
      context: context(),
    });
    expect(failed).toMatchObject({
      kind: 'retry',
      errorCode: 'factory_blob_delete_failed',
      httpStatusClass: 'error',
    });
    expect(
      await factoryDb
        .select()
        .from(instructionVersions)
        .where(eq(instructionVersions.objectKey, seeded.unpinnedInstructionKey))
    ).toHaveLength(1);
    expect(storage.objects.has(seeded.unpinnedInstructionKey)).toBe(true);
    expect(storage.objects.has(seeded.instructionKey)).toBe(true);
    expect(storage.objects.has(seeded.contentKey)).toBe(false);
    expect(
      await factoryDb.select().from(kfactoryJournal).where(eq(kfactoryJournal.ownerId, ownerId))
    ).toHaveLength(1);
    expect(
      await factoryDb
        .select()
        .from(attemptInstructions)
        .where(
          eq(attemptInstructions.versionId, seeded.instructionKey.replace('instructions/', ''))
        )
    ).toHaveLength(1);

    storage.setFailKey(undefined);
    const retryProgress = failed.kind === 'retry' ? failed.progress : undefined;
    const { outcome } = await runFactoryToCompletion(request, context(), retryProgress);
    expect(outcome.kind).toBe('succeeded');
    expect(storage.objects.has(seeded.unpinnedInstructionKey)).toBe(false);
    expect(storage.objects.has(seeded.instructionKey)).toBe(true);
    expect(
      await factoryDb
        .select()
        .from(instructionVersions)
        .where(eq(instructionVersions.objectKey, seeded.unpinnedInstructionKey))
    ).toHaveLength(0);
  });

  it('processes unreferenced content versions in bounded batches with persisted progress', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const storage = memoryStore();
    mockKfactoryBlobStore.mockResolvedValue(storage.store);
    const keys = Array.from({ length: BATCH + 2 }, () => {
      const id = randomUUID();
      const objectKey = `content/${id}`;
      storage.objects.set(objectKey, 'private factory content');
      return { id, ownerId, objectKey };
    });
    await factoryDb.insert(contentVersions).values(keys);
    const request = requestFor(ownerId);

    const first = await handleFactoryData({
      request,
      step: stepFor(),
      context: context(),
    });
    expect(first).toEqual({
      kind: 'continue',
      progress: { processed_count: BATCH * 2 },
    });
    expect(
      await factoryDb.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(2);

    const progress = first.kind === 'continue' ? first.progress : undefined;
    const second = await handleFactoryData({
      request,
      step: stepFor(progress),
      context: context(),
    });
    expect(second).toEqual({
      kind: 'succeeded',
      progress: { processed_count: (BATCH + 2) * 2 },
    });
    expect(
      await factoryDb.select().from(contentVersions).where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(0);
    expect(storage.objects.size).toBe(0);
  });

  it('returns continue when the blob budget expires at the stop reserve boundary', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const contentId = randomUUID();
    const objectKey = `content/${contentId}`;
    const storage = memoryStore();
    let remaining = USER_DELETION_STOP_STARTING_RESERVE_MS + 10;
    storage.store.delete = async (_key, deleteOptions) => {
      remaining = USER_DELETION_STOP_STARTING_RESERVE_MS;
      const signal = deleteOptions?.signal;
      if (signal && !signal.aborted) {
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      throw new DOMException('The operation was aborted', 'AbortError');
    };
    mockKfactoryBlobStore.mockResolvedValue(storage.store);
    storage.objects.set(objectKey, 'private factory content');
    await factoryDb.insert(contentVersions).values({ id: contentId, ownerId, objectKey });
    const handlerContext = { ...context(remaining), remainingMs: () => remaining };

    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: handlerContext,
      })
    ).resolves.toEqual({ kind: 'continue', progress: {} });
    expect(storage.objects.has(objectKey)).toBe(true);
    expect(
      await factoryDb.select().from(contentVersions).where(eq(contentVersions.id, contentId))
    ).toHaveLength(1);
  });

  it('preserves a content version that becomes referenced after candidate selection', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const contentId = randomUUID();
    const objectKey = `content/${contentId}`;
    const storage = memoryStore();
    mockKfactoryBlobStore.mockResolvedValue(storage.store);
    storage.objects.set(objectKey, 'private factory content');
    await factoryDb.insert(contentVersions).values({ id: contentId, ownerId, objectKey });
    const configurationId = randomUUID();
    const configurationRevisionId = randomUUID();
    let raced = false;
    const racedDb: KFactoryDatabase = new Proxy(eraserDb, {
      get(target, property, receiver) {
        if (property === 'transaction') {
          return async (callback: Parameters<KFactoryDatabase['transaction']>[0]) => {
            if (!raced) {
              raced = true;
              await factoryDb.transaction(async tx => {
                await tx.insert(configurations).values({
                  id: configurationId,
                  ownerId,
                  currentRevisionId: configurationRevisionId,
                });
                await tx.insert(configurationRevisions).values({
                  id: configurationRevisionId,
                  configurationId,
                  version: 1,
                  promptContentId: contentId,
                });
              });
            }
            return eraserDb.transaction(callback);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    mockWithKFactoryEraseDatabase.mockImplementation(
      async (operation: Parameters<typeof withKFactoryEraseDatabase>[0]) => {
        await client!.query(`SET ROLE ${eraserRole}`);
        try {
          return await operation(racedDb);
        } finally {
          await client!.query('RESET ROLE');
        }
      }
    );

    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'continue', progress: {} });
    expect(storage.objects.has(objectKey)).toBe(true);
    expect(
      await factoryDb.select().from(contentVersions).where(eq(contentVersions.id, contentId))
    ).toHaveLength(1);
    expect(
      await factoryDb.select().from(configurations).where(eq(configurations.id, configurationId))
    ).toHaveLength(1);
    expect(
      await factoryDb
        .select()
        .from(configurationRevisions)
        .where(eq(configurationRevisions.id, configurationRevisionId))
    ).toHaveLength(1);
  });

  it('handles disabled, empty, low-time, and misconfigured environments without losing data', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const storage = memoryStore();
    mockKfactoryBlobStore.mockResolvedValue(storage.store);

    mockKfactoryEnabled.mockReturnValue(false);
    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'not_applicable' });
    expect(mockKfactoryBlobStore).not.toHaveBeenCalled();
    expect(mockWithKFactoryEraseDatabase).not.toHaveBeenCalled();

    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor({ processed_count: 3 }),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'succeeded', progress: { processed_count: 3 } });

    mockKfactoryEnabled.mockReturnValue(true);
    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'not_applicable' });

    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor({ processed_count: 2 }),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'succeeded', progress: { processed_count: 2 } });

    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(5_000),
      })
    ).resolves.toEqual({ kind: 'continue', progress: {} });

    mockKfactoryBlobStore.mockRejectedValueOnce(
      new Error('KFactory Blob requires a dedicated store ID and managed OIDC')
    );
    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });

    mockKfactoryBlobStore.mockRejectedValueOnce(new Error('KFactory Blob requires managed OIDC'));
    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });

    mockKfactoryBlobStore.mockResolvedValue(storage.store);
    mockWithKFactoryEraseDatabase.mockRejectedValueOnce(
      new KFactoryConfigurationError('KFactory requires a PostgreSQL connection')
    );
    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });

    mockWithKFactoryEraseDatabase.mockRejectedValueOnce(
      new Error('KFactory requires a PostgreSQL connection to the dedicated factory database')
    );
    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });

    mockWithKFactoryEraseDatabase.mockRejectedValueOnce(
      Object.assign(new Error('permission denied for table task'), { code: '42501' })
    );
    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });

    mockWithKFactoryEraseDatabase.mockRejectedValueOnce(new Error('connection reset'));
    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'retry',
      errorCode: 'factory_data_purge_failed',
      httpStatusClass: 'error',
      progress: {},
    });

    await expect(
      handleFactoryData({
        request: requestFor(null, UserDeletionCloudSubjectResolution.AuthoritativeAbsence),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });

    await expect(
      handleFactoryData({
        request: requestFor(null, UserDeletionCloudSubjectResolution.Unresolved),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({ kind: 'needs_attention', errorCode: 'legacy_identity_unresolved' });
  });

  it('keeps the eraser role unable to insert, update, or delete preserved and migration tables', async () => {
    await client!.query(`SET ROLE ${eraserRole}`);
    try {
      await expect(client!.query('delete from factory.journal')).rejects.toThrow(
        /permission denied/
      );
      await expect(
        client!.query(
          `insert into factory.journal (owner_id, actor, actor_kind, action, target, outcome)
           values ('owner', 'owner', 'user', 'test', 'target', 'ok')`
        )
      ).rejects.toThrow(/permission denied/);
      await expect(client!.query("update factory.journal set action = 'changed'")).rejects.toThrow(
        /permission denied/
      );
      await expect(client!.query('delete from factory.attempt_instructions')).rejects.toThrow(
        /permission denied/
      );
      await expect(
        client!.query(
          "insert into factory.access_grants (user_id, role) values ('owner', 'factory_user')"
        )
      ).rejects.toThrow(/permission denied/);
      await expect(
        client!.query('select * from factory_migrations.__drizzle_migrations')
      ).rejects.toThrow(/permission denied/);
    } finally {
      await client!.query('RESET ROLE');
    }
  });
});
