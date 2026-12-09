import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sandboxScopes } from '../src/index.js';
import {
  chat,
  chatPath,
  droppedJson,
  fail,
  mock,
  sandbox,
  sandboxId,
  sandboxPath,
  turn,
} from './http.js';

void test('chat and message creation replay with one key per intent', async () => {
  const steps = [
    Response.json(sandbox),
    null,
    Response.json({ chat, initialTurn: { messageId: 'message-1' } }, { status: 201 }),
    fail(409, 'idempotency_in_progress'),
    Response.json({ messageId: 'message-2', delivery: 'queued' }, { status: 202 }),
  ];
  const { client, calls } = mock(() => {
    const step = steps.shift();
    if (step === null) throw new TypeError('Connection closed');
    return step ?? fail(400, 'unexpected');
  });
  const box = await client.sandboxes.get(sandboxId);
  const created = await box.chats.create({ prompt: 'Hello', model: 'test/model' });
  assert.equal(created.initialTurn?.messageId, 'message-1');
  assert.equal((await created.chat.send('Next', { model: 'test/model' })).messageId, 'message-2');
  const keys = calls.slice(1).map(call => call.headers.get('idempotency-key'));
  assert.ok(keys[0]);
  assert.ok(keys[2]);
  assert.deepEqual(keys, [keys[0], keys[0], keys[2], keys[2]]);
  assert.notEqual(keys[0], keys[2]);
  assert.deepEqual(
    calls.slice(1).map(call => call.url.pathname),
    [`${sandboxPath}/chats`, `${sandboxPath}/chats`, `${chatPath}/messages`, `${chatPath}/messages`]
  );
  assert.deepEqual(
    calls.slice(1).map(call => call.body),
    [
      '{"model":"test/model","prompt":"Hello"}',
      '{"model":"test/model","prompt":"Hello"}',
      '{"model":"test/model","prompt":"Next"}',
      '{"model":"test/model","prompt":"Next"}',
    ]
  );
});

void test('chat creation replays a disconnected success response with the same key', async () => {
  const created = { chat, initialTurn: { messageId: 'message-1' } };
  const steps = [Response.json(sandbox), droppedJson(201), Response.json(created, { status: 201 })];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'));
  const box = await client.sandboxes.get(sandboxId);
  const result = await box.chats.create({ prompt: 'Hello' });
  assert.deepEqual(result.chat.info, chat);
  assert.deepEqual(result.initialTurn, created.initialTurn);
  const [, initial, replay] = calls;
  assert.equal(calls.length, 3);
  assert.ok(initial?.headers.get('idempotency-key'));
  assert.equal(replay?.headers.get('idempotency-key'), initial.headers.get('idempotency-key'));
  assert.equal(replay?.body, initial.body);
  assert.equal(replay?.signal, initial.signal);
});

void test('chat send replays a disconnected accepted response with the same key', async () => {
  const sent = { messageId: 'message-1', delivery: 'queued' };
  const steps = [Response.json(chat), droppedJson(202), Response.json(sent, { status: 202 })];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'));
  const session = await client.chats.get(chat.id);
  assert.deepEqual(await session.send('Hello'), sent);
  const [, initial, replay] = calls;
  assert.equal(calls.length, 3);
  assert.ok(initial?.headers.get('idempotency-key'));
  assert.equal(replay?.headers.get('idempotency-key'), initial.headers.get('idempotency-key'));
  assert.equal(replay?.body, initial.body);
  assert.equal(replay?.signal, initial.signal);
});

void test('chat long-poll follows opaque cursors and drains backlog without waiting', async () => {
  const { client, calls } = mock(call => {
    if (call.url.pathname === chatPath) return Response.json(chat);
    const cursor = call.url.searchParams.get('cursor');
    switch (cursor) {
      case 'saved/+':
        return Response.json({
          items: [{ type: 'one' }],
          cursor: 'next',
          hasMore: true,
          chatStatus: 'running',
        });
      case 'next':
        return Response.json({ items: [], cursor: 'final', hasMore: false, chatStatus: 'running' });
      default:
        return Response.json({
          items: [{ type: 'two' }],
          cursor: 'done',
          hasMore: false,
          chatStatus: 'idle',
        });
    }
  });
  const session = await client.chats.get('chat-1');
  const seen = [];
  for await (const item of session.events({ cursor: 'saved/+', follow: true, limit: 2 }))
    seen.push(item);
  assert.deepEqual(seen, [{ type: 'one' }, { type: 'two' }]);
  assert.deepEqual(
    calls.slice(1).map(call => call.url.searchParams.get('cursor')),
    ['saved/+', 'next', 'final']
  );
  assert.deepEqual(
    calls.slice(1).map(call => call.url.searchParams.get('wait')),
    ['25', '0', '25']
  );
  assert.deepEqual(
    calls.slice(1).map(call => call.url.searchParams.get('limit')),
    ['2', '2', '2']
  );
});

void test('an expired chat cursor returns a typed error with the replacement cursor before yielding items', async () => {
  const { client } = mock(call =>
    Response.json(
      call.url.pathname === chatPath
        ? chat
        : {
            items: [{ type: 'reset' }],
            cursor: 'fresh',
            cursorExpired: true,
            hasMore: false,
            chatStatus: 'idle',
          }
    )
  );
  const session = await client.chats.get('chat-1');
  await assert.rejects(session.events({ cursor: 'old' }).next(), {
    code: 'cursor_expired',
    details: { cursor: 'fresh' },
  });
});

void test('waiting for a turn, fetching digest/tool output, and handling interactions', async () => {
  const interaction = {
    id: 'question-1',
    kind: 'question',
    createdAt: 1,
    payload: { question: 'Continue?' },
  };
  const steps = [
    Response.json(chat),
    Response.json(turn('queued')),
    Response.json(turn('running')),
    Response.json(turn()),
    Response.json({ text: 'See part/assistant-1/part-1' }),
    Response.json({ content: 'output', truncated: false }),
    Response.json({ items: [interaction] }),
    Response.json({ replied: true }),
    Response.json({ rejected: true }),
  ];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'));
  const session = await client.chats.get('chat-1');
  assert.equal((await session.waitTurn('message-1', { pollIntervalMs: 1 })).status, 'completed');
  assert.equal(
    (await session.digest('message-1', { max: 6000 })).text,
    'See part/assistant-1/part-1'
  );
  assert.equal((await session.tool('part/assistant-1/part-1')).content, 'output');
  assert.deepEqual((await session.interactions.list()).items, [interaction]);
  assert.deepEqual(await session.interactions.reply('question-1', { answers: [['yes']] }), {
    replied: true,
  });
  assert.deepEqual(await session.interactions.reject('question-1'), { rejected: true });
  assert.equal(calls[4]?.url.searchParams.get('max'), '6000');
  assert.equal(calls[5]?.url.pathname, `${chatPath}/tools/part%2Fassistant-1%2Fpart-1`);
  assert.equal(calls[7]?.url.pathname, `${chatPath}/interactions/question-1/reply`);
  assert.equal(calls[7]?.body, '{"answers":[["yes"]]}');
  assert.equal(calls[8]?.url.pathname, `${chatPath}/interactions/question-1/reject`);
});

void test('config routes use the config scope only for management and log access', async () => {
  const value = { id: 'resource-1', name: 'Test configuration' };
  const build = { buildId: 'build-1', status: 'queued' };
  const steps = [
    Response.json({ items: [value], nextCursor: null }),
    Response.json(value),
    Response.json(value, { status: 201 }),
    Response.json(value),
    Response.json(build, { status: 202 }),
    Response.json(build),
    Response.json({ items: [{ text: 'preparing' }], nextCursor: 'next' }),
    new Response(null, { status: 204 }),
    new Response(null, { status: 204 }),
    Response.json({ items: [value] }),
    Response.json(value),
    Response.json(value, { status: 201 }),
    Response.json(value),
    new Response(null, { status: 204 }),
  ];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'), {
    token: scope => scope,
  });
  const { environments, profiles } = client;
  await environments.list({ limit: 2, cursor: 'saved/+' });
  await environments.get('resource-1');
  await environments.create({ name: value.name });
  await environments.update('resource-1', { name: 'Updated' });
  assert.equal(
    (await environments.build('resource-1', { expectedRevision: 0 })).buildId,
    'build-1'
  );
  assert.deepEqual(await environments.buildStatus('resource-1'), build);
  assert.equal(
    (await environments.buildLogs('resource-1', 'build-1', { cursor: 'last' })).nextCursor,
    'next'
  );
  await environments.cancelBuild('resource-1', 'build-1');
  await environments.delete('resource-1');
  await profiles.list();
  await profiles.get('resource-1');
  await profiles.create({ name: value.name });
  await profiles.update('resource-1', { description: null });
  await profiles.delete('resource-1');
  const environment = '/v1/environments/resource-1';
  const profile = '/v1/profiles/resource-1';
  assert.deepEqual(
    calls.map(call => `${call.method} ${call.url.pathname}`),
    [
      'GET /v1/environments',
      `GET ${environment}`,
      'POST /v1/environments',
      `PATCH ${environment}`,
      `POST ${environment}/builds`,
      `GET ${environment}/builds/current`,
      `GET ${environment}/builds/build-1/logs`,
      `POST ${environment}/builds/build-1/cancel`,
      `DELETE ${environment}`,
      'GET /v1/profiles',
      `GET ${profile}`,
      'POST /v1/profiles',
      `PATCH ${profile}`,
      `DELETE ${profile}`,
    ]
  );
  assert.deepEqual(
    calls.map(
      (call, index) =>
        call.headers.get('authorization') ===
        `Bearer ${[0, 1, 5, 9, 10].includes(index) ? sandboxScopes.read : sandboxScopes.config}`
    ),
    Array.from({ length: 14 }, () => true)
  );
  assert.equal(calls[0]?.url.searchParams.get('cursor'), 'saved/+');
  assert.equal(calls[4]?.body, '{"expectedRevision":0}');
  assert.equal(calls[6]?.url.searchParams.get('cursor'), 'last');
});

void test('message wake and replay uses the same key and the use scope to check readiness', async () => {
  const steps = [
    Response.json(chat),
    fail(503, 'sandbox_starting', { dispatched: false }),
    Response.json(sandbox),
    Response.json({ messageId: 'message-2', delivery: 'queued' }, { status: 202 }),
  ];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'), {
    token: scope => scope,
  });
  const session = await client.chats.get('chat-1');
  await session.send('Next', { model: 'test/model' });
  assert.deepEqual(
    calls.slice(1).map(call => call.url.pathname),
    [`${chatPath}/messages`, sandboxPath, `${chatPath}/messages`]
  );
  const key = calls[1]?.headers.get('idempotency-key');
  assert.ok(key);
  assert.equal(calls[3]?.headers.get('idempotency-key'), key);
  assert.equal(calls[1]?.signal, calls[3]?.signal);
  assert.equal(calls[2]?.signal, calls[3]?.signal);
  assert.ok(
    calls
      .slice(1)
      .every(call => call.headers.get('authorization') === `Bearer ${sandboxScopes.use}`)
  );
});
