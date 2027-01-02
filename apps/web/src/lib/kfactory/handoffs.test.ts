// @jest-own-postgres
import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import type { KFactoryBlobStore } from './blob-store';
import { createKFactoryConfiguration } from './configurations';
import type { KFactoryDatabase } from './database';
import {
  createKFactoryDocument,
  downloadKFactoryDocumentRevision,
  retireKFactoryDocument,
  reviseKFactoryDocument,
} from './documents';
import { readKFactoryJournalPage } from './journal';
import { createKFactoryTestDatabase, type KFactoryTestDatabase } from '@/tests/helpers/kfactory-db';
import { contentVersions, taskRevisionUnitConditions, taskRevisionUnits, tasks } from './schema';
import { createKFactoryTask } from './tasks';
import type { KFactoryWorkflowDefinition } from './workflows';
import { prdDrivenWorkflow } from './workflows.fixture';
import {
  KFactoryArtifactCursorError,
  acceptKFactoryArtifact,
  acknowledgeKFactoryArtifactConsumption,
  getKFactoryArtifact,
  getKFactoryArtifactConsumption,
  getKFactoryArtifactConsumers,
  getKFactoryArtifactConsumersBatch,
  listKFactoryArtifactConsumptions,
  listKFactoryArtifacts,
  publishKFactoryArtifact,
  recordKFactoryArtifactConsumption,
  withdrawKFactoryArtifact,
} from './artifacts';
import { readKFactoryArtifactAcceptance, readKFactoryHandoffPresence } from './conditions';
import {
  createKFactoryContextLink,
  getKFactoryContextLink,
  listKFactoryContextLinks,
} from './context-links';
import {
  KFactoryHandoffCursorError,
  getKFactoryHandoff,
  getKFactoryHandoffRevision,
  getKFactoryUnitDiscovery,
  listKFactoryHandoffs,
  publishKFactoryHandoff,
} from './handoffs';
import { handoffRevisionOutputs, handoffRevisions, handoffs } from './handoff-schema';

jest.setTimeout(120_000);

function queryText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null && 'text' in value) {
    const text = (value as { text?: unknown }).text;
    return typeof text === 'string' ? text : '';
  }
  return '';
}

function trackPoolQueries(pool: pg.Pool) {
  let count = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let acceptanceOverlappedPublication = false;
  let nextId = 0;
  const active = new Map<number, { publication: boolean; acceptance: boolean }>();
  const originalQuery = pool.query.bind(pool) as unknown as (...args: unknown[]) => unknown;
  pool.query = ((...args: unknown[]) => {
    const text = queryText(args[0]);
    const id = ++nextId;
    const kind = {
      publication:
        text.includes('artifact_publications') && !text.includes('artifact_consumptions'),
      acceptance: text.includes('artifact_acceptances'),
    };
    for (const activeKind of active.values()) {
      if (
        (kind.publication && activeKind.acceptance) ||
        (kind.acceptance && activeKind.publication)
      ) {
        acceptanceOverlappedPublication = true;
      }
    }
    active.set(id, kind);
    count += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return Promise.resolve(originalQuery(...args)).finally(() => {
      active.delete(id);
      inFlight -= 1;
    });
  }) as unknown as pg.Pool['query'];
  return {
    reset() {
      count = 0;
      inFlight = 0;
      maxInFlight = 0;
      acceptanceOverlappedPublication = false;
      active.clear();
    },
    snapshot() {
      return { count, maxInFlight, acceptanceOverlappedPublication };
    },
  };
}

function memoryStore(options: { failPutText?: string } = {}) {
  const objects = new Map<string, string>();
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      objects.set(key, text);
      if (options.failPutText === text) throw new Error('Blob write confirmation failed');
    },
    get: async key => {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text).body;
    },
    delete: async key => {
      objects.delete(key);
    },
  };
  return { objects, store };
}

function createWorkTracker(pool: pg.Pool, store: KFactoryBlobStore) {
  type QueryFn = (...args: unknown[]) => unknown;
  const mutablePool = pool as unknown as { query: QueryFn };
  const originalQuery = mutablePool.query;
  const originalGet = store.get.bind(store);
  let tracking = false;
  let active = 0;
  let maxActive = 0;
  let queries = 0;
  let blobReads = 0;

  mutablePool.query = function (...args: unknown[]) {
    if (!tracking) return originalQuery.apply(pool, args);
    queries += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      const result = originalQuery.apply(pool, args);
      return Promise.resolve(result).finally(() => {
        active -= 1;
      });
    } catch (error) {
      active -= 1;
      throw error;
    }
  };

  const trackedStore: KFactoryBlobStore = {
    put: (key, text) => store.put(key, text),
    delete: key => store.delete(key),
    get: async key => {
      if (!tracking) return originalGet(key);
      blobReads += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        return await originalGet(key);
      } finally {
        active -= 1;
      }
    },
  };

  return {
    store: trackedStore,
    restore() {
      mutablePool.query = originalQuery;
    },
    async measure<T>(fn: () => Promise<T>) {
      queries = 0;
      blobReads = 0;
      active = 0;
      maxActive = 0;
      tracking = true;
      try {
        const result = await fn();
        return { result, queries, blobReads, maxActive };
      } finally {
        tracking = false;
      }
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
  workflow: KFactoryWorkflowDefinition,
  units: Array<{
    id: string;
    conditions?: Array<{
      condition: 'builtin:work_item_state';
      workItemId: string;
      state: string;
    }>;
  }> = [{ id: 'A' }, { id: 'B' }, { id: 'C' }]
) {
  const pin = await createConfigurationPin(db, store, ownerId, workflow);
  const result = await createKFactoryTask(db, store, {
    ownerId,
    idempotencyKey: `task-${randomUUID()}`,
    input: {
      ...pin,
      prompt: 'Task for KFactory handoff tests.',
      units: units.map(unit => ({
        id: unit.id,
        description: `Work unit ${unit.id}.`,
        ...(unit.conditions !== undefined ? { conditions: unit.conditions } : {}),
      })),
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
  input: {
    name: string;
    unitId?: string | null;
    role?: string | null;
    content: string;
  }
) {
  const result = await createKFactoryDocument(db, store, {
    ownerId,
    taskId,
    idempotencyKey: `doc-${randomUUID()}`,
    input: {
      name: input.name,
      ...(input.unitId !== undefined ? { unitId: input.unitId } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      content: input.content,
    },
  });
  if (result.status !== 'applied') {
    throw new Error(`Expected applied document create, got ${result.status}`);
  }
  return result.response;
}

async function reviseDocument(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string,
  expectedVersion: number,
  content: string
) {
  const result = await reviseKFactoryDocument(db, store, {
    ownerId,
    taskId,
    documentId,
    idempotencyKey: `doc-revise-${randomUUID()}`,
    input: { expectedVersion, content },
  });
  if (result.status !== 'applied') {
    throw new Error(`Expected applied document revise, got ${result.status}`);
  }
  return result.response;
}

async function downloadText(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  taskId: string,
  documentId: string,
  revisionId: string
) {
  const download = await downloadKFactoryDocumentRevision(
    db,
    store,
    ownerId,
    taskId,
    documentId,
    revisionId
  );
  if (!download) throw new Error('Expected document revision download');
  const bytes = new Uint8Array(await new Response(download.stream).arrayBuffer());
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

type ObservedPoolQuery = {
  sql: string;
  startOrder: number;
  endOrder: number;
};

type QueryFunction = (...args: unknown[]) => Promise<unknown>;

function observePoolQueries(pool: pg.Pool, delayMs: number) {
  const originalQuery = pool.query.bind(pool) as unknown as QueryFunction;
  const queries: ObservedPoolQuery[] = [];
  let nextOrder = 0;
  const wrappedQuery = async (...args: unknown[]) => {
    const sql = queryText(args[0]);
    const query: ObservedPoolQuery = { sql, startOrder: nextOrder++, endOrder: -1 };
    queries.push(query);
    try {
      const result = await originalQuery(...args);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      return result;
    } finally {
      query.endOrder = nextOrder++;
    }
  };
  pool.query = wrappedQuery as unknown as pg.Pool['query'];
  return {
    queries,
    restore: () => {
      pool.query = originalQuery as unknown as pg.Pool['query'];
    },
  };
}

function queriesOverlap(left: ObservedPoolQuery, right: ObservedPoolQuery) {
  return left.startOrder < right.endOrder && right.startOrder < left.endOrder;
}

function countStatements(statements: readonly string[], pattern: RegExp) {
  return statements.filter(statement => pattern.test(statement)).length;
}

async function pendingContentCount(db: KFactoryDatabase, ownerId: string) {
  const rows = await db
    .select({ id: contentVersions.id, state: contentVersions.state })
    .from(contentVersions)
    .where(eq(contentVersions.ownerId, ownerId));
  return rows.filter(row => row.state !== 'ready').length;
}

describe('KFactory artifacts, handoffs and context links with real PostgreSQL', () => {
  let testDatabase: KFactoryTestDatabase | undefined;
  let pool: pg.Pool | undefined;
  let db: KFactoryDatabase;
  let queryTracker!: ReturnType<typeof trackPoolQueries>;

  beforeAll(async () => {
    testDatabase = await createKFactoryTestDatabase('factory_handoffs_test');
    pool = testDatabase.pool;
    db = testDatabase.db;
    queryTracker = trackPoolQueries(pool);
  });

  afterAll(async () => {
    await testDatabase?.cleanup();
  });

  it('publishes v1, lets two consumers pin it, then supersedes handoff and publication to v2 without accepting or repinning', async () => {
    const { store } = memoryStore();
    const ownerId = `handoff-owner-${randomUUID()}`;
    const task = await createTask(db, store, ownerId, prdDrivenWorkflow, [
      { id: 'A' },
      { id: 'B' },
      { id: 'C' },
    ]);

    const documentV1 = await createDocument(db, store, ownerId, task.id, {
      name: 'contracts/api.md',
      role: 'contract',
      content: 'contract v1 bytes',
    });
    const publicationV1 = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: documentV1.currentRevision.id },
    });
    if (publicationV1.status !== 'applied') throw new Error('Expected applied v1 publication');
    expect(publicationV1.response.version).toBe(1);
    expect(publicationV1.response.supersedesPublicationId).toBeNull();
    expect(publicationV1.response.acceptance).toEqual({
      accepted: false,
      status: 'pending',
      version: 0,
      decidedAt: null,
      decidedBy: null,
    });

    const handoffV1 = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'handoff v1 summary secret',
        notes: 'handoff v1 notes secret',
        outputPublicationIds: [publicationV1.response.id],
      },
    });
    if (handoffV1.status !== 'applied') throw new Error('Expected applied handoff v1');
    expect(handoffV1.response.version).toBe(1);
    expect(handoffV1.response.currentRevision.kind).toBe('intermediate');
    expect(handoffV1.response.currentRevision.outputPublicationIds).toEqual([
      publicationV1.response.id,
    ]);

    const pinB = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    const pinC = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'C', expectedConsumptionVersion: 0 },
    });
    if (pinB.status !== 'applied' || pinC.status !== 'applied') {
      throw new Error('Expected applied consumer pins');
    }
    expect(pinB.response.publicationId).toBe(publicationV1.response.id);
    expect(pinB.response.documentRevisionId).toBe(documentV1.currentRevision.id);
    expect(pinB.response.version).toBe(1);

    const acceptedV1 = await acceptKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `accept-${randomUUID()}`,
      input: { expectedVersion: 0 },
    });
    if (acceptedV1.status !== 'applied') throw new Error('Expected applied v1 acceptance');
    expect(acceptedV1.response.acceptance).toMatchObject({
      accepted: true,
      status: 'accepted',
      version: 1,
    });

    const revised = await reviseDocument(
      db,
      store,
      ownerId,
      task.id,
      documentV1.id,
      1,
      'contract v2 bytes'
    );
    const documentV2RevisionId = revised.currentRevision.id;
    const publicationV2 = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: documentV2RevisionId },
    });
    if (publicationV2.status !== 'applied') throw new Error('Expected applied v2 publication');
    expect(publicationV2.response.version).toBe(2);
    expect(publicationV2.response.supersedesPublicationId).toBe(publicationV1.response.id);
    expect(publicationV2.response.acceptance.status).toBe('pending');
    expect(publicationV2.response.acceptance.version).toBe(0);

    const handoffV2 = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 1,
        kind: 'final',
        summary: 'handoff v2 summary secret',
        notes: 'handoff v2 notes secret',
        outputPublicationIds: [publicationV2.response.id],
        implementationRefs: [{ kind: 'branch', value: 'sf/demo' }],
      },
    });
    if (handoffV2.status !== 'applied') throw new Error('Expected applied handoff v2');
    expect(handoffV2.response.id).toBe(handoffV1.response.id);
    expect(handoffV2.response.version).toBe(2);
    expect(handoffV2.response.currentRevision.kind).toBe('final');
    expect(handoffV2.response.currentRevision.outputPublicationIds).toEqual([
      publicationV2.response.id,
    ]);

    const oldHandoff = await getKFactoryHandoffRevision(
      db,
      store,
      ownerId,
      task.id,
      handoffV1.response.id,
      handoffV1.response.currentRevision.id
    );
    expect(oldHandoff?.summary).toBe('handoff v1 summary secret');
    expect(oldHandoff?.notes).toBe('handoff v1 notes secret');
    expect(oldHandoff?.outputPublicationIds).toEqual([publicationV1.response.id]);
    const currentHandoff = await getKFactoryHandoff(
      db,
      store,
      ownerId,
      task.id,
      handoffV1.response.id
    );
    expect(currentHandoff?.currentRevision.summary).toBe('handoff v2 summary secret');
    expect(currentHandoff?.currentRevision.notes).toBe('handoff v2 notes secret');
    expect(currentHandoff?.revisions.map(revision => revision.version)).toEqual([1, 2]);
    expect(currentHandoff?.currentRevision.outputs[0]?.id).toBe(publicationV2.response.id);
    expect(currentHandoff?.currentRevision.implementationRefs).toEqual([
      { kind: 'branch', value: 'sf/demo' },
    ]);

    const [v1Detail, v2Detail] = await Promise.all([
      getKFactoryArtifact(db, ownerId, task.id, publicationV1.response.id),
      getKFactoryArtifact(db, ownerId, task.id, publicationV2.response.id),
    ]);
    expect(v1Detail?.acceptance).toMatchObject({
      accepted: true,
      status: 'accepted',
      version: 1,
    });
    expect(v1Detail?.acceptanceHistory).toHaveLength(1);
    expect(v2Detail?.acceptance).toMatchObject({
      accepted: false,
      status: 'pending',
      version: 0,
    });

    const affected = await getKFactoryArtifactConsumers(
      db,
      ownerId,
      task.id,
      publicationV2.response.id,
      { affectedOnly: true }
    );
    expect(affected?.policy).toBe('revalidate');
    expect(affected?.affectedCount).toBe(2);
    expect(affected?.consumers.map(consumer => consumer.consumerUnitId)).toEqual(['B', 'C']);
    for (const consumer of affected?.consumers ?? []) {
      expect(consumer.affected).toBe(true);
      expect(consumer.relation).toBe('affected');
      expect(consumer.requiredAction).toBe('revalidate');
      expect(consumer.acknowledged).toBe(false);
      expect(consumer.pinned).toMatchObject({
        publicationId: publicationV1.response.id,
        publicationVersion: 1,
        documentRevisionId: documentV1.currentRevision.id,
      });
      expect(consumer.target).toMatchObject({
        publicationId: publicationV2.response.id,
        publicationVersion: 2,
        documentRevisionId: documentV2RevisionId,
      });
      expect(consumer.pinned.revisionUrl).toBe(
        `/api/kfactory/tasks/${task.id}/documents/${documentV1.id}/revisions/${documentV1.currentRevision.id}`
      );
      expect(consumer.pinned.downloadUrl).toBe(`${consumer.pinned.revisionUrl}/download`);
    }

    const freshList = await listKFactoryArtifacts(db, ownerId, task.id, {
      consumerUnitId: 'B',
    });
    expect(freshList.status).toBe('ok');
    if (freshList.status === 'ok') {
      expect(freshList.artifacts.map(artifact => artifact.id)).toEqual([publicationV1.response.id]);
    }
    const freshConsumptions = await listKFactoryArtifactConsumptions(db, ownerId, task.id, {
      currentOnly: true,
    });
    expect(freshConsumptions.status).toBe('ok');
    if (freshConsumptions.status === 'ok') {
      expect(freshConsumptions.consumptions).toHaveLength(2);
      expect(
        freshConsumptions.consumptions.every(
          consumption => consumption.publicationId === publicationV1.response.id
        )
      ).toBe(true);
    }
    expect(
      await downloadText(db, store, ownerId, task.id, documentV1.id, documentV1.currentRevision.id)
    ).toBe('contract v1 bytes');
    expect(
      await downloadText(db, store, ownerId, task.id, documentV1.id, documentV2RevisionId)
    ).toBe('contract v2 bytes');

    if (pinB.status !== 'applied') throw new Error('Expected applied pin B');
    const acknowledged = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pinB.response.id,
      idempotencyKey: `ack-${randomUUID()}`,
      input: {
        publicationId: publicationV2.response.id,
        expectedConsumptionVersion: 1,
      },
    });
    if (acknowledged.status !== 'applied') throw new Error('Expected applied acknowledgment');
    expect(acknowledged.response.publicationVersion).toBe(2);

    const duplicateAck = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pinB.response.id,
      idempotencyKey: `ack-${randomUUID()}`,
      input: {
        publicationId: publicationV2.response.id,
        expectedConsumptionVersion: 1,
      },
    });
    expect(duplicateAck.status).toBe('already_acknowledged');
    const staleAck = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pinB.response.id,
      idempotencyKey: `ack-${randomUUID()}`,
      input: {
        publicationId: publicationV2.response.id,
        expectedConsumptionVersion: 0,
      },
    });
    expect(staleAck.status).toBe('stale_version');

    const afterAck = await getKFactoryArtifactConsumers(
      db,
      ownerId,
      task.id,
      publicationV2.response.id
    );
    const consumerB = afterAck?.consumers.find(consumer => consumer.consumerUnitId === 'B');
    const consumerC = afterAck?.consumers.find(consumer => consumer.consumerUnitId === 'C');
    expect(consumerB?.acknowledged).toBe(true);
    expect(consumerB?.requiredAction).toBe('revalidate');
    expect(consumerB?.acknowledgment?.publicationVersion).toBe(2);
    expect(consumerC?.acknowledged).toBe(false);

    const missingPublicationId = randomUUID();
    const batched = await getKFactoryArtifactConsumersBatch(db, ownerId, task.id, [
      publicationV1.response.id,
      publicationV2.response.id,
      missingPublicationId,
    ]);
    expect(batched.size).toBe(2);
    expect(batched.has(missingPublicationId)).toBe(false);
    const batchV1 = batched.get(publicationV1.response.id);
    const batchV2 = batched.get(publicationV2.response.id);
    expect(batchV1?.affectedCount).toBe(0);
    expect(
      batchV1?.consumers.map(consumer => ({
        unit: consumer.consumerUnitId,
        relation: consumer.relation,
        requiredAction: consumer.requiredAction,
        acknowledged: consumer.acknowledged,
      }))
    ).toEqual([
      { unit: 'B', relation: 'current', requiredAction: 'none', acknowledged: false },
      { unit: 'C', relation: 'current', requiredAction: 'none', acknowledged: false },
    ]);
    expect(batchV2?.affectedCount).toBe(2);
    expect(batchV2?.consumers.map(consumer => consumer.consumerUnitId)).toEqual(['B', 'C']);
    expect(batchV2?.consumers[0]).toMatchObject({
      affected: true,
      relation: 'affected',
      requiredAction: 'revalidate',
      acknowledged: true,
      acknowledgment: { publicationId: publicationV2.response.id, publicationVersion: 2 },
      target: { publicationId: publicationV2.response.id, publicationVersion: 2 },
    });
    expect(batchV2?.consumers[1]).toMatchObject({
      affected: true,
      relation: 'affected',
      requiredAction: 'revalidate',
      acknowledged: false,
      acknowledgment: null,
    });

    const batchedAffectedOnly = await getKFactoryArtifactConsumersBatch(
      db,
      ownerId,
      task.id,
      [publicationV1.response.id, publicationV2.response.id],
      { affectedOnly: true }
    );
    expect(batchedAffectedOnly.get(publicationV1.response.id)).toMatchObject({
      affectedCount: 0,
      consumers: [],
    });
    expect(
      batchedAffectedOnly
        .get(publicationV2.response.id)
        ?.consumers.map(consumer => consumer.consumerUnitId)
    ).toEqual(['B', 'C']);

    const repinB = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV2.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 1 },
    });
    if (repinB.status !== 'applied') throw new Error('Expected applied repin');
    expect(repinB.response.version).toBe(2);
    const afterRepin = await getKFactoryArtifactConsumers(
      db,
      ownerId,
      task.id,
      publicationV2.response.id,
      { affectedOnly: true }
    );
    expect(afterRepin?.affectedCount).toBe(1);
    expect(afterRepin?.consumers.map(consumer => consumer.consumerUnitId)).toEqual(['C']);
    const receiptB = await getKFactoryArtifactConsumption(db, ownerId, task.id, pinB.response.id);
    expect(receiptB?.current).toBe(false);
    const repinHistoryB = await listKFactoryArtifactConsumptions(db, ownerId, task.id, {
      consumerUnitId: 'B',
    });
    expect(repinHistoryB.status).toBe('ok');
    if (repinHistoryB.status === 'ok') {
      expect(
        repinHistoryB.consumptions.map(consumption => ({
          version: consumption.version,
          current: consumption.current,
        }))
      ).toEqual([
        { version: 2, current: true },
        { version: 1, current: false },
      ]);
    }
    const currentAfterRepinB = await listKFactoryArtifactConsumptions(db, ownerId, task.id, {
      consumerUnitId: 'B',
      currentOnly: true,
    });
    expect(currentAfterRepinB.status).toBe('ok');
    if (currentAfterRepinB.status === 'ok') {
      expect(currentAfterRepinB.consumptions).toHaveLength(1);
      expect(currentAfterRepinB.consumptions[0]).toMatchObject({
        version: 2,
        current: true,
      });
    }
    const supersededAckTarget = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pinB.response.id,
      idempotencyKey: `ack-${randomUUID()}`,
      input: {
        publicationId: publicationV2.response.id,
        expectedConsumptionVersion: 1,
      },
    });
    expect(supersededAckTarget.status).toBe('stale_version');
    const supersededAckPinned = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pinB.response.id,
      idempotencyKey: `ack-${randomUUID()}`,
      input: {
        publicationId: publicationV1.response.id,
        expectedConsumptionVersion: 1,
      },
    });
    expect(supersededAckPinned.status).toBe('stale_version');

    const graphBefore = await db
      .select({
        taskVersion: tasks.version,
        currentRevisionId: tasks.currentRevisionId,
      })
      .from(tasks)
      .where(eq(tasks.id, task.id));
    const conditionsBefore = await db
      .select({
        unitId: taskRevisionUnitConditions.unitId,
        prerequisiteUnitId: taskRevisionUnitConditions.prerequisiteUnitId,
        prerequisiteState: taskRevisionUnitConditions.prerequisiteState,
      })
      .from(taskRevisionUnitConditions)
      .where(eq(taskRevisionUnitConditions.revisionId, task.currentRevisionId));
    const unitsBefore = await db
      .select({
        unitId: taskRevisionUnits.unitId,
        state: taskRevisionUnits.state,
        position: taskRevisionUnits.position,
      })
      .from(taskRevisionUnits)
      .where(eq(taskRevisionUnits.revisionId, task.currentRevisionId));
    expect(conditionsBefore).toEqual([]);
    const linkAB = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' },
    });
    const linkBA = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: { sourceUnitId: 'B', targetKind: 'unit', targetUnitId: 'A' },
    });
    const linkArtifact = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: {
        sourceUnitId: 'A',
        targetKind: 'artifact',
        targetPublicationId: publicationV2.response.id,
      },
    });
    if (
      linkAB.status !== 'applied' ||
      linkBA.status !== 'applied' ||
      linkArtifact.status !== 'applied'
    ) {
      throw new Error('Expected applied context links');
    }
    expect(linkArtifact.response.targetDocumentId).toBe(documentV1.id);
    expect(linkArtifact.response.targetDocumentRevisionId).toBe(documentV2RevisionId);
    const duplicateLink = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' },
    });
    expect(duplicateLink.status).toBe('link_conflict');
    const selfLink = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'A' },
    });
    expect(selfLink.status).toBe('invalid_request');
    const linksFromA = await listKFactoryContextLinks(db, ownerId, task.id, {
      sourceUnitId: 'A',
    });
    expect(linksFromA.status).toBe('ok');
    if (linksFromA.status === 'ok') {
      expect(linksFromA.contextLinks.map(link => link.targetKind).sort()).toEqual([
        'artifact',
        'unit',
      ]);
    }
    const linksFromB = await listKFactoryContextLinks(db, ownerId, task.id, {
      sourceUnitId: 'B',
    });
    expect(linksFromB.status).toBe('ok');
    if (linksFromB.status === 'ok') {
      expect(linksFromB.contextLinks).toHaveLength(1);
      expect(linksFromB.contextLinks[0]?.targetUnitId).toBe('A');
    }
    const fetchedLink = await getKFactoryContextLink(db, ownerId, task.id, linkAB.response.id);
    expect(fetchedLink?.id).toBe(linkAB.response.id);
    expect(
      await db
        .select({
          taskVersion: tasks.version,
          currentRevisionId: tasks.currentRevisionId,
        })
        .from(tasks)
        .where(eq(tasks.id, task.id))
    ).toEqual(graphBefore);
    expect(
      await db
        .select({
          unitId: taskRevisionUnitConditions.unitId,
          prerequisiteUnitId: taskRevisionUnitConditions.prerequisiteUnitId,
          prerequisiteState: taskRevisionUnitConditions.prerequisiteState,
        })
        .from(taskRevisionUnitConditions)
        .where(eq(taskRevisionUnitConditions.revisionId, task.currentRevisionId))
    ).toEqual(conditionsBefore);
    expect(
      await db
        .select({
          unitId: taskRevisionUnits.unitId,
          state: taskRevisionUnits.state,
          position: taskRevisionUnits.position,
        })
        .from(taskRevisionUnits)
        .where(eq(taskRevisionUnits.revisionId, task.currentRevisionId))
    ).toEqual(unitsBefore);

    const notAccepted = await withdrawKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV2.response.id,
      idempotencyKey: `withdraw-${randomUUID()}`,
      input: { expectedVersion: 0 },
    });
    expect(notAccepted.status).toBe('not_accepted');
    const withdrawn = await withdrawKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `withdraw-${randomUUID()}`,
      input: { expectedVersion: 1 },
    });
    if (withdrawn.status !== 'applied') throw new Error('Expected applied withdrawal');
    expect(withdrawn.response.acceptance).toMatchObject({
      accepted: false,
      status: 'withdrawn',
      version: 2,
    });
    const staleWithdraw = await withdrawKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `withdraw-${randomUUID()}`,
      input: { expectedVersion: 1 },
    });
    expect(staleWithdraw.status).toBe('stale_acceptance');
    const staleAccept = await acceptKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `accept-${randomUUID()}`,
      input: { expectedVersion: 1 },
    });
    expect(staleAccept.status).toBe('stale_acceptance');
    const reaccept = await acceptKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `accept-${randomUUID()}`,
      input: { expectedVersion: 2 },
    });
    if (reaccept.status !== 'applied') throw new Error('Expected applied re-acceptance');
    expect(reaccept.response.acceptance.version).toBe(3);

    const retired = await retireKFactoryDocument(db, {
      ownerId,
      taskId: task.id,
      documentId: documentV1.id,
      idempotencyKey: `retire-${randomUUID()}`,
      input: { expectedVersion: 2 },
    });
    if (retired.status !== 'applied') throw new Error('Expected applied retirement');
    expect(
      await downloadText(db, store, ownerId, task.id, documentV1.id, documentV1.currentRevision.id)
    ).toBe('contract v1 bytes');
    const publishRetired = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: documentV2RevisionId },
    });
    expect(publishRetired.status).toBe('document_retired');
  });

  it('batches content metadata reads and overlaps independent handoff reads', async () => {
    const { store } = memoryStore();
    const ownerId = `work-count-owner-${randomUUID()}`;
    const task = await createTask(db, store, ownerId, prdDrivenWorkflow, [
      { id: 'A' },
      { id: 'B' },
    ]);
    const document = await createDocument(db, store, ownerId, task.id, {
      name: 'work-count.md',
      role: 'contract',
      content: 'work-count content bytes',
    });
    const publication = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: document.currentRevision.id },
    });
    if (publication.status !== 'applied') throw new Error('Expected applied publication');
    const accepted = await acceptKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publication.response.id,
      idempotencyKey: `accept-${randomUUID()}`,
      input: { expectedVersion: 0 },
    });
    if (accepted.status !== 'applied') throw new Error('Expected applied acceptance');
    const handoff = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'work-count summary',
        notes: 'work-count notes',
        outputPublicationIds: [publication.response.id],
      },
    });
    if (handoff.status !== 'applied') throw new Error('Expected applied handoff');

    if (!pool) throw new Error('Expected handoff test PostgreSQL pool');
    const tracker = createWorkTracker(pool, store);
    try {
      const detail = await tracker.measure(() =>
        getKFactoryHandoff(db, tracker.store, ownerId, task.id, handoff.response.id)
      );
      expect(detail.result?.currentRevision.summary).toBe('work-count summary');
      expect(detail.result?.currentRevision.notes).toBe('work-count notes');
      expect(detail.result?.currentRevision.outputs.map(output => output.id)).toEqual([
        publication.response.id,
      ]);
      expect(detail.queries).toBe(6);
      expect(detail.blobReads).toBe(2);
      expect(detail.maxActive).toBeGreaterThan(1);

      const revision = await tracker.measure(() =>
        getKFactoryHandoffRevision(
          db,
          tracker.store,
          ownerId,
          task.id,
          handoff.response.id,
          handoff.response.currentRevision.id
        )
      );
      expect(revision.result?.summary).toBe('work-count summary');
      expect(revision.result?.notes).toBe('work-count notes');
      expect(revision.result?.outputs.map(output => output.id)).toEqual([publication.response.id]);
      expect(revision.queries).toBe(5);
      expect(revision.blobReads).toBe(2);
      expect(revision.maxActive).toBeGreaterThan(1);
    } finally {
      tracker.restore();
    }
  });

  it('denies wrong producer, foreign task, foreign owner and unverified attempts', async () => {
    const { store } = memoryStore();
    const ownerId = `deny-owner-${randomUUID()}`;
    const otherOwnerId = `deny-other-${randomUUID()}`;
    const task = await createTask(db, store, ownerId, prdDrivenWorkflow);
    const otherTask = await createTask(db, store, ownerId, prdDrivenWorkflow);
    const foreignTask = await createTask(db, store, otherOwnerId, prdDrivenWorkflow);

    const unitDocument = await createDocument(db, store, ownerId, task.id, {
      name: 'unit/contract.md',
      unitId: 'A',
      role: 'contract',
      content: 'unit contract',
    });
    const taskDocument = await createDocument(db, store, ownerId, task.id, {
      name: 'shared/contract.md',
      role: 'contract',
      content: 'shared contract',
    });
    const foreignDocument = await createDocument(db, store, ownerId, otherTask.id, {
      name: 'other/contract.md',
      role: 'contract',
      content: 'other contract',
    });
    const foreignOwnerDocument = await createDocument(db, store, otherOwnerId, foreignTask.id, {
      name: 'foreign/contract.md',
      role: 'contract',
      content: 'foreign contract',
    });

    const wrongUnitProducer = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'B', documentRevisionId: unitDocument.currentRevision.id },
    });
    expect(wrongUnitProducer.status).toBe('wrong_producer');

    const sharedPublication = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: taskDocument.currentRevision.id },
    });
    if (sharedPublication.status !== 'applied') throw new Error('Expected applied publication');
    const wrongSharedProducer = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'B', documentRevisionId: taskDocument.currentRevision.id },
    });
    expect(wrongSharedProducer.status).toBe('wrong_producer');

    const foreignTaskPublish = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: foreignDocument.currentRevision.id },
    });
    expect(foreignTaskPublish.status).toBe('not_found');

    const foreignOwnerPublish = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: {
        producerUnitId: 'A',
        documentRevisionId: foreignOwnerDocument.currentRevision.id,
      },
    });
    expect(foreignOwnerPublish.status).toBe('not_found');

    const unknownUnitPublish = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'missing', documentRevisionId: taskDocument.currentRevision.id },
    });
    expect(unknownUnitPublish.status).toBe('invalid_request');

    const otherTaskPublication = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: otherTask.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: foreignDocument.currentRevision.id },
    });
    if (otherTaskPublication.status !== 'applied') {
      throw new Error('Expected applied other-task publication');
    }

    const handoffWrongProducer = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'B',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'summary',
        notes: 'notes',
        outputPublicationIds: [sharedPublication.response.id],
      },
    });
    expect(handoffWrongProducer.status).toBe('wrong_producer');

    const handoffForeignTask = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'summary',
        notes: 'notes',
        outputPublicationIds: [otherTaskPublication.response.id],
      },
    });
    expect(handoffForeignTask.status).toBe('not_found');

    const handoffUnverified = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'attempt',
        summary: 'summary',
        notes: 'notes',
        attemptId: 'attempt-1',
      },
    });
    expect(handoffUnverified.status).toBe('unverified_attempt');

    const handoffOk = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'summary',
        notes: 'notes',
      },
    });
    if (handoffOk.status !== 'applied') throw new Error('Expected applied handoff');

    const pinUnverified = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: sharedPublication.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: {
        consumerUnitId: 'B',
        expectedConsumptionVersion: 0,
        attemptId: 'attempt-1',
      },
    });
    expect(pinUnverified.status).toBe('unverified_attempt');

    const pinForeignTask = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: otherTaskPublication.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    expect(pinForeignTask.status).toBe('not_found');

    const pin = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: sharedPublication.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    if (pin.status !== 'applied') throw new Error('Expected applied pin');
    const staleRepin = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: sharedPublication.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    expect(staleRepin.status).toBe('stale_version');

    const secondPublication = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: taskDocument.currentRevision.id },
    });
    if (secondPublication.status !== 'applied') throw new Error('Expected second publication');
    const ackCurrent = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pin.response.id,
      idempotencyKey: `ack-${randomUUID()}`,
      input: {
        publicationId: sharedPublication.response.id,
        expectedConsumptionVersion: 1,
      },
    });
    expect(ackCurrent.status).toBe('already_current');
    const otherDocumentPublication = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: unitDocument.currentRevision.id },
    });
    if (otherDocumentPublication.status !== 'applied') {
      throw new Error('Expected unit document publication');
    }
    const ackWrongDocument = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pin.response.id,
      idempotencyKey: `ack-${randomUUID()}`,
      input: {
        publicationId: otherDocumentPublication.response.id,
        expectedConsumptionVersion: 1,
      },
    });
    expect(ackWrongDocument.status).toBe('invalid_request');

    const foreignOwnerViews = await Promise.all([
      getKFactoryArtifact(db, otherOwnerId, task.id, sharedPublication.response.id),
      getKFactoryHandoff(db, store, otherOwnerId, task.id, handoffOk.response.id),
      getKFactoryArtifactConsumption(db, otherOwnerId, task.id, pin.response.id),
      getKFactoryUnitDiscovery(db, otherOwnerId, task.id, 'A'),
      getKFactoryContextLink(db, otherOwnerId, task.id, randomUUID()),
      listKFactoryArtifacts(db, otherOwnerId, task.id),
      listKFactoryHandoffs(db, otherOwnerId, task.id),
      acceptKFactoryArtifact(db, {
        ownerId: otherOwnerId,
        taskId: task.id,
        publicationId: sharedPublication.response.id,
        idempotencyKey: `accept-${randomUUID()}`,
        input: { expectedVersion: 0 },
      }),
      acknowledgeKFactoryArtifactConsumption(db, {
        ownerId: otherOwnerId,
        taskId: task.id,
        consumptionId: pin.response.id,
        idempotencyKey: `ack-${randomUUID()}`,
        input: {
          publicationId: secondPublication.response.id,
          expectedConsumptionVersion: 1,
        },
      }),
    ]);
    expect(foreignOwnerViews[0]).toBeNull();
    expect(foreignOwnerViews[1]).toBeNull();
    expect(foreignOwnerViews[2]).toBeNull();
    expect(foreignOwnerViews[3]).toBeNull();
    expect(foreignOwnerViews[4]).toBeNull();
    expect(foreignOwnerViews[5]).toEqual({ status: 'not_found' });
    expect(foreignOwnerViews[6]).toEqual({ status: 'not_found' });
    expect(foreignOwnerViews[7]).toEqual({ status: 'not_found' });
    expect(foreignOwnerViews[8]).toEqual({ status: 'not_found' });

    const linkUnknownUnit = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'missing' },
    });
    expect(linkUnknownUnit.status).toBe('invalid_request');
    const linkForeignArtifact = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: {
        sourceUnitId: 'A',
        targetKind: 'artifact',
        targetPublicationId: otherTaskPublication.response.id,
      },
    });
    expect(linkForeignArtifact.status).toBe('not_found');
  });

  it('replays idempotent writes, rolls back stale and Blob-failed writes, and retains output references after retirement', async () => {
    const { store } = memoryStore();
    const ownerId = `idem-owner-${randomUUID()}`;
    const task = await createTask(db, store, ownerId, prdDrivenWorkflow);
    const document = await createDocument(db, store, ownerId, task.id, {
      name: 'deliverable.md',
      role: 'contract',
      content: 'output v1',
    });

    const publishKey = `publish-${randomUUID()}`;
    const publishInput = {
      producerUnitId: 'A',
      documentRevisionId: document.currentRevision.id,
    };
    const published = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: publishKey,
      input: publishInput,
    });
    if (published.status !== 'applied') throw new Error('Expected applied publication');
    const replayPublish = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: publishKey,
      input: publishInput,
    });
    expect(replayPublish.status).toBe('replayed');
    if (replayPublish.status === 'replayed') {
      expect(replayPublish.response).toEqual(published.response);
    }
    const conflictPublish = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: publishKey,
      input: { producerUnitId: 'A', documentRevisionId: randomUUID() },
    });
    expect(conflictPublish.status).toBe('conflict');
    const artifactsAfterReplay = await listKFactoryArtifacts(db, ownerId, task.id);
    expect(artifactsAfterReplay.status).toBe('ok');
    if (artifactsAfterReplay.status === 'ok') {
      expect(artifactsAfterReplay.artifacts).toHaveLength(1);
    }

    const acceptKey = `accept-${randomUUID()}`;
    const accepted = await acceptKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: published.response.id,
      idempotencyKey: acceptKey,
      input: { expectedVersion: 0 },
    });
    if (accepted.status !== 'applied') throw new Error('Expected applied acceptance');
    const replayAccept = await acceptKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: published.response.id,
      idempotencyKey: acceptKey,
      input: { expectedVersion: 0 },
    });
    expect(replayAccept.status).toBe('replayed');

    const consumeKey = `consume-${randomUUID()}`;
    const pin = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: published.response.id,
      idempotencyKey: consumeKey,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    if (pin.status !== 'applied') throw new Error('Expected applied pin');
    const replayPin = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: published.response.id,
      idempotencyKey: consumeKey,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    expect(replayPin.status).toBe('replayed');

    const revised = await reviseDocument(db, store, ownerId, task.id, document.id, 1, 'output v2');
    const publicationV2 = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: revised.currentRevision.id },
    });
    if (publicationV2.status !== 'applied') throw new Error('Expected applied v2 publication');

    const ackKey = `ack-${randomUUID()}`;
    const ackInput = {
      publicationId: publicationV2.response.id,
      expectedConsumptionVersion: 1,
    };
    const ack = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pin.response.id,
      idempotencyKey: ackKey,
      input: ackInput,
    });
    if (ack.status !== 'applied') throw new Error('Expected applied acknowledgment');
    const replayAck = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pin.response.id,
      idempotencyKey: ackKey,
      input: ackInput,
    });
    expect(replayAck.status).toBe('replayed');

    const handoffKey = `handoff-${randomUUID()}`;
    const handoffInput = {
      unitId: 'A',
      expectedVersion: 0,
      kind: 'intermediate' as const,
      summary: 'secret summary text',
      notes: 'secret notes text',
      outputPublicationIds: [published.response.id],
    };
    const handoff = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: handoffKey,
      input: handoffInput,
    });
    if (handoff.status !== 'applied') throw new Error('Expected applied handoff');
    const replayHandoff = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: handoffKey,
      input: handoffInput,
    });
    expect(replayHandoff.status).toBe('replayed');
    const conflictHandoff = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: handoffKey,
      input: { ...handoffInput, summary: 'different secret summary' },
    });
    expect(conflictHandoff.status).toBe('conflict');

    const linkKey = `link-${randomUUID()}`;
    const linkInput = { sourceUnitId: 'A', targetKind: 'unit' as const, targetUnitId: 'B' };
    const link = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: linkKey,
      input: linkInput,
    });
    if (link.status !== 'applied') throw new Error('Expected applied link');
    const replayLink = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: linkKey,
      input: linkInput,
    });
    expect(replayLink.status).toBe('replayed');

    const journalBeforeReplay = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: task.id,
      limit: 100,
    });
    await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: publishKey,
      input: publishInput,
    });
    await acceptKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: published.response.id,
      idempotencyKey: acceptKey,
      input: { expectedVersion: 0 },
    });
    const journalAfterReplay = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: task.id,
      limit: 100,
    });
    expect(journalAfterReplay.entries).toHaveLength(journalBeforeReplay.entries.length);
    expect(journalAfterReplay.entries.map(entry => entry.action).sort()).toEqual(
      expect.arrayContaining([
        'publish_artifact',
        'accept_artifact',
        'record_consumption',
        'acknowledge_consumption',
        'publish_handoff',
        'create_context_link',
      ])
    );
    const journalText = JSON.stringify(journalAfterReplay);
    expect(journalText).not.toContain('secret summary text');
    expect(journalText).not.toContain('secret notes text');
    const idempotencyRows = await db.execute(
      `select response::text as response from factory.idempotency_records where owner_id = '${ownerId}'`
    );
    const idempotencyText = JSON.stringify(idempotencyRows.rows);
    expect(idempotencyText).not.toContain('secret summary text');
    expect(idempotencyText).not.toContain('secret notes text');

    const failingStore = memoryStore({ failPutText: 'notes that fail blob put' }).store;
    const handoffRowsBefore = await db
      .select({ id: handoffs.id })
      .from(handoffs)
      .where(eq(handoffs.ownerId, ownerId));
    const revisionRowsBefore = await db
      .select({ id: handoffRevisions.id })
      .from(handoffRevisions)
      .where(eq(handoffRevisions.taskId, task.id));
    await expect(
      publishKFactoryHandoff(db, failingStore, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `handoff-${randomUUID()}`,
        input: {
          unitId: 'B',
          expectedVersion: 0,
          kind: 'intermediate',
          summary: 'summary that stages before failure',
          notes: 'notes that fail blob put',
        },
      })
    ).rejects.toThrow('Blob write confirmation failed');
    expect(
      await db.select({ id: handoffs.id }).from(handoffs).where(eq(handoffs.ownerId, ownerId))
    ).toHaveLength(handoffRowsBefore.length);
    expect(
      await db
        .select({ id: handoffRevisions.id })
        .from(handoffRevisions)
        .where(eq(handoffRevisions.taskId, task.id))
    ).toHaveLength(revisionRowsBefore.length);
    expect(await pendingContentCount(db, ownerId)).toBe(0);

    const { store: concurrentStore, objects: concurrentObjects } = memoryStore();
    const handoffTextA = 'concurrent A handoff summary';
    const handoffTextB = 'concurrent B handoff summary';
    const concurrent = await Promise.all([
      publishKFactoryHandoff(db, concurrentStore, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `handoff-${randomUUID()}`,
        input: {
          unitId: 'C',
          expectedVersion: 0,
          kind: 'intermediate',
          summary: handoffTextA,
          notes: 'concurrent A notes',
        },
      }),
      publishKFactoryHandoff(db, concurrentStore, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `handoff-${randomUUID()}`,
        input: {
          unitId: 'C',
          expectedVersion: 0,
          kind: 'intermediate',
          summary: handoffTextB,
          notes: 'concurrent B notes',
        },
      }),
    ]);
    const concurrentStatuses = concurrent.map(result => result.status).sort();
    expect(concurrentStatuses).toEqual(['applied', 'stale_version']);
    const unitCHandoffs = await db
      .select({ id: handoffs.id })
      .from(handoffs)
      .where(eq(handoffs.ownerId, ownerId));
    expect(unitCHandoffs).toHaveLength(2);
    const objectsAfterConcurrent = [...concurrentObjects.values()];
    expect(
      objectsAfterConcurrent.filter(text => text === handoffTextA || text === handoffTextB)
    ).toHaveLength(1);
    expect(await pendingContentCount(db, ownerId)).toBe(0);

    const retire = await retireKFactoryDocument(db, {
      ownerId,
      taskId: task.id,
      documentId: document.id,
      idempotencyKey: `retire-${randomUUID()}`,
      input: { expectedVersion: 2 },
    });
    if (retire.status !== 'applied') throw new Error('Expected retirement');
    const retainedHandoff = await getKFactoryHandoff(
      db,
      store,
      ownerId,
      task.id,
      handoff.response.id
    );
    expect(retainedHandoff?.currentRevision.outputs[0]).toMatchObject({
      id: published.response.id,
      documentId: document.id,
      revision: { id: document.currentRevision.id },
      documentRetiredAt: expect.any(String),
    });
    expect(
      await downloadText(db, store, ownerId, task.id, document.id, document.currentRevision.id)
    ).toBe('output v1');
    expect(await getKFactoryArtifact(db, ownerId, task.id, published.response.id)).not.toBeNull();
  });

  it('supports cursor pagination, unit discovery and condition evaluator reads', async () => {
    const { store } = memoryStore();
    const ownerId = `discovery-owner-${randomUUID()}`;
    const task = await createTask(db, store, ownerId, prdDrivenWorkflow, [
      { id: 'A' },
      {
        id: 'B',
        conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
      },
      { id: 'C' },
    ]);

    expect(
      await readKFactoryHandoffPresence(db, {
        ownerId,
        taskId: task.id,
        unitId: 'A',
        kind: 'intermediate',
      })
    ).toEqual({
      satisfies: false,
      handoffId: null,
      revisionId: null,
      revisionVersion: null,
      kind: null,
    });
    expect(
      await readKFactoryHandoffPresence(db, {
        ownerId,
        taskId: task.id,
        unitId: 'A',
        kind: 'intermediate',
      })
    ).not.toBeNull();
    expect(
      await readKFactoryHandoffPresence(db, {
        ownerId,
        taskId: randomUUID(),
        unitId: 'A',
        kind: 'intermediate',
      })
    ).toBeNull();
    expect(
      await readKFactoryHandoffPresence(db, {
        ownerId,
        taskId: task.id,
        unitId: 'missing',
        kind: 'intermediate',
      })
    ).toBeNull();

    const document = await createDocument(db, store, ownerId, task.id, {
      name: 'contract.md',
      unitId: 'A',
      role: 'contract',
      content: 'accepted contract bytes',
    });
    expect(
      await readKFactoryArtifactAcceptance(db, {
        ownerId,
        taskId: task.id,
        role: 'contract',
      })
    ).toEqual({
      satisfies: false,
      role: 'contract',
      latestPublicationId: null,
      latestPublicationVersion: null,
      latestPublicationAccepted: false,
      acceptedPublicationId: null,
      acceptedPublicationVersion: null,
      acceptedDocumentRevisionId: null,
      acceptanceVersion: null,
      acceptedAt: null,
    });

    const publicationV1 = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: document.currentRevision.id },
    });
    if (publicationV1.status !== 'applied') throw new Error('Expected applied publication v1');
    const acceptedV1 = await acceptKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `accept-${randomUUID()}`,
      input: { expectedVersion: 0 },
    });
    if (acceptedV1.status !== 'applied') throw new Error('Expected applied acceptance v1');

    const handoffV1 = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'discovery summary one',
        notes: 'discovery notes one',
        outputPublicationIds: [publicationV1.response.id],
      },
    });
    if (handoffV1.status !== 'applied') throw new Error('Expected handoff v1');
    const presence = await readKFactoryHandoffPresence(db, {
      ownerId,
      taskId: task.id,
      unitId: 'A',
      kind: 'intermediate',
    });
    expect(presence).toMatchObject({
      satisfies: true,
      handoffId: handoffV1.response.id,
      revisionVersion: 1,
      kind: 'intermediate',
    });
    expect(
      await readKFactoryHandoffPresence(db, {
        ownerId,
        taskId: task.id,
        unitId: 'A',
        kind: 'final',
      })
    ).toMatchObject({
      satisfies: false,
      handoffId: handoffV1.response.id,
      revisionVersion: 1,
      kind: 'intermediate',
    });

    const revised = await reviseDocument(
      db,
      store,
      ownerId,
      task.id,
      document.id,
      1,
      'pending contract bytes'
    );
    const publicationV2 = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: revised.currentRevision.id },
    });
    if (publicationV2.status !== 'applied') throw new Error('Expected publication v2');
    const pendingAcceptance = await readKFactoryArtifactAcceptance(db, {
      ownerId,
      taskId: task.id,
      role: 'contract',
    });
    expect(pendingAcceptance).toMatchObject({
      satisfies: true,
      latestPublicationId: publicationV2.response.id,
      latestPublicationVersion: 2,
      latestPublicationAccepted: false,
      acceptedPublicationId: publicationV1.response.id,
      acceptedPublicationVersion: 1,
      acceptedDocumentRevisionId: document.currentRevision.id,
    });

    const handoffV2 = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 1,
        kind: 'final',
        summary: 'discovery summary two',
        notes: 'discovery notes two',
        outputPublicationIds: [publicationV2.response.id],
      },
    });
    if (handoffV2.status !== 'applied') throw new Error('Expected handoff v2');
    expect(
      await readKFactoryHandoffPresence(db, {
        ownerId,
        taskId: task.id,
        unitId: 'A',
        kind: 'final',
      })
    ).toMatchObject({
      satisfies: true,
      handoffId: handoffV1.response.id,
      revisionVersion: 2,
      kind: 'final',
    });
    expect(
      await readKFactoryHandoffPresence(db, {
        ownerId,
        taskId: task.id,
        unitId: 'A',
        kind: 'intermediate',
      })
    ).toMatchObject({
      satisfies: false,
      revisionVersion: 2,
      kind: 'final',
    });

    const acceptedV2 = await acceptKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV2.response.id,
      idempotencyKey: `accept-${randomUUID()}`,
      input: { expectedVersion: 0 },
    });
    if (acceptedV2.status !== 'applied') throw new Error('Expected acceptance v2');
    expect(
      await readKFactoryArtifactAcceptance(db, {
        ownerId,
        taskId: task.id,
        role: 'contract',
      })
    ).toMatchObject({
      satisfies: true,
      latestPublicationId: publicationV2.response.id,
      latestPublicationAccepted: true,
      acceptedPublicationId: publicationV2.response.id,
      acceptedPublicationVersion: 2,
    });
    const withdrawV2 = await withdrawKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV2.response.id,
      idempotencyKey: `withdraw-${randomUUID()}`,
      input: { expectedVersion: 1 },
    });
    if (withdrawV2.status !== 'applied') throw new Error('Expected withdrawal v2');
    expect(
      await readKFactoryArtifactAcceptance(db, {
        ownerId,
        taskId: task.id,
        role: 'contract',
      })
    ).toMatchObject({
      satisfies: true,
      acceptedPublicationId: publicationV1.response.id,
      acceptedPublicationVersion: 1,
    });
    const withdrawV1 = await withdrawKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `withdraw-${randomUUID()}`,
      input: { expectedVersion: 1 },
    });
    if (withdrawV1.status !== 'applied') throw new Error('Expected withdrawal v1');
    expect(
      await readKFactoryArtifactAcceptance(db, {
        ownerId,
        taskId: task.id,
        role: 'contract',
      })
    ).toMatchObject({
      satisfies: false,
      latestPublicationId: publicationV2.response.id,
      acceptedPublicationId: null,
    });

    const discovery = await getKFactoryUnitDiscovery(db, ownerId, task.id, 'B');
    expect(discovery?.unitId).toBe('B');
    expect(discovery?.dependencies).toHaveLength(1);
    expect(discovery?.dependencies[0]).toMatchObject({
      unitId: 'A',
      expectedState: 'done',
    });
    expect(discovery?.dependencies[0]?.handoff?.id).toBe(handoffV1.response.id);
    expect(discovery?.dependencies[0]?.handoff?.currentRevision.kind).toBe('final');
    expect(discovery?.dependencies[0]?.outputs.map(output => output.id)).toEqual([
      publicationV2.response.id,
    ]);
    expect(discovery?.unitResults.map(unit => unit.unitId)).toEqual(['A', 'B', 'C']);
    expect(discovery?.unitResults.find(unit => unit.unitId === 'B')?.handoff).toBeNull();
    expect(JSON.stringify(discovery)).not.toContain('discovery summary one');
    expect(JSON.stringify(discovery)).not.toContain('discovery notes two');

    const discoveryA = await getKFactoryUnitDiscovery(db, ownerId, task.id, 'A');
    expect(discoveryA?.handoff?.currentRevision.version).toBe(2);
    expect(discoveryA?.revisions.map(revision => revision.version)).toEqual([1, 2]);
    expect(JSON.stringify(discoveryA)).not.toContain('discovery summary two');

    const handoffC = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'C',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'discovery summary C',
        notes: 'discovery notes C',
      },
    });
    if (handoffC.status !== 'applied') throw new Error('Expected handoff C');
    const handoffsPage1 = await listKFactoryHandoffs(db, ownerId, task.id, { limit: 1 });
    expect(handoffsPage1.status).toBe('ok');
    if (handoffsPage1.status === 'ok') {
      expect(handoffsPage1.handoffs).toHaveLength(1);
      expect(handoffsPage1.nextCursor).toBe(handoffsPage1.handoffs[0]?.id);
      if (handoffsPage1.nextCursor) {
        const handoffsPage2 = await listKFactoryHandoffs(db, ownerId, task.id, {
          limit: 1,
          cursor: handoffsPage1.nextCursor,
        });
        expect(handoffsPage2.status).toBe('ok');
        if (handoffsPage2.status === 'ok') {
          expect(handoffsPage2.handoffs).toHaveLength(1);
          expect(handoffsPage2.handoffs[0]?.id).not.toBe(handoffsPage1.handoffs[0]?.id);
        }
      }
    }
    const artifactPage1 = await listKFactoryArtifacts(db, ownerId, task.id, { limit: 1 });
    expect(artifactPage1.status).toBe('ok');
    if (artifactPage1.status === 'ok' && artifactPage1.nextCursor) {
      const artifactPage2 = await listKFactoryArtifacts(db, ownerId, task.id, {
        limit: 1,
        cursor: artifactPage1.nextCursor,
      });
      expect(artifactPage2.status).toBe('ok');
      if (artifactPage2.status === 'ok') {
        expect(artifactPage2.artifacts).toHaveLength(1);
        expect(artifactPage2.artifacts[0]?.id).not.toBe(artifactPage1.artifacts[0]?.id);
      }
    }
    await expect(
      listKFactoryArtifacts(db, ownerId, task.id, { cursor: 'not-a-uuid', limit: 1 })
    ).rejects.toThrow(KFactoryArtifactCursorError);
    await expect(
      listKFactoryArtifacts(db, ownerId, task.id, {
        consumerUnitId: 'C',
        cursor: 'not-a-uuid',
        limit: 1,
      })
    ).rejects.toThrow(KFactoryArtifactCursorError);
    await expect(
      listKFactoryArtifacts(db, ownerId, task.id, {
        consumerUnitId: 'C',
        cursor: randomUUID(),
        limit: 1,
      })
    ).rejects.toThrow(KFactoryArtifactCursorError);
    await expect(
      listKFactoryArtifacts(db, ownerId, task.id, { consumerUnitId: 'C' })
    ).resolves.toEqual({ status: 'ok', artifacts: [], nextCursor: null });
    await expect(
      listKFactoryHandoffs(db, ownerId, task.id, { cursor: 'not-a-uuid', limit: 1 })
    ).rejects.toThrow(KFactoryHandoffCursorError);

    const link1 = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' },
    });
    const link2 = await createKFactoryContextLink(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `link-${randomUUID()}`,
      input: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'C' },
    });
    if (link1.status !== 'applied' || link2.status !== 'applied') {
      throw new Error('Expected applied links');
    }
    const linkPage1 = await listKFactoryContextLinks(db, ownerId, task.id, { limit: 1 });
    expect(linkPage1.status).toBe('ok');
    if (linkPage1.status === 'ok') {
      expect(linkPage1.contextLinks).toHaveLength(1);
      expect(linkPage1.nextCursor).toBe(linkPage1.contextLinks[0]?.id);
    }
    const consumptionPin = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    expect(consumptionPin.status).toBe('applied');
    const consumptionPinC = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'C', expectedConsumptionVersion: 0 },
    });
    expect(consumptionPinC.status).toBe('applied');
    const consumptionPage1 = await listKFactoryArtifactConsumptions(db, ownerId, task.id, {
      limit: 1,
    });
    expect(consumptionPage1.status).toBe('ok');
    if (consumptionPage1.status === 'ok') {
      expect(consumptionPage1.consumptions).toHaveLength(1);
      expect(consumptionPage1.nextCursor).toBe(consumptionPage1.consumptions[0]?.id);
      if (consumptionPage1.nextCursor) {
        const consumptionPage2 = await listKFactoryArtifactConsumptions(db, ownerId, task.id, {
          limit: 1,
          cursor: consumptionPage1.nextCursor,
        });
        expect(consumptionPage2.status).toBe('ok');
        if (consumptionPage2.status === 'ok') {
          expect(consumptionPage2.consumptions).toHaveLength(1);
          expect(consumptionPage2.consumptions[0]?.id).not.toBe(
            consumptionPage1.consumptions[0]?.id
          );
        }
      }
    }
  });

  it('optimized acknowledgment supersedes duplicate reads with bounded locked validation and preserves conflicts', async () => {
    const { store } = memoryStore();
    const ownerId = `ack-opt-owner-${randomUUID()}`;
    const otherOwnerId = `ack-opt-other-${randomUUID()}`;
    const task = await createTask(db, store, ownerId, prdDrivenWorkflow);
    const document = await createDocument(db, store, ownerId, task.id, {
      name: 'contracts/ack-contract.md',
      role: 'contract',
      content: 'ack contract v1',
    });
    const publish = async (documentRevisionId: string) => {
      const result = await publishKFactoryArtifact(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `ack-publish-${randomUUID()}`,
        input: { producerUnitId: 'A', documentRevisionId },
      });
      if (result.status !== 'applied') {
        throw new Error(`Expected applied publication (${result.status})`);
      }
      return result.response;
    };
    const publicationV1 = await publish(document.currentRevision.id);
    const pinB = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.id,
      idempotencyKey: `ack-consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    if (pinB.status !== 'applied') throw new Error('Expected applied consumption');
    const revised = await reviseDocument(
      db,
      store,
      ownerId,
      task.id,
      document.id,
      1,
      'ack contract v2'
    );
    const publicationV2 = await publish(revised.currentRevision.id);
    const otherDocument = await createDocument(db, store, ownerId, task.id, {
      name: 'contracts/ack-other.md',
      role: 'contract',
      content: 'other contract v1',
    });
    const otherPublication = await publish(otherDocument.currentRevision.id);

    const queries: string[] = [];
    const loggedDb = drizzle(pool!, {
      logger: {
        logQuery(query) {
          queries.push(query);
        },
      },
    });
    const ackKey = `ack-opt-${randomUUID()}`;
    const ackInput = {
      publicationId: publicationV2.id,
      expectedConsumptionVersion: 1,
    };
    const ack = await acknowledgeKFactoryArtifactConsumption(loggedDb, {
      ownerId,
      taskId: task.id,
      consumptionId: pinB.response.id,
      idempotencyKey: ackKey,
      input: ackInput,
    });
    expect(ack.status).toBe('applied');
    if (ack.status !== 'applied') throw new Error('Expected applied acknowledgment');
    expect(ack.response).toMatchObject({
      taskId: task.id,
      consumptionId: pinB.response.id,
      consumerUnitId: 'B',
      publicationId: publicationV2.id,
      publicationVersion: 2,
      documentId: document.id,
      documentRevisionId: revised.currentRevision.id,
      actor: ownerId,
    });
    expect(queries.some(query => query.includes('task_revision_units'))).toBe(false);
    expect(queries.some(query => query.includes('task_revisions'))).toBe(false);
    expect(queries.some(query => query.includes('configuration_revisions'))).toBe(false);
    expect(
      queries.filter(query => query.includes('artifact_consumptions')).length
    ).toBeLessThanOrEqual(2);
    expect(
      queries.filter(query => query.includes('artifact_publications')).length
    ).toBeLessThanOrEqual(2);

    const journal = await readKFactoryJournalPage(db, {
      ownerId,
      taskId: task.id,
      limit: 100,
    });
    expect(journal.entries.find(entry => entry.action === 'acknowledge_consumption')).toMatchObject(
      {
        target: `artifact_consumption:${pinB.response.id}`,
        outcome: 'accepted',
        documentId: document.id,
        documentRevisionId: revised.currentRevision.id,
        version: 2,
      }
    );

    expect(
      await acknowledgeKFactoryArtifactConsumption(db, {
        ownerId: otherOwnerId,
        taskId: task.id,
        consumptionId: pinB.response.id,
        idempotencyKey: `ack-foreign-${randomUUID()}`,
        input: ackInput,
      })
    ).toEqual({ status: 'not_found' });
    expect(
      await acknowledgeKFactoryArtifactConsumption(db, {
        ownerId,
        taskId: task.id,
        consumptionId: pinB.response.id,
        idempotencyKey: ackKey,
        input: ackInput,
      })
    ).toEqual({ status: 'replayed', response: ack.response });
    expect(
      await acknowledgeKFactoryArtifactConsumption(db, {
        ownerId,
        taskId: task.id,
        consumptionId: pinB.response.id,
        idempotencyKey: ackKey,
        input: { publicationId: publicationV1.id, expectedConsumptionVersion: 1 },
      })
    ).toEqual({ status: 'conflict' });
    expect(
      await acknowledgeKFactoryArtifactConsumption(db, {
        ownerId,
        taskId: task.id,
        consumptionId: pinB.response.id,
        idempotencyKey: `ack-duplicate-${randomUUID()}`,
        input: ackInput,
      })
    ).toEqual({ status: 'already_acknowledged' });
    expect(
      await acknowledgeKFactoryArtifactConsumption(db, {
        ownerId,
        taskId: task.id,
        consumptionId: pinB.response.id,
        idempotencyKey: `ack-stale-${randomUUID()}`,
        input: { publicationId: publicationV2.id, expectedConsumptionVersion: 0 },
      })
    ).toEqual({ status: 'stale_version' });
    expect(
      await acknowledgeKFactoryArtifactConsumption(db, {
        ownerId,
        taskId: task.id,
        consumptionId: randomUUID(),
        idempotencyKey: `ack-missing-consumption-${randomUUID()}`,
        input: ackInput,
      })
    ).toEqual({ status: 'not_found' });

    const pinC = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.id,
      idempotencyKey: `ack-consume-c-${randomUUID()}`,
      input: { consumerUnitId: 'C', expectedConsumptionVersion: 0 },
    });
    if (pinC.status !== 'applied') throw new Error('Expected applied consumption for C');
    expect(
      await acknowledgeKFactoryArtifactConsumption(db, {
        ownerId,
        taskId: task.id,
        consumptionId: pinC.response.id,
        idempotencyKey: `ack-missing-publication-${randomUUID()}`,
        input: { publicationId: randomUUID(), expectedConsumptionVersion: 1 },
      })
    ).toEqual({ status: 'not_found' });
    expect(
      await acknowledgeKFactoryArtifactConsumption(db, {
        ownerId,
        taskId: task.id,
        consumptionId: pinC.response.id,
        idempotencyKey: `ack-other-document-${randomUUID()}`,
        input: { publicationId: otherPublication.id, expectedConsumptionVersion: 1 },
      })
    ).toEqual({ status: 'invalid_request' });

    const pinB2 = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV2.id,
      idempotencyKey: `ack-consume-b2-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 1 },
    });
    if (pinB2.status !== 'applied') throw new Error('Expected applied consumption B2');
    expect(
      await acknowledgeKFactoryArtifactConsumption(db, {
        ownerId,
        taskId: task.id,
        consumptionId: pinB2.response.id,
        idempotencyKey: `ack-already-current-${randomUUID()}`,
        input: { publicationId: publicationV2.id, expectedConsumptionVersion: 2 },
      })
    ).toEqual({ status: 'already_current' });

    const pinC2 = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV2.id,
      idempotencyKey: `ack-consume-c2-${randomUUID()}`,
      input: { consumerUnitId: 'C', expectedConsumptionVersion: 1 },
    });
    if (pinC2.status !== 'applied') throw new Error('Expected applied consumption C2');
    expect(
      await acknowledgeKFactoryArtifactConsumption(db, {
        ownerId,
        taskId: task.id,
        consumptionId: pinC2.response.id,
        idempotencyKey: `ack-older-publication-${randomUUID()}`,
        input: { publicationId: publicationV1.id, expectedConsumptionVersion: 2 },
      })
    ).toEqual({ status: 'invalid_request' });
  });

  it('discovers units with one unit scan, no workflow read and concurrent independent queries', async () => {
    const { store } = memoryStore();
    const ownerId = `discovery-plan-owner-${randomUUID()}`;
    const task = await createTask(db, store, ownerId, prdDrivenWorkflow, [
      { id: 'A' },
      { id: 'B' },
      { id: 'C' },
    ]);
    const published = await publishKFactoryHandoff(db, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'A',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'discovery structural summary',
        notes: 'discovery structural notes',
      },
    });
    if (published.status !== 'applied') throw new Error('Expected applied handoff');

    const observer = observePoolQueries(pool!, 15);
    let discovery: Awaited<ReturnType<typeof getKFactoryUnitDiscovery>>;
    try {
      discovery = await getKFactoryUnitDiscovery(db, ownerId, task.id, 'A');
    } finally {
      observer.restore();
    }

    expect(discovery?.handoff?.id).toBe(published.response.id);
    expect(discovery?.revisions.map(revision => revision.version)).toEqual([1]);
    expect(discovery?.unitResults.map(unit => unit.unitId)).toEqual(['A', 'B', 'C']);

    const queries = observer.queries;
    expect(queries).toHaveLength(8);
    expect(queries.filter(query => /task_revision_units/i.test(query.sql))).toHaveLength(1);
    expect(
      queries.some(query => /\bconfigurations\b|\bconfiguration_revisions\b/i.test(query.sql))
    ).toBe(false);

    const conditionsQuery = queries.find(query =>
      query.sql.includes('task_revision_unit_conditions')
    );
    const handoffsQuery = queries.find(query =>
      /from\s+(?:"factory"\.)?"handoffs"/.test(query.sql)
    );
    const referencesQuery = queries.find(query => query.sql.includes('artifact_publications'));
    expect(conditionsQuery).toBeDefined();
    expect(handoffsQuery).toBeDefined();
    expect(referencesQuery).toBeDefined();
    expect(queriesOverlap(conditionsQuery!, handoffsQuery!)).toBe(true);
    expect(queriesOverlap(conditionsQuery!, referencesQuery!)).toBe(true);
    expect(queriesOverlap(handoffsQuery!, referencesQuery!)).toBe(true);

    const revisionRowsQuery = queries.find(query =>
      /from\s+(?:"factory"\.)?"handoff_revisions"/.test(query.sql)
    );
    const outputQueries = queries.filter(query => query.sql.includes('handoff_revision_outputs'));
    expect(revisionRowsQuery).toBeDefined();
    expect(outputQueries).toHaveLength(2);
    expect(queriesOverlap(outputQueries[0]!, revisionRowsQuery!)).toBe(true);

    expect(await getKFactoryUnitDiscovery(db, `foreign-${randomUUID()}`, task.id, 'A')).toBeNull();
    expect(await getKFactoryUnitDiscovery(db, ownerId, task.id, 'missing')).toBeNull();
    expect(await getKFactoryUnitDiscovery(db, ownerId, randomUUID(), 'A')).toBeNull();
  });

  it('batched handoff output links and content publication preserve ordered readback, replay and rollback', async () => {
    const { store } = memoryStore();
    const ownerId = `batched-owner-${randomUUID()}`;
    const task = await createTask(db, store, ownerId, prdDrivenWorkflow);
    const publications: Array<{ id: string; documentId: string; revisionId: string }> = [];
    for (const name of ['first.md', 'second.md', 'third.md']) {
      const document = await createDocument(db, store, ownerId, task.id, {
        name,
        content: `content for ${name}`,
      });
      const publication = await publishKFactoryArtifact(db, {
        ownerId,
        taskId: task.id,
        idempotencyKey: `publish-${randomUUID()}`,
        input: { producerUnitId: 'A', documentRevisionId: document.currentRevision.id },
      });
      if (publication.status !== 'applied') throw new Error('Expected applied publication');
      publications.push({
        id: publication.response.id,
        documentId: document.id,
        revisionId: document.currentRevision.id,
      });
    }
    const [first, second, third] = publications;
    if (!first || !second || !third) throw new Error('Expected three publications');
    const orderedIds = [third.id, first.id, second.id];
    const statements: string[] = [];
    const countingDb = drizzle(pool!, {
      logger: {
        logQuery: (query: string) => {
          statements.push(query);
        },
      },
    });
    const handoffKey = `handoff-${randomUUID()}`;
    const handoffInput = {
      unitId: 'A',
      expectedVersion: 0,
      kind: 'final' as const,
      summary: 'batched handoff summary',
      notes: 'batched handoff notes',
      outputPublicationIds: orderedIds,
    };

    const published = await publishKFactoryHandoff(countingDb, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: handoffKey,
      input: handoffInput,
    });
    if (published.status !== 'applied') {
      throw new Error(`Expected applied handoff, got ${published.status}`);
    }
    expect(published.response.currentRevision.outputPublicationIds).toEqual(orderedIds);
    expect(countStatements(statements, /insert into "factory"\."handoff_revision_outputs"/i)).toBe(
      1
    );
    expect(countStatements(statements, /update "factory"\."content_versions"/i)).toBe(1);

    const revisionId = published.response.currentRevision.id;
    const outputRows = await db
      .select({
        position: handoffRevisionOutputs.position,
        publicationId: handoffRevisionOutputs.publicationId,
        documentId: handoffRevisionOutputs.documentId,
        documentRevisionId: handoffRevisionOutputs.documentRevisionId,
      })
      .from(handoffRevisionOutputs)
      .where(eq(handoffRevisionOutputs.revisionId, revisionId))
      .orderBy(asc(handoffRevisionOutputs.position));
    expect(outputRows).toEqual([
      {
        position: 0,
        publicationId: third.id,
        documentId: third.documentId,
        documentRevisionId: third.revisionId,
      },
      {
        position: 1,
        publicationId: first.id,
        documentId: first.documentId,
        documentRevisionId: first.revisionId,
      },
      {
        position: 2,
        publicationId: second.id,
        documentId: second.documentId,
        documentRevisionId: second.revisionId,
      },
    ]);

    const readBack = await getKFactoryHandoff(db, store, ownerId, task.id, published.response.id);
    expect(readBack?.currentRevision.summary).toBe('batched handoff summary');
    expect(readBack?.currentRevision.notes).toBe('batched handoff notes');
    expect(readBack?.currentRevision.outputPublicationIds).toEqual(orderedIds);
    expect(readBack?.currentRevision.outputs.map(output => output.id)).toEqual(orderedIds);
    expect(readBack?.currentRevision.outputs.map(output => output.documentId)).toEqual([
      third.documentId,
      first.documentId,
      second.documentId,
    ]);

    const listed = await listKFactoryHandoffs(db, ownerId, task.id);
    expect(listed).toEqual({
      status: 'ok',
      handoffs: [
        expect.objectContaining({
          id: published.response.id,
          currentRevision: expect.objectContaining({ outputPublicationIds: orderedIds }),
        }),
      ],
      nextCursor: null,
    });

    statements.length = 0;
    const replay = await publishKFactoryHandoff(countingDb, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: handoffKey,
      input: handoffInput,
    });
    expect(replay.status).toBe('replayed');
    if (replay.status === 'replayed') {
      expect(replay.response).toEqual(published.response);
    }
    expect(countStatements(statements, /insert into "factory"\."handoff_revision_outputs"/i)).toBe(
      0
    );
    expect(countStatements(statements, /update "factory"\."content_versions"/i)).toBe(0);

    const stale = await publishKFactoryHandoff(countingDb, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: { ...handoffInput, expectedVersion: 4, outputPublicationIds: [first.id] },
    });
    expect(stale.status).toBe('stale_version');
    const afterStale = await getKFactoryHandoff(db, store, ownerId, task.id, published.response.id);
    expect(afterStale?.currentRevision.id).toBe(revisionId);
    expect(afterStale?.revisions).toHaveLength(1);
    expect(afterStale?.currentRevision.outputPublicationIds).toEqual(orderedIds);

    statements.length = 0;
    const emptyOutputs = await publishKFactoryHandoff(countingDb, store, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `handoff-${randomUUID()}`,
      input: {
        unitId: 'B',
        expectedVersion: 0,
        kind: 'intermediate',
        summary: 'empty outputs summary',
        notes: 'empty outputs notes',
        outputPublicationIds: [],
      },
    });
    if (emptyOutputs.status !== 'applied') {
      throw new Error(`Expected applied handoff without outputs, got ${emptyOutputs.status}`);
    }
    expect(emptyOutputs.response.currentRevision.outputPublicationIds).toEqual([]);
    expect(countStatements(statements, /insert into "factory"\."handoff_revision_outputs"/i)).toBe(
      0
    );
    expect(countStatements(statements, /update "factory"\."content_versions"/i)).toBe(1);
    const emptyReadBack = await getKFactoryHandoff(
      db,
      store,
      ownerId,
      task.id,
      emptyOutputs.response.id
    );
    expect(emptyReadBack?.currentRevision.summary).toBe('empty outputs summary');
    expect(emptyReadBack?.currentRevision.notes).toBe('empty outputs notes');
    expect(emptyReadBack?.currentRevision.outputs).toEqual([]);
  });

  it('batches artifact consumers with bounded queries and overlapping publication and acceptance reads', async () => {
    const { store } = memoryStore();
    const ownerId = `handoff-owner-${randomUUID()}`;
    const task = await createTask(db, store, ownerId, prdDrivenWorkflow, [
      { id: 'A' },
      { id: 'B' },
      { id: 'C' },
    ]);

    const document = await createDocument(db, store, ownerId, task.id, {
      name: 'contracts/batch.md',
      role: 'contract',
      content: 'contract batch v1',
    });
    const publicationV1 = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: document.currentRevision.id },
    });
    if (publicationV1.status !== 'applied') throw new Error('Expected applied v1 publication');

    const pinB = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
    });
    const pinC = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'C', expectedConsumptionVersion: 0 },
    });
    if (pinB.status !== 'applied' || pinC.status !== 'applied') {
      throw new Error('Expected applied consumer pins');
    }
    const acceptedV1 = await acceptKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV1.response.id,
      idempotencyKey: `accept-${randomUUID()}`,
      input: { expectedVersion: 0 },
    });
    if (acceptedV1.status !== 'applied') throw new Error('Expected applied v1 acceptance');

    const revised = await reviseDocument(
      db,
      store,
      ownerId,
      task.id,
      document.id,
      1,
      'contract batch v2'
    );
    const publicationV2 = await publishKFactoryArtifact(db, {
      ownerId,
      taskId: task.id,
      idempotencyKey: `publish-${randomUUID()}`,
      input: { producerUnitId: 'A', documentRevisionId: revised.currentRevision.id },
    });
    if (publicationV2.status !== 'applied') throw new Error('Expected applied v2 publication');
    const acknowledged = await acknowledgeKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      consumptionId: pinB.response.id,
      idempotencyKey: `ack-${randomUUID()}`,
      input: {
        publicationId: publicationV2.response.id,
        expectedConsumptionVersion: 1,
      },
    });
    if (acknowledged.status !== 'applied') throw new Error('Expected applied acknowledgment');

    const missingPublicationId = randomUUID();
    queryTracker.reset();
    const batched = await getKFactoryArtifactConsumersBatch(db, ownerId, task.id, [
      publicationV1.response.id,
      publicationV2.response.id,
      publicationV2.response.id,
      missingPublicationId,
    ]);
    const stats = queryTracker.snapshot();
    expect(stats.count).toBeLessThanOrEqual(5);
    expect(stats.maxInFlight).toBeGreaterThanOrEqual(2);
    expect(stats.acceptanceOverlappedPublication).toBe(true);
    expect(batched.size).toBe(2);
    expect(batched.has(missingPublicationId)).toBe(false);
    const batchV1 = batched.get(publicationV1.response.id);
    const batchV2 = batched.get(publicationV2.response.id);
    expect(batchV1?.publication.acceptance).toMatchObject({
      accepted: true,
      status: 'accepted',
      version: 1,
    });
    expect(batchV2?.publication.acceptance).toMatchObject({
      accepted: false,
      status: 'pending',
      version: 0,
    });
    expect(batchV1?.affectedCount).toBe(0);
    expect(
      batchV1?.consumers.map(consumer => ({
        unit: consumer.consumerUnitId,
        relation: consumer.relation,
        requiredAction: consumer.requiredAction,
        acknowledged: consumer.acknowledged,
      }))
    ).toEqual([
      { unit: 'B', relation: 'current', requiredAction: 'none', acknowledged: false },
      { unit: 'C', relation: 'current', requiredAction: 'none', acknowledged: false },
    ]);
    expect(batchV2?.affectedCount).toBe(2);
    expect(batchV2?.consumers.map(consumer => consumer.consumerUnitId)).toEqual(['B', 'C']);
    expect(batchV2?.consumers[0]).toMatchObject({
      affected: true,
      relation: 'affected',
      requiredAction: 'revalidate',
      acknowledged: true,
      acknowledgment: { publicationId: publicationV2.response.id, publicationVersion: 2 },
      pinned: { publicationId: publicationV1.response.id, publicationVersion: 1 },
      target: { publicationId: publicationV2.response.id, publicationVersion: 2 },
    });
    expect(batchV2?.consumers[1]).toMatchObject({
      affected: true,
      relation: 'affected',
      requiredAction: 'revalidate',
      acknowledged: false,
      acknowledgment: null,
    });

    queryTracker.reset();
    const affectedOnly = await getKFactoryArtifactConsumersBatch(
      db,
      ownerId,
      task.id,
      [publicationV1.response.id, publicationV2.response.id],
      { affectedOnly: true }
    );
    expect(queryTracker.snapshot().count).toBeLessThanOrEqual(5);
    expect(affectedOnly.get(publicationV1.response.id)).toMatchObject({
      affectedCount: 0,
      consumers: [],
    });
    expect(
      affectedOnly
        .get(publicationV2.response.id)
        ?.consumers.map(consumer => consumer.consumerUnitId)
    ).toEqual(['B', 'C']);

    const repinB = await recordKFactoryArtifactConsumption(db, {
      ownerId,
      taskId: task.id,
      publicationId: publicationV2.response.id,
      idempotencyKey: `consume-${randomUUID()}`,
      input: { consumerUnitId: 'B', expectedConsumptionVersion: 1 },
    });
    if (repinB.status !== 'applied') throw new Error('Expected applied v2 repin');

    const afterRepin = await getKFactoryArtifactConsumersBatch(db, ownerId, task.id, [
      publicationV1.response.id,
      publicationV2.response.id,
    ]);
    const afterRepinV1 = afterRepin.get(publicationV1.response.id);
    const afterRepinV2 = afterRepin.get(publicationV2.response.id);
    expect(afterRepinV1?.affectedCount).toBe(0);
    expect(
      afterRepinV1?.consumers.map(consumer => ({
        unit: consumer.consumerUnitId,
        relation: consumer.relation,
        requiredAction: consumer.requiredAction,
        pinned: consumer.pinned.publicationVersion,
      }))
    ).toEqual([
      { unit: 'B', relation: 'ahead', requiredAction: 'none', pinned: 2 },
      { unit: 'C', relation: 'current', requiredAction: 'none', pinned: 1 },
    ]);
    expect(afterRepinV2?.affectedCount).toBe(1);
    expect(
      afterRepinV2?.consumers.map(consumer => ({
        unit: consumer.consumerUnitId,
        relation: consumer.relation,
        requiredAction: consumer.requiredAction,
      }))
    ).toEqual([
      { unit: 'B', relation: 'current', requiredAction: 'none' },
      { unit: 'C', relation: 'affected', requiredAction: 'revalidate' },
    ]);

    queryTracker.reset();
    const empty = await getKFactoryArtifactConsumersBatch(db, ownerId, task.id, []);
    expect(empty.size).toBe(0);
    expect(queryTracker.snapshot().count).toBe(0);

    const otherOwner = await getKFactoryArtifactConsumersBatch(
      db,
      `handoff-owner-${randomUUID()}`,
      task.id,
      [publicationV1.response.id, publicationV2.response.id]
    );
    expect(otherOwner.size).toBe(0);
    const missingTask = await getKFactoryArtifactConsumersBatch(db, ownerId, randomUUID(), [
      publicationV1.response.id,
    ]);
    expect(missingTask.size).toBe(0);

    const single = await getKFactoryArtifactConsumers(
      db,
      ownerId,
      task.id,
      publicationV2.response.id
    );
    expect(single?.affectedCount).toBe(1);
    expect(single?.consumers.map(consumer => consumer.consumerUnitId)).toEqual(['B', 'C']);
    const missingSingle = await getKFactoryArtifactConsumers(
      db,
      ownerId,
      task.id,
      missingPublicationId
    );
    expect(missingSingle).toBeNull();
  });
});
