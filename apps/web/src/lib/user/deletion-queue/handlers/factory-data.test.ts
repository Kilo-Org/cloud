import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import { UserDeletionStepKey } from '@kilocode/db/schema-types';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import { KFactoryBlobConfigurationError, type KFactoryBlobStore } from '@/lib/kfactory/blob-store';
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
import { handleFactoryData } from '@/lib/user/deletion-queue/handlers/factory-data';

jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({ readServerSecret: jest.fn() }));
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

const CANARY_MARKER = 'canary-person@example.com';

function handlerContext(): DeletionHandlerContext {
  return {
    requestId: 'req-factory-data',
    stepKey: UserDeletionStepKey.FactoryData,
    claimToken: 'claim',
    deadlineAt: Date.now() + 60_000,
    remainingMs: () => 60_000,
    signal: new AbortController().signal,
  };
}

function stepWith(progress: Record<string, unknown> = {}): UserDeletionStep {
  return {
    step_key: UserDeletionStepKey.FactoryData,
    status: 'running',
    progress_json: progress,
  } as unknown as UserDeletionStep;
}

async function tableCounts(db: KFactoryDatabase) {
  const counts: Record<string, number> = {};
  for (const name of FACTORY_TABLES) {
    const result = await db.execute<{ count: number }>(
      sql.raw(`SELECT count(*)::int AS count FROM factory."${name}"`)
    );
    counts[name] = Number(result.rows[0]?.count ?? 0);
  }
  return counts;
}

async function seedFactoryData(
  outerDb: KFactoryDatabase,
  ownerId: string,
  objects: Map<string, string>
) {
  return outerDb.transaction(async db => {
    const contentId = randomUUID();
    const instructionId = randomUUID();
    const contentKey = `content/${contentId}`;
    const instructionKey = `instructions/${instructionId}`;
    objects.set(contentKey, `${CANARY_MARKER} content body`);
    objects.set(instructionKey, `${CANARY_MARKER} instruction body`);

    const configurationId = randomUUID();
    const configurationRevisionId = randomUUID();
    const profileId = randomUUID();
    const cloudId = randomUUID();
    const taskId = randomUUID();
    const taskRevisionId = randomUUID();
    const documentId = randomUUID();
    const documentRevisionId = randomUUID();
    const rootMessageId = randomUUID();
    const replyMessageId = randomUUID();
    const publicationOneId = randomUUID();
    const publicationTwoId = randomUUID();
    const handoffId = randomUUID();
    const handoffRevisionId = randomUUID();

    await db.insert(kfactoryAccessGrants).values({ userId: ownerId });
    await db.insert(kfactoryJournal).values({
      ownerId,
      actor: 'test',
      action: 'seed',
      target: taskId,
      outcome: 'ok',
      evidence: { canary: CANARY_MARKER },
    });
    await db.insert(instructionVersions).values({
      id: instructionId,
      ownerId,
      objectKey: instructionKey,
    });
    await db.insert(contentVersions).values({
      id: contentId,
      ownerId,
      objectKey: contentKey,
    });
    await db.insert(idempotencyRecords).values({
      ownerId,
      scope: 'seed',
      key: randomUUID(),
      requestHash: 'a'.repeat(64),
      response: { canary: CANARY_MARKER },
    });
    await db.insert(attemptInstructions).values({
      attemptId: `attempt-${randomUUID()}`,
      versionId: instructionId,
    });
    await db.insert(configurations).values({
      id: configurationId,
      ownerId,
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
      name: 'seed-skill',
      contentId,
    });
    await db.insert(configurationProfileBindings).values({
      configurationId,
      ownerId,
      profileId,
      status: 'connected',
    });
    await db.insert(configurationProfileManagedItems).values({
      configurationId,
      kind: 'instruction',
      name: 'seed-item',
      cloudId,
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
      milestoneId: 'm1',
      position: 0,
      planContentId: contentId,
      exitCriteriaContentId: contentId,
    });
    await db.insert(taskRevisionUnits).values({
      revisionId: taskRevisionId,
      unitId: 'u1',
      milestoneId: 'm1',
      position: 0,
      descriptionContentId: contentId,
    });
    await db.insert(taskRevisionUnitConditions).values({
      revisionId: taskRevisionId,
      unitId: 'u1',
      position: 0,
      prerequisiteUnitId: 'u1',
      prerequisiteState: 'done',
    });
    await db.insert(taskRevisionUnitChecklist).values({
      revisionId: taskRevisionId,
      unitId: 'u1',
      checklistItemId: 'c1',
      position: 0,
      labelContentId: contentId,
    });
    await db.insert(documents).values({
      id: documentId,
      ownerId,
      taskId,
      name: 'seed.md',
      currentRevisionId: documentRevisionId,
    });
    await db.insert(documentRevisions).values({
      id: documentRevisionId,
      documentId,
      taskId,
      version: 1,
      contentId,
      mediaType: 'text/markdown',
      createdBy: ownerId,
    });
    await db.insert(kfactoryMessages).values({
      id: rootMessageId,
      ownerId,
      taskId,
      kind: 'update',
      actorKind: 'user',
      actorId: ownerId,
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
      actorKind: 'user',
      actorId: ownerId,
      replyToMessageId: rootMessageId,
      threadId: rootMessageId,
      bodyContentId: contentId,
    });
    await db.insert(artifactPublications).values({
      id: publicationOneId,
      ownerId,
      taskId,
      producerUnitId: 'u1',
      documentId,
      documentRevisionId,
      version: 1,
      createdBy: ownerId,
    });
    await db.insert(artifactPublications).values({
      id: publicationTwoId,
      ownerId,
      taskId,
      producerUnitId: 'u1',
      documentId,
      documentRevisionId,
      version: 2,
      supersedesPublicationId: publicationOneId,
      createdBy: ownerId,
    });
    await db.insert(artifactAcceptances).values({
      id: randomUUID(),
      ownerId,
      taskId,
      publicationId: publicationTwoId,
      action: 'accept',
      actor: ownerId,
      version: 1,
    });
    const consumptionId = randomUUID();
    await db.insert(artifactConsumptions).values({
      id: consumptionId,
      ownerId,
      taskId,
      consumerUnitId: 'u1',
      publicationId: publicationTwoId,
      documentId,
      documentRevisionId,
      version: 1,
      createdBy: ownerId,
    });
    await db.insert(artifactAcknowledgments).values({
      id: randomUUID(),
      ownerId,
      taskId,
      consumptionId,
      consumerUnitId: 'u1',
      publicationId: publicationTwoId,
      documentId,
      documentRevisionId,
      actor: ownerId,
    });
    await db.insert(handoffs).values({
      id: handoffId,
      ownerId,
      taskId,
      producerUnitId: 'u1',
      currentRevisionId: handoffRevisionId,
    });
    await db.insert(handoffRevisions).values({
      id: handoffRevisionId,
      handoffId,
      taskId,
      producerUnitId: 'u1',
      version: 1,
      kind: 'final',
      summaryContentId: contentId,
      notesContentId: contentId,
      createdBy: ownerId,
    });
    await db.insert(handoffRevisionOutputs).values({
      revisionId: handoffRevisionId,
      taskId,
      producerUnitId: 'u1',
      position: 0,
      publicationId: publicationTwoId,
      documentId,
      documentRevisionId,
    });
    await db.insert(contextLinks).values({
      id: randomUUID(),
      ownerId,
      taskId,
      sourceUnitId: 'u1',
      targetKind: 'artifact',
      targetPublicationId: publicationTwoId,
      targetDocumentId: documentId,
      targetDocumentRevisionId: documentRevisionId,
      createdBy: ownerId,
    });
    await db.insert(manualAssertions).values({
      id: randomUUID(),
      ownerId,
      taskId,
      targetKind: 'task',
      conditionId: 'builtin:work_item_state',
      asserted: true,
      version: 1,
      actor: ownerId,
    });

    return { contentId, instructionId, contentKey, instructionKey };
  });
}

describe('handleFactoryData', () => {
  const databaseName = `factory_deletion_test_${randomUUID().replaceAll('-', '')}`;
  const deletionRole = `factory_deletion_test_${randomUUID().replaceAll('-', '')}`;
  const deletionPassword = randomUUID().replaceAll('-', '');
  let admin: pg.Client;
  let migrateClient: pg.Client;
  let testPool: pg.Pool;
  let deletionPool: pg.Pool;
  let testDb: KFactoryDatabase;
  let deletionDb: KFactoryDatabase;
  let created = false;
  let roleCreated = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('Factory deletion tests require loopback PostgreSQL');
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
    migrateClient = new pg.Client({ ...config, database: databaseName });
    await migrateClient.connect();
    await applyKFactoryMigrations(migrateClient);

    await admin.query(`CREATE ROLE "${deletionRole}" LOGIN PASSWORD '${deletionPassword}'`);
    roleCreated = true;
    const docs = readFileSync(
      path.resolve(__dirname, '../../../../../../../docs/kfactory-operations.md'),
      'utf8'
    );
    const grantsBlock = [...docs.matchAll(/```sql\n([\s\S]*?)```/g)]
      .map(match => match[1] ?? '')
      .find(block => block.includes('factory_deletion'));
    if (!grantsBlock) throw new Error('Factory deletion grants SQL block is missing');
    for (const statement of grantsBlock
      .split(';')
      .map(value => value.trim())
      .filter(Boolean)) {
      const grantsSql = statement
        .replaceAll('factory_deletion', `"${deletionRole}"`)
        .replace(
          /GRANT CONNECT ON DATABASE factory\b/i,
          `GRANT CONNECT ON DATABASE "${databaseName}"`
        );
      await migrateClient.query(grantsSql);
    }

    testPool = new pg.Pool({ ...config, database: databaseName, max: 5 });
    testDb = drizzle(testPool) as KFactoryDatabase;
    deletionPool = new pg.Pool({
      ...config,
      database: databaseName,
      user: deletionRole,
      password: deletionPassword,
      max: 5,
    });
    deletionDb = drizzle(deletionPool) as KFactoryDatabase;
  });

  afterAll(async () => {
    await deletionPool?.end();
    await testPool?.end();
    try {
      if (roleCreated && migrateClient) {
        await migrateClient.query(
          `REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA factory FROM "${deletionRole}"`
        );
        await migrateClient.query(
          `REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA factory FROM "${deletionRole}"`
        );
        await migrateClient.query(`REVOKE ALL PRIVILEGES ON SCHEMA factory FROM "${deletionRole}"`);
        await migrateClient.query(
          `REVOKE ALL PRIVILEGES ON DATABASE "${databaseName}" FROM "${deletionRole}"`
        );
      }
      await migrateClient?.end();
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
      if (roleCreated) await admin?.query(`DROP ROLE "${deletionRole}"`);
    } finally {
      await admin?.end();
    }
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.mocked(readServerSecret).mockResolvedValue('factory-test-connection');
    jest.mocked(openKFactoryDatabase).mockReturnValue({
      db: deletionDb,
      pool: { end: jest.fn(async () => undefined) } as unknown as pg.Pool,
    } as unknown as ReturnType<typeof openKFactoryDatabase>);
    await testDb.execute(
      sql.raw(
        `TRUNCATE TABLE ${FACTORY_TABLES.map(name => `factory."${name}"`).join(', ')} CASCADE`
      )
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns not_applicable when the user has no Factory data and avoids touching blobs', async () => {
    const outcome = await handleFactoryData({
      request: { user_id: `oauth/empty-${randomUUID()}` } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(readServerSecret).toHaveBeenCalledWith('FACTORY_DELETION_DATABASE_URL');
    expect(kfactoryBlobStore).not.toHaveBeenCalled();
  });

  it('deletes all 30 tables for the owner, preserves another user, and deletes blobs before rows', async () => {
    const ownerId = `oauth/owner-${randomUUID()}`;
    const otherId = `oauth/other-${randomUUID()}`;
    const objects = new Map<string, string>();
    const ownerRows = await seedFactoryData(testDb, ownerId, objects);
    const ownerOnlyCounts = await tableCounts(testDb);
    const otherRows = await seedFactoryData(testDb, otherId, objects);
    const bothCountsBefore = await tableCounts(testDb);

    const deleteMock = jest.fn(async (key: string, options?: { signal?: AbortSignal }) => {
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      if (key.startsWith('instructions/')) {
        const [row] = await testDb
          .select({ id: instructionVersions.id })
          .from(instructionVersions)
          .where(eq(instructionVersions.objectKey, key));
        expect(row).toBeDefined();
      } else {
        const [row] = await testDb
          .select({ id: contentVersions.id })
          .from(contentVersions)
          .where(eq(contentVersions.objectKey, key));
        expect(row).toBeDefined();
      }
      objects.delete(key);
    });
    const store: KFactoryBlobStore = {
      put: async (key, text) => {
        objects.set(key, text);
      },
      get: async key => {
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      },
      delete: deleteMock,
    };
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    const outcome = await handleFactoryData({
      request: { user_id: ownerId } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(outcome).toMatchObject({ kind: 'succeeded' });
    expect(Object.values(ownerOnlyCounts).every(count => count > 0)).toBe(true);
    expect(
      FACTORY_TABLES.every(name => (bothCountsBefore[name] ?? 0) > (ownerOnlyCounts[name] ?? 0))
    ).toBe(true);
    expect(await tableCounts(testDb)).toEqual(ownerOnlyCounts);

    expect(deleteMock).toHaveBeenCalledTimes(2);
    expect(deleteMock).toHaveBeenCalledWith(
      ownerRows.contentKey,
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(deleteMock).toHaveBeenCalledWith(
      ownerRows.instructionKey,
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(objects.has(ownerRows.contentKey)).toBe(false);
    expect(objects.has(ownerRows.instructionKey)).toBe(false);
    expect(objects.has(otherRows.contentKey)).toBe(true);
    expect(objects.has(otherRows.instructionKey)).toBe(true);

    const logged = [errorSpy, warnSpy, logSpy]
      .flatMap(spy => spy.mock.calls)
      .flat()
      .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
      .join('\n');
    expect(logged).not.toContain(CANARY_MARKER);
    expect(JSON.stringify(outcome)).not.toContain(CANARY_MARKER);
  });

  it('treats already-missing blobs as deleted during an idempotent retry', async () => {
    const ownerId = `oauth/missing-blob-${randomUUID()}`;
    await seedFactoryData(testDb, ownerId, new Map());
    const store: KFactoryBlobStore = {
      put: async () => undefined,
      get: async () => null,
      delete: jest.fn(async () => {
        throw Object.assign(new Error('Blob not found'), { statusCode: 404 });
      }),
    };
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);

    const outcome = await handleFactoryData({
      request: { user_id: ownerId } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(outcome).toMatchObject({ kind: 'succeeded' });
    expect(Object.values(await tableCounts(testDb)).every(count => count === 0)).toBe(true);
  });

  it.each([
    {
      label: 'store not found status',
      error: Object.assign(new Error('Store not found'), { statusCode: 404 }),
    },
    {
      label: 'BlobStoreNotFoundError',
      error: Object.assign(new Error('Vercel Blob: This store does not exist.'), {
        name: 'BlobStoreNotFoundError',
      }),
    },
    {
      label: 'token not found',
      error: Object.assign(new Error('Token not found'), { statusCode: 404 }),
    },
  ])('retries without deleting rows for non-object not-found errors: $label', async ({ error }) => {
    const ownerId = `oauth/store-not-found-${randomUUID()}`;
    const seeded = await seedFactoryData(testDb, ownerId, new Map());
    const store: KFactoryBlobStore = {
      put: async () => undefined,
      get: async () => null,
      delete: jest.fn(async () => {
        throw error;
      }),
    };
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);

    const outcome = await handleFactoryData({
      request: { user_id: ownerId } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(outcome).toMatchObject({ kind: 'retry', errorCode: 'factory_blob_delete_failed' });
    const remaining = await testDb
      .select({ id: contentVersions.id })
      .from(contentVersions)
      .where(eq(contentVersions.id, seeded.contentId));
    expect(remaining).toHaveLength(1);
  });

  it('retries when a blob delete fails and removes the rows on the next attempt', async () => {
    const ownerId = `oauth/blob-retry-${randomUUID()}`;
    const seeded = await seedFactoryData(testDb, ownerId, new Map());
    const store: KFactoryBlobStore = {
      put: async () => undefined,
      get: async () => null,
      delete: jest.fn(async () => {
        throw new Error('storage unavailable');
      }),
    };
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);

    const first = await handleFactoryData({
      request: { user_id: ownerId } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(first).toMatchObject({ kind: 'retry', errorCode: 'factory_blob_delete_failed' });
    const remainingContent = await testDb
      .select({ id: contentVersions.id })
      .from(contentVersions)
      .where(eq(contentVersions.id, seeded.contentId));
    expect(remainingContent).toHaveLength(1);

    jest.mocked(kfactoryBlobStore).mockResolvedValue({
      ...store,
      delete: jest.fn(async () => undefined),
    });
    const second = await handleFactoryData({
      request: { user_id: ownerId } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(second).toMatchObject({ kind: 'succeeded' });
    expect(Object.values(await tableCounts(testDb)).every(count => count === 0)).toBe(true);
  });

  it.each(['57014', '55P03', '40001', '40P01'])(
    'maps PostgreSQL SQLSTATE %s to a retry outcome',
    async code => {
      const ownerId = `oauth/db-timeout-${randomUUID()}`;
      await seedFactoryData(testDb, ownerId, new Map());
      const transactionSpy = jest
        .spyOn(deletionDb, 'transaction')
        .mockRejectedValueOnce(Object.assign(new Error('transaction failed'), { code }));

      const outcome = await handleFactoryData({
        request: { user_id: ownerId } as UserDeletionRequest,
        step: stepWith(),
        context: handlerContext(),
      });

      expect(outcome).toMatchObject({ kind: 'retry', errorCode: 'factory_data_db_retry' });
      expect(transactionSpy).toHaveBeenCalledTimes(1);
    }
  );

  it('maps a client-side query timeout without a SQLSTATE to a retry outcome', async () => {
    const ownerId = `oauth/query-timeout-${randomUUID()}`;
    await seedFactoryData(testDb, ownerId, new Map());
    const transactionSpy = jest
      .spyOn(deletionDb, 'transaction')
      .mockRejectedValueOnce(new Error('Query read timeout'));

    const outcome = await handleFactoryData({
      request: { user_id: ownerId } as UserDeletionRequest,
      step: stepWith(),
      context: handlerContext(),
    });

    expect(outcome).toMatchObject({ kind: 'retry', errorCode: 'factory_data_db_retry' });
    expect(transactionSpy).toHaveBeenCalledTimes(1);
  });

  it('retains progress and returns retry when the Blob store identity is transiently unavailable', async () => {
    const ownerId = `oauth/blob-store-retry-${randomUUID()}`;
    await seedFactoryData(testDb, ownerId, new Map());
    jest.mocked(kfactoryBlobStore).mockRejectedValueOnce(new Error('OIDC unavailable'));

    const outcome = await handleFactoryData({
      request: { user_id: ownerId } as UserDeletionRequest,
      step: stepWith({ processed_count: 3 }),
      context: handlerContext(),
    });

    expect(outcome.kind).toBe('retry');
    if (outcome.kind !== 'retry') throw new Error('expected retry');
    expect(outcome.errorCode).toBe('factory_blob_store_unavailable');
    expect(outcome.progress?.processed_count).toBeGreaterThan(3);
    expect(
      await testDb
        .select({ id: contentVersions.id })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(1);
  });

  it('retains progress and parks on configuration_missing for a missing Blob store configuration', async () => {
    const ownerId = `oauth/blob-store-config-${randomUUID()}`;
    await seedFactoryData(testDb, ownerId, new Map());
    jest
      .mocked(kfactoryBlobStore)
      .mockRejectedValueOnce(new KFactoryBlobConfigurationError('dedicated store ID missing'));

    const outcome = await handleFactoryData({
      request: { user_id: ownerId } as UserDeletionRequest,
      step: stepWith({ processed_count: 3 }),
      context: handlerContext(),
    });

    expect(outcome.kind).toBe('needs_attention');
    if (outcome.kind !== 'needs_attention') throw new Error('expected needs_attention');
    expect(outcome.errorCode).toBe('configuration_missing');
    expect(outcome.progress?.processed_count).toBeGreaterThan(3);
  });
});
