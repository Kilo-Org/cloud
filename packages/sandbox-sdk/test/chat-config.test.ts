import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sandboxScopes } from '../src/index.js';
import { configInput, configWire } from '../src/config-types.js';
import { environmentBuildAcceptedSchema } from '../src/environment-build-status.js';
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
    Response.json({ messageId: 'message-2', delivery: 'queued' }, { status: 200 }),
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
  const result = await box.chats.create({ prompt: 'Hello', model: 'test/model' });
  assert.deepEqual(result.chat.info, chat);
  assert.deepEqual(result.initialTurn, created.initialTurn);
  const [, initial, replay] = calls;
  assert.equal(calls.length, 3);
  assert.ok(initial?.headers.get('idempotency-key'));
  assert.equal(replay?.headers.get('idempotency-key'), initial.headers.get('idempotency-key'));
  assert.equal(replay?.body, initial.body);
  assert.equal(replay?.operationSignal, initial.operationSignal);
});

void test('chat send replays a disconnected accepted response with the same key', async () => {
  const sent = { messageId: 'message-1', delivery: 'queued' };
  const steps = [Response.json(chat), droppedJson(200), Response.json(sent, { status: 200 })];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'));
  const session = await client.chats.get(chat.id);
  assert.deepEqual(await session.send('Hello', { model: 'test/model' }), sent);
  const [, initial, replay] = calls;
  assert.equal(calls.length, 3);
  assert.ok(initial?.headers.get('idempotency-key'));
  assert.equal(replay?.headers.get('idempotency-key'), initial.headers.get('idempotency-key'));
  assert.equal(replay?.body, initial.body);
  assert.equal(replay?.operationSignal, initial.operationSignal);
});

const event = (type: string) => ({ entityId: 'message-1', type, timestamp: '1', data: {} });

void test('chat long-poll follows opaque cursors and drains backlog without waiting', async () => {
  const { client, calls } = mock(call => {
    if (call.url.pathname === chatPath) return Response.json(chat);
    const cursor = call.url.searchParams.get('cursor');
    switch (cursor) {
      case 'saved/+':
        return Response.json({
          items: [event('one')],
          cursor: 'next',
          hasMore: true,
          chatStatus: 'running',
        });
      case 'next':
        return Response.json({ items: [], cursor: 'final', hasMore: false, chatStatus: 'running' });
      default:
        return Response.json({
          items: [event('two')],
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
  assert.deepEqual(seen, [event('one'), event('two')]);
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

void test('chat events resume from the last fully consumed page after a caller abort', async () => {
  const { client } = mock(call => {
    if (call.url.pathname === chatPath) return Response.json(chat);
    const cursor = call.url.searchParams.get('cursor');
    return Response.json(
      cursor === 'saved'
        ? { items: [event('one')], cursor: 'first', hasMore: true, chatStatus: 'running' }
        : {
            items: [event('two'), event('three')],
            cursor: 'second',
            hasMore: false,
            chatStatus: 'running',
          }
    );
  });
  const session = await client.chats.get('chat-1');
  const controller = new AbortController();
  const events = session.events({ cursor: 'saved', follow: true, signal: controller.signal });
  try {
    assert.equal((await events.next()).value?.type, 'one');
    assert.equal((await events.next()).value?.type, 'two');
    controller.abort();
    await assert.rejects(events.next(), { code: 'aborted', details: { cursor: 'first' } });
  } finally {
    await events.return(undefined);
  }
});

void test('config and async chat validation match the canonical contracts before sending requests', async () => {
  const { client, calls } = mock(call =>
    Response.json(call.url.pathname === chatPath ? chat : sandbox)
  );
  const box = await client.sandboxes.get(sandboxId);
  const session = await client.chats.get('chat-1');
  const extra = { name: 'fixture', typo: true };
  const secrets = Object.fromEntries(
    Array.from({ length: 51 }, (_, index) => [`KEY_${index}`, 'fixture'])
  );
  assert.deepEqual(configInput.environment.parse(extra), { name: 'fixture' });
  assert.equal(configInput.environment.safeParse({ ...extra, egressAudit: true }).success, false);
  await assert.rejects(client.environments.create({ name: 'fixture', secrets }), {
    code: 'invalid_option',
  });
  await assert.rejects(box.chats.create({ model: '', prompt: 'fixture' }), {
    code: 'invalid_option',
  });
  await assert.rejects(session.send('fixture', { model: '' }), { code: 'invalid_option' });
  await assert.rejects(
    client.environments.update(sandboxId, {
      requiredHosts: Array.from({ length: 51 }, (_, index) => `h${index}.example.com`),
    }),
    { code: 'invalid_option' }
  );
  assert.equal(calls.length, 2);
});

void test('profile commands bound blank padding and raw list length', () => {
  const atCap = Array.from({ length: 20 }, (_, index) => `cmd ${index}`);
  assert.equal(
    configInput.profile.safeParse({ name: 'default', commands: [...atCap, '', '\t', ' '] }).success,
    true
  );
  assert.equal(
    configInput.profile.safeParse({
      name: 'default',
      commands: Array.from({ length: 21 }, () => ''),
    }).success,
    false
  );
  assert.equal(
    configInput.profile.safeParse({
      name: 'default',
      commands: Array.from({ length: 41 }, () => 'x'),
    }).success,
    false
  );
});

void test('profile agent config matches the canonical agent contract', () => {
  const id = '00000000-0000-4000-8000-000000000010';
  const time = '2026-01-01T00:00:00.000Z';
  const profileWithAgentConfig = (config: Record<string, unknown>) => ({
    id,
    name: 'Default',
    description: null,
    isDefault: false,
    createdAt: time,
    updatedAt: time,
    lastUsedAt: null,
    vars: [],
    commands: [],
    mcpServers: [],
    skills: [],
    agents: [
      {
        id,
        slug: 'planner',
        name: 'Planner',
        config,
        createdAt: time,
        updatedAt: time,
      },
    ],
    kiloCommands: [],
    instructions: [],
  });
  assert.equal(
    configWire.profile.safeParse(profileWithAgentConfig({ variant: 'fast' })).success,
    false
  );
  assert.equal(
    configWire.profile.safeParse(profileWithAgentConfig({ model: 'test/model', variant: 'fast' }))
      .success,
    true
  );
});

void test('an expired chat cursor returns a typed error with the replacement cursor before yielding items', async () => {
  const { client } = mock(call =>
    Response.json(
      call.url.pathname === chatPath
        ? chat
        : {
            items: [event('reset')],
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
    Response.json({
      messageId: 'message-1',
      text: 'See part/assistant-1/part-1',
      truncated: false,
    }),
    Response.json({ content: 'output', truncated: false, totalBytes: 6 }),
    Response.json({ items: [interaction] }),
    Response.json({ replied: true }),
    Response.json({ rejected: true }),
  ];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'), {
    token: scope => scope,
  });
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
  assert.equal(calls[4]?.headers.get('authorization'), `Bearer ${sandboxScopes.read}`);
  assert.equal(calls[5]?.url.pathname, `${chatPath}/tools/part%2Fassistant-1%2Fpart-1`);
  assert.equal(calls[5]?.headers.get('authorization'), `Bearer ${sandboxScopes.use}`);
  assert.equal(calls[7]?.url.pathname, `${chatPath}/interactions/question-1/reply`);
  assert.equal(calls[7]?.body, '{"answers":[["yes"]]}');
  assert.equal(calls[8]?.url.pathname, `${chatPath}/interactions/question-1/reject`);
});

void test('config routes use the config scope only for management and log access', async () => {
  const id = '00000000-0000-4000-8000-000000000010';
  const buildId = '00000000-0000-4000-8000-000000000020';
  const name = 'Test configuration';
  const time = '2026-01-01T00:00:00.000Z';
  const identity = { id, name, createdAt: time, updatedAt: time };
  const env = {
    ...identity,
    repositories: [{ platform: 'github', repoFullName: 'o/r' }],
    configurationRevision: 1,
    sandboxAllocation: null,
  };
  const profile = { ...identity, description: null, isDefault: false };
  const build = {
    buildId,
    revision: 1,
    trigger: 'manual',
    state: 'queued',
    outcome: null,
    step: null,
    failureReason: null,
    failureDetail: null,
    sourceCommit: null,
    sourceBranch: null,
    setupDurationMs: null,
    createdAt: 1,
    finishedAt: null,
    cleanup: 'not_started',
    logTruncated: false,
  };
  const current = {
    environmentId: id,
    supported: true,
    unsupportedReason: null,
    configurationRevision: 1,
    activeBuild: build,
    latestBuild: build,
    published: null,
    automaticBackoff: null,
    sessionPreparationBudgetMs: 1000,
  };
  const success = { success: true };
  const steps = [
    Response.json({ items: [{ ...env, plainVarCount: 0, secretCount: 0, commandCount: 0 }] }),
    Response.json({
      ...env,
      plainVars: [],
      commands: [],
      startCommands: [],
      secretKeys: [],
      egressMode: null,
      egressAllowlist: null,
      egressRequiredHosts: [],
      isDraft: false,
    }),
    Response.json({ id }, { status: 201 }),
    Response.json({ ...success, configurationRevision: 2 }),
    Response.json({ buildId, status: 'accepted', created: true }, { status: 202 }),
    Response.json(current),
    Response.json(build),
    Response.json({
      buildId,
      lines: [{ seq: 4, text: 'preparing' }],
      nextCursor: 5,
      truncated: false,
      complete: false,
    }),
    Response.json({ status: 'canceled' }),
    Response.json(success),
    Response.json({
      items: [
        {
          ...profile,
          varCount: 0,
          commandCount: 0,
          mcpServerCount: 0,
          skillCount: 0,
          agentCount: 0,
          kiloCommandCount: 0,
          instructionCount: 0,
        },
      ],
    }),
    Response.json({
      ...profile,
      lastUsedAt: null,
      vars: [],
      commands: [],
      mcpServers: [],
      skills: [],
      agents: [],
      kiloCommands: [],
      instructions: [],
    }),
    Response.json({ id }, { status: 201 }),
    Response.json(success),
    Response.json(success),
  ];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'), {
    token: scope => scope,
  });
  const { environments, profiles } = client;
  assert.equal((await environments.list()).items[0]?.id, id);
  assert.equal((await environments.get(id)).name, name);
  assert.deepEqual(
    await environments.create({ name, repository: { platform: 'gitlab', projectPath: 'o/r' } }),
    { id }
  );
  assert.equal(
    (await environments.update(id, { secrets: [{ key: 'EXAMPLE', delete: true }] }))
      .configurationRevision,
    2
  );
  assert.equal((await environments.build(id, { expectedRevision: 1 })).buildId, buildId);
  assert.deepEqual(await environments.buildStatus(id), current);
  assert.deepEqual(await environments.getBuild(id, buildId), build);
  assert.equal((await environments.buildLogs(id, buildId, { cursor: 4 })).nextCursor, 5);
  assert.deepEqual(await environments.cancelBuild(id, buildId), { status: 'canceled' });
  assert.deepEqual(await environments.delete(id), success);
  assert.equal((await profiles.list()).items[0]?.id, id);
  assert.equal((await profiles.get(id)).name, name);
  assert.deepEqual(await profiles.create({ name }), { id });
  assert.deepEqual(await profiles.update(id, { description: 'Updated' }), success);
  assert.deepEqual(await profiles.delete(id), success);
  const environment = `/v1/environments/${id}`;
  const profilesPath = `/v1/profiles/${id}`;
  assert.deepEqual(
    calls.map(call => `${call.method} ${call.url.pathname}`),
    [
      'GET /v1/environments',
      `GET ${environment}`,
      'POST /v1/environments',
      `PATCH ${environment}`,
      `POST ${environment}/builds`,
      `GET ${environment}/builds/current`,
      `GET ${environment}/builds/${buildId}`,
      `GET ${environment}/builds/${buildId}/logs`,
      `POST ${environment}/builds/${buildId}/cancel`,
      `DELETE ${environment}`,
      'GET /v1/profiles',
      `GET ${profilesPath}`,
      'POST /v1/profiles',
      `PATCH ${profilesPath}`,
      `DELETE ${profilesPath}`,
    ]
  );
  assert.deepEqual(
    calls.map(call => call.headers.get('authorization')),
    calls.map(
      (_, i) =>
        `Bearer ${[0, 1, 5, 6, 10, 11].includes(i) ? sandboxScopes.read : sandboxScopes.config}`
    )
  );
  assert.equal(calls[0]?.url.search, '');
  assert.equal(calls[4]?.body, '{"expectedRevision":1}');
  assert.equal(calls[7]?.url.searchParams.get('cursor'), '4');
});

void test('message wake and replay uses the same key and the use scope to check readiness', async () => {
  const steps = [
    Response.json(chat),
    fail(503, 'sandbox_starting', { dispatched: false }),
    Response.json(sandbox),
    Response.json({ messageId: 'message-2', delivery: 'queued' }, { status: 200 }),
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
  assert.equal(calls[1]?.operationSignal, calls[3]?.operationSignal);
  assert.equal(calls[2]?.operationSignal, calls[3]?.operationSignal);
  assert.ok(
    calls
      .slice(1)
      .every(call => call.headers.get('authorization') === `Bearer ${sandboxScopes.use}`)
  );
});

void test('environment build status schemas reject unexpected fields', () => {
  const accepted = {
    status: 'accepted',
    buildId: '00000000-0000-4000-8000-0000000000b1',
    created: true,
  };
  assert.deepEqual(environmentBuildAcceptedSchema.parse(accepted), accepted);
  assert.equal(
    environmentBuildAcceptedSchema.safeParse({ ...accepted, unexpected: true }).success,
    false
  );
});

void test('chat lists have distinct query contracts and both return summary records', async () => {
  const summary = { id: chat.id, kiloSessionId: chat.kiloSessionId, status: 'idle' };
  const { client, calls } = mock(call =>
    Response.json(call.url.pathname === sandboxPath ? sandbox : { items: [summary] })
  );
  const box = await client.sandboxes.get(sandboxId);
  assert.deepEqual(await box.chats.list(), { items: [summary] });
  assert.deepEqual(await client.chats.list({ limit: 2 }), { items: [summary] });
  assert.deepEqual(
    calls.slice(1).map(call => call.url.pathname + call.url.search),
    [`${sandboxPath}/chats`, '/v1/chats?limit=2']
  );
});
