import { afterEach, describe, expect, it } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { createKilo2Harness } from './kilo2-harness.js';
import { createKilo2Lifecycle } from './kilo2-lifecycle.js';
import { DrainSessionError } from '../kilo-api.js';
import { createServer } from 'node:http';
import { createDrainWaiter, type DrainFailureDiagnostic } from '../drain-wait.js';

type RecordedRequest = {
  method: string;
  pathname: string;
  directory: string | null;
  authorization: string | null;
  body: unknown;
};

const directory = '/workspace/harness';

const startedServers: ReturnType<typeof Bun.serve>[] = [];

afterEach(async () => {
  await Promise.all(startedServers.splice(0).map(server => server.stop(true)));
});

function startStub(
  handle: (request: Request, url: URL, requests: RecordedRequest[]) => Response | Promise<Response>
) {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push({
        method: request.method,
        pathname: url.pathname,
        directory: url.searchParams.get('location[directory]'),
        authorization: request.headers.get('authorization'),
        body: request.body ? await request.json() : undefined,
      });
      return handle(request, url, requests);
    },
  });
  startedServers.push(server);
  return { url: server.url.toString(), requests };
}

function withModelCatalog(
  handle: Parameters<typeof startStub>[0]
): Parameters<typeof startStub>[0] {
  return (request, url, requests) =>
    url.pathname === '/api/model'
      ? Response.json({ data: [{ providerID: 'kilo', id: 'test-model' }] })
      : handle(request, url, requests);
}

function createHarness(
  serverUrl: string,
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>
) {
  return createKilo2Harness({
    server: { url: serverUrl, authorization: 'Basic harness-test' },
    directory,
    lifecycle: createKilo2Lifecycle(),
    wait,
  });
}

describe('Kilo v2 model lookup before native model calls', () => {
  const input = {
    sessionId: `ses_${'a'.repeat(26)}`,
    directory,
    messageId: `msg_${'b'.repeat(26)}`,
    model: 'test-model',
    prompt: 'hello',
  };

  it.each([
    { readyOn: 1, delays: [] },
    { readyOn: 3, delays: [1000, 2000] },
    { readyOn: 7, delays: [1000, 2000, 2000, 2000, 2000, 3000] },
    {
      readyOn: Infinity,
      delays: [1000, 2000, 2000, 2000, 2000, 3000, 3000, 3000, 3000, 3000, 3000, 3000],
    },
  ])('submits once after model lookup (ready on $readyOn)', async ({ readyOn, delays }) => {
    let reads = 0;
    const waits: number[] = [];
    const { url, requests } = startStub((_request, url) => {
      if (url.pathname !== '/api/model') return new Response(null, { status: 204 });
      return Response.json({
        data: [{ providerID: ++reads >= readyOn ? 'kilo' : 'other', id: input.model }],
      });
    });
    const harness = createHarness(url, async ms => {
      waits.push(ms);
    });
    await harness.submit(input);

    expect(waits).toEqual([...delays]);
    expect(reads).toBe(delays.length + 1);
    expect(
      requests
        .filter(request => request.pathname === '/api/model')
        .every(request => request.directory === directory)
    ).toBe(true);
    expect(requests.filter(request => request.pathname.endsWith('/prompt'))).toHaveLength(1);
    expect(requests.at(-1)?.body).toMatchObject({ id: input.messageId, text: input.prompt });

    // The location has started; a later turn neither looks up nor waits again.
    await harness.submit({ ...input, messageId: `msg_${'c'.repeat(26)}`, model: 'other-model' });
    expect(waits).toEqual([...delays]);
    expect(reads).toBe(delays.length + 1);
    expect(requests.filter(request => request.pathname.endsWith('/prompt'))).toHaveLength(2);
  });

  it.each(['command', 'compact'] as const)(
    'waits for the model before the native %s call',
    async operation => {
      let reads = 0;
      const waits: number[] = [];
      const { url, requests } = startStub((_request, url) => {
        if (url.pathname === '/api/model')
          return Response.json({
            data: [{ providerID: ++reads >= 2 ? 'kilo' : 'other', id: input.model }],
          });
        if (url.pathname.includes('/message/'))
          return Response.json({
            data: { id: input.messageId, type: 'compaction', status: 'completed' },
          });
        return new Response(null, { status: 204 });
      });
      const harness = createHarness(url, async ms => {
        waits.push(ms);
      });
      const session = {
        sessionId: input.sessionId,
        directory,
        messageId: input.messageId,
        model: input.model,
      };
      if (operation === 'command') await harness.command({ ...session, command: 'review' });
      else expect(await harness.compact(session)).toBe('executed');

      expect(waits).toEqual([1000]);
      const paths = requests.map(request => request.pathname);
      expect(paths.lastIndexOf('/api/model')).toBeLessThan(
        paths.indexOf(`/api/session/${input.sessionId}/${operation}`)
      );
    }
  );

  it('does not retry a catalog request failure or submit a prompt', async () => {
    const { url, requests } = startStub(
      (_request, url) =>
        new Response(null, {
          status: url.pathname === '/api/model' ? 503 : 204,
        })
    );
    await rejects(createHarness(url).submit(input), /HTTP 503/);
    expect(requests.filter(request => request.pathname === '/api/model')).toHaveLength(1);
    expect(requests.some(request => request.pathname.endsWith('/prompt'))).toBe(false);
  });

  it('cancels during the model retry wait without submitting a prompt', async () => {
    const controller = new AbortController();
    const { url, requests } = startStub((_request, url) =>
      url.pathname === '/api/model'
        ? Response.json({ data: [] })
        : new Response(null, { status: 204 })
    );
    const harness = createHarness(url, async (_ms, signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort(new Error('Stopped'));
      signal?.throwIfAborted();
    });
    await rejects(harness.submit({ ...input, signal: controller.signal }), /Stopped/);
    expect(requests.filter(request => request.pathname === '/api/model')).toHaveLength(1);
    expect(requests.some(request => request.pathname.endsWith('/prompt'))).toBe(false);
  });
});

describe('Kilo v2 variant pre-flight', () => {
  const input = {
    sessionId: `ses_${'d'.repeat(26)}`,
    directory,
    messageId: `msg_${'e'.repeat(26)}`,
    model: 'test-model',
    prompt: 'hello',
  };
  const modelPath = `/api/session/${input.sessionId}/model`;
  const promptPath = `/api/session/${input.sessionId}/prompt`;

  function modelRequest(requests: RecordedRequest[]) {
    return requests.find(request => request.pathname === modelPath);
  }

  function catalogStub(catalog: unknown, onRead?: () => void) {
    return startStub((_request, url) => {
      if (url.pathname !== '/api/model') return new Response(null, { status: 204 });
      onRead?.();
      return Response.json({ data: catalog });
    });
  }

  it('drops a variant the ready catalog excludes and admits one prompt', async () => {
    let reads = 0;
    const { url, requests } = catalogStub(
      [{ providerID: 'kilo', id: 'test-model', variants: [{ id: 'supported' }] }],
      () => {
        reads += 1;
      }
    );
    const harness = createHarness(url, async () => undefined);

    const fallback = await harness.submit({ ...input, variant: 'unsupported' });

    expect(modelRequest(requests)?.body).toEqual({
      model: { providerID: 'kilo', id: 'test-model' },
    });
    expect(requests.filter(request => request.pathname === promptPath)).toHaveLength(1);
    expect(requests.find(request => request.pathname === promptPath)?.body).toMatchObject({
      id: input.messageId,
    });
    // The readiness read is reused for the check; the turn adds no second read.
    expect(reads).toBe(1);
    // The result belongs to this call; a later call gets its own result.
    const dropped = { model: 'test-model', variant: 'unsupported', dropped: true };
    expect(fallback).toEqual(dropped);
    expect(
      await harness.submit({
        ...input,
        messageId: `msg_${'l'.repeat(26)}`,
        variant: 'unsupported',
      })
    ).toEqual(dropped);
  });

  it('keeps a variant the ready catalog lists', async () => {
    const { url, requests } = catalogStub([
      { providerID: 'kilo', id: 'test-model', variants: [{ id: 'instant' }] },
    ]);
    const harness = createHarness(url, async () => undefined);

    const fallback = await harness.submit({ ...input, variant: 'instant' });

    expect(modelRequest(requests)?.body).toEqual({
      model: { providerID: 'kilo', id: 'test-model', variant: 'instant' },
    });
    expect(fallback).toEqual({ model: 'test-model', variant: 'instant', dropped: false });
  });

  it('keeps a catalog-listed private-looking variant for dispatch', async () => {
    const identifier = 'user-1-example.com';
    const { url, requests } = catalogStub([
      { providerID: 'kilo', id: 'test-model', variants: [{ id: identifier }] },
    ]);
    const harness = createHarness(url, async () => undefined);

    const selection = await harness.submit({ ...input, variant: identifier });

    expect(modelRequest(requests)?.body).toEqual({
      model: { providerID: 'kilo', id: 'test-model', variant: identifier },
    });
    expect(selection).toEqual({ model: 'test-model', variant: identifier, dropped: false });
  });

  it.each([
    ['no Kilo entry', [{ providerID: 'other', id: 'test-model', variants: [{ id: 'other' }] }]],
    ['no variant list', [{ providerID: 'kilo', id: 'test-model' }]],
  ])('keeps the selection on an inconclusive catalog (%s)', async (_label, catalog) => {
    const { url, requests } = catalogStub(catalog);
    const harness = createHarness(url, async () => undefined);

    const fallback = await harness.submit({ ...input, variant: 'unsupported' });

    expect(modelRequest(requests)?.body).toEqual({
      model: { providerID: 'kilo', id: 'test-model', variant: 'unsupported' },
    });
    expect(fallback).toEqual({
      model: 'test-model',
      variant: 'unsupported',
      dropped: false,
    });
    expect(requests.filter(request => request.pathname === promptPath)).toHaveLength(1);
  });

  it('keeps the selection when the warm-turn lookup fails', async () => {
    let failReads = false;
    let reads = 0;
    const { url, requests } = startStub((_request, url) => {
      if (url.pathname !== '/api/model') return new Response(null, { status: 204 });
      reads += 1;
      return failReads
        ? new Response(null, { status: 503 })
        : Response.json({
            data: [{ providerID: 'kilo', id: 'test-model', variants: [{ id: 'supported' }] }],
          });
    });
    const harness = createHarness(url, async () => undefined);

    await harness.submit({ ...input, messageId: `msg_${'f'.repeat(26)}` });
    failReads = true;
    const fallback = await harness.submit({
      ...input,
      messageId: `msg_${'g'.repeat(26)}`,
      variant: 'unsupported',
    });

    expect(reads).toBe(2);
    const modelCalls = requests.filter(request => request.pathname === modelPath);
    expect(modelCalls.at(-1)?.body).toEqual({
      model: { providerID: 'kilo', id: 'test-model', variant: 'unsupported' },
    });
    expect(fallback).toEqual({
      model: 'test-model',
      variant: 'unsupported',
      dropped: false,
    });
    expect(requests.filter(request => request.pathname === promptPath)).toHaveLength(2);
  });

  it('does not read the catalog on a warm turn without a variant', async () => {
    let reads = 0;
    const { url } = catalogStub(
      [{ providerID: 'kilo', id: 'test-model', variants: [{ id: 'supported' }] }],
      () => {
        reads += 1;
      }
    );
    const harness = createHarness(url, async () => undefined);

    await harness.submit({ ...input, messageId: `msg_${'h'.repeat(26)}` });
    await harness.submit({ ...input, messageId: `msg_${'i'.repeat(26)}` });

    expect(reads).toBe(1);
  });

  it('honors cancellation during the warm-turn lookup', async () => {
    const controller = new AbortController();
    const warmRead = Promise.withResolvers<Response>();
    let reads = 0;
    const { url, requests } = startStub((_request, url) => {
      if (url.pathname !== '/api/model') return new Response(null, { status: 204 });
      reads += 1;
      if (reads === 1)
        return Response.json({
          data: [{ providerID: 'kilo', id: 'test-model', variants: [{ id: 'supported' }] }],
        });
      controller.signal.addEventListener('abort', () => warmRead.resolve(new Response(null)), {
        once: true,
      });
      return warmRead.promise;
    });
    const harness = createHarness(url, async () => undefined);

    await harness.submit({ ...input, messageId: `msg_${'j'.repeat(26)}` });
    const pending = harness.submit({
      ...input,
      messageId: `msg_${'k'.repeat(26)}`,
      variant: 'unsupported',
      signal: controller.signal,
    });
    controller.abort(new Error('Stopped'));

    await rejects(pending, /Stopped/);
    expect(requests.filter(request => request.pathname === promptPath)).toHaveLength(1);
  });

  it('does not hand a failed submission’s fallback to the next call', async () => {
    let failPrompt = false;
    const { url, requests } = startStub((_request, url) => {
      if (url.pathname === '/api/model')
        return Response.json({
          data: [{ providerID: 'kilo', id: 'test-model', variants: [{ id: 'supported' }] }],
        });
      if (url.pathname === promptPath && failPrompt) return new Response(null, { status: 503 });
      return new Response(null, { status: 204 });
    });
    const harness = createHarness(url, async () => undefined);

    await harness.submit({ ...input, messageId: `msg_${'m'.repeat(26)}` });
    failPrompt = true;
    await rejects(
      harness.submit({ ...input, messageId: `msg_${'n'.repeat(26)}`, variant: 'unsupported' }),
      /HTTP 503/
    );
    failPrompt = false;

    expect(await harness.submit({ ...input, messageId: `msg_${'o'.repeat(26)}` })).toBeUndefined();
    expect(requests.filter(request => request.pathname === promptPath)).toHaveLength(3);
  });

  it('does not cancel a sibling chat when one warm lookup is aborted', async () => {
    const stopped = new AbortController();
    const pendingReads: Array<(response: Response) => void> = [];
    const bothReadsStarted = Promise.withResolvers<void>();
    let blockReads = false;
    let reads = 0;
    const { url } = startStub((_request, url) => {
      if (url.pathname !== '/api/model') return new Response(null, { status: 204 });
      reads += 1;
      if (!blockReads)
        return Response.json({
          data: [{ providerID: 'kilo', id: 'test-model', variants: [{ id: 'supported' }] }],
        });
      const response = new Promise<Response>(resolve => {
        pendingReads.push(resolve);
        if (pendingReads.length === 2) bothReadsStarted.resolve();
      });
      return response;
    });
    const harness = createHarness(url, async () => undefined);

    await harness.submit({ ...input, messageId: `msg_${'p'.repeat(26)}` });
    blockReads = true;
    const aborted = harness.submit({
      ...input,
      sessionId: `ses_${'q'.repeat(26)}`,
      messageId: `msg_${'r'.repeat(26)}`,
      variant: 'unsupported',
      signal: stopped.signal,
    });
    const sibling = harness.submit({
      ...input,
      sessionId: `ses_${'s'.repeat(26)}`,
      messageId: `msg_${'t'.repeat(26)}`,
      variant: 'unsupported',
    });
    await bothReadsStarted.promise;

    stopped.abort(new Error('Stopped'));
    // The aborted chat's read answers with a failure; the sibling's own read
    // still completes and reports its fallback.
    pendingReads[0]!(new Response(null, { status: 503 }));
    pendingReads[1]!(
      Response.json({
        data: [{ providerID: 'kilo', id: 'test-model', variants: [{ id: 'supported' }] }],
      })
    );

    await rejects(aborted, /Stopped/);
    expect(await sibling).toEqual({
      model: 'test-model',
      variant: 'unsupported',
      dropped: true,
    });
    expect(reads).toBe(3);
  });
});

function statusResponse(status: string, error?: string) {
  return Response.json({
    location: { directory },
    data: [
      { name: 'kilo-cloud-agent', status: { status, ...(error === undefined ? {} : { error }) } },
    ],
  });
}

const credential = {
  url: 'https://mcp.kiloapps.io/mcp' as const,
  token: 'renewed-session-mcp-token',
  expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
};

describe('Kilo v2 harness permission replies', () => {
  const permission = {
    id: 'permission_pending',
    sessionID: 'ses_permission_child',
    action: 'edit',
    resources: ['src/example.ts'],
  };
  const input = {
    directory,
    reply: { action: 'permission', permissionId: permission.id, response: 'reject' },
  } as const;

  it.each([
    { status: 204, accepted: true },
    { status: 404, accepted: false },
  ])('resolves a permission reply with HTTP $status to $accepted', async ({ status, accepted }) => {
    const { url, requests } = startStub((request, _url, requests) =>
      request.method === 'GET'
        ? Response.json({ data: requests.length === 1 ? [permission] : [] })
        : new Response(null, { status })
    );

    expect(await createHarness(url).answer(input)).toBe(accepted);
    expect(requests.map(request => [request.method, request.pathname, request.body])).toEqual([
      ['GET', '/api/permission/request', undefined],
      [
        'POST',
        `/api/session/${permission.sessionID}/permission/${permission.id}/reply`,
        { decision: 'reject' },
      ],
      ...(status === 404 ? [['GET', '/api/permission/request', undefined]] : []),
    ]);
    expect(requests[0]?.directory).toBe(directory);
    if (status === 404) expect(requests[2]?.directory).toBe(directory);
  });

  it('throws on a reply HTTP 404 when the permission is still pending', async () => {
    const { url, requests } = startStub(request =>
      request.method === 'GET'
        ? Response.json({ data: [permission] })
        : new Response(null, { status: 404 })
    );

    const error: unknown = await createHarness(url)
      .answer(input)
      .catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ status: 404 });
    expect(requests.map(request => request.method)).toEqual(['GET', 'POST', 'GET']);
  });

  it.each([404, 503])('throws when the confirming pending lookup returns HTTP %s', async status => {
    const { url, requests } = startStub((_request, _url, requests) =>
      requests.length === 1
        ? Response.json({ data: [permission] })
        : new Response(null, { status: requests.length === 2 ? 404 : status })
    );

    const error: unknown = await createHarness(url)
      .answer(input)
      .catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ status });
    expect(requests.map(request => request.method)).toEqual(['GET', 'POST', 'GET']);
  });

  it('returns false without posting when the permission is no longer pending', async () => {
    const { url, requests } = startStub(() =>
      Response.json({ data: [{ ...permission, id: 'permission_other' }] })
    );

    expect(await createHarness(url).answer(input)).toBe(false);
    expect(requests.map(request => [request.method, request.pathname])).toEqual([
      ['GET', '/api/permission/request'],
    ]);
  });

  it.each([403, 503])('throws on a permission reply with HTTP %s', async status => {
    const { url } = startStub(request =>
      request.method === 'GET'
        ? Response.json({ data: [permission] })
        : new Response(null, { status })
    );

    const error: unknown = await createHarness(url)
      .answer(input)
      .catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain(`HTTP ${status}`);
  });

  it('does not treat a pending lookup HTTP 404 as a resolved permission', async () => {
    const { url } = startStub(() => new Response(null, { status: 404 }));

    const error: unknown = await createHarness(url)
      .answer(input)
      .catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('HTTP 404');
  });
});

describe('Kilo v2 harness commit messages', () => {
  const modelPath = '/api/model/default';
  const generatePath = '/api/rpc/kilocode.commit-message/generate';

  it('loads the default model before calling the authorized RPC in the target repository', async () => {
    const message = 'fix: preserve descriptive commit messages';
    const { url, requests } = startStub((_request, url) =>
      url.pathname === modelPath
        ? new Response(null, { status: 204 })
        : Response.json({ output: { message } })
    );
    const repository = '/workspace/another repository';

    expect(await createHarness(url).generateCommitMessage({ path: repository })).toEqual({
      message,
    });
    expect(requests).toEqual([
      {
        method: 'GET',
        pathname: modelPath,
        directory: repository,
        authorization: 'Basic harness-test',
        body: undefined,
      },
      {
        method: 'POST',
        pathname: generatePath,
        directory: repository,
        authorization: 'Basic harness-test',
        body: { input: { path: repository } },
      },
    ]);
  });

  it.each([
    { status: 503, body: { message: 'Generation unavailable' } },
    { status: 200, body: { output: { message: null } } },
    { status: 200, body: { data: { text: 'Wrong API envelope' } } },
    { status: 200, body: { error: { code: 'failed', message: 'Generation failed' } } },
  ])('rejects failed or invalid native generation responses: %j', async ({ status, body }) => {
    const { url, requests } = startStub((_request, url) =>
      url.pathname === modelPath
        ? new Response(null, { status: 204 })
        : Response.json(body, { status })
    );
    const error: unknown = await createHarness(url)
      .generateCommitMessage({ path: directory })
      .catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    expect(requests.map(request => request.pathname)).toEqual([modelPath, generatePath]);
  });

  it('does not call the RPC when the default model request fails', async () => {
    const { url, requests } = startStub(() => new Response(null, { status: 503 }));

    const error: unknown = await createHarness(url)
      .generateCommitMessage({ path: directory })
      .catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('HTTP 503');
    expect(requests.map(request => request.pathname)).toEqual([modelPath]);
  });

  it('honors cancellation before requesting a commit message', async () => {
    const { url, requests } = startStub(() => Response.json({ output: { message: 'unused' } }));
    const error: unknown = await createHarness(url)
      .generateCommitMessage({
        path: directory,
        signal: AbortSignal.abort(),
      })
      .catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    expect(requests).toHaveLength(0);
  });
});

describe('Kilo v2 harness compaction', () => {
  const sessionId = 'ses_compaction';
  const messageId = `msg_${'a'.repeat(26)}`;
  const input = { sessionId, directory, messageId, model: 'test-model' };

  const terminalResults = [
    { type: 'compaction', status: 'completed' },
    {
      type: 'compaction',
      status: 'failed',
      error: { type: 'compaction.unavailable', message: 'Nothing to compact yet' },
    },
  ];
  it.each([204, 409].flatMap(status => terminalResults.map(result => ({ status, result }))))(
    'preserves the Cloud message id and accepts %j',
    async ({ status, result }) => {
      const { url, requests } = startStub(
        withModelCatalog((_request, url) => {
          if (url.pathname.endsWith('/compact')) return new Response(null, { status });
          return url.pathname.includes('/message/')
            ? Response.json({ data: { id: messageId, ...result } })
            : new Response(null, { status: 204 });
        })
      );

      expect(await createHarness(url).compact(input)).toBe(
        status === 409 ? 'replayed' : 'executed'
      );
      expect(requests.map(request => [request.method, request.pathname, request.body])).toEqual([
        ['GET', '/api/model', undefined],
        [
          'POST',
          `/api/session/${sessionId}/model`,
          { model: { providerID: 'kilo', id: input.model } },
        ],
        [
          'PUT',
          `/api/experimental/session/${sessionId}/instructions/entries/cloud-agent-context`,
          { value: '' },
        ],
        ['POST', `/api/session/${sessionId}/compact`, { id: messageId }],
        ['POST', `/api/experimental/session/${sessionId}/wait`, undefined],
        ['GET', `/api/session/${sessionId}/message/${messageId}`, undefined],
      ]);
    }
  );

  it.each([
    { type: 'provider.rate-limit', message: 'Rate limited' },
    { type: 'provider.error', message: 'Nothing to compact yet' },
    { type: 'compaction.unavailable', message: 'Compaction is disabled' },
    { message: 'Unknown compaction error' },
    undefined,
  ])('keeps real compaction failures failing: %j', async error => {
    const { url } = startStub(
      withModelCatalog((_request, url) =>
        url.pathname.includes('/message/')
          ? Response.json({ data: { id: messageId, type: 'compaction', status: 'failed', error } })
          : new Response(null, { status: 204 })
      )
    );

    const failure: unknown = await createHarness(url)
      .compact(input)
      .catch(cause => cause);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain(
      `Kilo v2 compaction failed: ${error?.message ?? 'Unknown native failure'}`
    );
  });

  it.each([
    undefined,
    { id: messageId, type: 'user', status: 'completed' },
    { id: 'msg_other', type: 'compaction', status: 'completed' },
    { id: messageId, type: 'compaction', status: 'running' },
    {
      id: messageId,
      type: 'compaction',
      status: 'failed',
      error: { type: 'provider.error', message: 'Compaction failed' },
    },
  ])('rejects a conflicting ID without a matching successful compaction: %j', async result => {
    const { url } = startStub(
      withModelCatalog((_request, url) => {
        if (url.pathname.endsWith('/compact')) return new Response(null, { status: 409 });
        if (url.pathname.includes('/message/'))
          return result === undefined
            ? new Response(null, { status: 404 })
            : Response.json({ data: result });
        return new Response(null, { status: 204 });
      })
    );
    const failure: unknown = await createHarness(url)
      .compact(input)
      .catch(error => error);
    expect(failure).toBeInstanceOf(Error);
  });

  it('does not recover other compact admission failures', async () => {
    const { url, requests } = startStub(
      withModelCatalog(
        (_request, url) =>
          new Response(null, { status: url.pathname.endsWith('/compact') ? 500 : 204 })
      )
    );
    const failure: unknown = await createHarness(url)
      .compact(input)
      .catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain('HTTP 500');
    expect(requests.some(request => request.pathname.includes('/message/'))).toBe(false);
  });

  it('accepts empty finalization compaction using its own message id', async () => {
    const { url, requests } = startStub(
      withModelCatalog((_request, url) =>
        url.pathname.includes('/message/')
          ? Response.json({
              data: {
                id: url.pathname.split('/').at(-1),
                type: 'compaction',
                status: 'failed',
                error: { type: 'compaction.unavailable', message: 'Nothing to compact yet' },
              },
            })
          : new Response(null, { status: 204 })
      )
    );

    expect(await createHarness(url).condense({ sessionId, directory, model: input.model })).toEqual(
      {
        success: true,
        wasAborted: false,
      }
    );
    const compact = requests.find(request => request.pathname.endsWith('/compact'));
    expect(compact?.body).toEqual({
      id: expect.stringMatching(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/),
    });
    const read = requests.at(-1);
    expect(compact?.body).toEqual({ id: read?.pathname.split('/').at(-1) });
  });
});

describe('Kilo v2 harness MCP refresh', () => {
  it('sends a slash command in the native command payload', async () => {
    const { url, requests } = startStub(() => new Response(null, { status: 204 }));
    const sessionId = `ses_${'a'.repeat(26)}`;
    await createHarness(url).command({
      sessionId,
      directory,
      command: 'review',
      args: 'src/app.ts',
      messageId: `msg_${'b'.repeat(26)}`,
    });
    expect(requests.map(request => [request.pathname, request.body])).toEqual([
      [
        `/api/experimental/session/${sessionId}/instructions/entries/cloud-agent-context`,
        { value: '' },
      ],
      [`/api/session/${sessionId}/command`, { name: 'review', text: 'src/app.ts' }],
    ]);
  });

  it('stores server context as a session instruction without changing user messages', async () => {
    const { url, requests } = startStub(() => new Response(null, { status: 204 }));
    const sessionId = `ses_${'a'.repeat(26)}`;
    const harness = createHarness(url);
    const context = '<cloud-agent-context session-id="workspace_1" />';
    await harness.submit({
      sessionId,
      directory,
      messageId: `msg_${'b'.repeat(26)}`,
      prompt: 'Summarize the change',
      context,
    });
    await harness.submit({
      sessionId,
      directory,
      messageId: `msg_${'c'.repeat(26)}`,
      parts: [
        { type: 'text', text: 'Explain this image' },
        {
          type: 'file',
          url: 'https://example.com/image.png',
          mime: 'image/png',
          filename: 'image.png',
        },
        { type: 'text', text: 'Keep it brief' },
      ],
      context,
    });
    expect(requests.map(request => [request.method, request.pathname, request.body])).toEqual([
      [
        'PUT',
        `/api/experimental/session/${sessionId}/instructions/entries/cloud-agent-context`,
        { value: context },
      ],
      [
        'POST',
        `/api/session/${sessionId}/prompt`,
        {
          id: `msg_${'b'.repeat(26)}`,
          text: 'Summarize the change',
          delivery: 'steer',
        },
      ],
      [
        'PUT',
        `/api/experimental/session/${sessionId}/instructions/entries/cloud-agent-context`,
        { value: context },
      ],
      [
        'POST',
        `/api/session/${sessionId}/prompt`,
        {
          id: `msg_${'c'.repeat(26)}`,
          text: 'Explain this image\nKeep it brief',
          files: [{ uri: 'https://example.com/image.png', name: 'image.png' }],
          delivery: 'steer',
        },
      ],
    ]);
  });

  it('clears the instruction before submitting a prompt without server context', async () => {
    const { url, requests } = startStub(() => new Response(null, { status: 204 }));
    await createHarness(url).submit({
      sessionId: 'ses_no_context',
      directory,
      messageId: 'msg_no_context',
      prompt: 'Hello',
    });
    expect(requests.map(request => [request.method, request.pathname, request.body])).toEqual([
      [
        'PUT',
        '/api/experimental/session/ses_no_context/instructions/entries/cloud-agent-context',
        { value: '' },
      ],
      [
        'POST',
        '/api/session/ses_no_context/prompt',
        { id: 'msg_no_context', text: 'Hello', delivery: 'steer' },
      ],
    ]);
  });

  it.each([undefined, '', '<cloud-agent-context session-id="workspace_1" />'])(
    'replaces a one-shot startup-failure note with the next context %p after harness recreation',
    async context => {
      const { url, requests } = startStub(() => new Response(null, { status: 204 }));
      const sessionId = 'ses_context_replacement';
      const initialContext =
        'Some startup commands failed during session preparation. The session started anyway.\n\n' +
        '<cloud-agent-context session-id="workspace_1" />';
      await createHarness(url).submit({
        sessionId,
        directory,
        messageId: 'msg_initial_context',
        prompt: 'First prompt',
        context: initialContext,
      });
      await createHarness(url).submit({
        sessionId,
        directory,
        messageId: 'msg_next_context',
        prompt: 'Next prompt',
        context,
      });
      expect(requests.map(request => [request.method, request.pathname, request.body])).toEqual([
        [
          'PUT',
          `/api/experimental/session/${sessionId}/instructions/entries/cloud-agent-context`,
          { value: initialContext },
        ],
        [
          'POST',
          `/api/session/${sessionId}/prompt`,
          { id: 'msg_initial_context', text: 'First prompt', delivery: 'steer' },
        ],
        [
          'PUT',
          `/api/experimental/session/${sessionId}/instructions/entries/cloud-agent-context`,
          { value: context ?? '' },
        ],
        [
          'POST',
          `/api/session/${sessionId}/prompt`,
          { id: 'msg_next_context', text: 'Next prompt', delivery: 'steer' },
        ],
      ]);
    }
  );

  it.each(['Callback routing context', undefined])(
    'does not submit a prompt if server context %p could not be replaced',
    async context => {
      const { url, requests } = startStub(() => new Response(null, { status: 503 }));
      const error: unknown = await createHarness(url)
        .submit({
          sessionId: 'ses_context_failure',
          directory,
          messageId: 'msg_context_failure',
          prompt: 'Hello',
          context,
        })
        .catch(cause => cause);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain('HTTP 503');
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe('PUT');
    }
  );

  it.each(['command', 'compact', 'condense'] as const)(
    'clears a prior prompt context before %s after harness recreation',
    async operation => {
      const sessionId = 'ses_non_prompt_context';
      const instructionPath = `/api/experimental/session/${sessionId}/instructions/entries/cloud-agent-context`;
      const { url, requests } = startStub(
        withModelCatalog((_request, url) =>
          url.pathname.includes('/message/')
            ? Response.json({
                data: {
                  id: url.pathname.split('/').at(-1),
                  type: 'compaction',
                  status: 'completed',
                },
              })
            : new Response(null, { status: 204 })
        )
      );
      await createHarness(url).submit({
        sessionId,
        directory,
        messageId: 'msg_startup_failure',
        prompt: 'First prompt',
        context: 'Some startup commands failed during session preparation.',
      });
      const harness = createHarness(url);
      const input = { sessionId, directory, model: 'test-model', messageId: 'msg_compact' };
      if (operation === 'command') await harness.command({ ...input, command: 'review' });
      else if (operation === 'compact') expect(await harness.compact(input)).toBe('executed');
      else expect(await harness.condense(input)).toEqual({ success: true, wasAborted: false });

      const subsequentRequests = requests.slice(2);
      const clearIndex = subsequentRequests.findIndex(
        request => request.pathname === instructionPath
      );
      expect(clearIndex).toBeGreaterThanOrEqual(0);
      expect(subsequentRequests[clearIndex]).toMatchObject({ method: 'PUT', body: { value: '' } });
      const nativePath = `/api/session/${sessionId}/${operation === 'command' ? 'command' : 'compact'}`;
      expect(
        subsequentRequests.findIndex(request => request.pathname === nativePath)
      ).toBeGreaterThan(clearIndex);
    }
  );

  it.each(['command', 'compact', 'condense'] as const)(
    'does not run %s if the prior prompt context cannot be cleared',
    async operation => {
      const { url, requests } = startStub(
        withModelCatalog(
          (_request, url) =>
            new Response(null, { status: url.pathname.includes('/instructions/') ? 503 : 204 })
        )
      );
      const harness = createHarness(url);
      const input = {
        sessionId: 'ses_clear_failure',
        directory,
        model: 'test-model',
        messageId: 'msg_compact',
      };
      if (operation === 'condense') {
        const result = await harness.condense(input);
        expect(result.success).toBe(false);
        expect(result.error).toContain('HTTP 503');
      } else {
        const result =
          operation === 'command'
            ? harness.command({ ...input, command: 'review' })
            : harness.compact(input);
        const error: unknown = await result.catch(cause => cause);
        expect(error).toBeInstanceOf(Error);
        expect(String(error)).toContain('HTTP 503');
      }
      expect(requests.at(-1)?.pathname).toContain('/instructions/entries/cloud-agent-context');
      expect(requests.some(request => /\/(command|compact)$/.test(request.pathname))).toBe(false);
    }
  );

  it('replaces the running CLI MCP connection through the native runtime route', async () => {
    const stub = startStub((request, url) =>
      request.method === 'PUT'
        ? new Response(null, { status: 204 })
        : url.pathname === '/api/mcp'
          ? statusResponse('connected')
          : new Response(null, { status: 404 })
    );
    await createHarness(stub.url).updateCloudAgentMcp(credential);
    expect(stub.requests).toEqual([
      {
        method: 'PUT',
        pathname: '/api/experimental/mcp/kilo-cloud-agent',
        directory,
        authorization: 'Basic harness-test',
        body: {
          config: {
            type: 'remote',
            url: 'https://mcp.kiloapps.io/mcp',
            oauth: false,
            headers: { Authorization: 'Bearer renewed-session-mcp-token' },
          },
        },
      },
      {
        method: 'GET',
        pathname: '/api/mcp',
        directory,
        authorization: 'Basic harness-test',
        body: undefined,
      },
    ]);
  });

  it('retries a transient MCP connection failure without changing the issued credential', async () => {
    let reads = 0;
    const stub = startStub((request, url) => {
      if (request.method === 'PUT') return new Response(null, { status: 204 });
      if (url.pathname !== '/api/mcp') return new Response(null, { status: 404 });
      reads++;
      return statusResponse(reads === 1 ? 'failed' : 'connected', 'transient failure');
    });
    await createHarness(stub.url).updateCloudAgentMcp(credential);
    expect(reads).toBe(2);
    expect(stub.requests.filter(request => request.method === 'PUT')).toHaveLength(2);
  });

  it.each(['failed', 'needs_auth', 'disabled'])(
    'rejects an HTTP-successful but unavailable MCP status %s after bounded retry without leaking the credential',
    async status => {
      const stub = startStub((request, url) =>
        request.method === 'PUT'
          ? new Response(null, { status: 204 })
          : url.pathname === '/api/mcp'
            ? statusResponse(status, 'private-scoped-mcp-token')
            : new Response(null, { status: 404 })
      );
      const error: unknown = await createHarness(stub.url)
        .updateCloudAgentMcp({ ...credential, token: 'private-scoped-mcp-token' })
        .catch(cause => cause);
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error('Expected credential refresh failure');
      expect(error.message).toBe('Cloud Agent MCP credential refresh failed');
      expect(String(error.stack ?? error)).not.toContain('private-scoped-mcp-token');
      expect(stub.requests.filter(request => request.method === 'PUT')).toHaveLength(2);
      expect(stub.requests.filter(request => request.method === 'GET')).toHaveLength(2);
    }
  );

  it('rejects a non-OK runtime add response with a bounded retry and no credential leak', async () => {
    const stub = startStub(() =>
      Response.json({ message: 'private-scoped-mcp-token' }, { status: 400 })
    );
    const error: unknown = await createHarness(stub.url)
      .updateCloudAgentMcp({ ...credential, token: 'private-scoped-mcp-token' })
      .catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('Expected credential refresh failure');
    expect(error.message).toBe('Cloud Agent MCP credential refresh failed');
    expect(stub.requests).toHaveLength(2);
  });

  it('honors cancellation before issuing a runtime add', () => {
    const stub = startStub(() => new Response(null, { status: 204 }));
    const controller = new AbortController();
    controller.abort();
    expect(
      createHarness(stub.url).updateCloudAgentMcp(credential, controller.signal)
    ).rejects.toThrow();
    expect(stub.requests).toHaveLength(0);
  });
});

describe('Kilo v2 harness release', () => {
  it('releases the root and a bounded set of descendants from an oversized tree', async () => {
    const session = (id: string, parentID?: string) => ({
      id,
      ...(parentID ? { parentID } : {}),
      location: { directory },
      time: { created: 1, updated: 1 },
    });
    const children = Array.from({ length: 70 }, (_, index) =>
      session(`ses_child${index}`, 'ses_root')
    );
    const stub = startStub((_request, url) => {
      if (url.pathname === '/api/session')
        return Response.json({ data: [session('ses_root'), ...children], cursor: { next: null } });
      if (url.pathname.endsWith('/interrupt')) return Response.json({ interrupted: false });
      if (url.pathname === '/api/session/active') return Response.json({ data: {} });
      if (url.pathname.endsWith('/terminal')) return Response.json({ data: [] });
      return new Response(null, { status: 404 });
    });
    const result = await createHarness(stub.url).release({
      sessionId: 'ses_root',
      directory,
      signal: AbortSignal.timeout(5000),
      deadlineMs: 5000,
    });
    expect(result).toMatchObject({ ok: false, sessions: 64, failures: 7 });
    expect(
      stub.requests.some(request => request.pathname === '/api/session/ses_root/interrupt')
    ).toBe(true);
  });
});

describe('Kilo v2 full-tree drain', () => {
  it('recovers a real local socket reset and records its underlying cause', async () => {
    let attempts = 0;
    const server = createServer((request, response) => {
      if (++attempts === 1) request.socket.destroy();
      else {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ output: true }));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a local TCP server');
    const diagnostics: DrainFailureDiagnostic[] = [];
    const harness = createHarness(`http://127.0.0.1:${address.port}`);
    const drain = harness.drainSession;
    if (!drain) throw new Error('Expected native drain');
    try {
      const result = await createDrainWaiter(
        signal => drain({ sessionId: 'ses_root', directory, signal }),
        { onFailure: diagnostic => diagnostics.push(diagnostic) }
      ).start();
      expect(result).toEqual({ state: 'drained' });
      expect(attempts).toBe(2);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatchObject({ attempt: 1, kind: 'transient' });
      expect(diagnostics[0]?.errors.some(error => error.name !== 'DrainSessionError')).toBe(true);
      expect(JSON.stringify(diagnostics)).toMatch(/socket|connection/i);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close(error => (error ? reject(error) : resolve()))
      );
    }
  });

  it('keeps native drain pending beyond Bun socket idle timeout without changing other requests', async () => {
    const script = `
      import { createKilo2Harness } from ${JSON.stringify(new URL('./kilo2-harness.ts', import.meta.url).href)};
      import { createKilo2Lifecycle } from ${JSON.stringify(new URL('./kilo2-lifecycle.ts', import.meta.url).href)};
      const server = Bun.serve({ port: 0, idleTimeout: 0, async fetch() {
        await Bun.sleep(12000);
        return Response.json({ output: true });
      }});
      const harness = createKilo2Harness({
        server: { url: server.url.origin }, directory: '/workspace/test',
        lifecycle: createKilo2Lifecycle(),
      });
      try {
        const control = fetch(server.url).then(() => 'unexpected success', e => e.name);
        const drained = harness.drainSession({sessionId:'ses_test', directory:'/workspace/test'});
        console.log(JSON.stringify({control: await control, drained: await drained}));
      } finally { await server.stop(true); }
    `;
    const child = Bun.spawn([process.execPath, '--eval', script], {
      env: { ...process.env, BUN_CONFIG_HTTP_IDLE_TIMEOUT: '1' },
      timeout: 20_000,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' });
    expect(JSON.parse(stdout)).toEqual({ control: 'TimeoutError', drained: true });
  }, 25_000);

  it('calls the native plugin RPC with location, token, and server authorization', async () => {
    const stub = startStub(() => Response.json({ output: true }));
    const harness = createHarness(stub.url);
    expect(await harness.drainSession?.({ sessionId: 'ses_root', directory, token: 'proof' })).toBe(
      true
    );
    expect(stub.requests).toEqual([
      {
        method: 'POST',
        pathname: '/api/rpc/kilocode.session-drain/drain',
        directory,
        authorization: 'Basic harness-test',
        body: { input: { sessionID: 'ses_root', token: 'proof' } },
      },
    ]);
  });

  it.each([408, 429, 500, 503])('classifies HTTP %i as retryable', async status => {
    const stub = startStub(() => new Response(null, { status }));
    const error = await createHarness(stub.url)
      .drainSession?.({ sessionId: 'ses_root', directory })
      .catch(cause => cause);
    expect(error).toMatchObject({ kind: 'transient' });
  });

  it.each([400, 401, 403, 404])('does not retry a definitive HTTP %i refusal', async status => {
    const stub = startStub(() => new Response(null, { status }));
    const error = await createHarness(stub.url)
      .drainSession?.({ sessionId: 'ses_root', directory })
      .catch(cause => cause);
    expect(error).toMatchObject({ kind: 'definitive' });
  });

  it.each([{ output: false }, {}, { output: 'true' }, true])(
    'rejects an invalid drain result %j',
    async body => {
      const stub = startStub(() => Response.json(body));
      const error = await createHarness(stub.url)
        .drainSession?.({ sessionId: 'ses_root', directory })
        .catch(cause => cause);
      expect(error).toBeInstanceOf(DrainSessionError);
      expect(error).toMatchObject({ kind: 'anomalous' });
    }
  );

  it('cancels the transport without sending a native session interruption', async () => {
    const entered = Promise.withResolvers<void>();
    const server = Bun.serve({
      port: 0,
      fetch() {
        entered.resolve();
        return new Promise<Response>(() => {});
      },
    });
    startedServers.push(server);
    const controller = new AbortController();
    const drained = createHarness(server.url.toString()).drainSession?.({
      sessionId: 'ses_root',
      directory,
      signal: controller.signal,
    });
    await entered.promise;
    controller.abort();
    expect(await drained?.catch(cause => cause)).toBeInstanceOf(Error);
  });
});
