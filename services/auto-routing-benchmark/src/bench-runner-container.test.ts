import { Container } from '@cloudflare/containers';
import { afterEach, expect, it, vi } from 'vitest';
import { BenchRunnerContainer } from './bench-runner-container';
import {
  encodePaidGenerationHeader,
  isRetryableContainerAvailabilityError,
  runDeciderCaseViaCli,
} from './cli-runner';
import { DECIDER_CASES } from './datasets/decider-cases';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('relays the caller cancellation of a case through a signal of its own', async () => {
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return Response.json({ exitCode: 0 });
  });
  const container = new BenchRunnerContainer(
    { storage: fakeStorage() } as unknown as DurableObjectState<Record<string, never>>,
    {
      KILO_CLI_API_URL: 'https://api.test',
    } as Env
  );
  const caller = new AbortController();
  const incoming = new Request('http://container/run', {
    method: 'POST',
    body: '{}',
    signal: caller.signal,
  });

  const response = await container.fetch(incoming);

  expect(response.status).toBe(200);
  expect(forwarded).toHaveLength(1);
  const [request] = forwarded;
  expect(request.url).toBe('http://container/run');
  expect(await request.text()).toBe('{}');
  // workerd never passes an incoming request's own signal on to a subrequest; see
  // caller-cancellation.workerd.test.ts.
  expect(request.signal).not.toBe(incoming.signal);
  expect(request.signal.aborted).toBe(false);
  caller.abort();
  expect(request.signal.aborted).toBe(true);
});

async function runCaseAgainstLibraryResponse(body: string): Promise<unknown> {
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(new Response(body, { status: 500 }));
  const container = new BenchRunnerContainer(
    { storage: fakeStorage() } as unknown as DurableObjectState<Record<string, never>>,
    { KILO_CLI_API_URL: 'https://api.test' } as Env
  );
  const env = {
    BENCH_RUNNER: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (request: Request) => container.fetch(request) }),
    },
  } as unknown as Env;
  return runDeciderCaseViaCli(env, {
    instanceName: 'benchmark-slot:1',
    model: 'vendor/model',
    benchCase: DECIDER_CASES[0],
    kiloToken: 'kilo-user-token',
    kiloApiUrl: 'https://api.test',
  }).then(
    () => null,
    (error: unknown) => error
  );
}

it.each([
  'Failed to start container: You are requesting too many containers per second',
  'Failed to start container: Container exited before we could determine the container health, exit code: 1',
  'Error proxying request to container: The container just exited',
  'Error proxying request to container: The container is not running, consider calling start()',
])('reports a request that never reached the server as retryable capacity: %s', async body => {
  const error = await runCaseAgainstLibraryResponse(body);

  expect(error).toBeInstanceOf(Error);
  expect(isRetryableContainerAvailabilityError(error)).toBe(true);
  expect(String(error)).toContain(`HTTP 503 container not reached: ${body}`);
});

it.each([
  'Container suddenly disconnected, try again',
  'Error proxying request to container: Container port connection closed unexpectedly.',
  'Error proxying request to container: The client has disconnected',
  '{"error":"spawn failed"}',
])('keeps a failure that may follow a delivered request non-retryable: %s', async body => {
  const error = await runCaseAgainstLibraryResponse(body);

  expect(error).toBeInstanceOf(Error);
  expect(isRetryableContainerAvailabilityError(error)).toBe(false);
  expect(String(error)).toContain(`HTTP 500 ${body}`);
});

it('passes a decoded 500 through without the upstream encoding and length headers', async () => {
  const body = '{"error":"spawn failed"}';
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(
    new Response(body, {
      status: 500,
      statusText: 'Internal Server Error',
      headers: {
        'content-encoding': 'gzip',
        'content-length': '7',
        'content-type': 'application/json',
      },
    })
  );
  const container = new BenchRunnerContainer(
    { storage: fakeStorage() } as unknown as DurableObjectState<Record<string, never>>,
    { KILO_CLI_API_URL: 'https://api.test' } as Env
  );

  const response = await container.fetch(
    new Request('http://container/run', { method: 'POST', body: '{}' })
  );

  expect(response.status).toBe(500);
  expect(response.statusText).toBe('Internal Server Error');
  expect(response.headers.get('content-encoding')).toBeNull();
  expect(response.headers.get('content-length')).toBeNull();
  expect(response.headers.get('content-type')).toBe('application/json');
  expect(await response.text()).toBe(body);
});

type FakeStorage = {
  get: (key: string) => Promise<unknown>;
  put: (key: string, value: unknown) => Promise<void>;
  delete: (key: string) => Promise<boolean>;
  list: (options?: { prefix?: string }) => Promise<Map<string, unknown>>;
};

function fakeStorage(initial: Record<string, unknown> = {}): FakeStorage {
  const entries = new Map<string, unknown>(Object.entries(initial));
  return {
    get: async key => entries.get(key),
    put: async (key, value) => {
      entries.set(key, value);
    },
    delete: async key => entries.delete(key),
    list: async (options = {}) =>
      new Map([...entries].filter(([key]) => key.startsWith(options.prefix ?? ''))),
  };
}

function createContainer(
  options: { storage?: FakeStorage; ledgerLive?: boolean; ledgerFault?: boolean } = {}
) {
  const db = {
    prepare: () => ({
      bind: () => ({
        first: async () => {
          if (options.ledgerFault === true) throw new Error('D1_ERROR: overloaded');
          return options.ledgerLive === false ? null : { generation: 1 };
        },
      }),
    }),
  };
  return new BenchRunnerContainer(
    {
      storage: options.storage ?? fakeStorage({ 'bench-container-dirty': false }),
    } as unknown as DurableObjectState<Record<string, never>>,
    { KILO_CLI_API_URL: 'https://api.test', BENCH_DB: db } as unknown as Env
  );
}

const probeExecution = {
  runId: 'run-1',
  model: 'vendor/model',
  variant: 'high',
  rep: 0,
  caseId: 'case-1',
  token: 'claim-token',
  attemptStartedAt: 1_700_000_000_000,
};

const probeInference = {
  url: 'https://worker.test/case-inference',
  authorization: 'Bearer capability-token',
  invocation: 'eyJzdGFydGVkQXQiOjF9',
  invocationHeader: 'x-kilo-benchmark-case',
};

function probeRequest(overrides: Record<string, unknown> = {}) {
  return new Request('http://container/probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      execution: probeExecution,
      endpoint: 'responses',
      inference: probeInference,
      body: '{"model":"vendor/model"}',
      timeoutMs: 60_000,
      ...overrides,
    }),
  });
}

function cancelRequest(execution: unknown = probeExecution) {
  return new Request('http://container/cancel', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ execution }),
  });
}

it('answers a cancel for a stopped instance without starting a container', async () => {
  const forwarded = vi.spyOn(Container.prototype, 'fetch');
  const container = createContainer();
  vi.spyOn(container, 'getState').mockResolvedValue({
    status: 'stopped',
    lastChange: 0,
  });

  const response = await container.fetch(cancelRequest());

  expect(await response.json()).toEqual({ cancelled: false, state: 'not_running' });
  expect(forwarded).not.toHaveBeenCalled();
});

it('forwards a cancel for a running container even after its caller goes away', async () => {
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return Response.json({ cancelled: true, state: 'killed' });
  });
  const container = createContainer();
  vi.spyOn(container, 'getState').mockResolvedValue({ status: 'healthy', lastChange: 0 });
  const caller = new AbortController();

  const response = await container.fetch(
    new Request('http://container/cancel', {
      method: 'POST',
      body: JSON.stringify({ execution: probeExecution }),
      signal: caller.signal,
    })
  );

  expect(response.status).toBe(200);
  expect(forwarded).toHaveLength(1);
  expect(forwarded[0].url).toBe('http://container/cancel');
  expect(forwarded[0].signal).not.toBe(caller.signal);
  caller.abort();
  expect(forwarded[0].signal.aborted).toBe(false);
});

it('proxies a direct probe through the worker case route without starting a container', async () => {
  const containerFetch = vi.spyOn(Container.prototype, 'fetch');
  const worker = vi.fn(
    async (_url: string, _init: RequestInit) =>
      new Response('event: done\ndata: {}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
  );
  vi.stubGlobal('fetch', worker);
  const container = createContainer();

  const response = await container.fetch(probeRequest());

  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  expect(await response.text()).toBe('event: done\ndata: {}\n\n');
  expect(worker).toHaveBeenCalledOnce();
  expect(String(worker.mock.calls[0][0])).toBe('https://worker.test/case-inference/responses');
  const init = worker.mock.calls[0][1];
  expect(init.method).toBe('POST');
  expect(init.headers).toMatchObject({
    authorization: 'Bearer capability-token',
    'x-kilo-benchmark-case': probeInference.invocation,
    'content-type': 'application/json',
    accept: 'text/event-stream',
  });
  const modelRequestId = (init.headers as Record<string, string>)[
    'x-kilo-benchmark-model-request-id'
  ];
  expect(modelRequestId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  expect(init.body).toBe('{"model":"vendor/model"}');
  expect(containerFetch).not.toHaveBeenCalled();
});

it('refuses a probe that names anything but a case-inference api', async () => {
  const worker = vi.fn();
  vi.stubGlobal('fetch', worker);
  const container = createContainer();

  const response = await container.fetch(
    probeRequest({ endpoint: 'https://evil.test/api/gateway/v1/responses' })
  );

  expect(response.status).toBe(400);
  expect(response.headers.get('x-benchmark-runner')).toBe('invalid');
  expect(worker).not.toHaveBeenCalled();
});

it('carries a Worker refusal stop from a probe and never one from an admitted reply', async () => {
  const worker = vi
    .fn()
    .mockResolvedValueOnce(
      new Response('{"error":{"reason":"no_payer"}}', {
        status: 402,
        headers: {
          'content-type': 'application/json',
          'x-kilo-benchmark-admission': 'refused',
          'x-kilo-benchmark-stop': 'no_payer',
        },
      })
    )
    .mockResolvedValueOnce(
      new Response('provider text says: paused, no_payer', {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-kilo-benchmark-admission': 'admitted',
          'x-kilo-benchmark-stop': 'paused',
        },
      })
    );
  vi.stubGlobal('fetch', worker);
  const container = createContainer();

  const refused = await container.fetch(probeRequest());
  expect(refused.status).toBe(402);
  expect(refused.headers.get('x-kilo-benchmark-stop')).toBe('no_payer');

  const other = probeRequest({ execution: { ...probeExecution, caseId: 'case-2' } });
  const admitted = await container.fetch(other);
  expect(admitted.status).toBe(200);
  expect(admitted.headers.get('x-kilo-benchmark-stop')).toBeNull();
  expect(await admitted.text()).toBe('provider text says: paused, no_payer');
});

it('aborts the in-flight probe of the generation it is cancelling', async () => {
  const released = Promise.withResolvers<void>();
  const gateway = vi.fn(async (_url: string, init: RequestInit) => {
    const signal = init.signal;
    if (!(signal instanceof AbortSignal)) throw new Error('probe fetch needs a signal');
    signal.addEventListener('abort', () => released.resolve(), { once: true });
    await released.promise;
    throw new DOMException('aborted', 'AbortError');
  });
  vi.stubGlobal('fetch', gateway);
  const container = createContainer();

  const probe = container.fetch(probeRequest());
  await vi.waitFor(() => expect(gateway).toHaveBeenCalledOnce());
  const cancelled = await container.fetch(cancelRequest());

  expect(await cancelled.json()).toEqual({ cancelled: true, state: 'killed' });
  const response = await probe;
  expect(response.status).toBe(409);
  expect(response.headers.get('x-benchmark-runner')).toBe('cancelled');
});

it('keeps a cancelled generation from starting after the runner object restarts', async () => {
  const storage = fakeStorage();
  const gateway = vi.fn();
  vi.stubGlobal('fetch', gateway);

  const beforeRestart = createContainer({ storage });
  expect(await beforeRestart.fetch(cancelRequest()).then(r => r.json())).toEqual({
    cancelled: false,
    state: 'not_running',
  });

  const afterRestart = createContainer({ storage });
  const refused = await afterRestart.fetch(probeRequest());

  expect(refused.status).toBe(409);
  expect(refused.headers.get('x-benchmark-runner')).toBe('cancelled');
  expect(gateway).not.toHaveBeenCalled();
});

it('forwards a run whose canonical generation is still executing', async () => {
  const forwarded = vi
    .spyOn(Container.prototype, 'fetch')
    .mockResolvedValue(
      Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' })
    );
  const container = createContainer();
  const generation = encodePaidGenerationHeader(probeExecution);
  if (generation === null) throw new Error('generation header was not encoded');

  const response = await container.fetch(
    new Request('http://container/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-benchmark-paid-generation': generation,
      },
      body: '{}',
    })
  );

  expect(response.status).toBe(200);
  expect(forwarded).toHaveBeenCalledOnce();
});

it('refuses a run whose canonical generation is no longer executing', async () => {
  const forwarded = vi.spyOn(Container.prototype, 'fetch');
  const container = createContainer({ ledgerLive: false });
  const generation = encodePaidGenerationHeader(probeExecution);
  if (generation === null) throw new Error('generation header was not encoded');

  const response = await container.fetch(
    new Request('http://container/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-benchmark-paid-generation': generation,
      },
      body: '{}',
    })
  );

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: 'case not live',
    started: false,
    cancelled: false,
    reason: 'not_live',
  });
  expect(forwarded).not.toHaveBeenCalled();
});

it('fails closed when admission cannot be verified before a run starts', async () => {
  const forwarded = vi.spyOn(Container.prototype, 'fetch');
  const container = createContainer({ ledgerFault: true });
  const generation = encodePaidGenerationHeader(probeExecution);
  if (generation === null) throw new Error('generation header was not encoded');

  const response = await container.fetch(
    new Request('http://container/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-benchmark-paid-generation': generation,
      },
      body: '{}',
    })
  );

  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    error: 'case not live',
    started: false,
    cancelled: false,
    reason: 'ledger_unavailable',
  });
  expect(forwarded).not.toHaveBeenCalled();
});

it('fails closed without calling the case route when a probe admission is unverifiable', async () => {
  const worker = vi.fn();
  vi.stubGlobal('fetch', worker);
  const container = createContainer({ ledgerFault: true });

  const response = await container.fetch(probeRequest());

  expect(response.status).toBe(503);
  expect(response.headers.get('x-benchmark-runner')).toBe('ledger_unavailable');
  expect(worker).not.toHaveBeenCalled();
});

it('refuses a probe envelope that is not the issued capability pair', async () => {
  const worker = vi.fn();
  vi.stubGlobal('fetch', worker);
  const container = createContainer();

  const response = await container.fetch(
    probeRequest({ inference: { ...probeInference, authorization: 'bot-token' } })
  );

  expect(response.status).toBe(400);
  expect(response.headers.get('x-benchmark-runner')).toBe('invalid');
  expect(worker).not.toHaveBeenCalled();
});

const RUN_DELIVERY_STATE_HEADER = 'x-kilo-benchmark-delivery-state';
const CONTROL_TOKEN_HEADER = 'x-benchmark-control-token';

function runRequest(signal?: AbortSignal) {
  return new Request('http://container/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal,
  });
}

function settledRunResponse(deliveryState: string | null = 'settled', status = 200) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (deliveryState !== null) headers[RUN_DELIVERY_STATE_HEADER] = deliveryState;
  return Response.json(
    status === 200
      ? { exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' }
      : { error: 'failed' },
    { status, headers }
  );
}

function healthResponse(deliveryState: string | null = 'settled') {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (deliveryState !== null) headers[RUN_DELIVERY_STATE_HEADER] = deliveryState;
  return Response.json({ ok: true }, { headers });
}

function mockDestroy() {
  return vi.spyOn(Container.prototype, 'destroy').mockResolvedValue(undefined);
}

it('immediately destroys the container and rotates its control token after a settled run', async () => {
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return settledRunResponse();
  });
  const destroy = mockDestroy();
  const container = createContainer();

  const response = await container.fetch(runRequest());

  expect(response.status).toBe(200);
  expect(destroy).toHaveBeenCalledOnce();
  const firstToken = forwarded[0].headers.get(CONTROL_TOKEN_HEADER);
  expect(firstToken).toMatch(/^[0-9a-f]{64}$/);
  expect(container.envVars.BENCH_CONTROL_TOKEN).toBe(firstToken);

  await container.fetch(runRequest());
  const secondToken = forwarded[1].headers.get(CONTROL_TOKEN_HEADER);
  expect(secondToken).toMatch(/^[0-9a-f]{64}$/);
  expect(secondToken).not.toBe(firstToken);
});

it('recycles a dirty container before the next /run or /warmup across a Durable Object restart', async () => {
  const order: string[] = [];
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    order.push('forward');
    forwarded.push(request);
    // A retrying delivery leaves the container dirty after the response.
    return settledRunResponse('retrying');
  });
  const destroy = vi.spyOn(Container.prototype, 'destroy').mockImplementation(async () => {
    order.push('destroy');
  });
  const storage = fakeStorage({ 'bench-container-dirty': false });
  const first = createContainer({ storage });

  await first.fetch(runRequest());
  expect(destroy).not.toHaveBeenCalled();

  const restarted = createContainer({ storage });
  order.length = 0;
  await restarted.fetch(runRequest());
  expect(order).toEqual(['destroy', 'forward']);
  expect(destroy).toHaveBeenCalledOnce();

  order.length = 0;
  const warmup = await restarted.fetch(new Request('http://container/warmup', { method: 'POST' }));
  expect(warmup.status).toBe(200);
  expect(order).toEqual(['destroy', 'forward']);
  expect(forwarded.at(-1)?.url).toBe('http://container/warmup');
});

it.each(['/run', '/warmup'] as const)(
  'recycles a pre-existing running container before the first %s on a legacy slot',
  async path => {
    const order: string[] = [];
    const forwarded: Request[] = [];
    vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
      if (new URL(request.url).pathname === '/health') {
        order.push('health');
        return healthResponse('settled');
      }
      order.push('forward');
      forwarded.push(request);
      return Response.json({ exitCode: 0 });
    });
    const destroy = vi.spyOn(Container.prototype, 'destroy').mockImplementation(async () => {
      order.push('destroy');
    });
    const storage = fakeStorage();
    expect(await storage.get('bench-container-dirty')).toBeUndefined();
    expect(await storage.get('bench-control-token')).toBeUndefined();
    const container = createContainer({ storage });
    vi.spyOn(container, 'getState').mockResolvedValue({ status: 'running', lastChange: 0 });

    const response = await container.fetch(
      new Request(`http://container${path}`, { method: 'POST' })
    );

    expect(response.status).toBe(200);
    expect(order).toEqual(['health', 'destroy', 'forward']);
    expect(destroy).toHaveBeenCalledOnce();
    const token = forwarded[0].headers.get(CONTROL_TOKEN_HEADER);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(container.envVars.BENCH_CONTROL_TOKEN).toBe(token);
  }
);

it.each(['/run', '/warmup'] as const)(
  'destroys a stopped container before the first %s on a legacy slot with no dirty marker',
  async path => {
    const order: string[] = [];
    vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
      if (new URL(request.url).pathname === '/health') {
        order.push('health');
        return healthResponse('settled');
      }
      order.push('forward');
      return Response.json({ exitCode: 0 });
    });
    const destroy = vi.spyOn(Container.prototype, 'destroy').mockImplementation(async () => {
      order.push('destroy');
    });
    const storage = fakeStorage();
    expect(await storage.get('bench-container-dirty')).toBeUndefined();
    const container = createContainer({ storage });
    vi.spyOn(container, 'getState').mockResolvedValue({ status: 'stopped', lastChange: 0 });

    const response = await container.fetch(
      new Request(`http://container${path}`, { method: 'POST' })
    );

    expect(response.status).toBe(200);
    expect(order).toEqual(['destroy', 'forward']);
    expect(destroy).toHaveBeenCalledOnce();
    expect(await storage.get('bench-container-dirty')).toBe(path === '/run');
  }
);

it('keeps a dirty container alive while its result delivery is still retrying', async () => {
  const order: string[] = [];
  const forwarded: Request[] = [];
  let deliveryState = 'retrying';
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    const path = new URL(request.url).pathname;
    if (path === '/health') {
      order.push('health');
      return healthResponse(deliveryState);
    }
    order.push('forward');
    forwarded.push(request);
    return path === '/run' ? settledRunResponse('retrying') : Response.json({ exitCode: 0 });
  });
  const destroy = vi.spyOn(Container.prototype, 'destroy').mockImplementation(async () => {
    order.push('destroy');
  });
  const container = createContainer();
  vi.spyOn(container, 'getState').mockResolvedValue({ status: 'healthy', lastChange: 0 });

  await container.fetch(runRequest());
  expect(destroy).not.toHaveBeenCalled();
  order.length = 0;

  const blocked = await container.fetch(runRequest());
  expect(blocked.status).toBe(503);
  expect(await blocked.text()).toContain('container not reached:');
  expect(order).toEqual(['health']);
  expect(destroy).not.toHaveBeenCalled();

  deliveryState = 'settled';
  order.length = 0;
  const warmup = await container.fetch(new Request('http://container/warmup', { method: 'POST' }));
  expect(warmup.status).toBe(200);
  expect(order).toEqual(['health', 'destroy', 'forward']);
  expect(destroy).toHaveBeenCalledOnce();
  expect(forwarded.at(-1)?.url).toBe('http://container/warmup');
});

it.each(['/run', '/warmup'] as const)(
  'does not recycle a dirty container while a cancel is in flight before %s',
  async path => {
    const forwarded: Request[] = [];
    const releaseCancel = Promise.withResolvers<Response>();
    const fetchMock = vi.spyOn(Container.prototype, 'fetch').mockImplementation(request => {
      forwarded.push(request);
      if (new URL(request.url).pathname === '/cancel') return releaseCancel.promise;
      return Promise.resolve(Response.json({ exitCode: 0 }));
    });
    const destroy = mockDestroy();
    const container = createContainer();
    await (
      container as unknown as { markContainerDirty: () => Promise<void> }
    ).markContainerDirty();
    vi.spyOn(container, 'getState').mockResolvedValue({ status: 'healthy', lastChange: 0 });

    const cancel = container.fetch(cancelRequest());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const refused = await container.fetch(
      new Request(`http://container${path}`, { method: 'POST' })
    );

    expect(refused.status).toBe(503);
    expect(await refused.text()).toContain('container not reached:');
    expect(destroy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(forwarded[0].url).toBe('http://container/cancel');
    releaseCancel.resolve(
      Response.json(
        { cancelled: false, state: 'not_running' },
        { status: 200, headers: { [RUN_DELIVERY_STATE_HEADER]: 'retrying' } }
      )
    );
    await cancel;
  }
);

it('bounds the wait for a legacy image that does not report delivery state on /health', async () => {
  const order: string[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    if (new URL(request.url).pathname === '/health') {
      order.push('health');
      return healthResponse(null);
    }
    order.push('forward');
    return Response.json({ exitCode: 0 });
  });
  const destroy = vi.spyOn(Container.prototype, 'destroy').mockImplementation(async () => {
    order.push('destroy');
  });
  const storage = fakeStorage();
  const container = createContainer({ storage });
  vi.spyOn(container, 'getState').mockResolvedValue({ status: 'running', lastChange: 0 });
  const warmupRequest = () => new Request('http://container/warmup', { method: 'POST' });

  const blocked = await container.fetch(warmupRequest());
  expect(blocked.status).toBe(503);
  expect(destroy).not.toHaveBeenCalled();

  await storage.put('bench-delivery-unknown-until', Date.now() - 1);
  const warmup = await container.fetch(warmupRequest());

  expect(warmup.status).toBe(200);
  expect(order).toEqual(['health', 'health', 'destroy', 'forward']);
  expect(destroy).toHaveBeenCalledOnce();
});

it('buffers a settled response body before destroying the container that produced it', async () => {
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let destroyed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      controller.enqueue(encoder.encode('{"exitCode":0,"stdoutLines":['));
      setTimeout(() => {
        if (destroyed) return;
        controller.enqueue(encoder.encode(']}'));
        controller.close();
      }, 0);
    },
  });
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(
    new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'application/json',
        [RUN_DELIVERY_STATE_HEADER]: 'settled',
      },
    })
  );
  vi.spyOn(Container.prototype, 'destroy').mockImplementation(async () => {
    destroyed = true;
    try {
      streamController?.error(new Error('container destroyed'));
    } catch {
      // The stream already completed before the container was destroyed.
    }
  });
  const container = createContainer();

  const response = await container.fetch(runRequest());

  expect(destroyed).toBe(true);
  expect(await response.json()).toEqual({ exitCode: 0, stdoutLines: [] });
});

it('forwards a clean /warmup without marking the container dirty', async () => {
  const forwardedRequests: Request[] = [];
  const forwarded = vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwardedRequests.push(request);
    return Response.json({ exitCode: 0 });
  });
  const destroy = mockDestroy();
  const container = createContainer();

  const first = await container.fetch(new Request('http://container/warmup', { method: 'POST' }));
  const second = await container.fetch(new Request('http://container/warmup', { method: 'POST' }));

  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(forwarded).toHaveBeenCalledTimes(2);
  expect(forwardedRequests).toHaveLength(2);
  expect(destroy).not.toHaveBeenCalled();
});

it('fails closed with a retryable 503 when recycling a dirty container fails', async () => {
  const fetchMock = vi
    .spyOn(Container.prototype, 'fetch')
    .mockImplementation(async () => settledRunResponse());
  const destroy = vi
    .spyOn(Container.prototype, 'destroy')
    .mockRejectedValue(new Error('destroy failed'));
  const container = createContainer();

  await container.fetch(runRequest());
  expect(destroy).toHaveBeenCalledOnce();
  fetchMock.mockClear();

  const refused = await container.fetch(runRequest());

  expect(refused.status).toBe(503);
  expect(await refused.text()).toContain('container not reached:');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('fails closed with a retryable 503 when a dirty container is needed during another run', async () => {
  const release = Promise.withResolvers<Response>();
  const fetchMock = vi
    .spyOn(Container.prototype, 'fetch')
    .mockImplementationOnce(async () => settledRunResponse())
    .mockImplementationOnce(() => release.promise);
  mockDestroy();
  const container = createContainer();

  await container.fetch(runRequest());
  const inFlight = container.fetch(runRequest());
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  const refused = await container.fetch(runRequest());

  expect(refused.status).toBe(503);
  expect(await refused.text()).toContain('container not reached:');
  expect(fetchMock).toHaveBeenCalledTimes(2);
  release.resolve(settledRunResponse('retrying'));
  await inFlight;
});

it('persists the control token across Durable Object restarts and forwards it to the container', async () => {
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return settledRunResponse('retrying');
  });
  const storage = fakeStorage();

  const first = createContainer({ storage });
  await first.fetch(new Request('http://container/warmup', { method: 'POST' }));
  const restarted = createContainer({ storage });
  await restarted.fetch(new Request('http://container/warmup', { method: 'POST' }));

  expect(forwarded).toHaveLength(2);
  const token = forwarded[0].headers.get(CONTROL_TOKEN_HEADER);
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(forwarded[1].headers.get(CONTROL_TOKEN_HEADER)).toBe(token);
  expect(first.envVars.BENCH_CONTROL_TOKEN).toBe(token);
  expect(restarted.envVars.BENCH_CONTROL_TOKEN).toBe(token);
});

it('sends the control token on forwarded /cancel requests', async () => {
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return Response.json(
      { cancelled: false, state: 'not_running' },
      { status: 200, headers: { [RUN_DELIVERY_STATE_HEADER]: 'retrying' } }
    );
  });
  const container = createContainer();
  vi.spyOn(container, 'getState').mockResolvedValue({ status: 'healthy', lastChange: 0 });

  await container.fetch(cancelRequest());

  expect(forwarded).toHaveLength(1);
  expect(forwarded[0].headers.get(CONTROL_TOKEN_HEADER)).toMatch(/^[0-9a-f]{64}$/);
  expect(container.envVars.BENCH_CONTROL_TOKEN).toBe(
    forwarded[0].headers.get(CONTROL_TOKEN_HEADER)
  );
});

it('enforces the container host on every route and rejects unknown routes', async () => {
  const fetchMock = vi.spyOn(Container.prototype, 'fetch');
  const destroy = mockDestroy();
  const container = createContainer();

  for (const path of ['/admin/destroy', '/run', '/warmup', '/probe', '/cancel']) {
    const response = await container.fetch(
      new Request(`http://evil.example${path}`, { method: 'POST', body: '{}' })
    );
    expect(response.status).toBe(404);
  }
  expect(fetchMock).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();

  const unknown = await container.fetch(
    new Request('http://container/unknown', { method: 'POST' })
  );
  expect(unknown.status).toBe(404);
});

it('destroys and rotates the control token from a legacy idle-stop callback', async () => {
  const destroy = mockDestroy();
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const storage = fakeStorage();
  const container = createContainer({ storage });
  const token = await (
    container as unknown as { nextIdleStopToken: () => Promise<number> }
  ).nextIdleStopToken();

  await container.postRunIdleStop(token);

  expect(destroy).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  const rotated = await storage.get('bench-control-token');
  expect(rotated).toMatch(/^[0-9a-f]{64}$/);
});

it('leaves a container that is no longer running untouched when the idle callback fires', async () => {
  const destroy = mockDestroy();
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'stopped',
    lastChange: 0,
  });
  const container = createContainer();
  const token = await (
    container as unknown as { nextIdleStopToken: () => Promise<number> }
  ).nextIdleStopToken();

  await container.postRunIdleStop(token);

  expect(destroy).not.toHaveBeenCalled();
});

it('keeps the full idle fallback for retrying or unsettled deliveries', async () => {
  for (const response of [
    settledRunResponse('retrying'),
    settledRunResponse(null),
    settledRunResponse('settled', 500),
  ]) {
    vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(response);
    const destroy = mockDestroy();
    const container = createContainer();

    await container.fetch(runRequest());

    expect(destroy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  }
});

it('destroys a settled dirty container once a gated refused admission exits the last request', async () => {
  const firstResponse = Promise.withResolvers<Response>();
  const fetchMock = vi
    .spyOn(Container.prototype, 'fetch')
    .mockImplementationOnce(() => firstResponse.promise);
  const destroy = mockDestroy();
  const admissionStarted = Promise.withResolvers<void>();
  const admissionGate = Promise.withResolvers<void>();
  const db = {
    prepare: () => ({
      bind: () => ({
        first: async () => {
          admissionStarted.resolve();
          await admissionGate.promise;
          return null;
        },
      }),
    }),
  };
  const container = new BenchRunnerContainer(
    {
      storage: fakeStorage({ 'bench-container-dirty': false }),
    } as unknown as DurableObjectState<Record<string, never>>,
    { KILO_CLI_API_URL: 'https://api.test', BENCH_DB: db } as unknown as Env
  );
  const generation = encodePaidGenerationHeader(probeExecution);
  if (generation === null) throw new Error('generation header was not encoded');
  const paidRun = () =>
    new Request('http://container/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-benchmark-paid-generation': generation,
      },
      body: '{}',
    });

  const first = container.fetch(runRequest());
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  const second = container.fetch(paidRun());
  await admissionStarted.promise;
  firstResponse.resolve(settledRunResponse());
  const firstResult = await first;

  expect(firstResult.status).toBe(200);
  expect(await firstResult.json()).toMatchObject({ exitCode: 0 });
  expect(destroy).not.toHaveBeenCalled();

  admissionGate.resolve();
  const refused = await second;

  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: 'case not live', reason: 'not_live' });
  expect(destroy).toHaveBeenCalledOnce();
});

it('keeps a dirty container when the caller aborts before the run settles', async () => {
  const caller = new AbortController();
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async () => {
    caller.abort();
    return settledRunResponse();
  });
  const destroy = mockDestroy();
  const container = createContainer();

  await container.fetch(runRequest(caller.signal));

  expect(destroy).not.toHaveBeenCalled();
});

it('does not alter a completed run response when recycling fails', async () => {
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  vi.spyOn(Container.prototype, 'destroy').mockRejectedValue(new Error('destroy unavailable'));
  const container = createContainer();

  const response = await container.fetch(runRequest());

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ exitCode: 0 });
});

it('recycles after a settled cancellation of a dirty container', async () => {
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(
    Response.json(
      { cancelled: false, state: 'not_running' },
      { status: 200, headers: { [RUN_DELIVERY_STATE_HEADER]: 'settled' } }
    )
  );
  const destroy = mockDestroy();
  const container = createContainer();
  await (container as unknown as { markContainerDirty: () => Promise<void> }).markContainerDirty();
  vi.spyOn(container, 'getState').mockResolvedValue({ status: 'healthy', lastChange: 0 });

  const response = await container.fetch(cancelRequest());

  expect(response.status).toBe(200);
  expect(destroy).toHaveBeenCalledOnce();
});
