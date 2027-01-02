import { Container } from '@cloudflare/containers';
import {
  BENCHMARK_CASE_PROTOCOL_ENV,
  BENCHMARK_CASE_TTL_MS,
  BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS,
  DEFAULT_BENCHMARK_ORG_ID,
  benchmarkCaseProtocolConfig,
} from '@kilocode/auto-routing-contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BenchRunnerContainer } from './bench-runner-container';
import {
  CONTAINER_SCOPE_HEADER,
  DECIDER_CLI_TIMEOUT_MS,
  containerScopeKey,
  decodeContainerScopeHeader,
  encodeContainerScopeHeader,
  encodePaidGenerationHeader,
  isRetryableContainerAvailabilityError,
  runDeciderCaseViaCli,
} from './cli-runner';
import { DECIDER_CASES } from './datasets/decider-cases';

beforeEach(() => {
  vi.spyOn(Container.prototype, 'destroy').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('derives the idle sleep timeout from the CLI and delivery windows', () => {
  const container = createContainer();
  expect(container.sleepAfter).toBe(
    `${(DECIDER_CLI_TIMEOUT_MS + BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS) / 1000}s`
  );
});

it('injects the canonical case TTL and protocol on creation and after a state reset', async () => {
  const storage = fakeStorage();
  const container = createContainer({ storage });
  const ttl = String(BENCHMARK_CASE_TTL_MS);
  const protocol = JSON.stringify(benchmarkCaseProtocolConfig());
  expect(container.envVars.PORT).toBe(String(container.defaultPort));
  expect(container.envVars.KILO_BENCHMARK_CASE_TTL_MS).toBe(ttl);
  expect(container.envVars.KILO_BENCHMARK_DEFAULT_ORG_ID).toBe(DEFAULT_BENCHMARK_ORG_ID);
  expect(container.envVars[BENCHMARK_CASE_PROTOCOL_ENV]).toBe(protocol);

  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  const destroyed = await container.fetch(
    new Request('http://container/admin/destroy', { method: 'POST' })
  );
  expect(destroyed.status).toBe(200);
  expect(container.envVars.PORT).toBe(String(container.defaultPort));
  expect(container.envVars.KILO_BENCHMARK_CASE_TTL_MS).toBe(ttl);
  expect(container.envVars.KILO_BENCHMARK_DEFAULT_ORG_ID).toBe(DEFAULT_BENCHMARK_ORG_ID);
  expect(container.envVars[BENCHMARK_CASE_PROTOCOL_ENV]).toBe(protocol);
});

it('relays the caller cancellation of a case through a signal of its own', async () => {
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return Response.json({ exitCode: 0 });
  });
  const container = createContainer();
  const caller = new AbortController();
  const incoming = runRequest(caller.signal);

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
  const container = createContainer();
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
    variant: 'high',
    resultCallback: {
      url: 'https://bench.test/container/case-result',
      authorization: 'case-result-fixture',
      claim: 'case-result-claim',
      execution: {
        runId: 'run-1',
        model: 'vendor/model',
        variant: 'high',
        rep: 0,
        caseId: 'case-1',
        token: 'claim-token',
        attemptStartedAt: 1_700_000_000_000,
      },
    },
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
  const container = createContainer();

  const response = await container.fetch(runRequest());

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

function fakeStorage(): FakeStorage {
  const entries = new Map<string, unknown>();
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

type StorageOperation = { op: 'get' | 'put' | 'delete' | 'list'; key?: string };

function countingStorage(base: FakeStorage = fakeStorage()) {
  const operations: StorageOperation[] = [];
  const storage: FakeStorage = {
    get: async key => {
      operations.push({ op: 'get', key });
      return base.get(key);
    },
    put: async (key, value) => {
      operations.push({ op: 'put', key });
      return base.put(key, value);
    },
    delete: async key => {
      operations.push({ op: 'delete', key });
      return base.delete(key);
    },
    list: async options => {
      operations.push({ op: 'list' });
      return base.list(options);
    },
  };
  return {
    base,
    storage,
    count(op: StorageOperation['op'], key?: string) {
      return operations.filter(
        operation => operation.op === op && (key === undefined || operation.key === key)
      ).length;
    },
    clear() {
      operations.length = 0;
    },
  };
}

function createContainer(
  options: {
    storage?: FakeStorage;
    ledgerLive?: boolean;
    ledgerFault?: boolean;
  } = {}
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
    { storage: options.storage ?? fakeStorage() } as unknown as DurableObjectState<
      Record<string, never>
    >,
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

it('logs a structured event when a probe transport fails without leaking the capability', async () => {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('gateway connection reset');
    })
  );
  const container = createContainer();

  const response = await container.fetch(probeRequest());

  expect(response.status).toBe(502);
  expect(response.headers.get('x-benchmark-runner')).toBe('gateway_error');
  expect(consoleWarn).toHaveBeenCalledOnce();
  const raw = String(consoleWarn.mock.calls[0][0]);
  expect(raw).not.toContain(probeInference.authorization);
  expect(raw).not.toContain(probeInference.invocation);
  expect(raw).not.toContain('{"model":"vendor/model"}');
  expect(JSON.parse(raw)).toEqual({
    event: 'benchmark_runner_probe_failed',
    runId: probeExecution.runId,
    model: probeExecution.model,
    rep: probeExecution.rep,
    caseId: probeExecution.caseId,
    attemptStartedAt: probeExecution.attemptStartedAt,
    endpoint: 'responses',
    error: 'gateway connection reset',
  });
});

it('does not log an aborted probe as a transport failure', async () => {
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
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
  await container.fetch(cancelRequest());
  const response = await probe;

  expect(response.status).toBe(409);
  expect(consoleWarn).not.toHaveBeenCalled();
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
const IDLE_STOP_CALLBACK = 'postRunIdleStop';

function testRunScopeHeader(runId = 'test-run') {
  const scope = encodeContainerScopeHeader({ runId, model: 'vendor/model', variant: '' });
  if (scope === null) throw new Error('scope header was not encoded');
  return scope;
}

function runRequest(signal?: AbortSignal) {
  return new Request('http://container/run', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [CONTAINER_SCOPE_HEADER]: testRunScopeHeader(),
    },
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

it('stops a running container promptly after a settled synchronous run', async () => {
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const getState = vi
    .spyOn(Container.prototype, 'getState')
    .mockResolvedValue({ status: 'healthy', lastChange: 0 });
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  const container = createContainer();

  const response = await container.fetch(runRequest());

  expect(response.status).toBe(200);
  expect(schedule).toHaveBeenCalledExactlyOnceWith(30, IDLE_STOP_CALLBACK, expect.any(Number));
  await response.text();
  const token = schedule.mock.calls[0][2];
  await container.postRunIdleStop(token);
  expect(getState).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
});

it('does not stop the container while a run response is still streaming', async () => {
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  const container = createContainer();

  const response = await container.fetch(runRequest());
  const token = schedule.mock.calls[0][2];
  await container.postRunIdleStop(token);
  expect(stop).not.toHaveBeenCalled();

  await response.text();
  await container.postRunIdleStop(token);
  expect(stop).toHaveBeenCalledOnce();
});

it('schedules prompt shutdown after a settled synchronous cancellation', async () => {
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(
    Response.json(
      { error: 'case cancelled', cancelled: true },
      { status: 409, headers: { [RUN_DELIVERY_STATE_HEADER]: 'settled' } }
    )
  );
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const container = createContainer();

  const response = await container.fetch(runRequest());

  expect(response.status).toBe(409);
  expect(schedule).toHaveBeenCalledOnce();
});

it.each([
  ['retrying delivery', () => settledRunResponse('retrying')],
  ['missing delivery state', () => settledRunResponse(null)],
  ['a 500 response', () => settledRunResponse('settled', 500)],
] as const)('keeps the full idle fallback for %s', async (_name, makeResponse) => {
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(makeResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule');
  const container = createContainer();

  const response = await container.fetch(runRequest());

  expect(response.status).toBeGreaterThanOrEqual(200);
  expect(schedule).not.toHaveBeenCalled();
});

it('keeps the full idle fallback when the caller aborts before the run settles', async () => {
  const caller = new AbortController();
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async () => {
    caller.abort();
    return settledRunResponse();
  });
  const schedule = vi.spyOn(Container.prototype, 'schedule');
  const container = createContainer();

  await container.fetch(runRequest(caller.signal));

  expect(schedule).not.toHaveBeenCalled();
});

it('does not alter a completed run response when idle-stop scheduling fails', async () => {
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  vi.spyOn(Container.prototype, 'schedule').mockRejectedValue(new Error('alarm unavailable'));
  const container = createContainer();

  const response = await container.fetch(runRequest());

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ exitCode: 0 });
});

it('cancels a pending idle stop on new container work but not on a probe', async () => {
  const containerFetch = vi
    .spyOn(Container.prototype, 'fetch')
    .mockResolvedValue(settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const deleteSchedules = vi.spyOn(Container.prototype, 'deleteSchedules');
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const container = createContainer();

  const initial = await container.fetch(runRequest());
  await initial.text();
  const token = schedule.mock.calls[0][2];
  deleteSchedules.mockClear();

  const worker = vi.fn(
    async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  );
  vi.stubGlobal('fetch', worker);
  const probe = await container.fetch(
    probeRequest({ execution: { ...probeExecution, runId: 'probe-run' } })
  );
  expect(probe.status).toBe(200);
  expect(deleteSchedules).not.toHaveBeenCalled();

  containerFetch.mockResolvedValue(Response.json({ exitCode: 0, durationMs: 1 }));
  await container.fetch(warmupRequest());
  expect(deleteSchedules).toHaveBeenCalledWith(IDLE_STOP_CALLBACK);
  await container.postRunIdleStop(token);
  expect(stop).not.toHaveBeenCalled();
});

it('does not stop a container while another container request is active', async () => {
  const release = Promise.withResolvers<Response>();
  const containerFetch = vi
    .spyOn(Container.prototype, 'fetch')
    .mockResolvedValueOnce(settledRunResponse())
    .mockImplementationOnce(() => release.promise);
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const container = createContainer();

  const initial = await container.fetch(runRequest());
  await initial.text();
  const token = schedule.mock.calls[0][2];
  const inFlight = container.fetch(runRequest());
  await vi.waitFor(() => expect(containerFetch).toHaveBeenCalledTimes(2));
  await container.postRunIdleStop(token);
  expect(stop).not.toHaveBeenCalled();

  release.resolve(settledRunResponse());
  await inFlight;
});

it('leaves a container that is no longer running untouched when the idle callback fires', async () => {
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'stopped',
    lastChange: 0,
  });
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  const container = createContainer();

  const initial = await container.fetch(runRequest());
  await initial.text();
  await container.postRunIdleStop(schedule.mock.calls[0][2]);

  expect(stop).not.toHaveBeenCalled();
});

it('persists the idle-stop generation so a restarted object still stops promptly', async () => {
  const storage = fakeStorage();
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const beforeRestart = createContainer({ storage });

  await beforeRestart.fetch(runRequest());
  const token = schedule.mock.calls[0][2];

  const afterRestart = createContainer({ storage });
  await afterRestart.postRunIdleStop(token);
  expect(stop).toHaveBeenCalledOnce();
});

function gatedStorage() {
  const base = fakeStorage();
  let blocking = false;
  let entered = Promise.withResolvers<void>();
  let gate = Promise.withResolvers<void>();
  return {
    storage: {
      get: base.get,
      delete: base.delete,
      list: base.list,
      put: async (key: string, value: unknown) => {
        if (blocking) {
          entered.resolve();
          await gate.promise;
        }
        await base.put(key, value);
      },
    },
    blockPuts() {
      blocking = true;
      entered = Promise.withResolvers<void>();
      gate = Promise.withResolvers<void>();
    },
    waitForPut() {
      return entered.promise;
    },
    releasePuts() {
      blocking = false;
      gate.resolve();
    },
  };
}

it('counts a new container request before awaiting idle-stop cancellation', async () => {
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const getStateGate = Promise.withResolvers<{ status: 'healthy'; lastChange: number }>();
  const getState = vi
    .spyOn(Container.prototype, 'getState')
    .mockReturnValueOnce(getStateGate.promise);
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  const container = createContainer();

  const initial = await container.fetch(runRequest());
  await initial.text();
  const token = schedule.mock.calls[0][2];

  const stopping = container.postRunIdleStop(token);
  await vi.waitFor(() => expect(getState).toHaveBeenCalledOnce());

  const next = container.fetch(warmupRequest());
  getStateGate.resolve({ status: 'healthy', lastChange: 0 });
  await stopping;
  expect(stop).not.toHaveBeenCalled();

  await next;
});

it('arms prompt shutdown once the last overlapping request completes', async () => {
  const gated = gatedStorage();
  const runGate = Promise.withResolvers<Response>();
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(request =>
    new URL(request.url).pathname === '/run'
      ? runGate.promise
      : Promise.resolve(settledRunResponse())
  );
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const deleteSchedules = vi.spyOn(Container.prototype, 'deleteSchedules');
  const container = createContainer({ storage: gated.storage });

  gated.blockPuts();
  const first = container.fetch(runRequest());
  await gated.waitForPut();
  const second = container.fetch(warmupRequest());
  gated.releasePuts();
  await second;

  runGate.resolve(settledRunResponse());
  const firstResponse = await first;
  await firstResponse.text();

  expect(schedule).toHaveBeenCalledExactlyOnceWith(30, IDLE_STOP_CALLBACK, expect.any(Number));
  expect(deleteSchedules).toHaveBeenCalledWith(IDLE_STOP_CALLBACK);
});

it('keeps a pending idle stop when a /run is refused before reaching the container', async () => {
  const forwarded = vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const deleteSchedules = vi.spyOn(Container.prototype, 'deleteSchedules');
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const container = createContainer({ ledgerLive: false });
  const generation = encodePaidGenerationHeader(probeExecution);
  if (generation === null) throw new Error('generation header was not encoded');

  const initial = await container.fetch(runRequest());
  await initial.text();
  const token = schedule.mock.calls[0][2];
  deleteSchedules.mockClear();
  forwarded.mockClear();

  const refused = await container.fetch(
    new Request('http://container/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-benchmark-paid-generation': generation,
      },
      body: '{}',
    })
  );

  expect(refused.status).toBe(409);
  expect(forwarded).not.toHaveBeenCalled();
  expect(deleteSchedules).not.toHaveBeenCalled();
  await container.postRunIdleStop(token);
  expect(stop).toHaveBeenCalledOnce();
});

it('keeps a pending idle stop when a /cancel does not reach the container', async () => {
  const containerFetch = vi
    .spyOn(Container.prototype, 'fetch')
    .mockResolvedValue(settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const deleteSchedules = vi.spyOn(Container.prototype, 'deleteSchedules');
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  vi.spyOn(Container.prototype, 'getState')
    .mockResolvedValueOnce({ status: 'stopped', lastChange: 0 })
    .mockResolvedValue({ status: 'healthy', lastChange: 0 });
  const container = createContainer();

  const initial = await container.fetch(runRequest());
  await initial.text();
  const token = schedule.mock.calls[0][2];
  deleteSchedules.mockClear();

  const response = await container.fetch(cancelRequest());

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ cancelled: false, state: 'not_running' });
  expect(containerFetch).toHaveBeenCalledOnce();
  expect(deleteSchedules).not.toHaveBeenCalled();
  await container.postRunIdleStop(token);
  expect(stop).toHaveBeenCalledOnce();
});

it('re-arms prompt shutdown after a forwarded cancel reports settled delivery', async () => {
  const containerFetch = vi
    .spyOn(Container.prototype, 'fetch')
    .mockResolvedValueOnce(settledRunResponse())
    .mockResolvedValueOnce(
      Response.json(
        { cancelled: false, state: 'not_running' },
        { status: 200, headers: { [RUN_DELIVERY_STATE_HEADER]: 'settled' } }
      )
    );
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const deleteSchedules = vi.spyOn(Container.prototype, 'deleteSchedules');
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const container = createContainer();

  const initial = await container.fetch(runRequest());
  await initial.text();
  const firstToken = schedule.mock.calls[0][2];
  schedule.mockClear();
  deleteSchedules.mockClear();

  const cancellation = await container.fetch(cancelRequest());

  expect(cancellation.status).toBe(200);
  expect(containerFetch).toHaveBeenCalledTimes(2);
  expect(deleteSchedules).toHaveBeenCalledWith(IDLE_STOP_CALLBACK);
  expect(schedule).toHaveBeenCalledExactlyOnceWith(30, IDLE_STOP_CALLBACK, expect.any(Number));
  const secondToken = schedule.mock.calls[0][2];
  expect(secondToken).not.toBe(firstToken);
  await container.postRunIdleStop(firstToken);
  expect(stop).not.toHaveBeenCalled();
  await container.postRunIdleStop(secondToken);
  expect(stop).toHaveBeenCalledOnce();
});

it('arms prompt shutdown when a cancel settles before an overlapping run', async () => {
  const runGate = Promise.withResolvers<Response>();
  const containerFetch = vi
    .spyOn(Container.prototype, 'fetch')
    .mockImplementationOnce(() => runGate.promise)
    .mockResolvedValueOnce(
      Response.json(
        { cancelled: false, state: 'not_running' },
        { status: 200, headers: { [RUN_DELIVERY_STATE_HEADER]: 'settled' } }
      )
    );
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const container = createContainer();

  const running = container.fetch(runRequest());
  await vi.waitFor(() => expect(containerFetch).toHaveBeenCalledTimes(1));

  const cancellation = await container.fetch(cancelRequest());
  expect(cancellation.status).toBe(200);
  expect(schedule).not.toHaveBeenCalled();

  runGate.resolve(settledRunResponse('settled', 409));
  const response = await running;
  await response.text();

  expect(schedule).toHaveBeenCalledExactlyOnceWith(30, IDLE_STOP_CALLBACK, expect.any(Number));
});

it('keeps the full idle fallback when a forwarded cancel reports retrying delivery', async () => {
  const containerFetch = vi
    .spyOn(Container.prototype, 'fetch')
    .mockResolvedValueOnce(settledRunResponse())
    .mockResolvedValueOnce(
      Response.json(
        { cancelled: false, state: 'not_running' },
        { status: 200, headers: { [RUN_DELIVERY_STATE_HEADER]: 'retrying' } }
      )
    );
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const deleteSchedules = vi.spyOn(Container.prototype, 'deleteSchedules');
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const container = createContainer();

  await container.fetch(runRequest());
  schedule.mockClear();
  deleteSchedules.mockClear();

  const cancellation = await container.fetch(cancelRequest());

  expect(cancellation.status).toBe(200);
  expect(containerFetch).toHaveBeenCalledTimes(2);
  expect(deleteSchedules).toHaveBeenCalledWith(IDLE_STOP_CALLBACK);
  expect(schedule).not.toHaveBeenCalled();
});

const CONTROL_TOKEN_HEADER = 'x-kilo-benchmark-control-token';

function paidRunRequest(overrides: Record<string, unknown> = {}, signal?: AbortSignal) {
  const generation = encodePaidGenerationHeader({ ...probeExecution, ...overrides });
  if (generation === null) throw new Error('generation header was not encoded');
  return new Request('http://container/run', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-benchmark-paid-generation': generation,
    },
    body: '{}',
    signal,
  });
}

function warmupRequest(headers: Record<string, string> = {}) {
  return new Request('http://container/warmup', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [CONTAINER_SCOPE_HEADER]: testRunScopeHeader(),
      ...headers,
    },
    body: '{}',
  });
}

it('persists a random control-plane token and overwrites any inbound token when forwarding', async () => {
  const storage = fakeStorage();
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return settledRunResponse();
  });
  const container = createContainer({ storage });

  const response = await container.fetch(
    new Request('http://container/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CONTAINER_SCOPE_HEADER]: testRunScopeHeader(),
        [CONTROL_TOKEN_HEADER]: 'inbound-token',
      },
      body: '{}',
    })
  );

  expect(response.status).toBe(200);
  await response.text();
  const token = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(forwarded[0].headers.get(CONTROL_TOKEN_HEADER)).toBe(token);
  expect(forwarded[0].headers.get(CONTROL_TOKEN_HEADER)).not.toBe('inbound-token');

  const afterRestart = createContainer({ storage });
  await afterRestart.fetch(warmupRequest());
  expect(forwarded[1].headers.get(CONTROL_TOKEN_HEADER)).toBe(token);
});

it('recycles an unknown persisted scope before writing the requested scope', async () => {
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async () => settledRunResponse());
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer();

  const response = await container.fetch(paidRunRequest());

  expect(response.status).toBe(200);
  await response.text();
  expect(destroy).toHaveBeenCalledOnce();
  expect(container.envVars.KILO_BENCHMARK_CONTROL_TOKEN).toMatch(/^[0-9a-f]{64}$/);
});

it('recycles the container and rotates its control token when the isolation scope changes', async () => {
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return settledRunResponse();
  });
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer();

  const first = await container.fetch(paidRunRequest());
  expect(destroy).toHaveBeenCalledOnce();
  const firstToken = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  expect(forwarded.at(-1)?.headers.get(CONTROL_TOKEN_HEADER)).toBe(firstToken);
  await first.text();

  const second = await container.fetch(paidRunRequest());
  expect(destroy).toHaveBeenCalledOnce();
  expect(container.envVars.KILO_BENCHMARK_CONTROL_TOKEN).toBe(firstToken);
  await second.text();

  const third = await container.fetch(paidRunRequest({ runId: 'run-2' }));
  expect(destroy).toHaveBeenCalledTimes(2);
  const secondToken = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  expect(secondToken).not.toBe(firstToken);
  expect(forwarded.at(-1)?.headers.get(CONTROL_TOKEN_HEADER)).toBe(secondToken);
  await third.text();

  const fourth = await container.fetch(paidRunRequest({ runId: 'run-2', model: 'vendor/other' }));
  expect(destroy).toHaveBeenCalledTimes(3);
  const thirdToken = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  expect(thirdToken).not.toBe(secondToken);
  await fourth.text();

  const fifth = await container.fetch(
    paidRunRequest({ runId: 'run-2', model: 'vendor/other', variant: 'low' })
  );
  expect(destroy).toHaveBeenCalledTimes(4);
  expect(container.envVars.KILO_BENCHMARK_CONTROL_TOKEN).not.toBe(thirdToken);
  await fifth.text();
});

it('recycles on warmup scope transitions and rejects a malformed scope header', async () => {
  const forwarded = vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer();
  const scopeA = encodeContainerScopeHeader({
    runId: 'run-1',
    model: 'vendor/model',
    variant: '',
  });
  const scopeB = encodeContainerScopeHeader({
    runId: 'run-2',
    model: 'vendor/model',
    variant: '',
  });
  if (scopeA === null || scopeB === null) throw new Error('scope header was not encoded');
  expect(decodeContainerScopeHeader(scopeA)).toBe(
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: '' })
  );

  await container.fetch(warmupRequest({ [CONTAINER_SCOPE_HEADER]: scopeA }));
  expect(destroy).toHaveBeenCalledOnce();
  const firstToken = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  await container.fetch(warmupRequest({ [CONTAINER_SCOPE_HEADER]: scopeA }));
  expect(destroy).toHaveBeenCalledOnce();
  expect(container.envVars.KILO_BENCHMARK_CONTROL_TOKEN).toBe(firstToken);

  const malformed = await container.fetch(
    warmupRequest({ [CONTAINER_SCOPE_HEADER]: 'not-a-scope' })
  );
  expect(malformed.status).toBe(400);
  expect(forwarded).toHaveBeenCalledTimes(2);
  expect(destroy).toHaveBeenCalledOnce();

  await container.fetch(warmupRequest({ [CONTAINER_SCOPE_HEADER]: scopeB }));
  expect(destroy).toHaveBeenCalledTimes(2);
  expect(container.envVars.KILO_BENCHMARK_CONTROL_TOKEN).not.toBe(firstToken);
  expect(forwarded).toHaveBeenCalledTimes(3);
});

it('fails closed when a cross-scope recycle cannot destroy the container', async () => {
  const storage = fakeStorage();
  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  const forwarded = vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  vi.mocked(Container.prototype.destroy).mockRejectedValue(new Error('destroy failed'));
  const container = createContainer({ storage });

  const first = await container.fetch(paidRunRequest());
  expect(first.status).toBe(200);
  await first.text();
  const token = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  const refused = await container.fetch(paidRunRequest({ runId: 'run-2' }));

  expect(refused.status).toBe(503);
  expect(forwarded).toHaveBeenCalledOnce();
  expect(container.envVars.KILO_BENCHMARK_CONTROL_TOKEN).toBe(token);
});

it('refuses a cross-scope request while another container request is in flight', async () => {
  const storage = fakeStorage();
  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  const deferred = Promise.withResolvers<Response>();
  const forwarded = vi
    .spyOn(Container.prototype, 'fetch')
    .mockResolvedValueOnce(settledRunResponse())
    .mockImplementationOnce(() => deferred.promise);
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer({ storage });

  const first = await container.fetch(paidRunRequest());
  await first.text();
  const inFlight = container.fetch(paidRunRequest());
  await vi.waitFor(() => expect(forwarded).toHaveBeenCalledTimes(2));

  const refused = await container.fetch(paidRunRequest({ runId: 'run-2' }));

  expect(refused.status).toBe(503);
  expect(destroy).not.toHaveBeenCalled();
  expect(forwarded).toHaveBeenCalledTimes(2);
  deferred.resolve(settledRunResponse());
  const inFlightResponse = await inFlight;
  await inFlightResponse.text();
});

it('checks the internal host, rejects unknown paths, and clears state on admin destroy', async () => {
  const storage = fakeStorage();
  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  const forwarded = vi
    .spyOn(Container.prototype, 'fetch')
    .mockImplementation(async () => settledRunResponse());
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer({ storage });

  const foreign = await container.fetch(
    new Request('https://example.com/admin/destroy', { method: 'POST' })
  );
  expect(foreign.status).toBe(404);
  expect(destroy).not.toHaveBeenCalled();

  const unknown = await container.fetch(
    new Request('http://container/unknown', { method: 'POST', body: '{}' })
  );
  expect(unknown.status).toBe(404);
  expect(forwarded).not.toHaveBeenCalled();

  const first = await container.fetch(paidRunRequest());
  await first.text();
  const firstToken = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  const destroyed = await container.fetch(
    new Request('http://container/admin/destroy', { method: 'POST' })
  );
  expect(destroyed.status).toBe(200);
  expect(destroy).toHaveBeenCalledOnce();
  expect(container.envVars.KILO_BENCHMARK_CONTROL_TOKEN).toBeUndefined();

  const next = await container.fetch(paidRunRequest());
  await next.text();
  expect(destroy).toHaveBeenCalledTimes(2);
  expect(container.envVars.KILO_BENCHMARK_CONTROL_TOKEN).not.toBe(firstToken);
});

it('rejects a /run without a paid generation or isolation scope header', async () => {
  const forwarded = vi.spyOn(Container.prototype, 'fetch');
  const container = createContainer();

  const response = await container.fetch(
    new Request('http://container/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: 'paid generation or isolation scope header is required',
  });
  expect(forwarded).not.toHaveBeenCalled();
});

it('rejects a headerless /run with a malformed isolation scope', async () => {
  const forwarded = vi.spyOn(Container.prototype, 'fetch');
  const container = createContainer();

  const response = await container.fetch(
    new Request('http://container/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CONTAINER_SCOPE_HEADER]: 'not-a-scope',
      },
      body: '{}',
    })
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'invalid container isolation scope' });
  expect(forwarded).not.toHaveBeenCalled();
});

it('runs a debug /run with a per-run isolation scope when the object has no name', async () => {
  const forwarded = vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer();
  const scope = testRunScopeHeader('debug:run-1');

  const response = await container.fetch(
    new Request('http://container/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CONTAINER_SCOPE_HEADER]: scope,
      },
      body: '{}',
    })
  );

  expect(response.status).toBe(200);
  await response.text();
  expect(forwarded).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
});

it('persists a work deadline before forwarding so a restarted object refuses a recycle', async () => {
  const storage = fakeStorage();
  const forwardStarted = Promise.withResolvers<void>();
  const forwardGate = Promise.withResolvers<Response>();
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(() => {
    forwardStarted.resolve();
    return forwardGate.promise;
  });
  const destroy = vi.mocked(Container.prototype.destroy);
  const container = createContainer({ storage });

  const running = container.fetch(paidRunRequest());
  await forwardStarted.promise;
  const stored = await storage.get('container-work-until');
  expect(typeof stored).toBe('number');
  expect(stored).toBeGreaterThan(Date.now());

  destroy.mockClear();
  const restarted = createContainer({ storage });
  const refused = await restarted.fetch(paidRunRequest({ runId: 'run-2' }));

  expect(refused.status).toBe(503);
  expect(destroy).not.toHaveBeenCalled();

  forwardGate.resolve(settledRunResponse());
  const response = await running;
  await response.text();
});

it('persists the longer work deadline when marks race', async () => {
  const base = fakeStorage();
  const firstGetGate = Promise.withResolvers<void>();
  let workGets = 0;
  const storage: FakeStorage = {
    get: async key => {
      const value = await base.get(key);
      if (key === 'container-work-until' && workGets++ === 0) await firstGetGate.promise;
      return value;
    },
    put: base.put,
    delete: base.delete,
    list: base.list,
  };
  const container = createContainer({ storage });
  const worker = container as unknown as {
    markContainerWorkPending: (durationMs: number) => Promise<void>;
  };
  const startedAt = Date.now();
  const shorter = worker.markContainerWorkPending(420_000);
  const longer = worker.markContainerWorkPending(600_000);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  firstGetGate.resolve();
  await Promise.all([shorter, longer]);

  expect(await base.get('container-work-until')).toBeGreaterThanOrEqual(startedAt + 600_000);
});

it('refuses a cross-scope recycle while a result delivery is still retrying', async () => {
  const storage = fakeStorage();
  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async () =>
    settledRunResponse('retrying')
  );
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer({ storage });

  const first = await container.fetch(paidRunRequest());
  await first.text();
  const refused = await container.fetch(paidRunRequest({ runId: 'run-2' }));

  expect(refused.status).toBe(503);
  expect(await refused.json()).toEqual({
    error: 'container busy with another isolation scope',
  });
  expect(destroy).not.toHaveBeenCalled();
});

it('refuses a cross-scope recycle after a caller aborted a running case', async () => {
  const storage = fakeStorage();
  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  const caller = new AbortController();
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async () => {
    caller.abort();
    throw new DOMException('aborted', 'AbortError');
  });
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer({ storage });
  const startedAt = Date.now();

  await expect(container.fetch(paidRunRequest({}, caller.signal))).rejects.toThrow();
  const workUntil = await storage.get('container-work-until');
  expect(workUntil).toBeGreaterThanOrEqual(startedAt + DECIDER_CLI_TIMEOUT_MS + 420_000);
  expect(workUntil).toBeLessThanOrEqual(Date.now() + DECIDER_CLI_TIMEOUT_MS + 420_000);
  const refused = await container.fetch(paidRunRequest({ runId: 'run-2' }));

  expect(refused.status).toBe(503);
  expect(destroy).not.toHaveBeenCalled();
});

it('keeps a pending delivery deadline when a later run in the same scope settles', async () => {
  const storage = fakeStorage();
  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  vi.spyOn(Container.prototype, 'fetch')
    .mockResolvedValueOnce(settledRunResponse('retrying'))
    .mockResolvedValue(settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer({ storage });

  const first = await container.fetch(paidRunRequest());
  await first.text();
  const second = await container.fetch(paidRunRequest());
  await second.text();
  expect(schedule).not.toHaveBeenCalled();

  const refused = await container.fetch(paidRunRequest({ runId: 'run-2' }));

  expect(refused.status).toBe(503);
  expect(await refused.json()).toEqual({
    error: 'container busy with another isolation scope',
  });
  expect(destroy).not.toHaveBeenCalled();
});

it('refuses a cross-scope recycle while a forwarded cancel reports retrying delivery', async () => {
  const storage = fakeStorage();
  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(
    Response.json(
      { cancelled: true, state: 'killed' },
      { status: 200, headers: { [RUN_DELIVERY_STATE_HEADER]: 'retrying' } }
    )
  );
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({ status: 'healthy', lastChange: 0 });
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer({ storage });

  const cancellation = await container.fetch(cancelRequest());
  expect(cancellation.status).toBe(200);

  const refused = await container.fetch(paidRunRequest({ runId: 'run-2' }));

  expect(refused.status).toBe(503);
  expect(await refused.json()).toEqual({
    error: 'container busy with another isolation scope',
  });
  expect(destroy).not.toHaveBeenCalled();
});

it('refuses a cross-scope recycle while a run response is still streaming', async () => {
  const storage = fakeStorage();
  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async () => settledRunResponse());
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer({ storage });

  const first = await container.fetch(paidRunRequest());
  const refused = await container.fetch(paidRunRequest({ runId: 'run-2' }));

  expect(refused.status).toBe(503);
  expect(destroy).not.toHaveBeenCalled();
  await first.text();

  const next = await container.fetch(paidRunRequest({ runId: 'run-2' }));
  expect(next.status).toBe(200);
  expect(destroy).toHaveBeenCalledOnce();
  await next.text();
});

it('clears the scope and token after postRunIdleStop stops the container', async () => {
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async () => settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({ status: 'healthy', lastChange: 0 });
  vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  const container = createContainer();

  const first = await container.fetch(runRequest());
  await first.text();
  const firstToken = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  const scheduledToken = schedule.mock.calls.at(-1)?.[2];
  await container.postRunIdleStop(scheduledToken);
  expect(container.envVars.KILO_BENCHMARK_CONTROL_TOKEN).toBeUndefined();

  const next = await container.fetch(runRequest());
  await next.text();
  expect(container.envVars.KILO_BENCHMARK_CONTROL_TOKEN).not.toBe(firstToken);
});

it('keeps state created by a request that starts while the idle stop is stopping', async () => {
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return settledRunResponse();
  });
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const stopGate = Promise.withResolvers<void>();
  const stop = vi.spyOn(Container.prototype, 'stop').mockImplementation(() => stopGate.promise);
  const container = createContainer();

  const first = await container.fetch(runRequest());
  await first.text();
  const firstToken = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  const scheduledToken = schedule.mock.calls.at(-1)?.[2];

  const stopping = container.postRunIdleStop(scheduledToken);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());

  const next = container.fetch(runRequest()).then(async response => {
    await response.text();
    return response;
  });
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  stopGate.resolve();
  await Promise.all([stopping, next]);

  const token = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  expect(token).toBeDefined();
  expect(token).not.toBe(firstToken);
  expect(forwarded.at(-1)?.headers.get(CONTROL_TOKEN_HEADER)).toBe(token);
});

it('keeps state created by a request that starts while the admin destroy is running', async () => {
  const storage = fakeStorage();
  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  const forwarded: Request[] = [];
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async request => {
    forwarded.push(request);
    return settledRunResponse();
  });
  const destroyGate = Promise.withResolvers<void>();
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  destroy.mockImplementation(() => destroyGate.promise);
  const container = createContainer({ storage });

  const first = await container.fetch(paidRunRequest());
  await first.text();
  const firstToken = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  const destroying = container.fetch(
    new Request('http://container/admin/destroy', { method: 'POST' })
  );
  await vi.waitFor(() => expect(destroy).toHaveBeenCalledOnce());

  const scope = encodeContainerScopeHeader({
    runId: 'run-1',
    model: 'vendor/model',
    variant: 'high',
  });
  if (scope === null) throw new Error('scope header was not encoded');
  const next = container.fetch(warmupRequest({ [CONTAINER_SCOPE_HEADER]: scope }));
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  destroyGate.resolve();
  const [destroyed] = await Promise.all([destroying, next]);

  expect(destroyed.status).toBe(200);
  const token = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  expect(token).toBeDefined();
  expect(token).not.toBe(firstToken);
  expect(forwarded.at(-1)?.headers.get(CONTROL_TOKEN_HEADER)).toBe(token);
});

it('creates a fresh control token when a request starts during an in-flight clear', async () => {
  const base = fakeStorage();
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async () => settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const stopGate = Promise.withResolvers<void>();
  const stop = vi.spyOn(Container.prototype, 'stop').mockImplementation(() => stopGate.promise);
  const beforeRestart = createContainer({ storage: base });

  const first = await beforeRestart.fetch(runRequest());
  await first.text();
  const oldToken = beforeRestart.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  const scheduledToken = schedule.mock.calls.at(-1)?.[2];

  const storage: FakeStorage = {
    get: async key => {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      return base.get(key);
    },
    put: base.put,
    delete: base.delete,
    list: base.list,
  };
  const container = createContainer({ storage });

  const stopping = container.postRunIdleStop(scheduledToken);
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());

  const next = container.fetch(runRequest());
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  stopGate.resolve();
  await stopping;
  const nextResponse = await next;
  await nextResponse.text();

  const token = container.envVars.KILO_BENCHMARK_CONTROL_TOKEN;
  expect(token).toBeDefined();
  expect(token).not.toBe(oldToken);
  expect(await base.get('container-control-token')).toBe(token);
});

it('reuses idle-stop generations and skips absent deadline deletes across settled runs', async () => {
  const tracked = countingStorage();
  let forwarded = 0;
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async () => {
    forwarded += 1;
    return settledRunResponse();
  });
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const container = createContainer({ storage: tracked.storage });

  const initial = await container.fetch(runRequest());
  expect(initial.status).toBe(200);
  await initial.text();
  tracked.clear();
  schedule.mockClear();

  const settledRuns = 3;
  for (let index = 0; index < settledRuns; index += 1) {
    const response = await container.fetch(runRequest());
    expect(response.status).toBe(200);
    await response.text();
  }

  expect(forwarded).toBe(settledRuns + 1);
  expect(schedule).toHaveBeenCalledTimes(settledRuns);
  expect(new Set(schedule.mock.calls.map(call => call[2])).size).toBe(settledRuns);
  expect(tracked.count('get', 'post-run-idle-stop-token')).toBe(settledRuns);
  expect(tracked.count('put', 'post-run-idle-stop-token')).toBe(settledRuns);
  expect(tracked.count('get', 'container-work-until')).toBe(0);
  expect(tracked.count('put', 'container-work-until')).toBe(settledRuns);
  expect(tracked.count('delete', 'container-work-until')).toBe(settledRuns);
});

it('persists a fresh idle-stop generation after cancellation reuse expires', async () => {
  const tracked = countingStorage();
  const startedAt = Date.now();
  const now = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
  const forwardStarted = Promise.withResolvers<void>();
  const forwardGate = Promise.withResolvers<Response>();
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(() => {
    forwardStarted.resolve();
    return forwardGate.promise;
  });
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const container = createContainer({ storage: tracked.storage });

  const running = container.fetch(runRequest());
  await forwardStarted.promise;
  now.mockReturnValue(
    startedAt + DECIDER_CLI_TIMEOUT_MS + BENCHMARK_CONTAINER_DELIVERY_WINDOW_MS + 1
  );
  forwardGate.resolve(settledRunResponse());
  const response = await running;

  expect(response.status).toBe(200);
  await response.text();
  expect(schedule).toHaveBeenCalledOnce();
  const token = schedule.mock.calls[0][2];
  expect(token).toBe(2);
  expect(tracked.count('put', 'post-run-idle-stop-token')).toBe(2);
  expect(await tracked.base.get('post-run-idle-stop-token')).toBe(token);
});

it('falls back to a fresh idle-stop generation when cancellation persistence fails', async () => {
  const base = fakeStorage();
  const idlePutValues: unknown[] = [];
  let failFirstPut = true;
  const storage: FakeStorage = {
    get: base.get,
    delete: base.delete,
    list: base.list,
    put: async (key, value) => {
      if (key === 'post-run-idle-stop-token') {
        idlePutValues.push(value);
        if (failFirstPut) {
          failFirstPut = false;
          throw new Error('storage unavailable');
        }
      }
      await base.put(key, value);
    },
  };
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const container = createContainer({ storage });

  const response = await container.fetch(runRequest());

  expect(response.status).toBe(200);
  await response.text();
  expect(idlePutValues).toEqual([1, 1]);
  expect(schedule).toHaveBeenCalledExactlyOnceWith(30, IDLE_STOP_CALLBACK, 1);
  expect(await base.get('post-run-idle-stop-token')).toBe(1);
});

it('keeps distinct idle-stop generations for competing schedules', async () => {
  const tracked = countingStorage();
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  const container = createContainer({ storage: tracked.storage });
  const internals = container as unknown as {
    cancelScheduledIdleStop: () => Promise<void>;
    schedulePostRequestIdleStopIfEligible: (request: Request, response: Response) => Promise<void>;
  };
  const request = runRequest();
  const response = settledRunResponse();

  await internals.cancelScheduledIdleStop();
  tracked.clear();
  await Promise.all([
    internals.schedulePostRequestIdleStopIfEligible(request, response),
    internals.schedulePostRequestIdleStopIfEligible(request, response),
  ]);

  expect(schedule).toHaveBeenCalledTimes(2);
  const tokens = schedule.mock.calls.map(call => call[2]);
  expect(new Set(tokens).size).toBe(2);
  expect(tracked.count('put', 'post-run-idle-stop-token')).toBe(1);
  expect(tracked.count('get', 'post-run-idle-stop-token')).toBe(1);
  expect(await tracked.base.get('post-run-idle-stop-token')).toBe(tokens[1]);
  await container.postRunIdleStop(tokens[0]);
  expect(stop).not.toHaveBeenCalled();
  await container.postRunIdleStop(tokens[1]);
  expect(stop).toHaveBeenCalledOnce();
});

it('persists a new idle-stop generation after the runner restarts', async () => {
  const storage = fakeStorage();
  vi.spyOn(Container.prototype, 'fetch').mockImplementation(async () => settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  const beforeRestart = createContainer({ storage });

  const first = await beforeRestart.fetch(runRequest());
  await first.text();
  const firstToken = schedule.mock.calls[0][2] as number;
  const afterRestart = createContainer({ storage });
  const second = await afterRestart.fetch(runRequest());
  await second.text();
  const secondToken = schedule.mock.calls[1][2] as number;

  expect(secondToken).toBeGreaterThan(firstToken);
  await afterRestart.postRunIdleStop(firstToken);
  expect(stop).not.toHaveBeenCalled();
  await afterRestart.postRunIdleStop(secondToken);
  expect(stop).toHaveBeenCalledOnce();
});

it('ignores an expired stored work deadline without blocking a recycle', async () => {
  const storage = fakeStorage();
  await storage.put('container-work-until', Date.now() - 1);
  await storage.put(
    'container-isolation-scope',
    containerScopeKey({ runId: 'run-1', model: 'vendor/model', variant: 'high' })
  );
  vi.spyOn(Container.prototype, 'fetch').mockResolvedValue(settledRunResponse());
  const destroy = vi.mocked(Container.prototype.destroy);
  destroy.mockClear();
  const container = createContainer({ storage });
  const pending = await (
    container as unknown as { containerWorkPending: () => Promise<boolean> }
  ).containerWorkPending();

  expect(pending).toBe(false);
  expect(await storage.get('container-work-until')).toBeUndefined();
  const response = await container.fetch(paidRunRequest({ runId: 'run-2' }));
  expect(response.status).toBe(200);
  await response.text();
  expect(destroy).toHaveBeenCalledOnce();
});

it('counts a paid /run before awaiting admission so an idle callback cannot stop the container', async () => {
  const admission = Promise.withResolvers<{ generation: number } | null>();
  let admissionStarted = false;
  const db = {
    prepare: () => ({
      bind: () => ({
        first: () => {
          admissionStarted = true;
          return admission.promise;
        },
      }),
    }),
  };
  const containerFetch = vi
    .spyOn(Container.prototype, 'fetch')
    .mockImplementation(async () => settledRunResponse());
  const schedule = vi.spyOn(Container.prototype, 'schedule').mockResolvedValue(undefined as never);
  const stop = vi.spyOn(Container.prototype, 'stop').mockResolvedValue(undefined);
  vi.spyOn(Container.prototype, 'getState').mockResolvedValue({
    status: 'healthy',
    lastChange: 0,
  });
  const container = new BenchRunnerContainer(
    { storage: fakeStorage() } as unknown as DurableObjectState<Record<string, never>>,
    { KILO_CLI_API_URL: 'https://api.test', BENCH_DB: db } as unknown as Env
  );
  const generation = encodePaidGenerationHeader(probeExecution);
  if (generation === null) throw new Error('generation header was not encoded');

  const first = await container.fetch(runRequest());
  await first.text();
  const token = schedule.mock.calls[0][2];

  const paidRun = container.fetch(
    new Request('http://container/run', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-benchmark-paid-generation': generation,
      },
      body: '{}',
    })
  );
  await vi.waitFor(() => expect(admissionStarted).toBe(true));

  await container.postRunIdleStop(token);
  expect(stop).not.toHaveBeenCalled();
  expect(containerFetch).toHaveBeenCalledTimes(1);

  admission.resolve({ generation: 1 });
  const response = await paidRun;
  expect(response.status).toBe(200);
  expect(containerFetch).toHaveBeenCalledTimes(2);
});
