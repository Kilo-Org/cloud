import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { LOCAL_STS_ISSUER, STS_ISSUERS, STS_O11Y_API_METRICS_WRITE } from '@kilocode/sts-contracts';
import {
  API_METRICS_MAX_BATCH_BYTES,
  API_METRICS_MAX_BATCH_RECORDS,
} from '@kilocode/app-shared/observability';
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

function startDeferred(): { count: number; done: Promise<unknown[]> } {
  const count = mockAfter.mock.calls.length;
  const tasks = mockAfter.mock.calls.map(([task]) =>
    typeof task === 'function' ? (task as () => Promise<unknown>)() : task
  );
  mockAfter.mockClear();
  return { count, done: Promise.all(tasks) };
}

/** Runs what the emitters deferred with `after`, as Next.js does once the response is sent. */
async function runDeferred(): Promise<number> {
  const { count, done } = startDeferred();
  await done;
  return count;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function sentHeaders(call = 0): Headers {
  return new Headers(mockFetch.mock.calls[call]?.[1]?.headers);
}

function sentBody(call = 0): unknown {
  const body = mockFetch.mock.calls[call]?.[1]?.body;
  return typeof body === 'string' ? JSON.parse(body) : undefined;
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

  test('sends the schema-normalized payload with the default inferenceProvider', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    sender.emitApiMetrics(params);
    await runDeferred();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string);
    expect(body).toMatchObject({ inferenceProvider: '' });
  });

  test('drops invalid payloads before token acquisition with only paths and codes', async () => {
    const { sender } = await loadSender({});
    sender.emitApiMetrics({
      ...params,
      kiloUserId: 'private-user-id',
      provider: 'Bad Provider',
      statusCode: 600,
    });
    await runDeferred();

    expect(mockTokenGetHeld).not.toHaveBeenCalled();
    expect(mockCreateHttpServiceTokens).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledTimes(1);
    const [message, details] = consoleError.mock.calls[0] as [string, unknown];
    expect(message).toBe('o11y api metrics: dropping invalid metric');
    expect(details).toEqual({
      issues: [
        { path: 'provider', code: 'invalid_format' },
        { path: 'statusCode', code: 'too_big' },
      ],
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('private-user-id');
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('Bad Provider');
  });

  test.each([400, 500])('logs a %i ingest status after cancelling the body', async status => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const response = new Response('rejected', { status });
    const cancel = jest.spyOn(response.body!, 'cancel');
    mockFetch.mockResolvedValue(response);
    const { sender } = await loadSender({});
    sender.emitApiMetrics(params);
    await expect(runDeferred()).resolves.toBe(1);

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('o11y api metrics: ingest rejected metric', {
      status,
    });
  });

  test('logs only the error name for a network failure', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    mockFetch.mockRejectedValue(new TypeError('secret network detail'));
    const { sender } = await loadSender({});
    sender.emitApiMetrics(params);
    await expect(runDeferred()).resolves.toBe(1);

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('o11y api metrics: send failed', {
      errorName: 'TypeError',
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret network detail');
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

  test('one token client serves every coalesced batch of the process', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    sender.emitApiMetrics(params);
    sender.emitApiMetrics(params);
    await runDeferred();

    expect(mockCreateHttpServiceTokens).toHaveBeenCalledTimes(1);
    expect(mockTokenGetHeld).toHaveBeenCalledTimes(2);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentBody()).toHaveLength(2);
  });

  test('a cold send does not wait for a mint: it drops the metric and renews in the background', async () => {
    const mint = Promise.withResolvers<string>();
    let mintSettled = false;
    void mint.promise.finally(() => {
      mintSettled = true;
    });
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
    expect(await runDeferred()).toBe(1);
    expect(mintSettled).toBe(false);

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

    expect(mockTokenGetHeld).toHaveBeenCalledTimes(3);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentBody()).toHaveLength(3);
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
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentBody()).toHaveLength(2);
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

  test('coalesces simultaneously ready metrics and keeps every task alive until the send settles', async () => {
    const deferred = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(deferred.promise);
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});

    sender.emitApiMetrics({ ...params, kiloUserId: 'user-a', inferenceProvider: '  OpenAI  ' });
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-b', statusCode: 404 });
    sender.emitApiMetrics({
      ...params,
      kiloUserId: 'user-c',
      statusCode: 500,
      streamOutcome: 'upstream_error',
    });
    const { count, done } = startDeferred();
    let settled = 0;
    const allSettled = done.then(() => {
      settled = count;
    });
    await flushMicrotasks();

    expect(count).toBe(3);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(settled).toBe(0);
    const body = sentBody() as Record<string, unknown>[];
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(3);
    expect(body[0]).toMatchObject({
      kiloUserId: 'user-a',
      inferenceProvider: 'openai',
      statusCode: 200,
    });
    expect(body[1]).toMatchObject({
      kiloUserId: 'user-b',
      inferenceProvider: '',
      statusCode: 404,
    });
    expect(body[2]).toMatchObject({
      kiloUserId: 'user-c',
      statusCode: 500,
      streamOutcome: 'upstream_error',
    });
    expect(sentHeaders().get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(mockFetch.mock.calls[0]?.[1]?.body).not.toContain(SECRET);

    deferred.resolve(new Response(null, { status: 204 }));
    await allSettled;
    expect(settled).toBe(3);
  });

  test('splits batches at the serialized byte boundary', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    const half = 'x'.repeat(Math.floor(API_METRICS_MAX_BATCH_BYTES / 2));
    const first = { ...params, kiloUserId: 'user-a', toolsAvailable: [half] };
    const second = { ...params, kiloUserId: 'user-b', toolsUsed: [half] };

    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(API_METRICS_MAX_BATCH_BYTES);
    expect(Buffer.byteLength(JSON.stringify([first, second]))).toBeGreaterThan(
      API_METRICS_MAX_BATCH_BYTES
    );
    sender.emitApiMetrics(first);
    sender.emitApiMetrics(second);
    await runDeferred();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(Array.isArray(sentBody(0))).toBe(false);
    expect(Array.isArray(sentBody(1))).toBe(false);
    expect(sentBody(0)).toMatchObject({ kiloUserId: 'user-a' });
    expect(sentBody(1)).toMatchObject({ kiloUserId: 'user-b' });
  });

  test('keeps an individually oversized valid metric on the singleton path', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    const oversized = {
      ...params,
      kiloUserId: 'user-big',
      toolsAvailable: ['function:' + 'x'.repeat(API_METRICS_MAX_BATCH_BYTES)],
    };
    sender.emitApiMetrics(oversized);
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-small' });
    await runDeferred();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(Array.isArray(sentBody(0))).toBe(false);
    expect(Array.isArray(sentBody(1))).toBe(false);
    expect(sentBody(0)).toMatchObject({ kiloUserId: 'user-big' });
    expect(sentBody(1)).toMatchObject({ kiloUserId: 'user-small' });
  });

  test('splits batches at the record-count boundary', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    for (let i = 0; i < API_METRICS_MAX_BATCH_RECORDS + 1; i++) {
      sender.emitApiMetrics({ ...params, kiloUserId: `user-${i}` });
    }
    await runDeferred();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const first = sentBody(0) as Record<string, unknown>[];
    expect(Array.isArray(first)).toBe(true);
    expect(first).toHaveLength(API_METRICS_MAX_BATCH_RECORDS);
    expect(Array.isArray(sentBody(1))).toBe(false);
    expect(sentBody(1)).toMatchObject({ kiloUserId: `user-${API_METRICS_MAX_BATCH_RECORDS}` });
  });

  test('validates each metric individually and sends only the valid ones', async () => {
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    sender.emitApiMetrics({
      ...params,
      kiloUserId: 'private-invalid-a',
      provider: 'Bad Provider',
      statusCode: 600,
    });
    sender.emitApiMetrics({ ...params, kiloUserId: 'valid-user' });
    sender.emitApiMetrics({
      ...params,
      kiloUserId: 'private-invalid-b',
      provider: 'Bad Provider',
      statusCode: 600,
    });
    await runDeferred();

    expect(mockTokenGetHeld).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(sentBody(0)).toMatchObject({ kiloUserId: 'valid-user' });
    expect(Array.isArray(sentBody(0))).toBe(false);
    expect(consoleError).toHaveBeenCalledTimes(2);
    for (const [message, details] of consoleError.mock.calls as [string, unknown][]) {
      expect(message).toBe('o11y api metrics: dropping invalid metric');
      expect(details).toEqual({
        issues: [
          { path: 'provider', code: 'invalid_format' },
          { path: 'statusCode', code: 'too_big' },
        ],
      });
    }
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).not.toContain('private-invalid-a');
    expect(logged).not.toContain('private-invalid-b');
    expect(logged).not.toContain('Bad Provider');
  });

  test('keeps metrics with different authorization credentials in separate batches', async () => {
    mockTokenGetHeld
      .mockReturnValueOnce({ status: 'token', token: 'token-a' })
      .mockReturnValueOnce({ status: 'token', token: 'token-b' });
    const { sender } = await loadSender({});
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-a' });
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-b' });
    await runDeferred();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(sentHeaders(0).get('authorization')).toBe('Bearer token-a');
    expect(sentHeaders(1).get('authorization')).toBe('Bearer token-b');
    expect(sentBody(0)).toMatchObject({ kiloUserId: 'user-a' });
    expect(sentBody(1)).toMatchObject({ kiloUserId: 'user-b' });
  });

  test('falls back to legacy singleton sends on a recognizable older-receiver rejection', async () => {
    const legacyRejection = new Response(
      JSON.stringify({
        success: false,
        error: 'Invalid request body',
        issues: [
          {
            code: 'invalid_type',
            expected: 'object',
            path: [],
            message: 'Invalid input: expected object, received array',
          },
        ],
      }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
    mockFetch
      .mockResolvedValueOnce(legacyRejection)
      .mockResolvedValue(new Response(null, { status: 204 }));
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-a' });
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-b' });
    expect(await runDeferred()).toBe(2);

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(Array.isArray(sentBody(0))).toBe(true);
    expect(sentBody(0)).toHaveLength(2);
    expect(Array.isArray(sentBody(1))).toBe(false);
    expect(Array.isArray(sentBody(2))).toBe(false);
    expect(sentBody(1)).toMatchObject({ kiloUserId: 'user-a' });
    expect(sentBody(2)).toMatchObject({ kiloUserId: 'user-b' });
    for (let call = 0; call < 3; call++) {
      expect(sentHeaders(call).get('authorization')).toBe(`Bearer ${TOKEN}`);
    }
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('o11y api metrics: ingest rejected metric', {
      status: 400,
    });
  });

  test('bounds legacy fallback concurrency when an older receiver rejects a batch', async () => {
    const legacyRejection = new Response(
      JSON.stringify({
        success: false,
        error: 'Invalid request body',
        issues: [
          {
            code: 'invalid_type',
            expected: 'object',
            path: [],
            message: 'Invalid input: expected object, received array',
          },
        ],
      }),
      { status: 400, headers: { 'content-type': 'application/json' } }
    );
    const pending: Array<() => void> = [];
    mockFetch.mockImplementation((_input, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      if (body.startsWith('[')) return Promise.resolve(legacyRejection);
      return new Promise<Response>(resolve => {
        pending.push(() => resolve(new Response(null, { status: 204 })));
      });
    });
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    for (let i = 0; i < 12; i++) {
      sender.emitApiMetrics({ ...params, kiloUserId: `user-${i}` });
    }

    const done = runDeferred();
    // The sender imports its token module lazily, so let the event loop reach the fallback sends.
    for (let i = 0; i < 100 && pending.length < 4; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(mockFetch).toHaveBeenCalledTimes(5);

    while (pending.length > 0) {
      for (const resolve of pending.splice(0)) resolve();
      await new Promise(resolve => setImmediate(resolve));
    }
    await done;
    expect(mockFetch).toHaveBeenCalledTimes(13);
  });

  test.each([
    [
      'a non-legacy validation rejection',
      () =>
        new Response(
          JSON.stringify({
            success: false,
            error: 'Invalid request body',
            issues: [{ code: 'invalid_type', expected: 'object', path: ['metrics'] }],
          }),
          { status: 400 }
        ),
      'o11y api metrics: ingest rejected metric',
      { status: 400 },
    ],
    [
      'a server rejection',
      () => new Response('unavailable', { status: 503 }),
      'o11y api metrics: ingest rejected metric',
      { status: 503 },
    ],
  ] as const)('does not retry %s for a batch', async (_label, makeResponse, message, details) => {
    mockFetch.mockResolvedValueOnce(makeResponse());
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-a' });
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-b' });
    await runDeferred();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(message, details);
  });

  test('does not retry a batch on a network failure and logs only the error name', async () => {
    mockFetch.mockRejectedValue(new TypeError('secret network detail'));
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-a' });
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-b' });
    await runDeferred();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('o11y api metrics: send failed', {
      errorName: 'TypeError',
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret network detail');
  });

  test('detaches later batches while an earlier send is stalled', async () => {
    const stalled = Promise.withResolvers<Response>();
    mockFetch
      .mockReturnValueOnce(stalled.promise)
      .mockResolvedValue(new Response(null, { status: 204 }));
    mockTokenGetHeld.mockReturnValue({ status: 'token', token: TOKEN });
    const { sender } = await loadSender({});
    sender.emitApiMetrics({ ...params, kiloUserId: 'user-stalled' });
    const first = startDeferred();
    let firstSettled = false;
    void first.done.then(() => {
      firstSettled = true;
    });
    await flushMicrotasks();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    sender.emitApiMetrics({ ...params, kiloUserId: 'user-later' });
    expect(await runDeferred()).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(sentBody(1)).toMatchObject({ kiloUserId: 'user-later' });
    expect(firstSettled).toBe(false);

    stalled.resolve(new Response(null, { status: 204 }));
    await first.done;
    expect(firstSettled).toBe(true);
  });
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
