// @jest-own-postgres
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { KFactoryBlobStore } from './blob-store';
import { createKFactoryConfiguration } from './configurations';
import type { KFactoryDatabase } from './database';
import { createKFactoryDocument, listKFactoryDocuments } from './documents';
import { createKFactoryTask } from './tasks';
import type { KFactoryWorkflowDefinition } from './workflows';
import { prdDrivenWorkflow } from './workflows.fixture';
import {
  KFactoryArtifactCursorError,
  listKFactoryArtifactConsumptions,
  listKFactoryArtifacts,
  publishKFactoryArtifact,
  recordKFactoryArtifactConsumption,
} from './artifacts';
import {
  KFactoryContextLinkCursorError,
  createKFactoryContextLink,
  listKFactoryContextLinks,
} from './context-links';
import {
  KFactoryHandoffCursorError,
  listKFactoryHandoffs,
  publishKFactoryHandoff,
} from './handoffs';
import { applyKFactoryMigrations } from './migrate';

jest.setTimeout(60_000);

function memoryStore(): KFactoryBlobStore {
  const objects = new Map<string, string>();
  return {
    put: async (key, text) => {
      objects.set(key, text);
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      objects.delete(key);
    },
  };
}

async function createConfigurationPin(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  workflow: KFactoryWorkflowDefinition
) {
  const result = await createKFactoryConfiguration(db, store, {
    ownerId,
    idempotencyKey: `cfg-${randomUUID()}`,
    workflow,
  });
  if (result.status !== 'applied') throw new Error('Expected applied configuration create');
  return {
    configurationId: result.response.id,
    configurationRevisionId: result.response.currentRevisionId,
  };
}

async function createTask(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  options: {
    units?: string[];
    milestones?: Array<{ id: string; outline?: boolean }>;
  } = {}
) {
  const pin = await createConfigurationPin(db, store, ownerId, prdDrivenWorkflow);
  const result = await createKFactoryTask(db, store, {
    ownerId,
    idempotencyKey: `task-${randomUUID()}`,
    input: {
      ...pin,
      prompt: 'Task for KFactory list tests.',
      units: (options.units ?? ['A', 'B']).map(id => ({
        id,
        description: `Work unit ${id}.`,
      })),
      ...(options.milestones !== undefined ? { milestones: options.milestones } : {}),
    },
  });
  if (result.status !== 'applied') throw new Error('Expected applied task create');
  return result.response;
}

async function createDocument(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  input: { name: string; content: string; unitId?: string; milestoneId?: string; role?: string }
) {
  const result = await createKFactoryDocument(db, store, {
    ownerId,
    taskId,
    idempotencyKey: `doc-${randomUUID()}`,
    input,
  });
  if (result.status !== 'applied') throw new Error('Expected applied document create');
  return result.response;
}

describe('KFactory list task context with real PostgreSQL', () => {
  const databaseName = `factory_list_context_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory list context tests require loopback PostgreSQL');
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
    pool.on('error', () => console.error('Idle KFactory list test connection failed'));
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

  it('scopes list responses to the owner and validates requested unit filters', async () => {
    const store = memoryStore();
    const ownerId = `list-owner-${randomUUID()}`;
    const otherOwnerId = `list-other-${randomUUID()}`;
    const task = await createTask(db, store, ownerId);
    const document = await createDocument(db, store, ownerId, task.id, {
      name: 'contract.md',
      role: 'contract',
      unitId: 'A',
      content: 'Contract content.',
    });
    const publication = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: document.currentRevision.id },
    });
    if (publication.status !== 'applied') throw new Error('Expected applied publication');
    const consumption = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publication.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    if (consumption.status !== 'applied') throw new Error('Expected applied consumption');
    const handoff = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'Handoff summary.',
        notes: 'Handoff notes.',
        outputPublicationIds: [publication.response.id],
      },
    });
    if (handoff.status !== 'applied') throw new Error('Expected applied handoff');
    const link = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' },
    });
    if (link.status !== 'applied') throw new Error('Expected applied link');

    await expect(listKFactoryArtifacts(db, ownerId, task.id)).resolves.toMatchObject({
      status: 'ok',
      nextCursor: null,
    });
    await expect(
      listKFactoryArtifacts(db, ownerId, task.id, {
        producerUnitId: 'A',
        consumerUnitId: 'B',
      })
    ).resolves.toMatchObject({ status: 'ok', nextCursor: null });
    await expect(
      listKFactoryArtifacts(db, ownerId, task.id, { producerUnitId: 'A', consumerUnitId: 'C' })
    ).resolves.toEqual({ status: 'not_found' });
    await expect(
      listKFactoryArtifacts(db, ownerId, task.id, { producerUnitId: 'C' })
    ).resolves.toEqual({ status: 'not_found' });
    await expect(
      listKFactoryArtifacts(db, ownerId, task.id, { consumerUnitId: 'C' })
    ).resolves.toEqual({ status: 'not_found' });

    await expect(
      listKFactoryArtifactConsumptions(db, ownerId, task.id, { consumerUnitId: 'B' })
    ).resolves.toMatchObject({ status: 'ok', nextCursor: null });
    await expect(
      listKFactoryArtifactConsumptions(db, ownerId, task.id, { consumerUnitId: 'C' })
    ).resolves.toEqual({ status: 'not_found' });

    await expect(
      listKFactoryHandoffs(db, ownerId, task.id, { unitId: 'A' })
    ).resolves.toMatchObject({ status: 'ok', nextCursor: null });
    await expect(listKFactoryHandoffs(db, ownerId, task.id, { unitId: 'C' })).resolves.toEqual({
      status: 'not_found',
    });

    await expect(
      listKFactoryContextLinks(db, ownerId, task.id, { sourceUnitId: 'A', targetUnitId: 'B' })
    ).resolves.toMatchObject({ status: 'ok', nextCursor: null });
    await expect(
      listKFactoryContextLinks(db, ownerId, task.id, { sourceUnitId: 'A', targetUnitId: 'C' })
    ).resolves.toEqual({ status: 'not_found' });
    await expect(
      listKFactoryContextLinks(db, ownerId, task.id, { sourceUnitId: 'C', targetUnitId: 'B' })
    ).resolves.toEqual({ status: 'not_found' });

    await expect(
      listKFactoryDocuments(db, ownerId, task.id, { unitId: 'A' })
    ).resolves.toMatchObject({ status: 'ok', nextCursor: null });
    await expect(listKFactoryDocuments(db, ownerId, task.id, { unitId: 'C' })).resolves.toEqual({
      status: 'not_found',
    });

    const milestoneTask = await createTask(db, store, ownerId, {
      units: ['A'],
      milestones: [{ id: 'M.1', outline: true }],
    });
    const milestoneDocument = await createDocument(db, store, ownerId, milestoneTask.id, {
      name: 'plan.md',
      milestoneId: 'M.1',
      content: 'Plan content.',
    });
    await expect(
      listKFactoryDocuments(db, ownerId, milestoneTask.id, { milestoneId: 'M.1' })
    ).resolves.toEqual({
      status: 'ok',
      documents: [milestoneDocument],
      nextCursor: null,
    });
    await expect(
      listKFactoryDocuments(db, ownerId, milestoneTask.id, { milestoneId: 'M.2' })
    ).resolves.toEqual({ status: 'not_found' });

    await expect(listKFactoryArtifacts(db, otherOwnerId, task.id)).resolves.toEqual({
      status: 'not_found',
    });
    await expect(listKFactoryArtifactConsumptions(db, otherOwnerId, task.id)).resolves.toEqual({
      status: 'not_found',
    });
    await expect(listKFactoryHandoffs(db, otherOwnerId, task.id)).resolves.toEqual({
      status: 'not_found',
    });
    await expect(listKFactoryContextLinks(db, otherOwnerId, task.id)).resolves.toEqual({
      status: 'not_found',
    });
    await expect(listKFactoryDocuments(db, otherOwnerId, task.id)).resolves.toEqual({
      status: 'not_found',
    });
    await expect(listKFactoryArtifacts(db, ownerId, randomUUID())).resolves.toEqual({
      status: 'not_found',
    });

    await expect(listKFactoryArtifacts(db, otherOwnerId, task.id, { limit: 0 })).resolves.toEqual({
      status: 'invalid_request',
    });
    await expect(listKFactoryHandoffs(db, otherOwnerId, task.id, { limit: 0 })).resolves.toEqual({
      status: 'invalid_request',
    });
    await expect(listKFactoryDocuments(db, otherOwnerId, task.id, { limit: 0 })).resolves.toEqual({
      status: 'invalid_request',
    });
    await expect(
      listKFactoryArtifacts(db, otherOwnerId, task.id, { cursor: 'not-a-uuid' })
    ).resolves.toEqual({ status: 'not_found' });
    await expect(
      listKFactoryArtifacts(db, ownerId, task.id, {
        producerUnitId: 'C',
        cursor: 'not-a-uuid',
      })
    ).resolves.toEqual({ status: 'not_found' });
    await expect(
      listKFactoryArtifacts(db, ownerId, task.id, { cursor: 'not-a-uuid' })
    ).rejects.toBeInstanceOf(KFactoryArtifactCursorError);
    await expect(
      listKFactoryHandoffs(db, ownerId, task.id, { cursor: 'not-a-uuid' })
    ).rejects.toBeInstanceOf(KFactoryHandoffCursorError);
    await expect(
      listKFactoryContextLinks(db, ownerId, task.id, { cursor: 'not-a-uuid' })
    ).rejects.toBeInstanceOf(KFactoryContextLinkCursorError);
  });

  it('avoids workflow and full unit-set queries for list requests', async () => {
    const store = memoryStore();
    const ownerId = `work-owner-${randomUUID()}`;
    const otherOwnerId = `work-other-${randomUUID()}`;
    const task = await createTask(db, store, ownerId, { units: ['A', 'B', 'C'] });
    const document = await createDocument(db, store, ownerId, task.id, {
      name: 'contract.md',
      role: 'contract',
      unitId: 'A',
      content: 'Contract content.',
    });
    const publication = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: document.currentRevision.id },
    });
    if (publication.status !== 'applied') throw new Error('Expected applied publication');
    const consumption = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publication.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    if (consumption.status !== 'applied') throw new Error('Expected applied consumption');
    const handoff = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'Handoff summary.',
        notes: 'Handoff notes.',
        outputPublicationIds: [publication.response.id],
      },
    });
    if (handoff.status !== 'applied') throw new Error('Expected applied handoff');
    const finalHandoff = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'B',
        expectedVersion: 0,
        kind: 'final',
        summary: 'Final handoff summary.',
        notes: 'Final handoff notes.',
      },
    });
    if (finalHandoff.status !== 'applied') throw new Error('Expected applied final handoff');
    const link = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' },
    });
    if (link.status !== 'applied') throw new Error('Expected applied link');

    let selectCount = 0;
    const countedDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'select') {
          return (...args: unknown[]) => {
            selectCount += 1;
            return (target.select as (...selectArgs: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as KFactoryDatabase;

    async function measure<T>(operation: () => Promise<T>) {
      selectCount = 0;
      const result = await operation();
      return { result, selects: selectCount };
    }

    const artifacts = await measure(() => listKFactoryArtifacts(countedDb, ownerId, task.id));
    expect(artifacts.selects).toBe(3);
    const filteredArtifacts = await measure(() =>
      listKFactoryArtifacts(countedDb, ownerId, task.id, { producerUnitId: 'A' })
    );
    expect(filteredArtifacts.selects).toBe(4);

    const consumptions = await measure(() =>
      listKFactoryArtifactConsumptions(countedDb, ownerId, task.id)
    );
    expect(consumptions.selects).toBe(2);
    const filteredConsumptions = await measure(() =>
      listKFactoryArtifactConsumptions(countedDb, ownerId, task.id, { consumerUnitId: 'B' })
    );
    expect(filteredConsumptions.selects).toBe(3);

    const handoffs = await measure(() => listKFactoryHandoffs(countedDb, ownerId, task.id));
    expect(handoffs.selects).toBe(1);
    expect(handoffs.result).toMatchObject({ status: 'ok', nextCursor: null });
    if (handoffs.result.status !== 'ok') throw new Error('Expected ok handoff list');
    expect(handoffs.result.handoffs).toHaveLength(2);
    const filteredHandoffs = await measure(() =>
      listKFactoryHandoffs(countedDb, ownerId, task.id, { unitId: 'A' })
    );
    expect(filteredHandoffs.selects).toBe(1);
    expect(filteredHandoffs.result).toMatchObject({
      status: 'ok',
      handoffs: [
        {
          id: handoff.response.id,
          currentRevision: { outputPublicationIds: [publication.response.id] },
        },
      ],
      nextCursor: null,
    });
    const kindFilteredHandoffs = await measure(() =>
      listKFactoryHandoffs(countedDb, ownerId, task.id, { kind: 'final' })
    );
    expect(kindFilteredHandoffs.selects).toBe(1);
    expect(kindFilteredHandoffs.result).toMatchObject({
      status: 'ok',
      handoffs: [{ id: finalHandoff.response.id }],
      nextCursor: null,
    });
    const firstPage = await measure(() =>
      listKFactoryHandoffs(countedDb, ownerId, task.id, { limit: 1 })
    );
    expect(firstPage.selects).toBe(1);
    expect(firstPage.result.status).toBe('ok');
    if (firstPage.result.status !== 'ok') throw new Error('Expected ok first handoff page');
    expect(firstPage.result.handoffs).toHaveLength(1);
    expect(firstPage.result.nextCursor).toBe(firstPage.result.handoffs[0]?.id ?? null);
    if (!firstPage.result.nextCursor) throw new Error('Expected handoff next cursor');
    const firstCursor = firstPage.result.nextCursor;
    const secondPage = await measure(() =>
      listKFactoryHandoffs(countedDb, ownerId, task.id, {
        limit: 1,
        cursor: firstCursor,
      })
    );
    expect(secondPage.selects).toBe(1);
    expect(secondPage.result.status).toBe('ok');
    if (secondPage.result.status !== 'ok') throw new Error('Expected ok second handoff page');
    expect(secondPage.result.handoffs).toHaveLength(1);
    expect(secondPage.result.handoffs[0]?.id).not.toBe(firstPage.result.handoffs[0]?.id);
    expect(secondPage.result.nextCursor).toBeNull();
    const lastHandoffId = secondPage.result.handoffs[0]?.id;
    if (!lastHandoffId) throw new Error('Expected last handoff id');
    const exhaustedPage = await measure(() =>
      listKFactoryHandoffs(countedDb, ownerId, task.id, {
        limit: 1,
        cursor: lastHandoffId,
      })
    );
    expect(exhaustedPage.selects).toBe(1);
    expect(exhaustedPage.result).toEqual({ status: 'ok', handoffs: [], nextCursor: null });

    selectCount = 0;
    await expect(
      listKFactoryHandoffs(countedDb, ownerId, task.id, {
        unitId: 'A',
        cursor: finalHandoff.response.id,
      })
    ).rejects.toBeInstanceOf(KFactoryHandoffCursorError);
    expect(selectCount).toBe(1);
    selectCount = 0;
    await expect(
      listKFactoryHandoffs(countedDb, ownerId, task.id, {
        kind: 'final',
        cursor: handoff.response.id,
      })
    ).rejects.toBeInstanceOf(KFactoryHandoffCursorError);
    expect(selectCount).toBe(1);
    expect(await listKFactoryHandoffs(db, otherOwnerId, task.id, { cursor: 'not-a-uuid' })).toEqual(
      { status: 'not_found' }
    );
    await expect(
      listKFactoryHandoffs(db, ownerId, task.id, { cursor: 'not-a-uuid' })
    ).rejects.toBeInstanceOf(KFactoryHandoffCursorError);

    const links = await measure(() => listKFactoryContextLinks(countedDb, ownerId, task.id));
    expect(links.selects).toBe(2);
    const filteredLinks = await measure(() =>
      listKFactoryContextLinks(countedDb, ownerId, task.id, { sourceUnitId: 'A' })
    );
    expect(filteredLinks.selects).toBe(3);

    const documents = await measure(() => listKFactoryDocuments(countedDb, ownerId, task.id));
    expect(documents.selects).toBe(2);
    const filteredDocuments = await measure(() =>
      listKFactoryDocuments(countedDb, ownerId, task.id, { unitId: 'A' })
    );
    expect(filteredDocuments.selects).toBe(3);
  });
});
