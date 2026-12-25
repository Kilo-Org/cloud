import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { KFactoryBlobStore } from './blob-store';
import type { KFactoryDatabase } from './database';
import { eraseKFactoryOwnerData } from './erasure';
import {
  artifactAcknowledgments,
  artifactAcceptances,
  artifactConsumptions,
  artifactPublications,
  contextLinks,
  handoffRevisionOutputs,
  handoffRevisions,
  handoffs,
} from './handoff-schema';
import { applyKFactoryMigrations } from './migrate';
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
} from './schema';

jest.setTimeout(120_000);

function memoryStore() {
  const objects = new Map<string, string>();
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      if (!objects.has(key)) {
        throw Object.assign(new Error('Blob not found'), {
          name: 'BlobNotFoundError',
          statusCode: 404,
        });
      }
      objects.delete(key);
    },
  };
  return { objects, store };
}

const OWNER_TABLE_QUERIES: ReadonlyArray<{ table: string; from: string; where: string }> = [
  {
    table: 'access_grants',
    from: 'factory.access_grants',
    where: 'user_id = $1',
  },
  { table: 'journal', from: 'factory.journal', where: 'owner_id = $1' },
  { table: 'instruction_versions', from: 'factory.instruction_versions', where: 'owner_id = $1' },
  { table: 'content_versions', from: 'factory.content_versions', where: 'owner_id = $1' },
  { table: 'idempotency_records', from: 'factory.idempotency_records', where: 'owner_id = $1' },
  {
    table: 'attempt_instructions',
    from: 'factory.attempt_instructions ai',
    where: 'ai.version_id in (select id from factory.instruction_versions where owner_id = $1)',
  },
  { table: 'configurations', from: 'factory.configurations', where: 'owner_id = $1' },
  {
    table: 'configuration_revisions',
    from: 'factory.configuration_revisions cr',
    where: 'cr.configuration_id in (select id from factory.configurations where owner_id = $1)',
  },
  {
    table: 'configuration_revision_skills',
    from: 'factory.configuration_revision_skills s',
    where:
      's.revision_id in (select cr.id from factory.configuration_revisions cr join factory.configurations c on c.id = cr.configuration_id where c.owner_id = $1)',
  },
  {
    table: 'configuration_profile_bindings',
    from: 'factory.configuration_profile_bindings',
    where: 'owner_id = $1',
  },
  {
    table: 'configuration_profile_managed_items',
    from: 'factory.configuration_profile_managed_items i',
    where:
      'i.configuration_id in (select configuration_id from factory.configuration_profile_bindings where owner_id = $1)',
  },
  {
    table: 'configuration_profile_publications',
    from: 'factory.configuration_profile_publications',
    where: 'owner_id = $1',
  },
  { table: 'tasks', from: 'factory.tasks', where: 'owner_id = $1' },
  {
    table: 'task_revisions',
    from: 'factory.task_revisions tr',
    where: 'tr.task_id in (select id from factory.tasks where owner_id = $1)',
  },
  {
    table: 'task_revision_milestones',
    from: 'factory.task_revision_milestones m',
    where:
      'm.revision_id in (select tr.id from factory.task_revisions tr join factory.tasks t on t.id = tr.task_id where t.owner_id = $1)',
  },
  {
    table: 'task_revision_units',
    from: 'factory.task_revision_units u',
    where:
      'u.revision_id in (select tr.id from factory.task_revisions tr join factory.tasks t on t.id = tr.task_id where t.owner_id = $1)',
  },
  {
    table: 'task_revision_unit_conditions',
    from: 'factory.task_revision_unit_conditions c',
    where:
      'c.revision_id in (select tr.id from factory.task_revisions tr join factory.tasks t on t.id = tr.task_id where t.owner_id = $1)',
  },
  {
    table: 'task_revision_unit_checklist',
    from: 'factory.task_revision_unit_checklist c',
    where:
      'c.revision_id in (select tr.id from factory.task_revisions tr join factory.tasks t on t.id = tr.task_id where t.owner_id = $1)',
  },
  { table: 'documents', from: 'factory.documents', where: 'owner_id = $1' },
  {
    table: 'document_revisions',
    from: 'factory.document_revisions dr',
    where: 'dr.task_id in (select id from factory.tasks where owner_id = $1)',
  },
  { table: 'messages', from: 'factory.messages', where: 'owner_id = $1' },
  { table: 'artifact_publications', from: 'factory.artifact_publications', where: 'owner_id = $1' },
  { table: 'artifact_acceptances', from: 'factory.artifact_acceptances', where: 'owner_id = $1' },
  { table: 'artifact_consumptions', from: 'factory.artifact_consumptions', where: 'owner_id = $1' },
  {
    table: 'artifact_acknowledgments',
    from: 'factory.artifact_acknowledgments',
    where: 'owner_id = $1',
  },
  { table: 'context_links', from: 'factory.context_links', where: 'owner_id = $1' },
  { table: 'handoffs', from: 'factory.handoffs', where: 'owner_id = $1' },
  {
    table: 'handoff_revisions',
    from: 'factory.handoff_revisions hr',
    where: 'hr.task_id in (select id from factory.tasks where owner_id = $1)',
  },
  {
    table: 'handoff_revision_outputs',
    from: 'factory.handoff_revision_outputs o',
    where: 'o.task_id in (select id from factory.tasks where owner_id = $1)',
  },
];

async function countOwnerRows(client: pg.Client, ownerId: string) {
  const counts: Record<string, number> = {};
  for (const entry of OWNER_TABLE_QUERIES) {
    const result = await client.query<{ count: number }>(
      `select count(*)::int as count from ${entry.from} where ${entry.where}`,
      [ownerId]
    );
    counts[entry.table] = result.rows[0]?.count ?? 0;
  }
  return counts;
}

async function seedOwner(db: KFactoryDatabase, store: KFactoryBlobStore, ownerId: string) {
  const contentIds = Array.from({ length: 6 }, () => randomUUID());
  for (const id of contentIds) {
    const key = `content/${id}`;
    await store.put(key, `content-${id}`);
    await db.insert(contentVersions).values({ id, ownerId, objectKey: key, state: 'ready' });
  }

  const instructionId = randomUUID();
  const instructionKey = `instructions/${instructionId}`;
  await store.put(instructionKey, `instructions-${instructionId}`);
  await db
    .insert(instructionVersions)
    .values({ id: instructionId, ownerId, objectKey: instructionKey, state: 'ready' });

  await db.insert(kfactoryAccessGrants).values({ userId: ownerId });
  await db.insert(kfactoryJournal).values({
    ownerId,
    actor: ownerId,
    actorKind: 'user',
    action: 'erasure-test',
    target: `erasure-test:${ownerId}`,
    outcome: 'accepted',
  });
  await db.insert(idempotencyRecords).values({
    ownerId,
    scope: 'erasure-test',
    key: randomUUID(),
    requestHash: 'a'.repeat(64),
  });
  await db.insert(attemptInstructions).values({
    attemptId: `attempt-${randomUUID()}`,
    versionId: instructionId,
  });

  const configurationId = randomUUID();
  const configurationRevisionId = randomUUID();
  await db.transaction(async tx => {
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
  });
  await db.insert(configurationRevisionSkills).values({
    revisionId: configurationRevisionId,
    name: 'skill-one',
    contentId: contentIds[1]!,
  });
  await db.insert(configurationProfileBindings).values({
    configurationId,
    ownerId,
    profileId: randomUUID(),
    status: 'pending_create',
    pendingProfileName: 'profile-one',
  });
  await db.insert(configurationProfileManagedItems).values({
    configurationId,
    kind: 'instruction',
    name: 'item-one',
    cloudId: randomUUID(),
  });
  await db.insert(configurationProfilePublications).values({
    configurationId,
    ownerId,
    revisionId: configurationRevisionId,
    status: 'pending',
  });

  const taskId = randomUUID();
  const taskRevisionId = randomUUID();
  await db.transaction(async tx => {
    await tx.insert(tasks).values({
      id: taskId,
      ownerId,
      currentRevisionId: taskRevisionId,
    });
    await tx.insert(taskRevisions).values({
      id: taskRevisionId,
      taskId,
      version: 1,
      promptContentId: contentIds[0]!,
      configurationId,
      configurationRevisionId,
    });
  });
  await db.insert(taskRevisionMilestones).values({
    revisionId: taskRevisionId,
    milestoneId: 'M1',
    position: 0,
    planContentId: contentIds[1]!,
  });
  await db.insert(taskRevisionUnits).values({
    revisionId: taskRevisionId,
    unitId: 'A',
    milestoneId: 'M1',
    position: 0,
    descriptionContentId: contentIds[2]!,
  });
  await db.insert(taskRevisionUnitConditions).values({
    revisionId: taskRevisionId,
    unitId: 'A',
    position: 0,
    prerequisiteUnitId: 'A',
    prerequisiteState: 'pending',
  });
  await db.insert(taskRevisionUnitChecklist).values({
    revisionId: taskRevisionId,
    unitId: 'A',
    checklistItemId: 'C1',
    position: 0,
    labelContentId: contentIds[3]!,
  });

  const documentId = randomUUID();
  const documentRevisionId = randomUUID();
  await db.transaction(async tx => {
    await tx.insert(documents).values({
      id: documentId,
      ownerId,
      taskId,
      version: 1,
      name: `doc-${documentId}.md`,
      currentRevisionId: documentRevisionId,
    });
    await tx.insert(documentRevisions).values({
      id: documentRevisionId,
      documentId,
      taskId,
      version: 1,
      contentId: contentIds[4]!,
      role: 'prd',
      mediaType: 'text/plain',
      createdBy: ownerId,
    });
  });

  const publicationId = randomUUID();
  const supersedingPublicationId = randomUUID();
  await db.insert(artifactPublications).values({
    id: publicationId,
    ownerId,
    taskId,
    producerUnitId: 'A',
    documentId,
    documentRevisionId,
    version: 1,
    createdBy: ownerId,
  });
  await db.insert(artifactPublications).values({
    id: supersedingPublicationId,
    ownerId,
    taskId,
    producerUnitId: 'A',
    documentId,
    documentRevisionId,
    version: 2,
    supersedesPublicationId: publicationId,
    createdBy: ownerId,
  });
  await db.insert(artifactAcceptances).values({
    id: randomUUID(),
    ownerId,
    taskId,
    publicationId,
    action: 'accept',
    actor: ownerId,
    version: 1,
  });
  const consumptionId = randomUUID();
  await db.insert(artifactConsumptions).values({
    id: consumptionId,
    ownerId,
    taskId,
    consumerUnitId: 'A',
    publicationId,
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
    consumerUnitId: 'A',
    publicationId,
    documentId,
    documentRevisionId,
    actor: ownerId,
  });
  await db.insert(contextLinks).values({
    id: randomUUID(),
    ownerId,
    taskId,
    sourceUnitId: 'A',
    targetKind: 'artifact',
    targetPublicationId: publicationId,
    targetDocumentId: documentId,
    targetDocumentRevisionId: documentRevisionId,
    createdBy: ownerId,
  });

  const handoffId = randomUUID();
  const handoffRevisionId = randomUUID();
  await db.transaction(async tx => {
    await tx.insert(handoffs).values({
      id: handoffId,
      ownerId,
      taskId,
      producerUnitId: 'A',
      version: 1,
      currentRevisionId: handoffRevisionId,
    });
    await tx.insert(handoffRevisions).values({
      id: handoffRevisionId,
      handoffId,
      taskId,
      producerUnitId: 'A',
      version: 1,
      kind: 'final',
      summaryContentId: contentIds[4]!,
      notesContentId: contentIds[5]!,
      createdBy: ownerId,
    });
  });
  await db.insert(handoffRevisionOutputs).values({
    revisionId: handoffRevisionId,
    taskId,
    producerUnitId: 'A',
    position: 0,
    publicationId,
    documentId,
    documentRevisionId,
  });

  const rootMessageId = randomUUID();
  await db.insert(kfactoryMessages).values({
    id: rootMessageId,
    ownerId,
    taskId,
    kind: 'update',
    actorKind: 'user',
    actorId: ownerId,
    threadId: rootMessageId,
    bodyContentId: contentIds[3]!,
    version: 1,
  });
  await db.insert(kfactoryMessages).values({
    id: randomUUID(),
    ownerId,
    taskId,
    kind: 'reply',
    actorKind: 'user',
    actorId: ownerId,
    replyToMessageId: rootMessageId,
    threadId: rootMessageId,
    bodyContentId: contentIds[3]!,
    version: 1,
  });

  return {
    blobKeys: [...contentIds.map(id => `content/${id}`), instructionKey],
  };
}

describe('eraseKFactoryOwnerData with real PostgreSQL', () => {
  const databaseName = `factory_erasure_test_${randomUUID().replaceAll('-', '')}`;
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
    pool.on('error', () => console.error('Idle KFactory test connection failed'));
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

  it('erases every owner-scoped Factory table and blob while preserving another owner', async () => {
    const { objects, store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const otherOwnerId = `other-${randomUUID()}`;
    const seeded = await seedOwner(db, store, ownerId);
    const otherSeeded = await seedOwner(db, store, otherOwnerId);
    const targetBefore = await countOwnerRows(client!, ownerId);
    const otherBefore = await countOwnerRows(client!, otherOwnerId);

    for (const [table, count] of Object.entries(targetBefore)) {
      expect({ table, count }).toEqual({ table, count: otherBefore[table] });
      expect(count).toBeGreaterThan(0);
    }
    const expectedRecords = Object.values(targetBefore).reduce((sum, count) => sum + count, 0);

    const result = await eraseKFactoryOwnerData(db, store, ownerId, { batchSize: 2 });

    expect(result).toEqual({
      deletedRecords: expectedRecords,
      deletedBlobs: seeded.blobKeys.length,
      complete: true,
    });
    const targetAfter = await countOwnerRows(client!, ownerId);
    expect(targetAfter).toEqual(
      Object.fromEntries(Object.keys(targetBefore).map(table => [table, 0]))
    );
    expect(await countOwnerRows(client!, otherOwnerId)).toEqual(otherBefore);
    for (const key of seeded.blobKeys) expect(objects.has(key)).toBe(false);
    for (const key of otherSeeded.blobKeys) expect(objects.has(key)).toBe(true);
  });

  it('rolls back version rows when a blob delete fails and tolerates missing blobs on retry', async () => {
    const { objects, store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const contentIds = [randomUUID(), randomUUID()];
    for (const id of contentIds) {
      const key = `content/${id}`;
      await store.put(key, `content-${id}`);
      await db.insert(contentVersions).values({ id, ownerId, objectKey: key, state: 'ready' });
    }
    const events: string[] = [];
    const loggedDb = drizzle(pool!, {
      logger: { logQuery: query => events.push(`sql:${query}`) },
    });
    const failingKey = `content/${contentIds[1]!}`;
    const failingStore: KFactoryBlobStore = {
      ...store,
      delete: async key => {
        events.push(`blob:${key}`);
        if (key === failingKey) throw new Error('blob storage unavailable');
        await store.delete(key);
      },
    };

    await expect(eraseKFactoryOwnerData(loggedDb, failingStore, ownerId)).rejects.toThrow(
      'blob storage unavailable'
    );
    expect(
      await db
        .select({ id: contentVersions.id })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(2);
    expect(objects.has(`content/${contentIds[0]!}`)).toBe(false);
    expect(objects.has(failingKey)).toBe(true);

    events.length = 0;
    const retryStore: KFactoryBlobStore = {
      ...store,
      delete: async key => {
        events.push(`blob:${key}`);
        await store.delete(key);
      },
    };
    const retried = await eraseKFactoryOwnerData(loggedDb, retryStore, ownerId);
    expect(retried).toEqual({ deletedRecords: 2, deletedBlobs: 2, complete: true });
    const rowDeleteIndex = events.findIndex(
      event =>
        event.startsWith('sql:') &&
        event.toLowerCase().includes('delete from') &&
        event.includes('content_versions')
    );
    const blobEvents = events
      .map((event, index) => ({ event, index }))
      .filter(item => item.event.startsWith('blob:'));
    expect(blobEvents).toHaveLength(2);
    expect(rowDeleteIndex).toBeGreaterThan(-1);
    for (const blobEvent of blobEvents) expect(blobEvent.index).toBeLessThan(rowDeleteIndex);
    expect(
      await db
        .select({ id: contentVersions.id })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(0);
    for (const id of contentIds) expect(objects.has(`content/${id}`)).toBe(false);
  });

  it('stops between bounded version batches when time runs out and resumes idempotently', async () => {
    const { objects, store } = memoryStore();
    const ownerId = `owner-${randomUUID()}`;
    const contentIds = Array.from({ length: 5 }, () => randomUUID());
    for (const id of contentIds) {
      const key = `content/${id}`;
      await store.put(key, `content-${id}`);
      await db.insert(contentVersions).values({ id, ownerId, objectKey: key, state: 'ready' });
    }

    let allow = true;
    let deletedBlobs = 0;
    const deadlineStore: KFactoryBlobStore = {
      ...store,
      delete: async key => {
        await store.delete(key);
        deletedBlobs += 1;
        if (deletedBlobs >= 2) allow = false;
      },
    };
    const first = await eraseKFactoryOwnerData(db, deadlineStore, ownerId, {
      batchSize: 2,
      shouldContinue: () => allow,
    });
    expect(first).toEqual({ deletedRecords: 2, deletedBlobs: 2, complete: false });
    expect(
      await db
        .select({ id: contentVersions.id })
        .from(contentVersions)
        .where(eq(contentVersions.ownerId, ownerId))
    ).toHaveLength(3);

    const resumed = await eraseKFactoryOwnerData(db, store, ownerId, { batchSize: 2 });
    expect(resumed).toEqual({ deletedRecords: 3, deletedBlobs: 3, complete: true });
    for (const id of contentIds) expect(objects.has(`content/${id}`)).toBe(false);

    const repeated = await eraseKFactoryOwnerData(db, store, ownerId, { batchSize: 2 });
    expect(repeated).toEqual({ deletedRecords: 0, deletedBlobs: 0, complete: true });
  });
});
