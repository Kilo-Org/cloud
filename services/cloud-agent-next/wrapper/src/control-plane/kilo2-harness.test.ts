import { afterEach, describe, expect, it, spyOn } from 'bun:test';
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
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>,
  catalogCheckBudgetMs?: number
) {
  return createKilo2Harness({
    server: { url: serverUrl, authorization: 'Basic harness-test' },
    directory,
    lifecycle: createKilo2Lifecycle(),
    wait,
    ...(catalogCheckBudgetMs === undefined ? {} : { catalogCheckBudgetMs }),
  });
}

it('opens a new Kilo2 session on a fresh allocation without importing native history', async () => {
  const sessionId = `ses_${'a'.repeat(26)}`;
  const { url, requests } = startStub(
    request => new Response(null, { status: request.method === 'GET' ? 404 : 204 })
  );
  const harness = createHarness(url);
  expect(
    await harness.open({
      sessionId,
      directory,
      env: {},
      freshAllocation: true,
      restoreFiles: false,
      readHistoryPage: async () => {
        throw new Error('unexpected native history read');
      },
      onRestore: () => {
        throw new Error('unexpected native restore progress');
      },
    })
  ).toBe(true);
  expect(requests.map(request => [request.method, request.pathname])).toEqual([
    ['GET', `/api/session/${sessionId}`],
    ['POST', '/api/session'],
  ]);
  expect(requests[1]?.body).toEqual({ id: sessionId, location: { directory } });
});

it('derives worktree children from a supplied session listing without relisting', async () => {
  const parent = `ses_${'p'.repeat(26)}`;
  const child = `ses_${'c'.repeat(26)}`;
  const time = { created: 1, updated: 1 };
  const { url, requests } = startStub((_request, url) =>
    url.pathname === '/api/session'
      ? Response.json({
          data: [
            { id: parent, location: { directory }, time },
            { id: child, parentID: parent, location: { directory }, time },
          ],
          cursor: {},
        })
      : new Response(null, { status: 404 })
  );
  const harness = createHarness(url);
  const listing = await harness.worktree.listSessions?.(directory);
  expect(listing).toEqual([
    { id: parent, directory },
    { id: child, directory, parentID: parent },
  ]);
  const listRequests = () => requests.filter(request => request.pathname === '/api/session').length;
  expect(listRequests()).toBe(1);
  expect(await harness.worktree.children(directory, parent, listing)).toEqual([
    { id: child, directory },
  ]);
  expect(listRequests()).toBe(1);
});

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

describe('Kilo v2 variant reconciliation', () => {
  const input = {
    sessionId: `ses_${'d'.repeat(26)}`,
    directory,
    messageId: `msg_${'e'.repeat(26)}`,
    model: 'test-model',
    prompt: 'hello',
  };

  function catalogWith(variants: readonly string[] | undefined) {
    return startStub((_request, url) =>
      url.pathname === '/api/model'
        ? Response.json({
            data: [
              {
                providerID: 'kilo',
                id: input.model,
                ...(variants === undefined ? {} : { variants: variants.map(id => ({ id })) }),
              },
            ],
          })
        : new Response(null, { status: 204 })
    );
  }

  const modelPath = `/api/session/${input.sessionId}/model`;

  function selectedVariant(requests: RecordedRequest[]) {
    const request = requests.find(entry => entry.pathname === modelPath);
    return request?.body;
  }

  it.each([
    { variants: ['none', 'thinking'], requested: 'instant', expected: 'none' },
    { variants: ['instant', 'none', 'thinking'], requested: 'instant', expected: 'instant' },
    { variants: ['thinking'], requested: 'instant', expected: 'instant' },
    { variants: ['none', 'thinking'], requested: 'thinking', expected: 'thinking' },
    { variants: [], requested: 'thinking', expected: undefined },
    { variants: undefined, requested: 'thinking', expected: undefined },
    { variants: ['low', 'high'], requested: 'low', expected: 'low' },
  ])(
    'reconciles $requested against $variants to $expected',
    async ({ variants, requested, expected }) => {
      const { url, requests } = catalogWith(variants);
      await createHarness(url).submit({ ...input, variant: requested });
      expect(selectedVariant(requests)).toEqual({
        model: {
          providerID: 'kilo',
          id: input.model,
          ...(expected === undefined ? {} : { variant: expected }),
        },
      });
      expect(requests.filter(request => request.pathname.endsWith('/prompt'))).toHaveLength(1);
    }
  );

  it('omits a variant the user did not send', async () => {
    const { url, requests } = catalogWith(['none', 'thinking']);
    await createHarness(url).submit(input);
    expect(selectedVariant(requests)).toEqual({
      model: { providerID: 'kilo', id: input.model },
    });
  });

  it('keeps the selection when the catalog variants are unreadable', async () => {
    const { url, requests } = startStub((_request, url) =>
      url.pathname === '/api/model'
        ? Response.json({
            data: [{ providerID: 'kilo', id: input.model, variants: 'nope' }],
          })
        : new Response(null, { status: 204 })
    );
    await createHarness(url).submit({ ...input, variant: 'thinking' });
    expect(selectedVariant(requests)).toEqual({
      model: { providerID: 'kilo', id: input.model, variant: 'thinking' },
    });
  });

  it('reuses the parsed catalog to reconcile later turns without another read', async () => {
    const { url, requests } = catalogWith(['none', 'thinking']);
    const harness = createHarness(url);
    await harness.submit({ ...input, variant: 'instant' });
    await harness.submit({
      ...input,
      messageId: `msg_${'f'.repeat(26)}`,
      variant: 'instant',
    });
    expect(requests.filter(request => request.pathname === '/api/model')).toHaveLength(1);
    expect(
      requests
        .filter(request => request.pathname === modelPath)
        .map(request => (request.body as { model: { variant?: string } }).model.variant)
    ).toEqual(['none', 'none']);
  });
});

describe('Kilo v2 pre-dispatch catalog check', () => {
  const input = {
    sessionId: `ses_${'a'.repeat(26)}`,
    directory,
    messageId: `msg_${'b'.repeat(26)}`,
    model: 'test-model',
    prompt: 'hello',
  };
  const statusPath = '/api/rpc/kilocode.gateway/catalog.status';

  function catalogStub(options: { catalog?: unknown[]; status?: unknown; statusCode?: number }) {
    return startStub((_request, url) => {
      if (url.pathname === '/api/model') return Response.json({ data: options.catalog ?? [] });
      if (url.pathname === statusPath) {
        if (options.statusCode !== undefined && options.statusCode !== 200)
          return Response.json({ type: 'rpc.unavailable' }, { status: options.statusCode });
        return Response.json({ output: options.status ?? { failure: null } });
      }
      return new Response(null, { status: 204 });
    });
  }

  it('reads the catalog once and reuses a ready result for the submit', async () => {
    const { url, requests } = catalogStub({
      catalog: [{ providerID: 'kilo', id: input.model }],
    });
    const harness = createHarness(url);
    const check = await harness.checkModelCatalog?.({
      sessionId: input.sessionId,
      directory,
      model: input.model,
    });
    expect(check).toEqual({ state: 'ready' });
    expect(requests[0]).toMatchObject({
      method: 'GET',
      pathname: '/api/model',
      directory,
    });

    await harness.submit(input);
    expect(requests.filter(request => request.pathname === '/api/model')).toHaveLength(1);
    expect(requests.filter(request => request.pathname === statusPath)).toHaveLength(0);
    expect(requests.filter(request => request.pathname.endsWith('/prompt'))).toHaveLength(1);
  });

  it.each([
    {
      name: 'catalog HTTP 500',
      failure: { kind: 'http', status: 500 },
      expected: { state: 'transient_failure', kind: 'http', status: 500 },
    },
    {
      name: 'catalog network failure',
      failure: { kind: 'network' },
      expected: { state: 'transient_failure', kind: 'network' },
    },
  ])('reports a settled transient failure: $name', async ({ failure, expected }) => {
    const { url, requests } = catalogStub({ status: { failure } });
    const harness = createHarness(url, async () => {});
    expect(
      await harness.checkModelCatalog?.({
        sessionId: input.sessionId,
        directory,
        model: input.model,
      })
    ).toEqual(expected);
    expect(requests.filter(request => request.pathname === '/api/model')).toHaveLength(1);
    expect(requests.filter(request => request.pathname === statusPath)).toEqual([
      expect.objectContaining({
        method: 'POST',
        directory,
        body: { input: {} },
      }),
    ]);
    expect(requests.some(request => request.pathname.endsWith('/prompt'))).toBe(false);
  });

  it.each([
    { name: 'healthy catalog with a missing model', status: { failure: null } },
    { name: 'unauthorized catalog', status: { failure: { kind: 'unauthorized', status: 401 } } },
    { name: 'schema failure', status: { failure: { kind: 'schema' } } },
    { name: 'catalog HTTP 503', status: { failure: { kind: 'http', status: 503 } } },
    { name: 'rpc unavailable', statusCode: 400 },
  ])('does not classify $name as transient', async ({ status, statusCode }) => {
    const { url } = catalogStub({
      ...(status === undefined ? {} : { status }),
      ...(statusCode === undefined ? {} : { statusCode }),
    });
    const waits: number[] = [];
    const harness = createHarness(
      url,
      async ms => {
        waits.push(ms);
      },
      20
    );
    expect(
      await harness.checkModelCatalog?.({
        sessionId: input.sessionId,
        directory,
        model: input.model,
      })
    ).toEqual({ state: 'unavailable' });
  });

  it('preserves the base model retry window on a settled catalog failure', async () => {
    const waits: number[] = [];
    const { url, requests } = catalogStub({
      status: { failure: { kind: 'http', status: 500 } },
    });
    const harness = createHarness(url, async ms => {
      waits.push(ms);
    });
    await harness.submit(input);
    expect(waits).toEqual([
      1_000, 2_000, 2_000, 2_000, 2_000, 3_000, 3_000, 3_000, 3_000, 3_000, 3_000, 3_000,
    ]);
    expect(requests.filter(request => request.pathname === '/api/model')).toHaveLength(13);
    expect(requests.filter(request => request.pathname === statusPath)).toHaveLength(0);
    expect(requests.filter(request => request.pathname.endsWith('/prompt'))).toHaveLength(1);
  });

  it.each([
    {
      name: 'status RPC becomes available',
      firstStatus: { kind: 'rpc.unavailable' },
      nextStatus: { failure: { kind: 'http', status: 500 } },
      expected: { state: 'transient_failure', kind: 'http', status: 500 },
    },
    {
      name: 'pending catalog becomes a transient failure',
      firstStatus: { failure: null },
      nextStatus: { failure: { kind: 'network' } },
      expected: { state: 'transient_failure', kind: 'network' },
    },
  ])(
    'waits for a pending catalog transition: $name',
    async ({ firstStatus, nextStatus, expected }) => {
      let statusReads = 0;
      const waits: number[] = [];
      const stub = startStub((_request, url) => {
        if (url.pathname === '/api/model') return Response.json({ data: [] });
        if (url.pathname === statusPath) {
          statusReads += 1;
          if ('kind' in firstStatus && statusReads === 1)
            return Response.json({ type: 'rpc.unavailable' }, { status: 400 });
          if (statusReads === 1) return Response.json({ output: firstStatus });
          return Response.json({ output: nextStatus });
        }
        return new Response(null, { status: 204 });
      });
      const harness = createHarness(stub.url, async ms => {
        waits.push(ms);
      });
      expect(
        await harness.checkModelCatalog?.({
          sessionId: input.sessionId,
          directory,
          model: input.model,
        })
      ).toEqual(expected);
      expect(waits).toEqual([250]);
      expect(statusReads).toBe(2);
      expect(stub.requests.filter(request => request.pathname === '/api/model')).toHaveLength(2);
    }
  );

  function stallingCatalogStub() {
    return startStub(async (request, url) => {
      if (url.pathname === '/api/model') return Response.json({ data: [] });
      if (url.pathname === statusPath) {
        await new Promise<void>(resolve => {
          if (request.signal.aborted) resolve();
          else request.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return new Response(null, { status: 499 });
      }
      return new Response(null, { status: 204 });
    });
  }

  it('returns unavailable within the elapsed budget when a catalog status read stalls', async () => {
    const { url } = stallingCatalogStub();
    const harness = createHarness(url, async () => {}, 60);
    const started = Date.now();
    expect(
      await harness.checkModelCatalog?.({
        sessionId: input.sessionId,
        directory,
        model: input.model,
      })
    ).toEqual({ state: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('keeps Stop cancellation while a catalog status read stalls', async () => {
    const stub = stallingCatalogStub();
    const harness = createHarness(stub.url, async () => {}, 5_000);
    const controller = new AbortController();
    const pending = harness.checkModelCatalog?.({
      sessionId: input.sessionId,
      directory,
      model: input.model,
      signal: controller.signal,
    });
    const deadline = Date.now() + 2_000;
    while (!stub.requests.some(request => request.pathname === statusPath) && Date.now() < deadline)
      await Bun.sleep(5);
    controller.abort(new Error('Stopped'));
    await rejects(pending ?? Promise.resolve({ state: 'unavailable' }), /Stopped/);
  });

  it('propagates cancellation from the pre-dispatch catalog check', async () => {
    const { url } = catalogStub({ catalog: [{ providerID: 'kilo', id: input.model }] });
    const harness = createHarness(url);
    const controller = new AbortController();
    controller.abort(new Error('Stopped'));
    await rejects(
      harness.checkModelCatalog?.({
        sessionId: input.sessionId,
        directory,
        model: input.model,
        signal: controller.signal,
      }) ?? Promise.resolve({ state: 'unavailable' }),
      /Stopped/
    );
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

describe('Kilo v2 agent selection', () => {
  const input = {
    sessionId: `ses_${'d'.repeat(26)}`,
    directory,
    messageId: `msg_${'e'.repeat(26)}`,
    model: 'test-model',
    prompt: 'hello',
  };

  function withAgentCatalog(
    agentIds: string[],
    handle: Parameters<typeof startStub>[0] = () => new Response(null, { status: 204 })
  ): Parameters<typeof startStub>[0] {
    return (request, url, requests) =>
      url.pathname === '/api/agent'
        ? Response.json({ data: agentIds.map(id => ({ id })) })
        : withModelCatalog(handle)(request, url, requests);
  }

  it.each([
    ['build', 'build'],
    ['custom', 'code'],
    ['ask', 'ask'],
    ['code', 'code'],
  ])(
    'selects %s as the runtime agent %s without reading the catalog',
    async (agent, runtimeAgent) => {
      const stub = startStub(withModelCatalog(() => new Response(null, { status: 204 })));
      await createHarness(stub.url).submit({ ...input, agent });
      expect(
        stub.requests.find(
          request => request.method === 'POST' && request.pathname.endsWith('/agent')
        )?.body
      ).toEqual({
        agent: runtimeAgent,
      });
      expect(stub.requests.filter(request => request.pathname === '/api/agent')).toHaveLength(0);
      expect(stub.requests.filter(request => request.pathname.endsWith('/prompt'))).toHaveLength(1);
    }
  );

  it('keeps a repository architect agent that the runtime registers', async () => {
    const stub = startStub(withAgentCatalog(['code', 'plan', 'architect']));
    await createHarness(stub.url).submit({ ...input, agent: 'architect' });
    expect(stub.requests.find(request => request.pathname === '/api/agent')?.directory).toBe(
      directory
    );
    expect(
      stub.requests.find(
        request => request.method === 'POST' && request.pathname.endsWith('/agent')
      )?.body
    ).toEqual({
      agent: 'architect',
    });
    expect(stub.requests.filter(request => request.pathname.endsWith('/prompt'))).toHaveLength(1);
  });

  it('falls back to plan when the runtime registers no architect agent', async () => {
    const stub = startStub(withAgentCatalog(['code', 'plan']));
    const logs: string[] = [];
    const harness = createKilo2Harness({
      server: { url: stub.url, authorization: 'Basic harness-test' },
      directory,
      lifecycle: createKilo2Lifecycle(),
      log: message => logs.push(message),
      wait: async () => {},
    });
    await harness.submit({ ...input, agent: 'architect' });
    expect(
      stub.requests.find(
        request => request.method === 'POST' && request.pathname.endsWith('/agent')
      )?.body
    ).toEqual({
      agent: 'plan',
    });
    expect(logs).toContainEqual(expect.stringContaining('kilo2 agent_alias'));
  });

  it('retries the catalog when it has not finished starting', async () => {
    let reads = 0;
    const stub = startStub((_request, url, requests) => {
      if (url.pathname === '/api/agent') {
        reads++;
        return Response.json({ data: reads >= 2 ? [{ id: 'code' }, { id: 'plan' }] : [] });
      }
      return withModelCatalog(() => new Response(null, { status: 204 }))(_request, url, requests);
    });
    const waits: number[] = [];
    const harness = createKilo2Harness({
      server: { url: stub.url, authorization: 'Basic harness-test' },
      directory,
      lifecycle: createKilo2Lifecycle(),
      wait: async ms => {
        waits.push(ms);
      },
    });
    await harness.submit({ ...input, agent: 'architect' });
    expect(reads).toBe(2);
    expect(waits).toEqual([250]);
    expect(
      stub.requests.find(
        request => request.method === 'POST' && request.pathname.endsWith('/agent')
      )?.body
    ).toEqual({
      agent: 'plan',
    });
  });

  it('re-reads an unconfirmed catalog after the model wait and falls back to plan', async () => {
    let reads = 0;
    const waits: number[] = [];
    const stub = startStub((_request, url, requests) => {
      if (url.pathname === '/api/agent') {
        reads++;
        // The location plugins start during the model wait, not within the
        // catalog's own bounded retries.
        return Response.json({
          data: reads > 4 ? [{ id: 'code' }, { id: 'plan' }] : [],
        });
      }
      return withModelCatalog(() => new Response(null, { status: 204 }))(_request, url, requests);
    });
    const harness = createHarness(stub.url, async ms => {
      waits.push(ms);
    });
    await harness.submit({ ...input, agent: 'architect' });
    expect(reads).toBe(5);
    expect(waits).toEqual([250, 250, 250]);
    expect(
      stub.requests
        .filter(request => request.method === 'POST' && request.pathname.endsWith('/agent'))
        .map(request => request.body)
    ).toEqual([{ agent: 'architect' }, { agent: 'plan' }]);
  });

  it('reads a fresh catalog for every architect turn', async () => {
    let reads = 0;
    const stub = startStub((_request, url, requests) => {
      if (url.pathname === '/api/agent') {
        reads++;
        const ids = reads === 1 ? ['code', 'plan'] : ['code', 'plan', 'architect'];
        return Response.json({ data: ids.map(id => ({ id })) });
      }
      return withModelCatalog(() => new Response(null, { status: 204 }))(_request, url, requests);
    });
    const harness = createHarness(stub.url);
    await harness.submit({ ...input, agent: 'architect' });
    await harness.submit({
      ...input,
      messageId: `msg_${'f'.repeat(26)}`,
      agent: 'architect',
    });
    expect(
      stub.requests
        .filter(request => request.method === 'POST' && request.pathname.endsWith('/agent'))
        .map(request => request.body)
    ).toEqual([{ agent: 'plan' }, { agent: 'architect' }]);
    expect(reads).toBe(2);
  });

  it('preserves architect when the catalog read fails', async () => {
    const logs: string[] = [];
    const stub = startStub((request, url, requests) =>
      url.pathname === '/api/agent'
        ? new Response('unavailable', { status: 500 })
        : withModelCatalog(() => new Response(null, { status: 204 }))(request, url, requests)
    );
    const harness = createKilo2Harness({
      server: { url: stub.url, authorization: 'Basic harness-test' },
      directory,
      lifecycle: createKilo2Lifecycle(),
      log: message => logs.push(message),
    });
    await harness.submit({ ...input, agent: 'architect' });
    expect(
      stub.requests.find(
        request => request.method === 'POST' && request.pathname.endsWith('/agent')
      )?.body
    ).toEqual({
      agent: 'architect',
    });
    expect(logs).toContainEqual(expect.stringContaining('kilo2 agent_catalog_unconfirmed'));
  });

  it('bounds a hung catalog read and still submits the prompt with architect', async () => {
    const logs: string[] = [];
    let reads = 0;
    const stub = startStub((request, url, requests) => {
      if (url.pathname === '/api/agent') {
        reads++;
        // The first read never answers; the post-model re-read returns an
        // incomplete catalog instead.
        if (reads === 1) return new Promise<Response>(() => {}) as unknown as Response;
        return Response.json({ data: [] });
      }
      return withModelCatalog(() => new Response(null, { status: 204 }))(request, url, requests);
    });
    const harness = createKilo2Harness({
      server: { url: stub.url, authorization: 'Basic harness-test' },
      directory,
      lifecycle: createKilo2Lifecycle(),
      log: message => logs.push(message),
      wait: async () => {},
    });
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
      originalTimeout(ms === 3_000 ? 50 : ms)
    );
    try {
      const started = Date.now();
      await harness.submit({ ...input, agent: 'architect' });
      const elapsed = Date.now() - started;
      expect(timeoutSpy).toHaveBeenCalledWith(3_000);
      expect(elapsed).toBeGreaterThanOrEqual(30);
      expect(elapsed).toBeLessThan(2_000);
      expect(
        stub.requests
          .filter(request => request.method === 'POST' && request.pathname.endsWith('/agent'))
          .map(request => request.body)
      ).toEqual([{ agent: 'architect' }]);
      expect(stub.requests.filter(request => request.pathname.endsWith('/prompt'))).toHaveLength(1);
      expect(logs).toContainEqual(expect.stringContaining('kilo2 agent_catalog_unavailable'));
      expect(logs).toContainEqual(expect.stringContaining('kilo2 agent_catalog_unconfirmed'));
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('preserves architect when the catalog never becomes ready', async () => {
    let reads = 0;
    const waits: number[] = [];
    const stub = startStub((request, url, requests) => {
      if (url.pathname === '/api/agent') {
        reads++;
        return Response.json({ data: [] });
      }
      return withModelCatalog(() => new Response(null, { status: 204 }))(request, url, requests);
    });
    const harness = createKilo2Harness({
      server: { url: stub.url, authorization: 'Basic harness-test' },
      directory,
      lifecycle: createKilo2Lifecycle(),
      wait: async ms => {
        waits.push(ms);
      },
    });
    await harness.submit({ ...input, agent: 'architect' });
    // The first read and the post-model re-read each exhaust their retries.
    expect(reads).toBe(8);
    expect(waits).toEqual([250, 250, 250, 250, 250, 250]);
    expect(
      stub.requests
        .filter(request => request.method === 'POST' && request.pathname.endsWith('/agent'))
        .map(request => request.body)
    ).toEqual([{ agent: 'architect' }]);
  });
});
