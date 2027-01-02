import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient, SandboxError, sandboxScopes } from '../src/index.js';
import {
  api,
  chat,
  chatPath,
  fail,
  lifecycle,
  me,
  mock,
  output,
  exitFrame,
  processId,
  sandbox,
  sandboxId,
  sandboxPath,
  startFrame,
  stream,
} from './http.js';

void test('preflights the exact repository policy without an idempotency key', async () => {
  const body = {
    repositoryPolicy: 'isolated-read-only',
    repositories: [{ platform: 'github', fullName: 'example/source', branch: 'main' }],
  } as const;
  const expected = {
    repositoryPolicy: body.repositoryPolicy,
    provider: 'kilo-managed',
    organizationId: 'test-org',
    repository: body.repositories[0].fullName,
    model: 'anthropic/claude-sonnet-4.6',
  };
  const { client, calls } = mock(() => Response.json(expected));
  assert.deepEqual(
    await client.sandboxes.preflight({ ...body, repositories: [...body.repositories] }),
    expected
  );
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.url.pathname, '/v1/sandboxes/preflight');
  assert.equal(calls[0]?.headers.has('idempotency-key'), false);
  assert.deepEqual(JSON.parse(calls[0]?.body ?? 'null'), body);
});

void test('passes a stable allocation stop key through the sandbox client', async () => {
  const { client, calls } = mock(() =>
    Response.json({ operationId: crypto.randomUUID(), status: 'stopped' })
  );
  await client.sandboxes.stop('sbx_example', { idempotencyKey: 'allocation-stop-fixture' });
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.url.pathname, '/v1/sandboxes/sbx_example/stop');
  assert.equal(calls[0]?.headers.get('idempotency-key'), 'allocation-stop-fixture');
});

void test('409 file read wakes the sandbox, polls and replays within the same signal', async () => {
  const steps = [
    Response.json(sandbox),
    fail(409, 'sandbox_not_running'),
    Response.json({ ...sandbox, status: 'stopped' }),
    Response.json(lifecycle, { status: 202 }),
    Response.json({ ...sandbox, status: 'starting' }),
    Response.json(sandbox),
    new Response('file contents'),
  ];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'));
  const box = await client.sandboxes.get(sandboxId);
  assert.equal(await box.files.readText('tmp/sp ace+#.txt'), 'file contents');
  assert.deepEqual(
    calls.slice(1).map(call => `${call.method} ${call.url.pathname}`),
    [
      `GET ${sandboxPath}/files`,
      `GET ${sandboxPath}`,
      `POST ${sandboxPath}/start`,
      `GET ${sandboxPath}`,
      `GET ${sandboxPath}`,
      `GET ${sandboxPath}/files`,
    ]
  );
  assert.ok(calls[1]?.operationSignal);
  assert.ok(calls.slice(1).every(call => call.operationSignal === calls[1]?.operationSignal));
  assert.equal(calls.at(-1)?.url.searchParams.get('path'), 'tmp/sp ace+#.txt');
  assert.equal(box.info.status, 'running');
});

void test('503 startup replays buffered streamed file uploads and never sends another start', async () => {
  const steps = [
    Response.json(sandbox),
    fail(503, 'sandbox_starting', { dispatched: false }),
    Response.json({ ...sandbox, status: 'starting' }),
    Response.json(sandbox),
    Response.json({ path: 'file.txt', bytes: 5 }),
  ];
  const { client, calls } = mock(() => steps.shift() ?? fail(400, 'unexpected'));
  const box = await client.sandboxes.get(sandboxId);
  const content = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('he'));
      controller.enqueue(new TextEncoder().encode('llo'));
      controller.close();
    },
  });
  assert.deepEqual(
    await box.files.write('file.txt', content, { fileMode: 'append', mode: '0600' }),
    {
      path: 'file.txt',
      bytes: 5,
    }
  );
  assert.deepEqual(
    calls.slice(1).map(call => call.method),
    ['PUT', 'GET', 'GET', 'PUT']
  );
  const puts = calls.filter(call => call.method === 'PUT');
  assert.deepEqual(
    puts.map(call => call.body),
    ['hello', 'hello']
  );
  assert.deepEqual(
    puts.map(call => call.url.searchParams.get('fileMode')),
    ['append', 'append']
  );
  assert.ok(puts.every(call => call.headers.get('content-type') === 'application/octet-stream'));
});

void test('file and change-file downloads reject an oversized response without content-length', async () => {
  let cancelled = 0;
  const { client } = mock(call => {
    if (call.url.pathname === sandboxPath) return Response.json(sandbox);
    return new Response(
      new ReadableStream({
        start(controller) {
          const part = new Uint8Array(6 * 1024 * 1024);
          controller.enqueue(part);
          controller.enqueue(part);
        },
        cancel() {
          cancelled++;
        },
      })
    );
  });
  const box = await client.sandboxes.get(sandboxId);
  for (const read of [
    () => box.files.read('file.txt'),
    () => box.files.readText('file.txt'),
    () => box.changeFile('file.txt', 1),
  ]) {
    await assert.rejects(read(), { code: 'payload_too_large', retryable: false });
  }
  assert.equal(cancelled, 3);
});

void test('oversized JSON responses fail before a retry and oversized HTTP errors retain status', async () => {
  for (const status of [200, 403]) {
    const { client, calls } = mock(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              const part = new Uint8Array(6 * 1024 * 1024);
              for (let index = 0; index < 3; index++) controller.enqueue(part);
              controller.close();
            },
          }),
          { status }
        )
    );
    await assert.rejects(
      client.me(),
      status === 200 ? { code: 'payload_too_large' } : { code: 'http_error', status }
    );
    assert.equal(calls.length, 1);
  }
});

void test('successful file removal ignores cancellation failures and stays within its deadline', async () => {
  for (const cancel of [
    () => Promise.reject(new Error('Connection closed')),
    () => new Promise<void>(() => {}),
  ]) {
    const { client } = mock(call =>
      call.method === 'GET' ? Response.json(sandbox) : new Response(new ReadableStream({ cancel }))
    );
    const box = await client.sandboxes.get(sandboxId);
    await box.files.remove('file.txt', { timeoutMs: 100 });
  }
});

void test('file lists retain fractional modification timestamps', async () => {
  const listing = {
    entries: [{ name: 'file.txt', path: '/file.txt', type: 'file', size: 5, mtimeMs: 1234.5 }],
    nextCursor: null,
  };
  const { client } = mock(call =>
    Response.json(call.url.pathname === `${sandboxPath}/files/list` ? listing : sandbox)
  );
  const box = await client.sandboxes.get(sandboxId);
  assert.deepEqual(await box.files.list(), listing);
});

void test('an unknown outcome for an append, signal or interaction reply never repeats the mutation', async () => {
  const { client, calls } = mock(call => {
    if (call.url.pathname === sandboxPath) return Response.json(sandbox);
    if (call.url.pathname === chatPath) return Response.json(chat);
    throw new TypeError('Connection closed');
  });
  const box = await client.sandboxes.get(sandboxId);
  const session = await client.chats.get('chat-1');
  for (const action of [
    () => box.files.write('file.txt', 'hello', { fileMode: 'append' }),
    () => box.processes.signal(processId),
    () => session.interactions.reply('question-1', { answers: [['yes']] }),
  ]) {
    await assert.rejects(action, { code: 'network_error', retryable: true });
  }
  assert.deepEqual(
    calls.filter(call => call.method !== 'GET').map(call => call.method),
    ['PUT', 'POST', 'POST']
  );
});

void test('startup never treats a mutation dispatched by the server as replayable', async () => {
  const { client, calls } = mock(call =>
    call.method === 'GET'
      ? Response.json(sandbox)
      : fail(503, 'sandbox_starting', { dispatched: true })
  );
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.files.write('file.txt', 'hello'), { code: 'sandbox_starting' });
  assert.equal(calls.length, 2);
});

void test('raw HTTP errors classify and retry only the canonical retryable statuses', async () => {
  const denied = mock(() => new Response('denied', { status: 403 }));
  await assert.rejects(denied.client.me(), { code: 'http_error', status: 403, retryable: false });
  assert.equal(denied.calls.length, 1);

  for (const status of [429, 502, 503, 504]) {
    let attempts = 0;
    const { client, calls } = mock(() =>
      ++attempts === 1
        ? new Response('retry', { status, headers: { 'retry-after': '0' } })
        : Response.json(me)
    );
    assert.deepEqual(await client.me(), me);
    assert.equal(calls.length, 2);
  }
});

void test('the same deadline aborts an in-flight readiness read and prevents a replay', async () => {
  let reads = 0;
  const { client, calls } = mock(call => {
    if (call.method === 'PUT') return fail(409, 'sandbox_not_running');
    if (++reads === 1) return Response.json(sandbox);
    return new Promise<Response>(() => undefined);
  });
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.files.write('file.txt', 'hello', { timeoutMs: 100 }), {
    code: 'deadline_exceeded',
  });
  assert.equal(calls.length, 3);
  assert.ok(calls[1]?.operationSignal);
  assert.equal(calls[1].operationSignal, calls[2]?.operationSignal);
  assert.equal(calls[2]?.signal.aborted, true);
  assert.equal(calls[1].signal.reason, calls[2]?.signal.reason);
});

void test('caller abort interrupts readiness and preserves its reason', async () => {
  const cancel = new AbortController();
  const reason = new Error('Caller stopped');
  let reads = 0;
  const { client, calls } = mock(call => {
    if (call.method === 'PUT') return fail(409, 'sandbox_not_running');
    if (++reads === 1) return Response.json(sandbox);
    cancel.abort(reason);
    return new Promise<Response>(() => undefined);
  });
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(
    box.files.write('file.txt', 'data', { signal: cancel.signal }),
    error => error === reason
  );
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.signal?.reason, reason);
});

void test('an abort can bound a hanging resolver before any HTTP request', async () => {
  const client = createClient({ token: () => new Promise<string>(() => undefined) });
  await assert.rejects(client.me({ timeoutMs: 10 }), { code: 'deadline_exceeded' });
});

void test('a permanent workspace failure stops readiness polling and keeps its reason', async () => {
  const failed = { ...sandbox, status: 'failed', errorCode: 'workspace_setup_failed' };
  const { client, calls } = mock(() => Response.json(failed));
  const box = await client.sandboxes.get(sandboxId);
  assert.equal(box.info.errorCode, 'workspace_setup_failed');
  await assert.rejects(box.waitReady(), {
    code: 'sandbox_not_ready',
    details: { status: 'failed', deletionState: 'active', errorCode: 'workspace_setup_failed' },
  });
  assert.equal(calls.length, 2);
});

void test('unified errors preserve the public error envelope and handle a proxy error', async () => {
  const stub = [
    fail(409, 'file_exists', { field: 'path' }, false),
    new Response('Invalid proxy response', { status: 403 }),
  ];
  const { client, calls } = mock(() => stub.shift() ?? fail(400, 'unexpected'));
  await assert.rejects(client.sandboxes.options(), error => {
    assert.ok(error instanceof SandboxError);
    assert.deepEqual(
      [error.kind, error.code, error.status, error.retryable, error.details],
      ['Conflict', 'file_exists', 409, false, { field: 'path' }]
    );
    return true;
  });
  await assert.rejects(client.me(), {
    kind: 'Forbidden',
    code: 'http_error',
    status: 403,
    retryable: false,
  });
  assert.equal(calls.length, 2);
});

void test('a data endpoint returning 202 is a protocol error', async () => {
  const { client } = mock(call =>
    call.url.pathname === sandboxPath
      ? Response.json(sandbox)
      : Response.json(lifecycle, { status: 202 })
  );
  const box = await client.sandboxes.get(sandboxId);
  await assert.rejects(box.files.readText('file.txt'), {
    kind: 'ProtocolError',
    code: 'invalid_response',
  });
});

void test('one use credential can create, read and write files, exec, chat, and delete', async () => {
  const responses = [
    Response.json(sandbox, { status: 201 }),
    Response.json({ path: 'file.txt', bytes: 3 }),
    new Response('abc'),
    stream([startFrame, output(0, 'ok'), exitFrame]),
    Response.json({ chat, initialTurn: { messageId: 'message-1' } }, { status: 201 }),
    Response.json(lifecycle, { status: 202 }),
  ];
  const { client, calls } = mock(() => responses.shift() ?? fail(400, 'unexpected'));
  const box = await client.sandboxes.create();
  await box.files.write('file.txt', 'abc');
  assert.equal(await box.files.readText('file.txt'), 'abc');
  assert.equal((await box.exec(['cat', 'file.txt'])).stdout, 'ok');
  const created = await box.chats.create({ prompt: 'Hello', model: 'test/model' });
  assert.equal(created.chat.info.id, 'chat-1');
  assert.equal(created.initialTurn?.messageId, 'message-1');
  await box.delete();
  assert.ok(calls.every(call => call.headers.get('authorization') === 'Bearer fixture-use'));
  assert.equal(responses.length, 0);
});

void test('scope resolver selects read, use and config and adds organization on all routes', async () => {
  const { client, calls } = mock(
    call => {
      if (call.url.pathname === '/v1/me')
        return Response.json({ ...me, scope: sandboxScopes.read });
      if (call.url.pathname === sandboxPath) return Response.json(sandbox);
      if (call.url.pathname.endsWith('/files')) return new Response('file contents');
      if (call.url.pathname === '/v1/profiles')
        return Response.json({ id: '00000000-0000-4000-8000-000000000003' });
      return fail(400, 'unexpected', undefined, false);
    },
    { organizationId: 'org-1', token: scope => Promise.resolve(`fixture-${scope}`) }
  );
  await client.me();
  const box = await client.sandboxes.get(sandboxId);
  await box.files.readText('file.txt');
  await client.profiles.create({ name: 'Test profile' });
  assert.deepEqual(
    calls.map(call => call.headers.get('authorization')),
    [sandboxScopes.read, sandboxScopes.read, sandboxScopes.use, sandboxScopes.config].map(
      scope => `Bearer fixture-${scope}`
    )
  );
  assert.ok(calls.every(call => call.headers.get('x-kilocode-organizationid') === 'org-1'));
});

void test('resolver can prefer a config credential on endpoints shared by multiple scopes', async () => {
  const { client, calls } = mock(
    call =>
      Response.json(
        call.url.pathname === '/v1/sandboxes' ? { items: [], nextCursor: null } : { items: [] }
      ),
    {
      scope: sandboxScopes.config,
      token: scope => scope,
    }
  );
  await client.environments.list();
  await client.sandboxes.list();
  assert.deepEqual(
    calls.map(call => call.headers.get('authorization')),
    [sandboxScopes.config, sandboxScopes.read].map(scope => `Bearer ${scope}`)
  );
});

void test('default API origin is public and an environment override can include /v1', async () => {
  const old = process.env.KILO_SANDBOX_URL;
  const urls: string[] = [];
  try {
    delete process.env.KILO_SANDBOX_URL;
    const fetch: typeof globalThis.fetch = input => {
      urls.push(input instanceof Request ? input.url : input.toString());
      return Promise.resolve(Response.json(me));
    };
    await createClient({ token: 'fixture', fetch }).me();
    process.env.KILO_SANDBOX_URL = 'http://127.0.0.1:1234/v1';
    await createClient({ token: 'fixture', fetch }).me();
  } finally {
    if (old === undefined) delete process.env.KILO_SANDBOX_URL;
    else process.env.KILO_SANDBOX_URL = old;
  }
  assert.deepEqual(urls, ['https://cloud-agent.kiloapps.ai/v1/me', 'http://127.0.0.1:1234/v1/me']);
});

void test('start sends no body and change reads send the file revision and scope', async () => {
  const { client, calls } = mock(call => {
    if (call.url.pathname === sandboxPath) return Response.json(sandbox);
    if (call.url.pathname.endsWith('/start')) return Response.json(lifecycle, { status: 202 });
    if (call.url.pathname.endsWith('/changes')) {
      return Response.json({
        revision: 2,
        files: [{ path: 'src/fixture.ts', scope: 'against-base-branch', revision: 1 }],
        truncated: false,
      });
    }
    return new Response('content');
  });
  const box = await client.sandboxes.get(sandboxId);
  assert.deepEqual(await box.start(), lifecycle);
  const file = (await box.changes()).files[0];
  assert.ok(file);
  assert.equal(
    new TextDecoder().decode(await box.changeFile(file.path, file.revision, { scope: file.scope })),
    'content'
  );
  assert.equal(calls[1]?.body, '');
  assert.deepEqual(Object.fromEntries(calls[3]?.url.searchParams ?? []), {
    path: 'src/fixture.ts',
    revision: '1',
    scope: 'against-base-branch',
  });
});

void test('create sends the environment and profile ids the API advertises', async () => {
  const { client, calls } = mock(() => Response.json(sandbox, { status: 201 }));
  const environmentId = '11111111-1111-4111-8111-111111111111';
  const profileId = '22222222-2222-4222-8222-222222222222';

  await client.sandboxes.create({ environmentId, profileId, size: 'small' });

  assert.equal(calls[0]?.url.pathname, '/v1/sandboxes');
  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), {
    environmentId,
    profileId,
    size: 'small',
  });
});

void test('concurrent readiness waits share one wake and poll loop across handles', async () => {
  let waiting = false;
  let polls = 0;
  let starts = 0;
  const { client, calls } = mock(call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!waiting) return Response.json(sandbox);
      polls++;
      if (polls === 1) return Response.json({ ...sandbox, status: 'stopped' });
      return Response.json(sandbox);
    }
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/start`) {
      starts++;
      return Response.json(lifecycle, { status: 202 });
    }
    return fail(400, 'unexpected');
  });
  const boxes = await Promise.all([
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
  ]);
  waiting = true;
  const infos = await Promise.all(boxes.map(box => box.waitReady({ pollIntervalMs: 1 })));
  assert.deepEqual(
    infos.map(info => info.status),
    ['running', 'running', 'running']
  );
  assert.equal(starts, 1);
  assert.equal(polls, 2);
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
  assert.ok(boxes.every(box => box.info.status === 'running'));
});

void test('terminal readiness failures update every joined handle', async () => {
  const failed = { ...sandbox, status: 'failed', errorCode: 'workspace_setup_failed' };
  let waiting = false;
  let polls = 0;
  const { client } = mock(call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!waiting) return Response.json(sandbox);
      polls++;
      return Response.json(failed);
    }
    return fail(400, 'unexpected');
  });
  const [first, second] = await Promise.all([
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
  ]);
  waiting = true;
  const results = await Promise.allSettled([
    first.waitReady({ pollIntervalMs: 1 }),
    second.waitReady({ pollIntervalMs: 1 }),
  ]);
  assert.equal(polls, 1);
  assert.ok(results.every(result => result.status === 'rejected'));
  assert.equal(first.info.errorCode, 'workspace_setup_failed');
  assert.equal(second.info.errorCode, 'workspace_setup_failed');
});

void test('concurrent 409-ready operations coalesce wake and readiness polls', async () => {
  let waiting = false;
  let ready = false;
  let fileReads = 0;
  let polls = 0;
  let starts = 0;
  let releaseFiles!: () => void;
  const filesGate = new Promise<void>(resolve => {
    releaseFiles = resolve;
  });
  const { client } = mock(async call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!waiting) return Response.json(sandbox);
      polls++;
      if (polls === 1) return Response.json({ ...sandbox, status: 'stopped' });
      ready = true;
      return Response.json(sandbox);
    }
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/start`) {
      starts++;
      return Response.json(lifecycle, { status: 202 });
    }
    if (call.method === 'GET' && call.url.pathname === `${sandboxPath}/files`) {
      if (!ready) {
        fileReads++;
        if (fileReads === 3) releaseFiles();
        await filesGate;
        return fail(409, 'sandbox_not_running');
      }
      return new Response('ok');
    }
    return fail(400, 'unexpected');
  });
  const box = await client.sandboxes.get(sandboxId);
  waiting = true;
  assert.deepEqual(
    await Promise.all([
      box.files.readText('a.txt'),
      box.files.readText('b.txt'),
      box.files.readText('c.txt'),
    ]),
    ['ok', 'ok', 'ok']
  );
  assert.equal(fileReads, 3);
  assert.equal(starts, 1);
  assert.equal(polls, 2);
});

void test('concurrent start calls share one lifecycle request', async () => {
  let releaseStart!: () => void;
  const gate = new Promise<void>(resolve => {
    releaseStart = resolve;
  });
  let starts = 0;
  const { client } = mock(async call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) return Response.json(sandbox);
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/start`) {
      starts++;
      await gate;
      return Response.json(lifecycle, { status: 202 });
    }
    return fail(400, 'unexpected');
  });
  const box = await client.sandboxes.get(sandboxId);
  const first = box.start();
  const second = box.start();
  const third = box.start();
  releaseStart();
  assert.deepEqual(await Promise.all([first, second, third]), [lifecycle, lifecycle, lifecycle]);
  assert.equal(starts, 1);
});

void test('leader cancellation hands polling leadership to a follower and preserves wake state', async () => {
  let waiting = false;
  let polls = 0;
  let starts = 0;
  let pendingStarted!: () => void;
  const pending = new Promise<void>(resolve => {
    pendingStarted = resolve;
  });
  const { client } = mock(call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!waiting) return Response.json(sandbox);
      polls++;
      if (polls === 1) return Response.json({ ...sandbox, status: 'stopped' });
      if (polls === 2) {
        pendingStarted();
        return new Promise<Response>((_, reject) => {
          call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
        });
      }
      return Response.json({ ...sandbox, status: 'stopped' });
    }
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/start`) {
      starts++;
      return Response.json(lifecycle, { status: 202 });
    }
    return fail(400, 'unexpected');
  });
  const [leaderBox, followerBox] = await Promise.all([
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
  ]);
  const leader = new AbortController();
  const reason = new Error('leader cancelled');
  waiting = true;
  const leaderWait = leaderBox.waitReady({ pollIntervalMs: 1, signal: leader.signal });
  const followerWait = followerBox.waitReady({ pollIntervalMs: 1 });
  await pending;
  leader.abort(reason);
  await assert.rejects(leaderWait, error => error === reason);
  await assert.rejects(followerWait, { code: 'sandbox_not_ready' });
  assert.equal(starts, 1);
  assert.equal(polls, 3);
  assert.equal(followerBox.info.status, 'stopped');
});

void test('follower cancellation does not disturb shared readiness polling', async () => {
  let waiting = false;
  let polls = 0;
  let starts = 0;
  let poll2Started!: () => void;
  const poll2 = new Promise<void>(resolve => {
    poll2Started = resolve;
  });
  let releasePoll!: () => void;
  const pollGate = new Promise<void>(resolve => {
    releasePoll = resolve;
  });
  const { client } = mock(async call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!waiting) return Response.json(sandbox);
      polls++;
      if (polls === 1) return Response.json({ ...sandbox, status: 'stopped' });
      if (polls === 2) {
        poll2Started();
        await pollGate;
        return Response.json(sandbox);
      }
      return Response.json(sandbox);
    }
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/start`) {
      starts++;
      return Response.json(lifecycle, { status: 202 });
    }
    return fail(400, 'unexpected');
  });
  const [leaderBox, followerBox] = await Promise.all([
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
  ]);
  const follower = new AbortController();
  const reason = new Error('follower cancelled');
  waiting = true;
  const leaderWait = leaderBox.waitReady({ pollIntervalMs: 1 });
  const followerWait = followerBox.waitReady({ pollIntervalMs: 1, signal: follower.signal });
  await poll2;
  follower.abort(reason);
  await assert.rejects(followerWait, error => error === reason);
  releasePoll();
  assert.equal((await leaderWait).status, 'running');
  assert.equal(starts, 1);
  assert.equal(polls, 2);
});

void test('aborting the last waiter removes the flight for a later wait', async () => {
  let waiting = false;
  let polls = 0;
  let starts = 0;
  let pendingStarted!: () => void;
  const pending = new Promise<void>(resolve => {
    pendingStarted = resolve;
  });
  const { client } = mock(call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!waiting) return Response.json(sandbox);
      polls++;
      if (polls === 1) return Response.json({ ...sandbox, status: 'stopped' });
      if (polls === 2) {
        pendingStarted();
        return new Promise<Response>((_, reject) => {
          call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
        });
      }
      return Response.json(sandbox);
    }
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/start`) {
      starts++;
      return Response.json(lifecycle, { status: 202 });
    }
    return fail(400, 'unexpected');
  });
  const box = await client.sandboxes.get(sandboxId);
  const cancel = new AbortController();
  const reason = new Error('last waiter cancelled');
  waiting = true;
  const first = box.waitReady({ pollIntervalMs: 1, signal: cancel.signal });
  await pending;
  cancel.abort(reason);
  await assert.rejects(first, error => error === reason);
  assert.equal((await box.waitReady({ pollIntervalMs: 1 })).status, 'running');
  assert.equal(starts, 1);
  assert.equal(polls, 3);
});

void test('leader cancellation during start does not poison remaining readiness waiters', async () => {
  let waiting = false;
  let polls = 0;
  let starts = 0;
  let startStarted!: () => void;
  const startPending = new Promise<void>(resolve => {
    startStarted = resolve;
  });
  const { client } = mock(call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!waiting) return Response.json(sandbox);
      polls++;
      if (polls <= 2) return Response.json({ ...sandbox, status: 'stopped' });
      return Response.json(sandbox);
    }
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/start`) {
      starts++;
      if (starts === 1) {
        startStarted();
        return new Promise<Response>((_, reject) => {
          call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
        });
      }
      return Response.json(lifecycle, { status: 202 });
    }
    return fail(400, 'unexpected');
  });
  const [leaderBox, followerBox] = await Promise.all([
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
  ]);
  const leader = new AbortController();
  const reason = new Error('leader cancelled during start');
  waiting = true;
  const leaderWait = leaderBox.waitReady({ pollIntervalMs: 1, signal: leader.signal });
  const followerWait = followerBox.waitReady({ pollIntervalMs: 1 });
  await startPending;
  leader.abort(reason);
  await assert.rejects(leaderWait, error => error === reason);
  assert.equal((await followerWait).status, 'running');
  assert.equal(starts, 2);
  assert.equal(polls, 3);
});

void test('onReady starting waits share polling without waking a stopped sandbox', async () => {
  let polling = false;
  let polls = 0;
  let starts = 0;
  let started = false;
  let fileReads = 0;
  let pollingStarted!: () => void;
  const pollPending = new Promise<void>(resolve => {
    pollingStarted = resolve;
  });
  let secondRead!: () => void;
  const secondReadPending = new Promise<void>(resolve => {
    secondRead = resolve;
  });
  let releasePoll!: () => void;
  const pollGate = new Promise<void>(resolve => {
    releasePoll = resolve;
  });
  const { client } = mock(async call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!polling) return Response.json(sandbox);
      polls++;
      if (polls === 1) {
        pollingStarted();
        await pollGate;
        return Response.json({ ...sandbox, status: 'stopped' });
      }
      return Response.json(sandbox);
    }
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/start`) {
      starts++;
      started = true;
      return Response.json(lifecycle, { status: 202 });
    }
    if (call.method === 'GET' && call.url.pathname === `${sandboxPath}/files`) {
      fileReads++;
      if (fileReads === 2) secondRead();
      if (!started) return fail(503, 'sandbox_starting', { dispatched: false });
      return new Response('ok');
    }
    return fail(400, 'unexpected');
  });
  const [firstBox, secondBox] = await Promise.all([
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
  ]);
  polling = true;
  const first = firstBox.files.readText('a.txt');
  await pollPending;
  const second = secondBox.files.readText('b.txt');
  await secondReadPending;
  await new Promise<void>(resolve => setImmediate(resolve));
  releasePoll();
  const results = await Promise.allSettled([first, second]);
  assert.ok(
    results.every(
      result => result.status === 'rejected' && result.reason.code === 'sandbox_not_ready'
    )
  );
  assert.equal(starts, 0);
  assert.equal(polls, 1);
});

void test('onReady operations do not wait for an active readiness flight', async () => {
  let polling = false;
  let polls = 0;
  let pollStarted!: () => void;
  const pollPending = new Promise<void>(resolve => {
    pollStarted = resolve;
  });
  let releasePoll!: () => void;
  const pollGate = new Promise<void>(resolve => {
    releasePoll = resolve;
  });
  const { client } = mock(async call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!polling) return Response.json(sandbox);
      polls++;
      pollStarted();
      await pollGate;
      return fail(400, 'bad_request', undefined, false);
    }
    if (call.method === 'GET' && call.url.pathname === `${sandboxPath}/files`) {
      return new Response('ok');
    }
    return fail(400, 'unexpected');
  });
  const [waitingBox, actionBox] = await Promise.all([
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
  ]);
  polling = true;
  const wait = waitingBox.waitReady({ pollIntervalMs: 60_000 });
  await pollPending;
  assert.equal(await actionBox.files.readText('a.txt', { timeoutMs: 500 }), 'ok');
  assert.equal(polls, 1);
  releasePoll();
  await assert.rejects(wait, { code: 'bad_request', status: 400 });
});

void test('joining with a shorter poll interval shortens an active wait sleep', async () => {
  let waiting = false;
  let polls = 0;
  let firstPolled!: () => void;
  const firstPoll = new Promise<void>(resolve => {
    firstPolled = resolve;
  });
  const { client } = mock(call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!waiting) return Response.json(sandbox);
      polls++;
      if (polls === 1) {
        firstPolled();
        return Response.json({ ...sandbox, status: 'starting' });
      }
      return Response.json(sandbox);
    }
    return fail(400, 'unexpected');
  });
  const [longBox, shortBox] = await Promise.all([
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
  ]);
  const cancel = new AbortController();
  waiting = true;
  const longWait = longBox.waitReady({ pollIntervalMs: 60_000, signal: cancel.signal });
  longWait.catch(() => undefined);
  await firstPoll;
  await new Promise<void>(resolve => setImmediate(resolve));
  const shortWait = shortBox.waitReady({ pollIntervalMs: 1, timeoutMs: 500 });
  try {
    assert.equal((await shortWait).status, 'running');
    assert.equal((await longWait).status, 'running');
  } finally {
    cancel.abort(new Error('cleanup'));
  }
  assert.equal(polls, 2);
});

void test('aborting a wake-promoting waiter restores already-starting permissions', async () => {
  let polling = false;
  let polls = 0;
  let starts = 0;
  let pollStarted!: () => void;
  const pollPending = new Promise<void>(resolve => {
    pollStarted = resolve;
  });
  let releasePoll!: () => void;
  const pollGate = new Promise<void>(resolve => {
    releasePoll = resolve;
  });
  const { client } = mock(async call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!polling) return Response.json(sandbox);
      polls++;
      if (polls === 1) {
        pollStarted();
        await pollGate;
        return Response.json({ ...sandbox, status: 'stopped' });
      }
      return Response.json(sandbox);
    }
    if (call.method === 'GET' && call.url.pathname === `${sandboxPath}/files`) {
      if (starts === 0) return fail(503, 'sandbox_starting', { dispatched: false });
      return new Response('ok');
    }
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/start`) {
      starts++;
      return Response.json(lifecycle, { status: 202 });
    }
    return fail(400, 'unexpected');
  });
  const [actionBox, waiterBox] = await Promise.all([
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
  ]);
  polling = true;
  const action = actionBox.files.readText('a.txt');
  await pollPending;
  const waiter = new AbortController();
  const reason = new Error('cancel wake waiter');
  const waiterWait = waiterBox.waitReady({ pollIntervalMs: 1, signal: waiter.signal });
  await new Promise<void>(resolve => setImmediate(resolve));
  waiter.abort(reason);
  await assert.rejects(waiterWait, error => error === reason);
  releasePoll();
  await assert.rejects(action, { code: 'sandbox_not_ready' });
  assert.equal(starts, 0);
  assert.equal(polls, 1);
});

void test('leader cancellation during poll sleep hands sleep phase to a follower', async () => {
  let waiting = false;
  let polls = 0;
  let firstPolled!: () => void;
  const firstPoll = new Promise<void>(resolve => {
    firstPolled = resolve;
  });
  const { client } = mock(call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) {
      if (!waiting) return Response.json(sandbox);
      polls++;
      if (polls === 1) {
        firstPolled();
        return Response.json({ ...sandbox, status: 'starting' });
      }
      return Response.json(sandbox);
    }
    return fail(400, 'unexpected');
  });
  const [leaderBox, followerBox] = await Promise.all([
    client.sandboxes.get(sandboxId),
    client.sandboxes.get(sandboxId),
  ]);
  const leader = new AbortController();
  const reason = new Error('leader cancelled during sleep');
  waiting = true;
  const leaderWait = leaderBox.waitReady({ pollIntervalMs: 250, signal: leader.signal });
  const followerWait = followerBox.waitReady({ pollIntervalMs: 250 });
  await firstPoll;
  await new Promise<void>(resolve => setImmediate(resolve));
  leader.abort(reason);
  await assert.rejects(leaderWait, error => error === reason);
  assert.equal((await followerWait).status, 'running');
  assert.equal(polls, 2);
});

void test('leader cancellation during shared start hands off to a remaining start waiter', async () => {
  let starts = 0;
  let startPending!: () => void;
  const pending = new Promise<void>(resolve => {
    startPending = resolve;
  });
  const { client } = mock(call => {
    if (call.method === 'GET' && call.url.pathname === sandboxPath) return Response.json(sandbox);
    if (call.method === 'POST' && call.url.pathname === `${sandboxPath}/start`) {
      starts++;
      if (starts === 1) {
        startPending();
        return new Promise<Response>((_, reject) => {
          call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
        });
      }
      return Response.json(lifecycle, { status: 202 });
    }
    return fail(400, 'unexpected');
  });
  const box = await client.sandboxes.get(sandboxId);
  const cancel = new AbortController();
  const reason = new Error('leader cancelled during start');
  const first = box.start({ signal: cancel.signal });
  const second = box.start();
  await pending;
  await new Promise<void>(resolve => setImmediate(resolve));
  cancel.abort(reason);
  await assert.rejects(first, error => error === reason);
  assert.deepEqual(await second, lifecycle);
  assert.equal(starts, 2);
});

void test('create sends branch overrides for an environment and refuses two repos without one', async () => {
  const { client, calls } = mock(() => Response.json(sandbox, { status: 201 }));
  const environmentId = '11111111-1111-4111-8111-111111111111';
  const repositories = [
    { platform: 'github' as const, fullName: 'acme/web', branch: 'release' },
    { platform: 'gitlab' as const, fullName: 'group/subgroup/api', branch: 'release' },
  ];

  await client.sandboxes.create({ environmentId, repositories });

  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), { environmentId, repositories });
  await assert.rejects(client.sandboxes.create({ repositories }), {
    kind: 'InvalidRequest',
    code: 'invalid_option',
  });
  assert.equal(calls.length, 1);
});

void test('create strips unknown repository fields and rejects invalid known fields', async () => {
  const { client, calls } = mock(() => Response.json(sandbox, { status: 201 }));
  await client.sandboxes.create({
    repositories: [
      {
        platform: 'github',
        fullName: 'acme/web',
        unknownField: 'drop-me',
      } as unknown as { platform: 'github'; fullName: string },
    ],
  });

  assert.deepEqual(JSON.parse(calls[0]?.body ?? '{}'), {
    repositories: [{ platform: 'github', fullName: 'acme/web' }],
  });

  for (const repository of [
    { platform: 'bitbucket', fullName: 'acme/web' },
    { platform: 'github', fullName: 'acme' },
    { platform: 'github', fullName: 'acme/..' },
    { platform: 'github', fullName: 'acme/web', branch: '' },
  ]) {
    await assert.rejects(client.sandboxes.create({ repositories: [repository] as never }), {
      kind: 'InvalidRequest',
      code: 'invalid_option',
    });
  }
  assert.equal(calls.length, 1);
});

void test('streaming UTF-8 decoding handles split code points, BOM and invalid bytes', async () => {
  const raw = Uint8Array.from([
    0xef, 0xbb, 0xbf, 0x68, 0xc3, 0xa9, 0xf0, 0x9f, 0x98, 0x80, 0xff, 0xe2, 0x82,
  ]);
  const cuts = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, raw.length];
  const { client } = mock(call => {
    if (call.url.pathname === sandboxPath) return Response.json(sandbox);
    return new Response(
      new ReadableStream({
        start(controller) {
          for (let index = 0; index < cuts.length - 1; index++) {
            controller.enqueue(raw.slice(cuts[index], cuts[index + 1]));
          }
          controller.close();
        },
      })
    );
  });
  const box = await client.sandboxes.get(sandboxId);
  const expected = 'hé😀\uFFFD\uFFFD';
  assert.equal(await new Response(raw).text(), expected);
  assert.equal(await box.files.readText('file.txt'), expected);
});

void test('file uploads copy SharedArrayBuffer views and send ArrayBuffer views without copying', async () => {
  const bodies: unknown[] = [];
  const client = createClient({
    url: api,
    token: 'fixture-use',
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === sandboxPath) return Response.json(sandbox);
      bodies.push(init?.body);
      return Response.json({ path: 'file.txt', bytes: 5 });
    },
  });
  const box = await client.sandboxes.get(sandboxId);

  const sharedBacking = new Uint8Array(new SharedArrayBuffer(7));
  sharedBacking.set(new TextEncoder().encode('xxhello'), 0);
  await box.files.write('file.txt', sharedBacking.subarray(2));
  const sharedBody = bodies[0];
  assert.ok(sharedBody instanceof Uint8Array);
  assert.ok(sharedBody.buffer instanceof ArrayBuffer);
  assert.deepEqual([...sharedBody], [...new TextEncoder().encode('hello')]);

  const normalBacking = new TextEncoder().encode('xxhello');
  const normalView = normalBacking.subarray(2);
  await box.files.write('file.txt', normalView);
  assert.equal(bodies[1], normalView);
});

void test('file uploads preserve sub-views, empty strings and UTF-8 byte limits', async () => {
  const { client, calls } = mock(call =>
    call.url.pathname === sandboxPath
      ? Response.json(sandbox)
      : Response.json({ path: 'file.txt', bytes: 0 })
  );
  const box = await client.sandboxes.get(sandboxId);
  const backing = new TextEncoder().encode('xxhello');
  await box.files.write('file.txt', backing.subarray(2));
  assert.equal(calls.at(-1)?.body, 'hello');
  assert.equal(calls.at(-1)?.headers.get('content-type'), 'application/octet-stream');

  await box.files.write('file.txt', '');
  assert.equal(calls.at(-1)?.body, '');
  assert.equal(calls.at(-1)?.headers.get('content-type'), 'application/octet-stream');

  const before = calls.length;
  const tooLarge = '\u00e9'.repeat(5 * 1024 * 1024 + 1);
  await assert.rejects(box.files.write('file.txt', tooLarge), {
    code: 'payload_too_large',
    retryable: false,
  });
  assert.equal(calls.length, before);
});

void test('an abort or deadline mid-stream cancels file reads and preserves its reason', async () => {
  for (const format of ['bytes', 'text'] as const) {
    const controller = new AbortController();
    const reason = new Error(`abort-${format}`);
    let pulls = 0;
    let cancelled = 0;
    const { client } = mock(call => {
      if (call.url.pathname === sandboxPath) return Response.json(sandbox);
      return new Response(
        new ReadableStream(
          {
            pull(stream) {
              if (pulls++ === 0) stream.enqueue(new Uint8Array([0x61]));
              else {
                controller.abort(reason);
                return new Promise<void>(() => undefined);
              }
            },
            cancel() {
              cancelled++;
            },
          },
          { highWaterMark: 0 }
        )
      );
    });
    const box = await client.sandboxes.get(sandboxId);
    const action =
      format === 'bytes'
        ? box.files.read('file.txt', { signal: controller.signal })
        : box.files.readText('file.txt', { signal: controller.signal });
    await assert.rejects(action, error => error === reason);
    assert.equal(cancelled, 1);

    let timedOutCancelled = 0;
    let timedOutPulls = 0;
    const timedOut = mock(call => {
      if (call.url.pathname === sandboxPath) return Response.json(sandbox);
      return new Response(
        new ReadableStream(
          {
            pull(stream) {
              if (timedOutPulls++ === 0) stream.enqueue(new Uint8Array([0x61]));
              else return new Promise<void>(() => undefined);
            },
            cancel() {
              timedOutCancelled++;
            },
          },
          { highWaterMark: 0 }
        )
      );
    });
    const timedOutBox = await timedOut.client.sandboxes.get(sandboxId);
    const timedOutAction =
      format === 'bytes'
        ? timedOutBox.files.read('file.txt', { timeoutMs: 100 })
        : timedOutBox.files.readText('file.txt', { timeoutMs: 100 });
    await assert.rejects(timedOutAction, { code: 'deadline_exceeded' });
    assert.equal(timedOutCancelled, 1);
  }
});

void test('multi-chunk reads register one abort listener per stream', async () => {
  const encoder = new TextEncoder();
  const chunks = ['{"a":', '1', ',', '"b"', ':2}'];
  for (const format of ['text', 'bytes'] as const) {
    let added = 0;
    const client = createClient({
      url: api,
      token: 'fixture-use',
      fetch: async (input, init) => {
        const signal = init?.signal;
        if (signal) {
          const original = signal.addEventListener;
          Object.defineProperty(signal, 'addEventListener', {
            configurable: true,
            value: (
              type: string,
              listener: EventListenerOrEventListenerObject | null,
              options?: AddEventListenerOptions | boolean
            ) => {
              if (type === 'abort') added++;
              if (listener) original.call(signal, type, listener, options);
            },
          });
        }
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (url.pathname === sandboxPath) return Response.json(sandbox);
        return new Response(
          new ReadableStream({
            start(stream) {
              for (const chunk of chunks) stream.enqueue(encoder.encode(chunk));
              stream.close();
            },
          })
        );
      },
    });
    const box = await client.sandboxes.get(sandboxId);
    added = 0;
    if (format === 'text') {
      assert.equal(await box.files.readText('file.txt'), chunks.join(''));
    } else {
      assert.equal(new TextDecoder().decode(await box.files.read('file.txt')), chunks.join(''));
    }
    assert.equal(added, 1);
  }
});
