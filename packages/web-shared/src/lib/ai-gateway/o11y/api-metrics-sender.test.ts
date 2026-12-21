import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { LOCAL_STS_ISSUER, STS_ISSUERS, STS_O11Y_API_METRICS_WRITE } from '@kilocode/sts-contracts';
import { resolveApiMetricsSender } from './api-metrics-sender';
import type { ApiMetricsParams } from './api-metrics.server';

// The sender end to end in one process: the real switch, the real lazy STS module and the shared
// token module, with the token client, the Vercel identity and the network faked.

const mockAfter = jest.fn<void, [unknown]>();
jest.mock('next/server', () => ({
  ...(jest.requireActual('next/server') as Record<string, unknown>),
  after: (task: unknown) => mockAfter(task),
}));

const mockWaitUntil = jest.fn<void, [Promise<unknown>]>();
jest.mock('@vercel/functions', () => ({
  getCache: jest.fn(() => ({})),
  waitUntil: (promise: Promise<unknown>) => mockWaitUntil(promise),
}));

const mockIdentity = jest.fn(async () => 'exchanged-identity-token');
jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => mockIdentity),
}));

const mockTokenGetHeld = jest.fn<
  | { status: 'token'; token: string }
  | { status: 'not_held' }
  | { status: 'unavailable'; error: unknown },
  [unknown, { waitUntil?: (promise: Promise<unknown>) => void }?]
>();
const mockCreateHttpServiceTokens = jest.fn((_options: { stsUrl: string }) => ({
  getHeld: mockTokenGetHeld,
}));
jest.mock('@kilocode/service-token-client', () => ({
  ...(jest.requireActual('@kilocode/service-token-client') as Record<string, unknown>),
  createHttpServiceTokens: (options: { stsUrl: string }) => mockCreateHttpServiceTokens(options),
}));

const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const STAGING = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' };
const PREVIEW = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' };
const LOCAL = {};
const PRODUCTION_URL = 'https://o11y.kiloapps.io';
const LOCAL_URL = 'http://localhost:8829';
const SECRET = 'legacy-o11y-secret';
const TOKEN = 'sts-service-token';

const params: ApiMetricsParams = {
  kiloUserId: 'user-1',
  isAnonymous: false,
  isStreaming: false,
  userByok: false,
  provider: 'openrouter',
  requestedModel: 'test-model',
  resolvedModel: 'test-model',
  toolsAvailable: [],
  toolsUsed: [],
  ttfbMs: 10,
  completeRequestMs: 20,
  statusCode: 200,
};

const runtimeNames = [
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
  'O11Y_KILO_GATEWAY_CLIENT_SECRET',
] as const;
type Runtime = {
  VERCEL?: '1';
  VERCEL_ENV?: string;
  VERCEL_TARGET_ENV?: string;
  O11Y_KILO_GATEWAY_CLIENT_SECRET?: string;
};
const savedRuntime = Object.fromEntries(runtimeNames.map(name => [name, process.env[name]]));
const originalFetch = globalThis.fetch;
const mockFetch = jest.fn<Promise<Response>, Parameters<typeof fetch>>();

function setRuntime(values: Runtime): void {
  for (const name of runtimeNames) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else if (name === 'VERCEL') process.env.VERCEL = value === '1' ? '1' : undefined;
    else process.env[name] = value;
  }
}

/**
 * A fresh sender module: it resolves its switch from configuration when it loads. Also returns
 * that registry's `ServiceTokenError`, the class its STS module checks errors against.
 */
async function loadSender(config: {
  secret?: string;
  url?: string;
  runtime?: Runtime;
  stsUrl?: string;
}) {
  setRuntime({
    ...(config.runtime ?? PRODUCTION),
    O11Y_KILO_GATEWAY_CLIENT_SECRET: config.secret ?? SECRET,
  });
  jest.resetModules();
  jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
    O11Y_SERVICE_URL: config.url ?? PRODUCTION_URL,
    STS_URL: config.stsUrl ?? '',
  }));
  const sender = await import('./api-metrics.server');
  const { ServiceTokenError } = await import('@kilocode/service-token-client');
  jest.dontMock('@kilocode/web-shared/lib/config.server');
  return { sender, ServiceTokenError };
}

/** Runs what the emitters deferred with `after`, as Next.js does once the response is sent. */
async function runDeferred(): Promise<number> {
  const tasks = mockAfter.mock.calls.map(([task]) =>
    typeof task === 'function' ? (task as () => Promise<unknown>)() : task
  );
  mockAfter.mockClear();
  await Promise.all(tasks);
  return tasks.length;
}

function sentHeaders(call = 0): Headers {
  return new Headers(mockFetch.mock.calls[call]?.[1]?.headers);
}

function sentTarget(): string | undefined {
  const target = mockFetch.mock.calls[0]?.[0];
  if (target instanceof URL) return target.href;
  return typeof target === 'string' ? target : target?.url;
}

let consoleError: jest.SpyInstance;
let consoleInfo: jest.SpyInstance;

beforeEach(() => {
  mockAfter.mockReset();
  mockWaitUntil.mockReset();
  mockTokenGetHeld.mockReset();
  mockCreateHttpServiceTokens.mockClear();
  mockFetch.mockReset();
  mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
  globalThis.fetch = mockFetch as typeof fetch;
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  consoleInfo = jest.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.__kilocodeServerSecretRead = undefined;
  setRuntime(savedRuntime);
  jest.restoreAllMocks();
});

describe('api metrics sender resolution', () => {
  const url = new URL(`${PRODUCTION_URL}/ingest/api-metrics`);

  test('with no endpoint, is quietly unconfigured', () => {
    expect(resolveApiMetricsSender({ url: null, runtime: PRODUCTION })).toEqual({
      kind: 'off',
      reason: 'unconfigured',
    });
  });

  test('Vercel production sends only to the production o11y origin', () => {
    expect(resolveApiMetricsSender({ url, runtime: PRODUCTION })).toEqual({
      kind: 'sts',
      url,
      environment: 'production',
    });
    for (const other of [
      'https://o11y.example.test/ingest/api-metrics',
      'https://o11y.kiloapps.io:8443/ingest/api-metrics',
      `${LOCAL_URL}/ingest/api-metrics`,
    ]) {
      expect(
        resolveApiMetricsSender({
          url: new URL(other),
          runtime: PRODUCTION,
        })
      ).toEqual({ kind: 'misconfigured', reason: 'origin_mismatch' });
    }
  });

  test.each([
    ['staging', STAGING],
    ['a preview', PREVIEW],
    ['production with another target', { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'staging' }],
    ['Vercel development', { VERCEL_ENV: 'development', VERCEL_TARGET_ENV: 'development' }],
    ['a Vercel runtime with no deployment labels', { VERCEL: '1' }],
  ])('is production only: %s sends nothing', (_name, runtime) => {
    expect(resolveApiMetricsSender({ url, runtime })).toEqual({
      kind: 'off',
      reason: 'sts_production_only',
    });
  });

  test('a process outside Vercel maps to development STS and the local o11y origin', () => {
    const local = new URL(`${LOCAL_URL}/ingest/api-metrics`);
    expect(resolveApiMetricsSender({ url: local, runtime: LOCAL })).toEqual({
      kind: 'sts',
      url: local,
      environment: 'development',
    });
    expect(resolveApiMetricsSender({ url, runtime: LOCAL })).toEqual({
      kind: 'misconfigured',
      reason: 'origin_mismatch',
    });
  });
});

describe('api metrics sender, sts', () => {
  test('sends only an o11y:api-metrics.write token from production STS, never the configured secret', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({
      secret: SECRET,
      stsUrl: STS_ISSUERS.production,
    });
    sender.emitApiMetrics(params);
    expect(await runDeferred()).toBe(1);

    expect(mockCreateHttpServiceTokens).toHaveBeenCalledTimes(1);
    expect(mockCreateHttpServiceTokens.mock.calls[0]?.[0].stsUrl).toBe(STS_ISSUERS.production);
    expect(mockTokenGetHeld).toHaveBeenCalledTimes(1);
    expect(mockTokenGetHeld.mock.calls[0]?.[0]).toEqual({
      audience: 'o11y',
      scope: 'o11y:api-metrics.write',
    });
    expect(mockTokenGetHeld.mock.calls[0]?.[0]).toEqual(STS_O11Y_API_METRICS_WRITE);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentTarget()).toBe(`${PRODUCTION_URL}/ingest/api-metrics`);
    const headers = sentHeaders();
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(headers.has('X-O11Y-ADMIN-TOKEN')).toBe(false);
    expect(JSON.stringify([...headers])).not.toContain(SECRET);
    expect(mockFetch.mock.calls[0]?.[1]?.body).not.toContain(SECRET);
    expect(mockFetch.mock.calls[0]?.[1]?.redirect).toBe('error');
  });

  test('sends without the shared secret configured', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({ secret: '' });
    sender.emitApiMetricsForResponse(params, Promise.resolve(null), performance.now());
    await runDeferred();

    expect(sentHeaders().get('authorization')).toBe(`Bearer ${TOKEN}`);
  });

  test('a local process naming the sts-local issuer mints from it for the local o11y origin', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({
      url: LOCAL_URL,
      runtime: LOCAL,
      stsUrl: LOCAL_STS_ISSUER,
    });
    sender.emitApiMetrics(params);
    await runDeferred();

    expect(mockCreateHttpServiceTokens.mock.calls[0]?.[0].stsUrl).toBe(LOCAL_STS_ISSUER);
    expect(sentTarget()).toBe(`${LOCAL_URL}/ingest/api-metrics`);
  });

  test('a local process with unset STS_URL mints from loopback', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({ url: LOCAL_URL, runtime: LOCAL, stsUrl: '' });
    sender.emitApiMetrics(params);
    await runDeferred();

    expect(mockCreateHttpServiceTokens.mock.calls[0]?.[0].stsUrl).toBe(LOCAL_STS_ISSUER);
    expect(sentTarget()).toBe(`${LOCAL_URL}/ingest/api-metrics`);
  });

  test('a local process with a mismatched non-empty STS_URL fails closed', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({
      url: LOCAL_URL,
      runtime: LOCAL,
      stsUrl: 'https://sts.example.test',
    });
    sender.emitApiMetrics(params);
    await runDeferred();

    expect(mockCreateHttpServiceTokens).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('Vercel production with a loopback STS_URL fails closed instead of minting', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({
      runtime: PRODUCTION,
      stsUrl: LOCAL_STS_ISSUER,
    });
    sender.emitApiMetrics(params);
    await runDeferred();

    expect(mockCreateHttpServiceTokens).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('one token client serves every send of the process', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    sender.emitApiMetrics(params);
    sender.emitApiMetrics(params);
    await runDeferred();

    expect(mockCreateHttpServiceTokens).toHaveBeenCalledTimes(1);
    expect(mockTokenGetHeld).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test('a cold send does not wait for a mint: it drops the metric and renews in the background', async () => {
    const mint = Promise.withResolvers<string>();
    let started = false;
    mockTokenGetHeld.mockImplementation((_request, ctx) => {
      if (!started) {
        started = true;
        ctx?.waitUntil?.(mint.promise);
      }
      return { status: 'not_held' };
    });
    const { sender } = await loadSender({});

    sender.emitApiMetrics(params);
    const startedAt = performance.now();
    expect(await runDeferred()).toBe(1);
    expect(performance.now() - startedAt).toBeLessThan(100);

    // Nothing sent and the background mint runs under waitUntil.
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockTokenGetHeld).toHaveBeenCalledTimes(1);
    expect(mockWaitUntil).toHaveBeenCalledTimes(1);

    // While the mint runs, later sends drop at once and join the same background mint.
    sender.emitApiMetrics(params);
    sender.emitApiMetrics(params);
    expect(await runDeferred()).toBe(2);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockTokenGetHeld).toHaveBeenCalledTimes(3);
    expect(mockWaitUntil).toHaveBeenCalledTimes(1);
    expect(consoleError).not.toHaveBeenCalled();

    // The renewal lands; the next send finds the held token and reports the cold-start drops once.
    mint.resolve(TOKEN);
    await mockWaitUntil.mock.calls[0]?.[0];
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    sender.emitApiMetrics(params);
    await runDeferred();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentHeaders().get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(consoleInfo).toHaveBeenCalledTimes(1);
    expect(consoleInfo).toHaveBeenCalledWith(
      'o11y api metrics: first STS token held; sending metrics',
      { droppedBeforeFirstToken: 3 }
    );

    sender.emitApiMetrics(params);
    await runDeferred();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(consoleInfo).toHaveBeenCalledTimes(1);
  });

  test('a warm first token logs the first-token line once, with no drops', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    for (let i = 0; i < 3; i++) sender.emitApiMetrics(params);
    await runDeferred();

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(consoleInfo).toHaveBeenCalledTimes(1);
    expect(consoleInfo).toHaveBeenCalledWith(
      'o11y api metrics: first STS token held; sending metrics',
      { droppedBeforeFirstToken: 0 }
    );
  });

  test('a mint outage logs once on entry and once on recovery, with the count dropped', async () => {
    const { sender, ServiceTokenError } = await loadSender({});
    mockTokenGetHeld.mockReturnValue({
      status: 'unavailable',
      error: new ServiceTokenError(
        { reason: 'unavailable', retryAfterSeconds: 4 },
        STS_O11Y_API_METRICS_WRITE
      ),
    });
    for (let i = 0; i < 3; i++) sender.emitApiMetrics(params);
    await runDeferred();

    expect(mockFetch).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      'o11y api metrics: no STS token; dropping metrics until one is held',
      {
        errorName: 'ServiceTokenError',
        code: 'upstream_unavailable',
        reason: 'unavailable',
        droppedBefore: 0,
      }
    );

    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    sender.emitApiMetrics(params);
    sender.emitApiMetrics(params);
    await runDeferred();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(consoleInfo).toHaveBeenCalledTimes(1);
    expect(consoleInfo).toHaveBeenCalledWith(
      'o11y api metrics: STS token held again; sending metrics',
      { dropped: 3, failingMs: expect.any(Number) }
    );

    // A second outage logs again.
    mockTokenGetHeld.mockReturnValue({
      status: 'unavailable',
      error: new Error('no Vercel token for the STS audience: secret detail'),
    });
    sender.emitApiMetrics(params);
    await runDeferred();
    expect(consoleError).toHaveBeenCalledTimes(2);
    expect(consoleError).toHaveBeenLastCalledWith(
      'o11y api metrics: no STS token; dropping metrics until one is held',
      { errorName: 'Error', droppedBefore: 0 }
    );
  });

  test.each([
    ['a denied mint', 'denied'],
    ['an unavailable STS', 'unavailable'],
    ['a failed Vercel identity', 'identity'],
  ] as const)(
    '%s fails closed: nothing sent, never the secret, no message logged',
    async (_name, kind) => {
      const { sender, ServiceTokenError } = await loadSender({});
      const failure =
        kind === 'denied'
          ? new ServiceTokenError(
              { reason: 'denied', deniedReason: 'scope_not_allowed' },
              STS_O11Y_API_METRICS_WRITE
            )
          : kind === 'unavailable'
            ? new ServiceTokenError(
                { reason: 'unavailable', retryAfterSeconds: 4 },
                STS_O11Y_API_METRICS_WRITE
              )
            : new Error('no Vercel token for the STS audience: exchange answered 500');
      mockTokenGetHeld.mockReturnValue({ status: 'unavailable', error: failure });
      sender.emitApiMetrics(params);
      await runDeferred();

      expect(mockFetch).not.toHaveBeenCalled();
      const expected =
        kind === 'denied'
          ? {
              errorName: 'ServiceTokenError',
              code: 'denied',
              reason: 'denied',
              deniedReason: 'scope_not_allowed',
            }
          : kind === 'unavailable'
            ? {
                errorName: 'ServiceTokenError',
                code: 'upstream_unavailable',
                reason: 'unavailable',
              }
            : { errorName: 'Error' };
      expect(consoleError).toHaveBeenCalledWith(
        'o11y api metrics: no STS token; dropping metrics until one is held',
        { ...expected, droppedBefore: 0 }
      );
      const logged = JSON.stringify(consoleError.mock.calls);
      expect(logged).not.toContain(failure.message);
      expect(logged).not.toContain(SECRET);
    }
  );
});

test('sends the original payload shape without materializing schema defaults', async () => {
  mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
  const { sender } = await loadSender({});
  sender.emitApiMetrics(params);
  await runDeferred();

  const init = mockFetch.mock.calls[0]?.[1];
  expect(typeof init?.body).toBe('string');
  const body = JSON.parse(init?.body as string);
  expect(body).toEqual(params);
  expect('inferenceProvider' in body).toBe(false);
});

test('rejects an invalid metric before acquiring a token or sending', async () => {
  mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
  const { sender } = await loadSender({});
  sender.emitApiMetrics({ ...params, provider: 'OpenRouter' });
  expect(await runDeferred()).toBe(1);

  expect(mockTokenGetHeld).not.toHaveBeenCalled();
  expect(mockFetch).not.toHaveBeenCalled();
  expect(consoleError).toHaveBeenCalledTimes(1);
  expect(consoleError).toHaveBeenCalledWith('o11y api metrics: invalid metric; dropping', {
    paths: ['provider'],
  });
  const logged = JSON.stringify(consoleError.mock.calls);
  expect(logged).not.toContain('OpenRouter');
  expect(logged).not.toContain(SECRET);
  expect(logged).not.toContain(TOKEN);
});

test('reports non-success sends once per episode and recovery with the dropped count', async () => {
  mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
  const { sender } = await loadSender({});
  mockFetch.mockResolvedValue(new Response(null, { status: 503 }));
  sender.emitApiMetrics(params);
  await runDeferred();
  sender.emitApiMetrics(params);
  await runDeferred();

  expect(mockFetch).toHaveBeenCalledTimes(2);
  expect(consoleError).toHaveBeenCalledTimes(1);
  expect(consoleError).toHaveBeenCalledWith(
    'o11y api metrics: send failed; dropping metrics until one succeeds',
    { status: 503, droppedBefore: 0 }
  );

  mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
  sender.emitApiMetrics(params);
  await runDeferred();
  expect(consoleInfo).toHaveBeenCalledWith('o11y api metrics: sending recovered', {
    dropped: 2,
    failingMs: expect.any(Number),
  });

  // A later failure starts a new episode.
  mockFetch.mockResolvedValue(new Response(null, { status: 500 }));
  sender.emitApiMetrics(params);
  await runDeferred();
  expect(consoleError).toHaveBeenCalledTimes(2);
});

test('reports a transport failure without failing the caller', async () => {
  mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
  const { sender } = await loadSender({});
  mockFetch.mockRejectedValue(new TypeError('fetch failed'));

  sender.emitApiMetrics(params);
  await expect(runDeferred()).resolves.toBe(1);

  expect(consoleError).toHaveBeenCalledWith(
    'o11y api metrics: send failed; dropping metrics until one succeeds',
    { errorName: 'TypeError', droppedBefore: 0 }
  );
  const logged = JSON.stringify(consoleError.mock.calls);
  expect(logged).not.toContain('fetch failed');
});

describe('api metrics sender, sends nothing', () => {
  test.each([
    ['on staging', { runtime: STAGING }],
    ['on a preview', { runtime: PREVIEW }],
  ])('%s is a quiet off: one note on the first metric, not at load', async (_name, config) => {
    const { sender } = await loadSender(config);
    expect(consoleInfo).not.toHaveBeenCalled();

    sender.emitApiMetrics(params);
    sender.emitGatewayApiMetrics(params);
    sender.emitApiMetricsForResponse(params, Promise.resolve(null), performance.now());

    expect(await runDeferred()).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockTokenGetHeld).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleInfo).toHaveBeenCalledTimes(1);
    expect(consoleInfo).toHaveBeenCalledWith(
      'o11y api metrics: sts is production only; sending nothing on this deployment'
    );
  });

  test('sts to another origin sends nothing and says why once, on the first metric', async () => {
    const { sender } = await loadSender({ url: 'https://o11y.example.test' });
    expect(consoleError).not.toHaveBeenCalled();

    sender.emitApiMetrics(params);
    sender.emitGatewayApiMetrics(params);
    sender.emitApiMetricsForResponse(params, Promise.resolve(null), performance.now());

    expect(await runDeferred()).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockTokenGetHeld).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      'o11y api metrics: invalid sender configuration; sending nothing',
      { reason: 'origin_mismatch' }
    );
  });
});
