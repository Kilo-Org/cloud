import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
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
  withKFactoryDatabase: jest.fn(),
}));
jest.mock('@/lib/kfactory/blob', () => ({
  kfactoryBlobStore: jest.fn(),
}));

import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
import { handleFactoryData } from '@/lib/user/deletion-queue/handlers/factory-data';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

const mockKfactoryEnabled = jest.mocked(kfactoryEnabled);
const mockWithKFactoryDatabase = jest.mocked(withKFactoryDatabase) as jest.Mock;
const mockKfactoryBlobStore = jest.mocked(kfactoryBlobStore);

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
    await tx.insert(instructionVersions).values({
      id: instructionId,
      ownerId,
      objectKey: instructionKey,
    });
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

function context(): DeletionHandlerContext {
  return {
    requestId: randomUUID(),
    stepKey: UserDeletionStepKey.FactoryData,
    claimToken: 'claim',
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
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
  pool = new pg.Pool({ ...config, database: databaseName });
  pool.on('error', () => console.error('Idle Factory purge test connection failed'));
  factoryDb = drizzle(pool);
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
  await client!.query(
    `TRUNCATE TABLE ${FACTORY_TABLE_NAMES.map(name => `factory."${name}"`).join(', ')} CASCADE`
  );
  mockKfactoryEnabled.mockReset().mockReturnValue(true);
  mockKfactoryBlobStore.mockReset();
  mockWithKFactoryDatabase
    .mockReset()
    .mockImplementation(async (operation: (db: KFactoryDatabase) => Promise<unknown>) =>
      operation(factoryDb)
    );
});

describe('handleFactoryData', () => {
  it('deletes every user-owned Factory record and blob while leaving other users untouched', async () => {
    const targetOwner = `owner-${randomUUID()}`;
    const otherOwner = `owner-${randomUUID()}`;
    const storage = memoryStore();
    mockKfactoryBlobStore.mockResolvedValue(storage.store);
    const target = await seedFactoryUser(targetOwner);
    const other = await seedFactoryUser(otherOwner);
    for (const key of [
      target.contentKey,
      target.instructionKey,
      other.contentKey,
      other.instructionKey,
    ]) {
      storage.objects.set(key, 'private factory content');
    }
    const before = await factoryCounts();

    const outcome = await handleFactoryData({
      request: requestFor(targetOwner),
      step: stepFor(),
      context: context(),
    });

    expect(outcome.kind).toBe('succeeded');
    const after = await factoryCounts();
    for (const table of FACTORY_TABLE_NAMES) {
      expect(after[table]).toBe(before[table] / 2);
      expect(after[table]).toBeGreaterThan(0);
    }
    expect(storage.objects.has(target.contentKey)).toBe(false);
    expect(storage.objects.has(target.instructionKey)).toBe(false);
    expect(storage.objects.has(other.contentKey)).toBe(true);
    expect(storage.objects.has(other.instructionKey)).toBe(true);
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
  });

  it('keeps all rows when blob deletion fails, then retries safely', async () => {
    const ownerId = `owner-${randomUUID()}`;
    const storage = memoryStore();
    mockKfactoryBlobStore.mockResolvedValue(storage.store);
    const seeded = await seedFactoryUser(ownerId);
    storage.objects.set(seeded.contentKey, 'private factory content');
    storage.objects.set(seeded.instructionKey, 'private factory instructions');
    storage.setFailKey(seeded.contentKey);
    const before = await factoryCounts();

    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'retry',
      errorCode: 'factory_blob_delete_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(await factoryCounts()).toEqual(before);

    storage.setFailKey(undefined);
    await expect(
      handleFactoryData({
        request: requestFor(ownerId),
        step: stepFor(),
        context: context(),
      })
    ).resolves.toEqual({
      kind: 'succeeded',
      progress: expect.objectContaining({ processed_count: expect.any(Number) }),
    });
    const after = await factoryCounts();
    for (const table of FACTORY_TABLE_NAMES) expect(after[table]).toBe(0);
    expect(storage.objects.size).toBe(0);
  });

  it('handles disabled, empty, and misconfigured environments without touching data', async () => {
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
    expect(mockWithKFactoryDatabase).not.toHaveBeenCalled();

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

    mockWithKFactoryDatabase.mockRejectedValueOnce(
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
});
