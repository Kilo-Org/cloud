jest.mock('@/lib/kfactory/runtime', () => ({
  kfactoryEnabled: jest.fn(),
  withKFactoryDatabase: jest.fn(),
}));
jest.mock('@/lib/kfactory/blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn(), captureMessage: jest.fn() }));

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { captureException, captureMessage } from '@sentry/nextjs';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import {
  UserDeletionCloudSubjectResolution,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import {
  StsSecretReadConfigError,
  markStsTransportLoadFailure,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { kfactoryBlobStore } from '@/lib/kfactory/blob';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';
import type { KFactoryDatabase } from '@/lib/kfactory/database';
import { applyKFactoryMigrations } from '@/lib/kfactory/migrate';
import { kfactoryEnabled, withKFactoryDatabase } from '@/lib/kfactory/runtime';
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
import { handleFactoryData } from '@/lib/user/deletion-queue/handlers/factory-data';

const mockPostHogCapture = jest.fn();
const mockCapturePostHogBatch = jest.fn();
const mockOtelSpanStart = jest.fn();
const mockOtelLogEmit = jest.fn();

jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: jest.fn(() => ({ capture: mockPostHogCapture })),
  capturePostHogBatch: (...args: unknown[]) => mockCapturePostHogBatch(...args),
  flushPostHog: jest.fn(),
}));
jest.mock('@opentelemetry/api', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@opentelemetry/api');
  return {
    ...actual,
    trace: {
      ...(actual.trace as Record<string, unknown>),
      getTracer: () => ({ startSpan: mockOtelSpanStart, startActiveSpan: mockOtelSpanStart }),
    },
  };
});
jest.mock('@opentelemetry/api-logs', () => ({
  logs: { getLogger: () => ({ emit: mockOtelLogEmit }) },
}));

jest.setTimeout(120_000);

const withKFactoryDatabaseMock = withKFactoryDatabase as unknown as jest.Mock;
const kfactoryEnabledMock = kfactoryEnabled as unknown as jest.Mock;
const kfactoryBlobStoreMock = kfactoryBlobStore as unknown as jest.Mock;
const captureExceptionMock = jest.mocked(captureException);
const captureMessageMock = jest.mocked(captureMessage);
const postHogClientMock = jest.mocked(PostHogClient);

const databaseName = `factory_del_${randomUUID().replaceAll('-', '')}`;
let admin: pg.Client | undefined;
let client: pg.Client | undefined;
let pool: pg.Pool | undefined;
let factoryDb: KFactoryDatabase;
let created = false;

beforeAll(async () => {
  const url = new URL(process.env.POSTGRES_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('KFactory deletion tests require loopback PostgreSQL');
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
  pool = new pg.Pool({ ...config, database: databaseName });
  pool.on('error', () => console.error('Idle factory deletion test connection failed'));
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

type MemoryStore = {
  store: KFactoryBlobStore;
  objects: Map<string, string>;
  deleted: string[];
  failKey: string | null;
  failMessage: string;
};

function memoryStore(): MemoryStore {
  const state: MemoryStore = {
    objects: new Map(),
    deleted: [],
    failKey: null,
    failMessage: 'blob delete failed',
    store: undefined as unknown as KFactoryBlobStore,
  };
  state.store = {
    put: async (key, text) => {
      state.objects.set(key, text);
    },
    get: async key => {
      const text = state.objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      if (state.failKey === key) throw new Error(state.failMessage);
      state.deleted.push(key);
      state.objects.delete(key);
    },
  };
  return state;
}

async function seedFactoryUser(
  db: KFactoryDatabase,
  userId: string
): Promise<{
  contentKey: string;
  instructionKey: string;
}> {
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
    reply: randomUUID(),
    publication: randomUUID(),
    consumption: randomUUID(),
    handoff: randomUUID(),
    handoffRevision: randomUUID(),
  };
  const contentKey = `content/${ids.content}`;
  const instructionKey = `instructions/${ids.instruction}`;

  await factoryDb.transaction(async tx => {
    await tx.insert(kfactoryAccessGrants).values({ userId });
    await tx.insert(kfactoryJournal).values({
      ownerId: userId,
      actor: userId,
      action: 'seed',
      target: 'seed',
      outcome: 'ok',
    });
    await tx.insert(instructionVersions).values({
      id: ids.instruction,
      ownerId: userId,
      objectKey: instructionKey,
      state: 'ready',
    });
    await tx.insert(contentVersions).values({
      id: ids.content,
      ownerId: userId,
      objectKey: contentKey,
      state: 'ready',
    });
    await tx.insert(attemptInstructions).values({
      attemptId: `attempt-${randomUUID()}`,
      versionId: ids.instruction,
    });
    await tx.insert(configurations).values({
      id: ids.configuration,
      ownerId: userId,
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
      name: `skill-${randomUUID()}`,
      contentId: ids.content,
    });
    await tx.insert(configurationProfileBindings).values({
      configurationId: ids.configuration,
      ownerId: userId,
      profileId: randomUUID(),
      status: 'connected',
    });
    await tx.insert(configurationProfileManagedItems).values({
      configurationId: ids.configuration,
      kind: 'instruction',
      name: `item-${randomUUID()}`,
      cloudId: randomUUID(),
    });
    await tx.insert(configurationProfilePublications).values({
      configurationId: ids.configuration,
      ownerId: userId,
      revisionId: ids.configurationRevision,
      status: 'confirmed',
      confirmedRevisionId: ids.configurationRevision,
      confirmedAt: new Date(),
    });
    await tx.insert(tasks).values({
      id: ids.task,
      ownerId: userId,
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
      milestoneId: 'm1',
      position: 0,
      planContentId: ids.content,
      exitCriteriaContentId: ids.content,
    });
    await tx.insert(taskRevisionUnits).values({
      revisionId: ids.taskRevision,
      unitId: 'u1',
      milestoneId: 'm1',
      position: 0,
      descriptionContentId: ids.content,
      state: 'pending',
    });
    await tx.insert(taskRevisionUnitConditions).values({
      revisionId: ids.taskRevision,
      unitId: 'u1',
      position: 0,
      prerequisiteUnitId: 'u1',
      prerequisiteState: 'done',
    });
    await tx.insert(taskRevisionUnitChecklist).values({
      revisionId: ids.taskRevision,
      unitId: 'u1',
      checklistItemId: 'c1',
      position: 0,
      labelContentId: ids.content,
    });
    await tx.insert(documents).values({
      id: ids.document,
      ownerId: userId,
      taskId: ids.task,
      name: 'doc',
      currentRevisionId: ids.documentRevision,
    });
    await tx.insert(documentRevisions).values({
      id: ids.documentRevision,
      documentId: ids.document,
      taskId: ids.task,
      version: 1,
      contentId: ids.content,
      mediaType: 'text/plain',
      createdBy: userId,
    });
    await tx.insert(kfactoryMessages).values({
      id: ids.message,
      ownerId: userId,
      taskId: ids.task,
      kind: 'update',
      actorKind: 'user',
      actorId: userId,
      threadId: ids.message,
      bodyContentId: ids.content,
    });
    await tx.insert(kfactoryMessages).values({
      id: ids.reply,
      ownerId: userId,
      taskId: ids.task,
      kind: 'reply',
      actorKind: 'user',
      actorId: userId,
      replyToMessageId: ids.message,
      threadId: ids.message,
      bodyContentId: ids.content,
    });
    await tx.insert(artifactPublications).values({
      id: ids.publication,
      ownerId: userId,
      taskId: ids.task,
      producerUnitId: 'u1',
      documentId: ids.document,
      documentRevisionId: ids.documentRevision,
      version: 1,
      createdBy: userId,
    });
    await tx.insert(artifactAcceptances).values({
      id: randomUUID(),
      ownerId: userId,
      taskId: ids.task,
      publicationId: ids.publication,
      action: 'accept',
      actor: userId,
      version: 1,
    });
    await tx.insert(artifactConsumptions).values({
      id: ids.consumption,
      ownerId: userId,
      taskId: ids.task,
      consumerUnitId: 'u2',
      publicationId: ids.publication,
      documentId: ids.document,
      documentRevisionId: ids.documentRevision,
      version: 1,
      createdBy: userId,
    });
    await tx.insert(artifactAcknowledgments).values({
      id: randomUUID(),
      ownerId: userId,
      taskId: ids.task,
      consumptionId: ids.consumption,
      consumerUnitId: 'u2',
      publicationId: ids.publication,
      documentId: ids.document,
      documentRevisionId: ids.documentRevision,
      actor: userId,
    });
    await tx.insert(handoffs).values({
      id: ids.handoff,
      ownerId: userId,
      taskId: ids.task,
      producerUnitId: 'u1',
      currentRevisionId: ids.handoffRevision,
    });
    await tx.insert(handoffRevisions).values({
      id: ids.handoffRevision,
      handoffId: ids.handoff,
      taskId: ids.task,
      producerUnitId: 'u1',
      version: 1,
      kind: 'intermediate',
      summaryContentId: ids.content,
      notesContentId: ids.content,
      createdBy: userId,
    });
    await tx.insert(handoffRevisionOutputs).values({
      revisionId: ids.handoffRevision,
      taskId: ids.task,
      producerUnitId: 'u1',
      position: 0,
      publicationId: ids.publication,
      documentId: ids.document,
      documentRevisionId: ids.documentRevision,
    });
    await tx.insert(contextLinks).values({
      id: randomUUID(),
      ownerId: userId,
      taskId: ids.task,
      sourceUnitId: 'u1',
      targetKind: 'artifact',
      targetPublicationId: ids.publication,
      targetDocumentId: ids.document,
      targetDocumentRevisionId: ids.documentRevision,
      createdBy: userId,
    });
    await tx.insert(idempotencyRecords).values({
      ownerId: userId,
      scope: 'test',
      key: randomUUID(),
      requestHash: 'a'.repeat(64),
      response: {},
    });
  });

  return { contentKey, instructionKey };
}

const FACTORY_TABLE_CHECKS: Array<[string, string]> = [
  ['access_grants', 'user_id = $1'],
  ['journal', 'owner_id = $1'],
  ['instruction_versions', 'owner_id = $1'],
  ['content_versions', 'owner_id = $1'],
  ['idempotency_records', 'owner_id = $1'],
  [
    'attempt_instructions',
    'version_id in (select id from factory.instruction_versions where owner_id = $1)',
  ],
  ['configurations', 'owner_id = $1'],
  [
    'configuration_revisions',
    'configuration_id in (select id from factory.configurations where owner_id = $1)',
  ],
  [
    'configuration_revision_skills',
    'revision_id in (select cr.id from factory.configuration_revisions cr join factory.configurations c on c.id = cr.configuration_id where c.owner_id = $1)',
  ],
  [
    'configuration_profile_bindings',
    'configuration_id in (select id from factory.configurations where owner_id = $1)',
  ],
  [
    'configuration_profile_managed_items',
    'configuration_id in (select configuration_id from factory.configuration_profile_bindings where owner_id = $1)',
  ],
  ['configuration_profile_publications', 'owner_id = $1'],
  ['tasks', 'owner_id = $1'],
  ['task_revisions', 'task_id in (select id from factory.tasks where owner_id = $1)'],
  [
    'task_revision_milestones',
    'revision_id in (select tr.id from factory.task_revisions tr join factory.tasks t on t.id = tr.task_id where t.owner_id = $1)',
  ],
  [
    'task_revision_units',
    'revision_id in (select tr.id from factory.task_revisions tr join factory.tasks t on t.id = tr.task_id where t.owner_id = $1)',
  ],
  [
    'task_revision_unit_conditions',
    'revision_id in (select tr.id from factory.task_revisions tr join factory.tasks t on t.id = tr.task_id where t.owner_id = $1)',
  ],
  [
    'task_revision_unit_checklist',
    'revision_id in (select tr.id from factory.task_revisions tr join factory.tasks t on t.id = tr.task_id where t.owner_id = $1)',
  ],
  ['documents', 'owner_id = $1'],
  ['document_revisions', 'document_id in (select id from factory.documents where owner_id = $1)'],
  ['messages', 'owner_id = $1'],
  ['artifact_publications', 'owner_id = $1'],
  ['artifact_acceptances', 'owner_id = $1'],
  ['artifact_consumptions', 'owner_id = $1'],
  ['artifact_acknowledgments', 'owner_id = $1'],
  ['handoffs', 'owner_id = $1'],
  ['handoff_revisions', 'handoff_id in (select id from factory.handoffs where owner_id = $1)'],
  [
    'handoff_revision_outputs',
    'revision_id in (select hr.id from factory.handoff_revisions hr join factory.handoffs h on h.id = hr.handoff_id where h.owner_id = $1)',
  ],
  ['context_links', 'owner_id = $1'],
];

async function countRows(table: string, predicate: string, userId: string): Promise<number> {
  if (!pool) throw new Error('Expected factory pool');
  const result = await pool.query<{ count: number }>(
    `select count(*)::int as count from factory.${table} where ${predicate}`,
    [userId]
  );
  return result.rows[0]?.count ?? 0;
}

async function countsFor(userId: string): Promise<Record<string, number>> {
  const entries = await Promise.all(
    FACTORY_TABLE_CHECKS.map(
      async ([table, predicate]) => [table, await countRows(table, predicate, userId)] as const
    )
  );
  return Object.fromEntries(entries);
}

function seededCounts(): Record<string, number> {
  return Object.fromEntries(
    FACTORY_TABLE_CHECKS.map(([table]) => [table, table === 'messages' ? 2 : 1])
  );
}

function emptyCounts(): Record<string, number> {
  return Object.fromEntries(FACTORY_TABLE_CHECKS.map(([table]) => [table, 0]));
}

function handlerContext(remainingMs = 60_000): DeletionHandlerContext {
  return {
    requestId: randomUUID(),
    stepKey: UserDeletionStepKey.FactoryData,
    claimToken: randomUUID(),
    deadlineAt: Date.now() + remainingMs,
    remainingMs: () => remainingMs,
    signal: new AbortController().signal,
  };
}

function handlerInput(userId: string | null, progressJson = {}) {
  return {
    request: { user_id: userId } as UserDeletionRequest,
    step: {
      step_key: UserDeletionStepKey.FactoryData,
      status: UserDeletionStepStatus.Running,
      progress_json: progressJson,
    } as UserDeletionStep,
    context: handlerContext(),
  };
}

describe('handleFactoryData', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    kfactoryEnabledMock.mockReturnValue(true);
    withKFactoryDatabaseMock.mockImplementation(
      async (operation: (db: KFactoryDatabase) => Promise<unknown>) => operation(factoryDb)
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('covers all 29 factory tables in its completeness checks', () => {
    expect(FACTORY_TABLE_CHECKS).toHaveLength(29);
  });

  it('returns not_applicable when KFactory is disabled without reading data or blobs', async () => {
    kfactoryEnabledMock.mockReturnValue(false);

    const outcome = await handleFactoryData(handlerInput('user-disabled'));

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(withKFactoryDatabaseMock).not.toHaveBeenCalled();
    expect(kfactoryBlobStoreMock).not.toHaveBeenCalled();
  });

  it('returns the absence outcome for requests without a user id', async () => {
    const outcome = await handleFactoryData({
      request: {
        user_id: null,
        cloud_subject_resolution: UserDeletionCloudSubjectResolution.AuthoritativeAbsence,
      } as UserDeletionRequest,
      step: {
        step_key: UserDeletionStepKey.FactoryData,
        status: UserDeletionStepStatus.Running,
        progress_json: {},
      } as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'not_applicable', errorCode: 'authoritative_absence' });
    expect(withKFactoryDatabaseMock).not.toHaveBeenCalled();
  });

  it('returns not_applicable without opening blob storage when the user has no KFactory data', async () => {
    const outcome = await handleFactoryData(handlerInput(`user-${randomUUID()}`));

    expect(outcome).toEqual({ kind: 'not_applicable' });
    expect(kfactoryBlobStoreMock).not.toHaveBeenCalled();
  });

  it('deletes all 29 user-owned tables and private blobs while preserving another user', async () => {
    const owner = `owner-${randomUUID()}`;
    const other = `other-${randomUUID()}`;
    const stage = memoryStore();
    const ownerBlobs = await seedFactoryUser(factoryDb, owner);
    const otherBlobs = await seedFactoryUser(factoryDb, other);
    stage.objects.set(ownerBlobs.contentKey, 'synthetic owner content');
    stage.objects.set(ownerBlobs.instructionKey, 'synthetic owner instruction');
    stage.objects.set(otherBlobs.contentKey, 'synthetic other content');
    stage.objects.set(otherBlobs.instructionKey, 'synthetic other instruction');
    kfactoryBlobStoreMock.mockResolvedValue(stage.store);

    expect(await countsFor(owner)).toEqual(seededCounts());
    expect(await countsFor(other)).toEqual(seededCounts());

    const outcome = await handleFactoryData(handlerInput(owner));

    expect(outcome.kind).toBe('succeeded');
    expect(await countsFor(owner)).toEqual(emptyCounts());
    expect(await countsFor(other)).toEqual(seededCounts());
    expect(stage.objects.has(ownerBlobs.contentKey)).toBe(false);
    expect(stage.objects.has(ownerBlobs.instructionKey)).toBe(false);
    expect(stage.objects.has(otherBlobs.contentKey)).toBe(true);
    expect(stage.objects.has(otherBlobs.instructionKey)).toBe(true);
    expect(stage.deleted).toEqual(
      expect.arrayContaining([ownerBlobs.contentKey, ownerBlobs.instructionKey])
    );
    expect(stage.deleted).not.toContain(otherBlobs.contentKey);
    expect(stage.deleted).not.toContain(otherBlobs.instructionKey);
  });

  it('keeps version rows abandoned and other rows deleted when blob deletion fails, then completes on retry', async () => {
    const owner = `owner-${randomUUID()}`;
    const other = `other-${randomUUID()}`;
    const stage = memoryStore();
    const ownerBlobs = await seedFactoryUser(factoryDb, owner);
    await seedFactoryUser(factoryDb, other);
    stage.objects.set(ownerBlobs.contentKey, 'synthetic owner content');
    stage.objects.set(ownerBlobs.instructionKey, 'synthetic owner instruction');
    stage.failKey = ownerBlobs.instructionKey;
    kfactoryBlobStoreMock.mockResolvedValue(stage.store);

    const failed = await handleFactoryData(handlerInput(owner));

    expect(failed).toMatchObject({
      kind: 'retry',
      errorCode: 'factory_delete_failed',
      httpStatusClass: 'error',
    });
    expect(await countsFor(owner)).toEqual({
      ...emptyCounts(),
      instruction_versions: 1,
    });
    expect(await countsFor(other)).toEqual(seededCounts());
    const abandonedContent = await factoryDb
      .select({ state: contentVersions.state })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, owner));
    const abandonedInstructions = await factoryDb
      .select({ state: instructionVersions.state })
      .from(instructionVersions)
      .where(eq(instructionVersions.ownerId, owner));
    expect(abandonedContent).toEqual([]);
    expect(abandonedInstructions).toEqual([{ state: 'abandoned' }]);

    stage.failKey = null;
    const retry = await handleFactoryData(handlerInput(owner));

    expect(retry.kind).toBe('succeeded');
    expect(await countsFor(owner)).toEqual(emptyCounts());
    expect(await countsFor(other)).toEqual(seededCounts());
  });

  it('drains version blobs in bounded batches and continues when time runs low', async () => {
    const owner = `owner-${randomUUID()}`;
    const stage = memoryStore();
    const seeded = await seedFactoryUser(factoryDb, owner);
    stage.objects.set(seeded.contentKey, 'synthetic content');
    stage.objects.set(seeded.instructionKey, 'synthetic instruction');
    for (let index = 0; index < 11; index++) {
      const contentId = randomUUID();
      const instructionId = randomUUID();
      const contentKey = `content/${contentId}`;
      const instructionKey = `instructions/${instructionId}`;
      stage.objects.set(contentKey, 'synthetic content');
      stage.objects.set(instructionKey, 'synthetic instruction');
      await factoryDb.insert(contentVersions).values({
        id: contentId,
        ownerId: owner,
        objectKey: contentKey,
        state: 'ready',
      });
      await factoryDb.insert(instructionVersions).values({
        id: instructionId,
        ownerId: owner,
        objectKey: instructionKey,
        state: 'ready',
      });
    }

    let remainingMs = 60_000;
    let stopAfterFirstBlob = true;
    const originalDelete = stage.store.delete;
    stage.store.delete = async key => {
      await originalDelete(key);
      if (stopAfterFirstBlob) {
        stopAfterFirstBlob = false;
        remainingMs = 0;
      }
    };
    kfactoryBlobStoreMock.mockResolvedValue(stage.store);
    const context: DeletionHandlerContext = {
      ...handlerContext(),
      remainingMs: () => remainingMs,
    };

    const first = await handleFactoryData({
      ...handlerInput(owner),
      context,
    });

    if (first.kind !== 'continue') {
      throw new Error(`Expected continue, got ${first.kind}`);
    }
    expect(first.progress?.processed_count).toBeGreaterThan(1);
    expect(stage.deleted).toHaveLength(1);
    const versionRowsAfterFirst = await factoryDb
      .select({ id: contentVersions.id })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, owner));
    expect(versionRowsAfterFirst.length).toBeGreaterThan(0);

    remainingMs = 60_000;
    const second = await handleFactoryData({
      ...handlerInput(owner, first.progress ?? {}),
      context: handlerContext(),
    });

    expect(second.kind).toBe('succeeded');
    expect(await countsFor(owner)).toEqual(emptyCounts());
    expect(stage.deleted).toHaveLength(24);
  });

  it('removes profile bindings and publications owned by the user even when linked to another configuration', async () => {
    const owner = `owner-${randomUUID()}`;
    const other = `other-${randomUUID()}`;
    const stage = memoryStore();
    kfactoryBlobStoreMock.mockResolvedValue(stage.store);
    await seedFactoryUser(factoryDb, other);
    const [otherContent] = await factoryDb
      .select({ id: contentVersions.id })
      .from(contentVersions)
      .where(eq(contentVersions.ownerId, other))
      .limit(1);
    if (!otherContent) throw new Error('Expected other content version');

    const configurationId = randomUUID();
    const revisionId = randomUUID();
    await factoryDb.transaction(async tx => {
      await tx.insert(configurations).values({
        id: configurationId,
        ownerId: other,
        currentRevisionId: revisionId,
      });
      await tx.insert(configurationRevisions).values({
        id: revisionId,
        configurationId,
        version: 1,
        promptContentId: otherContent.id,
      });
      await tx.insert(configurationProfileBindings).values({
        configurationId,
        ownerId: owner,
        profileId: randomUUID(),
        status: 'connected',
      });
      await tx.insert(configurationProfileManagedItems).values({
        configurationId,
        kind: 'instruction',
        name: `managed-${randomUUID()}`,
        cloudId: randomUUID(),
      });
      await tx.insert(configurationProfilePublications).values({
        configurationId,
        ownerId: owner,
        revisionId,
        status: 'confirmed',
        confirmedRevisionId: revisionId,
        confirmedAt: new Date(),
      });
    });

    const outcome = await handleFactoryData(handlerInput(owner));

    expect(outcome.kind).toBe('succeeded');
    expect(
      await factoryDb
        .select()
        .from(configurationProfileBindings)
        .where(eq(configurationProfileBindings.configurationId, configurationId))
    ).toEqual([]);
    expect(
      await factoryDb
        .select()
        .from(configurationProfileManagedItems)
        .where(eq(configurationProfileManagedItems.configurationId, configurationId))
    ).toEqual([]);
    expect(
      await factoryDb
        .select()
        .from(configurationProfilePublications)
        .where(eq(configurationProfilePublications.configurationId, configurationId))
    ).toEqual([]);
    expect(
      await factoryDb.select().from(configurations).where(eq(configurations.id, configurationId))
    ).toHaveLength(1);
    expect(
      await factoryDb
        .select()
        .from(configurationRevisions)
        .where(eq(configurationRevisions.id, revisionId))
    ).toHaveLength(1);
  });

  it('classifies missing configuration as needs_attention and transient secret read failures as retry', async () => {
    withKFactoryDatabaseMock.mockRejectedValueOnce(
      new Error('KFactory requires a PostgreSQL connection')
    );
    const missingConfig = await handleFactoryData(handlerInput('user-config'));
    expect(missingConfig).toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });

    const transient = new Error('sts transport down');
    markStsTransportLoadFailure(transient);
    withKFactoryDatabaseMock.mockRejectedValueOnce(transient);
    const retry = await handleFactoryData(handlerInput('user-transient'));
    expect(retry).toEqual({
      kind: 'retry',
      errorCode: 'secret_read_failed',
      httpStatusClass: 'error',
      progress: {},
    });

    withKFactoryDatabaseMock.mockRejectedValueOnce(new Error('plain database failure'));
    const generic = await handleFactoryData(handlerInput('user-generic'));
    expect(generic).toEqual({
      kind: 'retry',
      errorCode: 'factory_database_failed',
      httpStatusClass: 'error',
      progress: {},
    });
  });

  it('keeps user rows when private blob configuration is missing', async () => {
    const owner = `owner-${randomUUID()}`;
    await seedFactoryUser(factoryDb, owner);
    kfactoryBlobStoreMock.mockRejectedValueOnce(
      new Error('KFactory Blob requires a dedicated store ID and managed OIDC')
    );

    const outcome = await handleFactoryData(handlerInput(owner));

    expect(outcome).toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });
    expect(await countsFor(owner)).toEqual(seededCounts());

    kfactoryBlobStoreMock.mockRejectedValueOnce(
      new StsSecretReadConfigError('sts deployment mismatch')
    );
    const stsMisconfigured = await handleFactoryData(handlerInput(owner));

    expect(stsMisconfigured).toEqual({
      kind: 'needs_attention',
      errorCode: 'configuration_missing',
      progress: {},
    });
    expect(await countsFor(owner)).toEqual(seededCounts());

    const transient = new Error('STS OIDC token refresh requires a retry');
    markStsTransportLoadFailure(transient);
    kfactoryBlobStoreMock.mockRejectedValueOnce(transient);
    const stsTransient = await handleFactoryData(handlerInput(owner));

    expect(stsTransient).toEqual({
      kind: 'retry',
      errorCode: 'secret_read_failed',
      httpStatusClass: 'error',
      progress: {},
    });
    expect(await countsFor(owner)).toEqual(seededCounts());
  });

  it('continues without opening KFactory when too little time remains', async () => {
    const outcome = await handleFactoryData({
      ...handlerInput('user-low-time', { processed_count: 3 }),
      context: handlerContext(0),
    });

    expect(outcome).toEqual({ kind: 'continue', progress: { processed_count: 3 } });
    expect(withKFactoryDatabaseMock).not.toHaveBeenCalled();
    expect(kfactoryBlobStoreMock).not.toHaveBeenCalled();
  });

  it('never emits synthetic canary markers to logs, Sentry, or returned errors', async () => {
    const canary = 'CANARY_FACTORY_MARKER_DO_NOT_EMIT';
    const owner = `owner-${canary}-${randomUUID()}`;
    const stage = memoryStore();
    const blobs = await seedFactoryUser(factoryDb, owner);
    stage.objects.set(blobs.contentKey, canary);
    stage.objects.set(blobs.instructionKey, canary);
    stage.failKey = blobs.instructionKey;
    stage.failMessage = `blob failure for ${canary}`;
    kfactoryBlobStoreMock.mockResolvedValue(stage.store);

    const consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const outcome = await handleFactoryData(handlerInput(owner));

    const emitted = [
      JSON.stringify(outcome),
      ...consoleSpy.mock.calls.flat(),
      ...warnSpy.mock.calls.flat(),
      ...errorSpy.mock.calls.flat(),
      ...captureExceptionMock.mock.calls.flat(),
      ...captureMessageMock.mock.calls.flat(),
      ...mockPostHogCapture.mock.calls.flat(),
      ...mockCapturePostHogBatch.mock.calls.flat(),
      ...mockOtelSpanStart.mock.calls.flat(),
      ...mockOtelLogEmit.mock.calls.flat(),
    ].map(String);
    for (const text of emitted) {
      expect(text).not.toContain(canary);
    }
    expect(outcome).toMatchObject({ kind: 'retry', errorCode: 'factory_delete_failed' });
    expect(captureExceptionMock).not.toHaveBeenCalled();
    expect(captureMessageMock).not.toHaveBeenCalled();
    expect(postHogClientMock).not.toHaveBeenCalled();
    expect(mockPostHogCapture).not.toHaveBeenCalled();
    expect(mockCapturePostHogBatch).not.toHaveBeenCalled();
    expect(mockOtelSpanStart).not.toHaveBeenCalled();
    expect(mockOtelLogEmit).not.toHaveBeenCalled();
  });
});
