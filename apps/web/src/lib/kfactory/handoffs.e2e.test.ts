import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { device_sessions } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { generateApiToken } from '../auth/kilo-token-signing';
import { kfactoryBlobStore } from './blob';
import type { KFactoryBlobStore } from './blob-store';
import { createKFactoryConfiguration } from './configurations';
import { openKFactoryDatabase, type KFactoryDatabase } from './database';
import { createKFactoryDocument, reviseKFactoryDocument } from './documents';
import { applyKFactoryMigrations } from './migrate';
import { taskRevisionUnitConditions } from './schema';
import { createKFactoryTask } from './tasks';
import { prdDrivenWorkflow } from './workflows.fixture';

jest.mock('./blob', () => ({ kfactoryBlobStore: jest.fn() }));
jest.mock('./database', () => ({
  ...jest.requireActual('./database'),
  openKFactoryDatabase: jest.fn(),
}));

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
      objects.delete(key);
    },
  };
  return { store, objects };
}

async function createDeviceToken(user: Parameters<typeof generateApiToken>[0]) {
  const [session] = await cloudDb
    .insert(device_sessions)
    .values({ kilo_user_id: user.id })
    .returning({ id: device_sessions.id });
  if (!session) throw new Error('Expected device session');
  return generateApiToken(user, { deviceSessionId: session.id }, { expiresIn: 3600 });
}

function apiRequest(
  token: string | null,
  method: string,
  url: string,
  options: { idempotencyKey?: string; body?: unknown } = {}
) {
  return new Request(url, {
    method,
    headers: {
      ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
      ...(options.idempotencyKey !== undefined
        ? { 'idempotency-key': options.idempotencyKey }
        : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

async function taskSetup(
  db: KFactoryDatabase,
  store: KFactoryBlobStore,
  ownerId: string,
  actorUserId: string
) {
  const configuration = await createKFactoryConfiguration(db, store, {
    ownerId,
    actorUserId,
    idempotencyKey: `config-${randomUUID()}`,
    workflow: prdDrivenWorkflow,
  });
  if (configuration.status !== 'applied') throw new Error('Expected applied configuration');
  const task = await createKFactoryTask(db, store, {
    ownerId,
    actorUserId,
    idempotencyKey: `task-${randomUUID()}`,
    input: {
      configurationId: configuration.response.id,
      configurationRevisionId: configuration.response.currentRevisionId,
      prompt: 'E2E task for KFactory handoffs.',
      units: [
        { id: 'A', description: 'Producer unit.' },
        {
          id: 'B',
          description: 'Consumer unit B.',
          conditions: [{ condition: 'builtin:work_item_state', workItemId: 'A', state: 'done' }],
        },
        { id: 'C', description: 'Consumer unit C.' },
      ],
    },
  });
  if (task.status !== 'applied') throw new Error('Expected applied task');
  const document = await createKFactoryDocument(db, store, {
    ownerId,
    actorUserId,
    taskId: task.response.id,
    idempotencyKey: `document-${randomUUID()}`,
    input: {
      name: 'contracts/api.md',
      role: 'contract',
      content: 'e2e contract v1 bytes',
    },
  });
  if (document.status !== 'applied') throw new Error('Expected applied document');
  return { task: task.response, document: document.response };
}

async function routes() {
  const [
    artifacts,
    artifact,
    accept,
    consumers,
    consumptions,
    acknowledge,
    handoffs,
    handoff,
    revision,
    discovery,
    contextLinks,
    contextLink,
    documentRevision,
    documentRevisionDownload,
  ] = await Promise.all([
    import('@/app/api/kfactory/tasks/[taskId]/artifacts/route'),
    import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/accept/route'),
    import('@/app/api/kfactory/tasks/[taskId]/artifacts/[publicationId]/consumers/route'),
    import('@/app/api/kfactory/tasks/[taskId]/consumptions/route'),
    import('@/app/api/kfactory/tasks/[taskId]/consumptions/[consumptionId]/acknowledge/route'),
    import('@/app/api/kfactory/tasks/[taskId]/handoffs/route'),
    import('@/app/api/kfactory/tasks/[taskId]/handoffs/[handoffId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/handoffs/[handoffId]/revisions/[revisionId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/units/[unitId]/discovery/route'),
    import('@/app/api/kfactory/tasks/[taskId]/context-links/route'),
    import('@/app/api/kfactory/tasks/[taskId]/context-links/[linkId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/route'),
    import('@/app/api/kfactory/tasks/[taskId]/documents/[documentId]/revisions/[revisionId]/download/route'),
  ]);
  return {
    artifacts,
    artifact,
    accept,
    consumers,
    consumptions,
    acknowledge,
    handoffs,
    handoff,
    revision,
    discovery,
    contextLinks,
    contextLink,
    documentRevision,
    documentRevisionDownload,
  };
}

describe('KFactory authenticated routes with real PostgreSQL', () => {
  const databaseName = `factory_handoffs_e2e_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let pool: pg.Pool | undefined;
  let db: ReturnType<typeof openKFactoryDatabase>['db'];
  let created = false;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory E2E tests require loopback PostgreSQL');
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
    await applyKFactoryMigrations(client);
    pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory E2E connection failed'));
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

  it('drives publish, consumer pins, drift, acknowledgment, context links and denials through authenticated KFactory routes', async () => {
    const { store } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_DATABASE_URL: databaseName,
    });
    jest.mocked(openKFactoryDatabase).mockReturnValue({ db, pool: pool as pg.Pool });
    jest.mocked(kfactoryBlobStore).mockResolvedValue(store);
    try {
      const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
      const blocked = await insertTestUser({ is_admin: true, can_access_factory: false });
      const ownerToken = await createDeviceToken(owner);
      const freshToken = await createDeviceToken(owner);
      const otherToken = await createDeviceToken(otherOwner);
      const blockedToken = await createDeviceToken(blocked);
      const { task, document } = await taskSetup(db, store, `user:${owner.id}`, owner.id);
      const app = await routes();
      const base = `https://app.kilo.ai/api/kfactory/tasks/${task.id}`;
      const taskParams = { params: Promise.resolve({ taskId: task.id }) };
      const publicationParams = (publicationId: string) => ({
        params: Promise.resolve({ taskId: task.id, publicationId }),
      });
      const consumptionParams = (consumptionId: string) => ({
        params: Promise.resolve({ taskId: task.id, consumptionId }),
      });
      const handoffParams = (handoffId: string) => ({
        params: Promise.resolve({ taskId: task.id, handoffId }),
      });

      const unauthenticated = await app.artifacts.GET(
        apiRequest(null, 'GET', `${base}/artifacts`),
        taskParams
      );
      expect(unauthenticated.status).toBe(401);
      const blockedResponse = await app.artifacts.GET(
        apiRequest(blockedToken, 'GET', `${base}/artifacts`),
        taskParams
      );
      expect(blockedResponse.status).toBe(404);

      const publishV1Key = `publish-${randomUUID()}`;
      const publishV1Body = {
        producerUnitId: 'A',
        documentRevisionId: document.currentRevision.id,
      };
      const publishV1 = await app.artifacts.POST(
        apiRequest(ownerToken, 'POST', `${base}/artifacts`, {
          idempotencyKey: publishV1Key,
          body: publishV1Body,
        }),
        taskParams
      );
      expect(publishV1.status).toBe(201);
      const publicationV1 = await publishV1.json();
      expect(publicationV1.version).toBe(1);
      expect(publicationV1.acceptance.status).toBe('pending');
      const replayPublishV1 = await app.artifacts.POST(
        apiRequest(ownerToken, 'POST', `${base}/artifacts`, {
          idempotencyKey: publishV1Key,
          body: publishV1Body,
        }),
        taskParams
      );
      expect(replayPublishV1.status).toBe(200);
      const conflictPublishV1 = await app.artifacts.POST(
        apiRequest(ownerToken, 'POST', `${base}/artifacts`, {
          idempotencyKey: publishV1Key,
          body: { ...publishV1Body, producerUnitId: 'B' },
        }),
        taskParams
      );
      expect(conflictPublishV1.status).toBe(409);
      await expect(conflictPublishV1.json()).resolves.toEqual({
        error: 'idempotency_conflict',
      });

      const handoffV1Response = await app.handoffs.POST(
        apiRequest(ownerToken, 'POST', `${base}/handoffs`, {
          idempotencyKey: `handoff-${randomUUID()}`,
          body: {
            unitId: 'A',
            expectedVersion: 0,
            kind: 'intermediate',
            summary: 'e2e handoff v1 summary secret',
            notes: 'e2e handoff v1 notes secret',
            outputPublicationIds: [publicationV1.id],
          },
        }),
        taskParams
      );
      expect(handoffV1Response.status).toBe(201);
      const handoffV1 = await handoffV1Response.json();
      expect(JSON.stringify(handoffV1)).not.toContain('e2e handoff v1 summary secret');
      expect(JSON.stringify(handoffV1)).not.toContain('e2e handoff v1 notes secret');

      const handoffRead = await app.handoff.GET(
        apiRequest(freshToken, 'GET', `${base}/handoffs/${handoffV1.id}`),
        handoffParams(handoffV1.id)
      );
      expect(handoffRead.status).toBe(200);
      const handoffBody = await handoffRead.json();
      expect(handoffBody.currentRevision.summary).toBe('e2e handoff v1 summary secret');
      expect(handoffBody.currentRevision.notes).toBe('e2e handoff v1 notes secret');

      const pinB = await app.consumers.POST(
        apiRequest(ownerToken, 'POST', `${base}/artifacts/${publicationV1.id}/consumers`, {
          idempotencyKey: `consume-${randomUUID()}`,
          body: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
        }),
        publicationParams(publicationV1.id)
      );
      expect(pinB.status).toBe(201);
      const pinBReceipt = await pinB.json();
      const pinC = await app.consumers.POST(
        apiRequest(ownerToken, 'POST', `${base}/artifacts/${publicationV1.id}/consumers`, {
          idempotencyKey: `consume-${randomUUID()}`,
          body: { consumerUnitId: 'C', expectedConsumptionVersion: 0 },
        }),
        publicationParams(publicationV1.id)
      );
      expect(pinC.status).toBe(201);

      const acceptedV1 = await app.accept.POST(
        apiRequest(ownerToken, 'POST', `${base}/artifacts/${publicationV1.id}/accept`, {
          idempotencyKey: `accept-${randomUUID()}`,
          body: { expectedVersion: 0 },
        }),
        publicationParams(publicationV1.id)
      );
      expect(acceptedV1.status).toBe(200);
      const staleAccept = await app.accept.POST(
        apiRequest(ownerToken, 'POST', `${base}/artifacts/${publicationV1.id}/accept`, {
          idempotencyKey: `accept-${randomUUID()}`,
          body: { expectedVersion: 0 },
        }),
        publicationParams(publicationV1.id)
      );
      expect(staleAccept.status).toBe(409);
      await expect(staleAccept.json()).resolves.toEqual({ error: 'stale_acceptance' });

      const revised = await reviseKFactoryDocument(db, store, {
        ownerId: `user:${owner.id}`,
        actorUserId: owner.id,
        taskId: task.id,
        documentId: document.id,
        idempotencyKey: `revise-${randomUUID()}`,
        input: { expectedVersion: 1, content: 'e2e contract v2 bytes' },
      });
      if (revised.status !== 'applied') throw new Error('Expected applied revise');
      const publishV2 = await app.artifacts.POST(
        apiRequest(ownerToken, 'POST', `${base}/artifacts`, {
          idempotencyKey: `publish-${randomUUID()}`,
          body: {
            producerUnitId: 'A',
            documentRevisionId: revised.response.currentRevision.id,
          },
        }),
        taskParams
      );
      expect(publishV2.status).toBe(201);
      const publicationV2 = await publishV2.json();
      expect(publicationV2.version).toBe(2);
      expect(publicationV2.supersedesPublicationId).toBe(publicationV1.id);

      const handoffV2 = await app.handoffs.POST(
        apiRequest(ownerToken, 'POST', `${base}/handoffs`, {
          idempotencyKey: `handoff-${randomUUID()}`,
          body: {
            unitId: 'A',
            expectedVersion: 1,
            kind: 'final',
            summary: 'e2e handoff v2 summary secret',
            notes: 'e2e handoff v2 notes secret',
            outputPublicationIds: [publicationV2.id],
          },
        }),
        taskParams
      );
      expect(handoffV2.status).toBe(201);
      const handoffV2Body = await handoffV2.json();
      expect(handoffV2Body.id).toBe(handoffV1.id);
      expect(handoffV2Body.currentRevision.version).toBe(2);

      const affected = await app.consumers.GET(
        apiRequest(
          freshToken,
          'GET',
          `${base}/artifacts/${publicationV2.id}/consumers?affected=true`
        ),
        publicationParams(publicationV2.id)
      );
      expect(affected.status).toBe(200);
      const affectedBody = await affected.json();
      expect(affectedBody.affectedCount).toBe(2);
      expect(
        affectedBody.consumers.map((entry: { consumerUnitId: string }) => entry.consumerUnitId)
      ).toEqual(['B', 'C']);
      for (const entry of affectedBody.consumers) {
        expect(entry.affected).toBe(true);
        expect(entry.requiredAction).toBe('revalidate');
        expect(entry.acknowledged).toBe(false);
        expect(entry.pinned.documentRevisionId).toBe(document.currentRevision.id);
        expect(entry.pinned.revisionUrl).toBe(
          `/api/kfactory/tasks/${task.id}/documents/${document.id}/revisions/${document.currentRevision.id}`
        );
        expect(entry.pinned.downloadUrl).toBe(`${entry.pinned.revisionUrl}/download`);
      }
      const pinnedPointer = affectedBody.consumers[0].pinned;
      const pointerParams = {
        params: Promise.resolve({
          taskId: task.id,
          documentId: pinnedPointer.documentId,
          revisionId: pinnedPointer.documentRevisionId,
        }),
      };
      const oldBytes = await app.documentRevision.GET(
        apiRequest(freshToken, 'GET', `https://app.kilo.ai${pinnedPointer.revisionUrl}`),
        pointerParams
      );
      expect(oldBytes.status).toBe(200);
      await expect(oldBytes.json()).resolves.toMatchObject({
        content: 'e2e contract v1 bytes',
      });
      const oldBytesDownload = await app.documentRevisionDownload.GET(
        apiRequest(freshToken, 'GET', `https://app.kilo.ai${pinnedPointer.downloadUrl}`),
        pointerParams
      );
      expect(oldBytesDownload.status).toBe(200);
      await expect(oldBytesDownload.text()).resolves.toBe('e2e contract v1 bytes');

      const [detailV1Response, detailV2Response, currentConsumptionsResponse] = await Promise.all([
        app.artifact.GET(
          apiRequest(freshToken, 'GET', `${base}/artifacts/${publicationV1.id}`),
          publicationParams(publicationV1.id)
        ),
        app.artifact.GET(
          apiRequest(freshToken, 'GET', `${base}/artifacts/${publicationV2.id}`),
          publicationParams(publicationV2.id)
        ),
        app.consumptions.GET(
          apiRequest(freshToken, 'GET', `${base}/consumptions?current=true`),
          taskParams
        ),
      ]);
      expect(detailV1Response.status).toBe(200);
      expect((await detailV1Response.json()).acceptance).toMatchObject({
        accepted: true,
        version: 1,
      });
      expect(detailV2Response.status).toBe(200);
      expect((await detailV2Response.json()).acceptance).toMatchObject({
        accepted: false,
        status: 'pending',
        version: 0,
      });
      expect(currentConsumptionsResponse.status).toBe(200);
      const currentConsumptions = await currentConsumptionsResponse.json();
      expect(currentConsumptions.consumptions).toHaveLength(2);
      expect(
        currentConsumptions.consumptions.every(
          (consumption: { publicationId: string }) => consumption.publicationId === publicationV1.id
        )
      ).toBe(true);

      const acknowledged = await app.acknowledge.POST(
        apiRequest(ownerToken, 'POST', `${base}/consumptions/${pinBReceipt.id}/acknowledge`, {
          idempotencyKey: `ack-${randomUUID()}`,
          body: { publicationId: publicationV2.id, expectedConsumptionVersion: 1 },
        }),
        consumptionParams(pinBReceipt.id)
      );
      expect(acknowledged.status).toBe(201);
      const afterAck = await app.consumers.GET(
        apiRequest(freshToken, 'GET', `${base}/artifacts/${publicationV2.id}/consumers`),
        publicationParams(publicationV2.id)
      );
      const afterAckBody = await afterAck.json();
      expect(
        afterAckBody.consumers.find(
          (entry: { consumerUnitId: string }) => entry.consumerUnitId === 'B'
        ).acknowledged
      ).toBe(true);
      expect(
        afterAckBody.consumers.find(
          (entry: { consumerUnitId: string }) => entry.consumerUnitId === 'C'
        ).acknowledged
      ).toBe(false);

      const conditionsBefore = await db
        .select({
          unitId: taskRevisionUnitConditions.unitId,
          prerequisiteUnitId: taskRevisionUnitConditions.prerequisiteUnitId,
        })
        .from(taskRevisionUnitConditions)
        .where(eq(taskRevisionUnitConditions.revisionId, task.currentRevisionId));
      const linkAB = await app.contextLinks.POST(
        apiRequest(ownerToken, 'POST', `${base}/context-links`, {
          idempotencyKey: `link-${randomUUID()}`,
          body: { sourceUnitId: 'A', targetKind: 'unit', targetUnitId: 'B' },
        }),
        taskParams
      );
      expect(linkAB.status).toBe(201);
      const linkABBody = await linkAB.json();
      const linkBA = await app.contextLinks.POST(
        apiRequest(ownerToken, 'POST', `${base}/context-links`, {
          idempotencyKey: `link-${randomUUID()}`,
          body: { sourceUnitId: 'B', targetKind: 'unit', targetUnitId: 'A' },
        }),
        taskParams
      );
      expect(linkBA.status).toBe(201);
      const readLink = await app.contextLink.GET(
        apiRequest(freshToken, 'GET', `${base}/context-links/${linkABBody.id}`),
        { params: Promise.resolve({ taskId: task.id, linkId: linkABBody.id }) }
      );
      expect(readLink.status).toBe(200);
      expect(
        await db
          .select({
            unitId: taskRevisionUnitConditions.unitId,
            prerequisiteUnitId: taskRevisionUnitConditions.prerequisiteUnitId,
          })
          .from(taskRevisionUnitConditions)
          .where(eq(taskRevisionUnitConditions.revisionId, task.currentRevisionId))
      ).toEqual(conditionsBefore);

      const discovery = await app.discovery.GET(
        apiRequest(freshToken, 'GET', `${base}/units/B/discovery`),
        { params: Promise.resolve({ taskId: task.id, unitId: 'B' }) }
      );
      expect(discovery.status).toBe(200);
      const discoveryBody = await discovery.json();
      expect(discoveryBody.dependencies).toHaveLength(1);
      expect(discoveryBody.dependencies[0].unitId).toBe('A');
      expect(discoveryBody.dependencies[0].handoff.currentRevision.version).toBe(2);
      expect(discoveryBody.dependencies[0].outputs[0].id).toBe(publicationV2.id);
      expect(JSON.stringify(discoveryBody)).not.toContain('e2e handoff v2 summary secret');

      const wrongProducer = await app.handoffs.POST(
        apiRequest(ownerToken, 'POST', `${base}/handoffs`, {
          idempotencyKey: `handoff-${randomUUID()}`,
          body: {
            unitId: 'C',
            expectedVersion: 0,
            kind: 'intermediate',
            summary: 'summary',
            notes: 'notes',
            outputPublicationIds: [publicationV2.id],
          },
        }),
        taskParams
      );
      expect(wrongProducer.status).toBe(409);
      await expect(wrongProducer.json()).resolves.toEqual({ error: 'wrong_producer' });
      const unverifiedAttempt = await app.handoffs.POST(
        apiRequest(ownerToken, 'POST', `${base}/handoffs`, {
          idempotencyKey: `handoff-${randomUUID()}`,
          body: {
            unitId: 'C',
            expectedVersion: 0,
            kind: 'attempt',
            summary: 'summary',
            notes: 'notes',
            attemptId: 'attempt-1',
          },
        }),
        taskParams
      );
      expect(unverifiedAttempt.status).toBe(409);
      await expect(unverifiedAttempt.json()).resolves.toEqual({ error: 'unverified_attempt' });
      const foreignOwnerRead = await app.artifact.GET(
        apiRequest(otherToken, 'GET', `${base}/artifacts/${publicationV2.id}`),
        publicationParams(publicationV2.id)
      );
      expect(foreignOwnerRead.status).toBe(404);
      // Route tests cannot reach another task through the path; a foreign task
      // reference is denied by the owner-scoped lookup and returns not_found.
      const foreignTaskId = randomUUID();
      const foreignTaskReference = await app.consumers.POST(
        apiRequest(
          ownerToken,
          'POST',
          `https://app.kilo.ai/api/kfactory/tasks/${foreignTaskId}/artifacts/${publicationV2.id}/consumers`,
          {
            idempotencyKey: `consume-${randomUUID()}`,
            body: { consumerUnitId: 'B', expectedConsumptionVersion: 0 },
          }
        ),
        { params: Promise.resolve({ taskId: foreignTaskId, publicationId: publicationV2.id }) }
      );
      expect(foreignTaskReference.status).toBe(404);
    } finally {
      env.restore();
    }
  });
});
