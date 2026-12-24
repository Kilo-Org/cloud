import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { device_sessions, kilocode_users } from '@kilocode/db/schema';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { canCurrentUserAccessFactory } from '@/lib/admin/admin-permissions';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import {
  admitFactoryApiRequest,
  applyFactoryMigrations,
  createFactoryConfiguration,
  createFactoryDocument,
  createFactoryTask,
  factoryBlobStore,
  getFactoryTaskSummary,
  openFactoryDatabase,
  readFactoryDocumentRevision,
  readFactoryJournalPage,
  reviseFactoryDocument,
  type FactoryBlobStore,
} from '@/lib/kfactory/factory-adapter';
import {
  createKFactoryMessageInputSchema,
  type KFactoryMessage,
  type KFactoryMessageSummary,
} from '@/lib/kfactory/messages';

jest.setTimeout(60_000);

jest.mock('@/lib/kfactory/factory-adapter', () => {
  const actual = jest.requireActual('@/lib/kfactory/factory-adapter');
  return {
    ...actual,
    admitFactoryApiRequest: jest.fn(),
    factoryBlobStore: jest.fn(),
    openFactoryDatabase: jest.fn(),
  };
});

function memoryStore() {
  const objects = new Map<string, string>();
  const store: FactoryBlobStore = {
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
  return { objects, store };
}

async function createDeviceToken(user: Parameters<typeof generateApiToken>[0]) {
  const [session] = await cloudDb
    .insert(device_sessions)
    .values({ kilo_user_id: user.id })
    .returning({ id: device_sessions.id });
  if (!session) throw new Error('Expected a device session');
  return generateApiToken(user, { deviceSessionId: session.id }, { expiresIn: 3600 });
}

type AuthResult = Awaited<ReturnType<typeof getUserFromAuth>>;

function personalCredential(auth: AuthResult): 'browser' | 'bearer' | null {
  if (!auth.user || !auth.credential) return null;
  if (auth.cloudAgentAuthority !== undefined) return null;
  if (auth.cloudAgentRuntimeProxied) return null;
  if (auth.internalApiUse) return null;
  if (auth.botId !== undefined) return null;
  if (auth.organizationId !== undefined) return null;
  if (auth.signedOrganizationId !== undefined) return null;
  if (auth.tokenSource !== undefined) return null;
  if (auth.credential === 'session' || auth.credential === 'uts_session') return 'browser';
  if (auth.credential !== 'human_bearer') return null;
  return auth.deviceSessionId !== undefined ? 'bearer' : null;
}

function admissionRefusal(status: number) {
  return new Response(null, {
    status,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}

async function localAdmit(request: Request) {
  if (process.env.FACTORY_ENABLED !== 'true') {
    return { allowed: false as const, response: admissionRefusal(404) };
  }
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    requestPathname: new URL(request.url).pathname,
    requestMethod: request.method,
  });
  if (auth.authFailedResponse) {
    return { allowed: false as const, response: auth.authFailedResponse };
  }
  const credential = personalCredential(auth);
  if (!auth.user || !credential) {
    return { allowed: false as const, response: admissionRefusal(404) };
  }
  if (!(await canCurrentUserAccessFactory(auth.user.id))) {
    return { allowed: false as const, response: admissionRefusal(404) };
  }
  return { allowed: true as const, ownerId: auth.user.id, credential };
}

describe('KFactory task message routes contract', () => {
  const databaseName = `kfactory_messages_routes_test_${randomUUID().replaceAll('-', '')}`;
  let admin: pg.Client | undefined;
  let client: pg.Client | undefined;
  let db: ReturnType<typeof openFactoryDatabase>['db'];
  let created = false;
  let restoreEnv: (() => void) | undefined;

  beforeAll(async () => {
    const url = new URL(process.env.POSTGRES_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('KFactory message route tests require loopback PostgreSQL');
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
    await applyFactoryMigrations(client);
    await applyFactoryMigrations(client);
    const pool = new pg.Pool({ ...config, database: databaseName });
    pool.on('error', () => console.error('Idle KFactory route test connection failed'));
    db = drizzle(pool);
  });

  afterAll(async () => {
    restoreEnv?.();
    await db?.$client.end();
    await client?.end();
    try {
      if (created) await admin?.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await admin?.end();
    }
  });

  it('supports two owner clients exchanging a question, answer and update with document links, cursors and guards', async () => {
    const { store, objects } = memoryStore();
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      FACTORY_ENABLED: 'true',
      FACTORY_DATABASE_URL: databaseName,
    });
    restoreEnv = () => env.restore();
    jest.mocked(openFactoryDatabase).mockReturnValue({ db, pool: db.$client });
    jest.mocked(factoryBlobStore).mockResolvedValue(store);
    jest.mocked(admitFactoryApiRequest).mockImplementation(request => localAdmit(request));

    const owner = await insertTestUser({ is_admin: true, can_access_factory: true });
    const otherOwner = await insertTestUser({ is_admin: true, can_access_factory: true });
    const ownerTokenOne = await createDeviceToken(owner);
    const ownerTokenTwo = await createDeviceToken(owner);
    const otherOwnerToken = await createDeviceToken(otherOwner);

    const configuration = await createFactoryConfiguration(db, store, {
      ownerId: owner.id,
      idempotencyKey: 'kfactory-messages-route-config',
    });
    if (configuration.status !== 'applied') throw new Error('Expected configuration');
    const pin = {
      configurationId: configuration.response.id,
      configurationRevisionId: configuration.response.currentRevisionId,
    };
    const taskResult = await createFactoryTask(db, store, {
      ownerId: owner.id,
      idempotencyKey: 'kfactory-messages-route-task',
      input: {
        ...pin,
        prompt: 'Route contract task.',
        units: [
          { id: 'A', description: 'Unit A.' },
          { id: 'B', description: 'Unit B.' },
        ],
      },
    });
    if (taskResult.status !== 'applied') throw new Error('Expected task');
    const task = taskResult.response;
    const otherTaskResult = await createFactoryTask(db, store, {
      ownerId: owner.id,
      idempotencyKey: 'kfactory-messages-route-other-task',
      input: {
        ...pin,
        prompt: 'Other route contract task.',
        units: [{ id: 'C', description: 'Unit C.' }],
      },
    });
    if (otherTaskResult.status !== 'applied') throw new Error('Expected other task');
    const otherTask = otherTaskResult.response;

    const documentResult = await createFactoryDocument(db, store, {
      ownerId: owner.id,
      taskId: task.id,
      idempotencyKey: 'kfactory-messages-route-document',
      input: { name: 'notes/prd.md', content: '# PRD\n\nOriginal revision.\n' },
    });
    if (documentResult.status !== 'applied') throw new Error('Expected document');
    const document = documentResult.response;
    const revisedResult = await reviseFactoryDocument(db, store, {
      ownerId: owner.id,
      taskId: task.id,
      documentId: document.id,
      idempotencyKey: 'kfactory-messages-route-document-revise',
      input: { expectedVersion: 1, content: '# PRD\n\nRevised revision.\n' },
    });
    if (revisedResult.status !== 'applied') throw new Error('Expected revised document');
    const oldRevisionId = document.currentRevision.id;

    const collection = await import('@/app/api/kfactory/tasks/[taskId]/messages/route');
    const item = await import('@/app/api/kfactory/tasks/[taskId]/messages/[messageId]/route');

    const url = (taskId: string, suffix = '', query = '') =>
      `https://app.kilo.ai/api/kfactory/tasks/${taskId}/messages${suffix}${query}`;
    const headers = (token: string, key?: string) => ({
      authorization: `Bearer ${token}`,
      ...(key !== undefined ? { 'idempotency-key': key } : {}),
    });
    const postMessage = (
      token: string,
      taskId: string,
      key: string,
      body: unknown,
      extraHeaders: Record<string, string> = {}
    ) =>
      collection.POST(
        new Request(url(taskId), {
          method: 'POST',
          headers: {
            ...headers(token, key),
            'content-type': 'application/json',
            ...extraHeaders,
          },
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ taskId }) }
      );
    const listMessages = (token: string, taskId: string, query = '') =>
      collection.GET(new Request(url(taskId, '', query), { headers: headers(token) }), {
        params: Promise.resolve({ taskId }),
      });
    const getMessage = (token: string, taskId: string, messageId: string) =>
      item.GET(new Request(url(taskId, `/${messageId}`), { headers: headers(token) }), {
        params: Promise.resolve({ taskId, messageId }),
      });

    const taskBefore = await getFactoryTaskSummary(db, owner.id, task.id);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const questionResponse = await postMessage(ownerTokenOne, task.id, 'route-question-key', {
      kind: 'question',
      body: 'ROUTE_PRIVATE_QUESTION Exact revision?',
      sourceUnitId: 'A',
      targetUnitId: 'B',
      documentRevisionId: oldRevisionId,
    });
    expect(questionResponse.status).toBe(201);
    const question = (await questionResponse.json()) as KFactoryMessageSummary;
    expect(question).toMatchObject({
      kind: 'question',
      actor: { kind: 'user', userId: owner.id },
      sourceUnitId: 'A',
      targetUnitId: 'B',
      documentId: document.id,
      documentRevisionId: oldRevisionId,
      threadId: question.id,
      version: 1,
    });
    expect('body' in question).toBe(false);

    const readQuestionResponse = await getMessage(ownerTokenTwo, task.id, question.id);
    expect(readQuestionResponse.status).toBe(200);
    const readQuestion = (await readQuestionResponse.json()) as KFactoryMessage;
    expect(readQuestion.body).toBe('ROUTE_PRIVATE_QUESTION Exact revision?');
    expect(readQuestion).toMatchObject({
      id: question.id,
      documentId: document.id,
      documentRevisionId: oldRevisionId,
    });

    const exactRevision = await readFactoryDocumentRevision(
      db,
      store,
      owner.id,
      task.id,
      document.id,
      question.documentRevisionId ?? ''
    );
    expect(exactRevision?.content).toBe('# PRD\n\nOriginal revision.\n');

    const openBefore = await listMessages(ownerTokenTwo, task.id, '?openQuestions=true');
    expect(openBefore.status).toBe(200);
    await expect(openBefore.json()).resolves.toMatchObject({
      messages: [{ id: question.id }],
      nextCursor: null,
    });

    const replyResponse = await postMessage(ownerTokenTwo, task.id, 'route-reply-key', {
      kind: 'reply',
      body: 'ROUTE_PRIVATE_REPLY Use revision one.',
      replyToMessageId: question.id,
      sourceUnitId: 'B',
      targetUnitId: 'A',
      documentRevisionId: oldRevisionId,
    });
    expect(replyResponse.status).toBe(201);
    const reply = (await replyResponse.json()) as KFactoryMessageSummary;
    expect(reply).toMatchObject({
      kind: 'reply',
      replyToMessageId: question.id,
      threadId: question.id,
      sourceUnitId: 'B',
      targetUnitId: 'A',
    });

    const openAfter = await listMessages(ownerTokenTwo, task.id, '?openQuestions=true');
    expect(openAfter.status).toBe(200);
    await expect(openAfter.json()).resolves.toEqual({ messages: [], nextCursor: null });

    const updateResponse = await postMessage(ownerTokenOne, task.id, 'route-update-key', {
      kind: 'update',
      body: 'ROUTE_PRIVATE_UPDATE Task-wide status update.',
    });
    expect(updateResponse.status).toBe(201);
    const update = (await updateResponse.json()) as KFactoryMessageSummary;
    expect(update).toMatchObject({
      kind: 'update',
      sourceUnitId: null,
      targetUnitId: null,
      replyToMessageId: null,
      threadId: update.id,
    });

    const resultResponse = await postMessage(ownerTokenOne, task.id, 'route-result-key', {
      kind: 'result',
      body: 'ROUTE_PRIVATE_RESULT Success accepted output hold released work authorized.',
      sourceUnitId: 'A',
      targetUnitId: 'A',
    });
    expect(resultResponse.status).toBe(201);
    const resultMessage = (await resultResponse.json()) as KFactoryMessageSummary;
    const taskAfter = await getFactoryTaskSummary(db, owner.id, task.id);
    expect(taskAfter).toEqual(taskBefore);

    const firstPage = await listMessages(ownerTokenTwo, task.id, '?limit=2');
    expect(firstPage.status).toBe(200);
    const firstPageBody = (await firstPage.json()) as {
      messages: KFactoryMessageSummary[];
      nextCursor: string | null;
    };
    expect(firstPageBody.messages.map(message => message.id)).toEqual([question.id, reply.id]);
    expect(firstPageBody.messages.every(message => !('body' in message))).toBe(true);
    expect(firstPageBody.nextCursor).toBe(reply.id);

    const secondPage = await listMessages(
      ownerTokenTwo,
      task.id,
      `?limit=2&cursor=${firstPageBody.nextCursor}`
    );
    expect(secondPage.status).toBe(200);
    const secondPageBody = (await secondPage.json()) as {
      messages: KFactoryMessageSummary[];
      nextCursor: string | null;
    };
    expect(secondPageBody.messages.map(message => message.id)).toEqual([
      update.id,
      resultMessage.id,
    ]);
    expect(secondPageBody.nextCursor).toBeNull();

    const threadResponse = await listMessages(ownerTokenTwo, task.id, `?threadId=${question.id}`);
    expect(threadResponse.status).toBe(200);
    await expect(threadResponse.json()).resolves.toMatchObject({
      messages: [{ id: question.id }, { id: reply.id }],
      nextCursor: null,
    });

    const targetResponse = await listMessages(ownerTokenTwo, task.id, '?targetUnitId=B');
    expect(targetResponse.status).toBe(200);
    await expect(targetResponse.json()).resolves.toMatchObject({
      messages: [{ id: question.id }],
      nextCursor: null,
    });

    const replayResponse = await postMessage(ownerTokenOne, task.id, 'route-question-key', {
      kind: 'question',
      body: 'ROUTE_PRIVATE_QUESTION Exact revision?',
      sourceUnitId: 'A',
      targetUnitId: 'B',
      documentRevisionId: oldRevisionId,
    });
    expect(replayResponse.status).toBe(200);
    await expect(replayResponse.json()).resolves.toEqual(question);

    const conflictResponse = await postMessage(ownerTokenOne, task.id, 'route-question-key', {
      kind: 'question',
      body: 'Different body with the same key.',
      sourceUnitId: 'A',
      targetUnitId: 'B',
      documentRevisionId: oldRevisionId,
    });
    expect(conflictResponse.status).toBe(409);
    await expect(conflictResponse.json()).resolves.toEqual({ error: 'idempotency_conflict' });

    const crossTaskMessageResponse = await postMessage(
      ownerTokenOne,
      otherTask.id,
      'route-other-task-key',
      { kind: 'update', body: 'Other task update.' }
    );
    expect(crossTaskMessageResponse.status).toBe(201);
    const crossTaskMessage = (await crossTaskMessageResponse.json()) as KFactoryMessageSummary;

    const crossTaskReply = await postMessage(ownerTokenOne, task.id, 'route-cross-task-reply', {
      kind: 'reply',
      body: 'Cross-task reply.',
      replyToMessageId: crossTaskMessage.id,
    });
    expect(crossTaskReply.status).toBe(400);
    await expect(crossTaskReply.json()).resolves.toEqual({ error: 'invalid_request' });

    const forgedIdentity = await postMessage(ownerTokenOne, task.id, 'route-forged-identity', {
      kind: 'update',
      body: 'Forged identity.',
      actor: { kind: 'user', userId: otherOwner.id },
    });
    expect(forgedIdentity.status).toBe(400);
    await expect(forgedIdentity.json()).resolves.toEqual({ error: 'invalid_request' });

    const forgedQuery = await listMessages(ownerTokenTwo, task.id, `?actor=${otherOwner.id}`);
    expect(forgedQuery.status).toBe(400);
    await expect(forgedQuery.json()).resolves.toEqual({ error: 'invalid_request' });

    const crossTaskCursor = await listMessages(
      ownerTokenTwo,
      task.id,
      `?cursor=${crossTaskMessage.id}`
    );
    expect(crossTaskCursor.status).toBe(400);
    await expect(crossTaskCursor.json()).resolves.toEqual({ error: 'invalid_cursor' });

    const malformedCursor = await listMessages(ownerTokenTwo, task.id, '?cursor=not-a-uuid');
    expect(malformedCursor.status).toBe(400);
    await expect(malformedCursor.json()).resolves.toEqual({ error: 'invalid_cursor' });

    const foreignRead = await getMessage(otherOwnerToken, task.id, question.id);
    expect(foreignRead.status).toBe(404);
    await expect(foreignRead.json()).resolves.toEqual({ error: 'not_found' });

    const foreignList = await listMessages(otherOwnerToken, task.id);
    expect(foreignList.status).toBe(404);
    await expect(foreignList.json()).resolves.toEqual({ error: 'not_found' });

    const foreignReply = await postMessage(otherOwnerToken, task.id, 'route-foreign-reply', {
      kind: 'reply',
      body: 'Foreign reply.',
      replyToMessageId: question.id,
    });
    expect(foreignReply.status).toBe(404);
    await expect(foreignReply.json()).resolves.toEqual({ error: 'not_found' });

    const unknownUnit = await listMessages(ownerTokenTwo, task.id, '?targetUnitId=C');
    expect(unknownUnit.status).toBe(404);
    await expect(unknownUnit.json()).resolves.toEqual({ error: 'not_found' });

    jest.mocked(admitFactoryApiRequest).mockResolvedValueOnce({
      allowed: true,
      ownerId: owner.id,
      credential: 'browser',
    });
    const crossOrigin = await postMessage(
      ownerTokenOne,
      task.id,
      'route-cross-origin',
      { kind: 'update', body: 'Cross origin.' },
      { origin: 'https://evil.example' }
    );
    expect(crossOrigin.status).toBe(403);
    await expect(crossOrigin.json()).resolves.toEqual({ error: 'cross_origin_request' });

    jest.mocked(admitFactoryApiRequest).mockResolvedValueOnce({
      allowed: true,
      ownerId: owner.id,
      credential: 'browser',
    });
    const nonJson = await collection.POST(
      new Request(url(task.id), {
        method: 'POST',
        headers: {
          ...headers(ownerTokenOne, 'route-non-json'),
          'content-type': 'text/plain',
          origin: APP_URL,
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ kind: 'update', body: 'Non JSON.' }),
      }),
      { params: Promise.resolve({ taskId: task.id }) }
    );
    expect(nonJson.status).toBe(415);
    await expect(nonJson.json()).resolves.toEqual({ error: 'unsupported_media_type' });

    const journal = await readFactoryJournalPage(db, {
      ownerId: owner.id,
      taskId: task.id,
      limit: 100,
    });
    const messageEntries = journal.entries.filter(entry => entry.target.startsWith('message:'));
    expect(messageEntries).toHaveLength(4);
    expect(JSON.stringify(journal)).not.toContain('ROUTE_PRIVATE_');
    const listJson = JSON.stringify(secondPageBody);
    expect(listJson).not.toContain('ROUTE_PRIVATE_');
    const objectValues = [...objects.values()];
    for (const objectValue of objectValues) {
      expect(typeof objectValue).toBe('string');
    }
    expect(objectValues.some(value => value === 'ROUTE_PRIVATE_QUESTION Exact revision?')).toBe(
      true
    );
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();

    await cloudDb
      .update(kilocode_users)
      .set({ can_access_factory: false })
      .where(eq(kilocode_users.id, owner.id));
    const revoked = await listMessages(ownerTokenOne, task.id);
    expect(revoked.status).toBe(404);
    expect(revoked.headers.get('cache-control')).toBe('private, no-store');
    await expect(revoked.text()).resolves.toBe('');

    expect(
      createKFactoryMessageInputSchema.safeParse({
        kind: 'update',
        body: 'Body.',
        ownerId: otherOwner.id,
      }).success
    ).toBe(false);
  });
});
