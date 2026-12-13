import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { LOCAL_STS_ISSUER, STS_ISSUERS, STS_O11Y_API_METRICS_WRITE } from '@kilocode/sts-contracts';

// `stsServiceTokenIfHeldFrom` over the real `createHttpServiceTokens` client: only the network
// (the STS mint call) and the Vercel identity are faked. A held token must come back as a token,
// never as `not_held`: the client's synchronous `getHeld` answers it from its cache.

const mockWaitUntil = jest.fn<void, [Promise<unknown>]>();
jest.mock('@vercel/functions', () => ({
  getCache: jest.fn(() => ({})),
  waitUntil: (promise: Promise<unknown>) => mockWaitUntil(promise),
}));

const IDENTITY = 'exchanged-identity-token';
jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => async () => 'exchanged-identity-token'),
}));

const MINT_URL = `${STS_ISSUERS.production}/v1/token`;
const TOKEN_LIFETIME_SECONDS = 300;
const originalFetch = globalThis.fetch;
const mockFetch = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
let minted = 0;

function issued(): Response {
  minted += 1;
  return Response.json({
    status: 'ok',
    tokens: [
      {
        status: 'issued',
        audience: STS_O11Y_API_METRICS_WRITE.audience,
        scope: STS_O11Y_API_METRICS_WRITE.scope,
        token: `held-token-${minted}`,
        jti: `jti-${minted}`,
        expiresAt: Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_SECONDS,
      },
    ],
  });
}

/**
 * A fresh module copy, as another Next.js bundle layer would load it. It starts clean (the
 * cross-layer test opts out) because the client map is process-wide by design.
 */
async function freshModule(reset: boolean = true) {
  jest.resetModules();
  const mod = await import('./sts-service-tokens');
  if (reset) mod.resetStsServiceTokenClientsForTest();
  return mod;
}

/** Settles everything handed to `waitUntil` so far, the background read and its mint included. */
async function settleBackground(): Promise<void> {
  await Promise.all(mockWaitUntil.mock.calls.map(([promise]) => promise.catch(() => {})));
}

beforeEach(() => {
  minted = 0;
  mockWaitUntil.mockReset();
  mockFetch.mockReset();
  mockFetch.mockImplementation(async () => issued());
  globalThis.fetch = mockFetch as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe('stsServiceTokenIfHeldFrom over the real token client', () => {
  test('a cold read answers not_held at once; once minted, a held token is returned', async () => {
    const { stsServiceTokenIfHeldFrom } = await freshModule();
    await expect(
      stsServiceTokenIfHeldFrom(STS_ISSUERS.production, STS_O11Y_API_METRICS_WRITE)
    ).resolves.toEqual({
      kind: 'not_held',
    });

    await settleBackground();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe(MINT_URL);
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${IDENTITY}`);
    expect(JSON.parse(init?.body as string)).toEqual({
      tokens: [{ audience: 'o11y', scope: 'o11y:api-metrics.write' }],
    });

    for (let i = 0; i < 3; i++) {
      await expect(
        stsServiceTokenIfHeldFrom(STS_ISSUERS.production, STS_O11Y_API_METRICS_WRITE)
      ).resolves.toEqual({ kind: 'token', token: 'held-token-1' });
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test('two bundle-layer module copies share one process client and its held token', async () => {
    const first = await freshModule();
    await first.stsServiceTokenIfHeldFrom(STS_ISSUERS.production, STS_O11Y_API_METRICS_WRITE);
    await settleBackground();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(minted).toBe(1);

    // A second module copy (another bundle layer) must find the first copy's client on
    // `globalThis`: its held token answers with no second mint.
    mockFetch.mockClear();
    const second = await freshModule(false);
    await expect(
      second.stsServiceTokenIfHeldFrom(STS_ISSUERS.production, STS_O11Y_API_METRICS_WRITE)
    ).resolves.toEqual({ kind: 'token', token: 'held-token-1' });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(minted).toBe(1);
  });

  test('a held token past its renewal point is returned while the renewal runs on', async () => {
    const { stsServiceTokenIfHeldFrom } = await freshModule();
    await stsServiceTokenIfHeldFrom(STS_ISSUERS.production, STS_O11Y_API_METRICS_WRITE);
    await settleBackground();

    // 250 s into a 300 s token: past renewal (240 s), inside the usable window (270 s).
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 250_000);
    await expect(
      stsServiceTokenIfHeldFrom(STS_ISSUERS.production, STS_O11Y_API_METRICS_WRITE)
    ).resolves.toEqual({
      kind: 'token',
      token: 'held-token-1',
    });
    now.mockRestore();

    await settleBackground();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await expect(
      stsServiceTokenIfHeldFrom(STS_ISSUERS.production, STS_O11Y_API_METRICS_WRITE)
    ).resolves.toEqual({
      kind: 'token',
      token: 'held-token-2',
    });
  });

  test('a refusal the client already holds is failed, not not_held', async () => {
    const { stsServiceTokenIfHeldFrom } = await freshModule();
    const request = { audience: 'o11y', scope: 'o11y:alerting.read' };
    mockFetch.mockImplementation(async () =>
      Response.json({
        status: 'ok',
        tokens: [{ status: 'denied', ...request, reason: 'scope_not_allowed' }],
      })
    );
    await expect(stsServiceTokenIfHeldFrom(STS_ISSUERS.production, request)).resolves.toEqual({
      kind: 'not_held',
    });
    await settleBackground();

    const refused = await stsServiceTokenIfHeldFrom(STS_ISSUERS.production, request);
    expect(refused.kind).toBe('failed');
    expect(refused.kind === 'failed' ? refused.error : null).toMatchObject({
      name: 'ServiceTokenError',
      reason: 'denied',
      deniedReason: 'scope_not_allowed',
      code: 'denied',
    });
  });

  test('a failed mint keeps the producer failure code for the caller', async () => {
    const { stsServiceTokenIfHeldFrom, stsTokenFailure } = await freshModule();
    mockFetch.mockImplementation(async () =>
      Response.json({ status: 'unavailable', retryAfterSeconds: 5 }, { status: 503 })
    );
    await expect(
      stsServiceTokenIfHeldFrom(STS_ISSUERS.production, STS_O11Y_API_METRICS_WRITE)
    ).resolves.toEqual({ kind: 'not_held' });
    await settleBackground();

    const failed = await stsServiceTokenIfHeldFrom(
      STS_ISSUERS.production,
      STS_O11Y_API_METRICS_WRITE
    );
    expect(failed.kind).toBe('failed');
    if (failed.kind !== 'failed') throw new Error('expected a failed held-token read');
    expect(stsTokenFailure(failed.error)).toEqual({
      errorName: 'ServiceTokenError',
      code: 'upstream_unavailable',
      reason: 'unavailable',
    });
  });

  test('a ServiceTokenError from another module instance matches instanceof and keeps its fields', async () => {
    const { stsTokenFailure } = await freshModule();
    // Dynamic import inside `isolateModulesAsync`: the test must load a second copy of the
    // module, which a static import cannot do.
    const { ServiceTokenError } = await import('@kilocode/service-token-client');
    let ForeignError: typeof ServiceTokenError | undefined;
    await jest.isolateModulesAsync(async () => {
      ({ ServiceTokenError: ForeignError } = await import('@kilocode/service-token-client'));
    });
    if (ForeignError === undefined) throw new Error('expected isolated ServiceTokenError');
    const foreign = new ForeignError(
      { reason: 'denied', deniedReason: 'scope_not_allowed' },
      { audience: 'o11y', scope: 'o11y:api-metrics.write' }
    );
    expect(foreign.constructor).not.toBe(ServiceTokenError);
    expect(foreign).toBeInstanceOf(ServiceTokenError);
    expect(stsTokenFailure(foreign)).toEqual({
      errorName: 'ServiceTokenError',
      code: 'denied',
      reason: 'denied',
      deniedReason: 'scope_not_allowed',
    });
  });
});

describe('stsCallerToken', () => {
  async function freshWithStsUrl(stsUrl: string): Promise<{
    stsCallerToken: (
      environment: 'production' | 'development',
      request: ServiceTokenRequest
    ) => Promise<string>;
  }> {
    jest.resetModules();
    jest.doMock('@kilocode/web-shared/lib/config.server', () => ({ STS_URL: stsUrl }));
    const mod = await import('./sts-service-tokens');
    mod.resetStsServiceTokenClientsForTest();
    jest.dontMock('@kilocode/web-shared/lib/config.server');
    return mod;
  }

  test.each([
    ['unset', ''],
    ['production STS', STS_ISSUERS.production],
    ['foreign STS', 'https://sts.example.test'],
  ])('development refuses the %s STS_URL and never mints', async (_name, stsUrl) => {
    const { stsCallerToken } = await freshWithStsUrl(stsUrl);
    await expect(stsCallerToken('development', STS_O11Y_API_METRICS_WRITE)).rejects.toMatchObject({
      name: 'StsCallerConfigError',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('development mints only from the loopback issuer STS_URL names', async () => {
    const { stsCallerToken } = await freshWithStsUrl(LOCAL_STS_ISSUER);
    await expect(stsCallerToken('development', STS_O11Y_API_METRICS_WRITE)).resolves.toBe(
      'held-token-1'
    );
    expect(mockFetch.mock.calls[0]?.[0]).toBe(`${LOCAL_STS_ISSUER}/v1/token`);
  });

  test('development refuses another loopback port', async () => {
    const { stsCallerToken } = await freshWithStsUrl('http://localhost:8790');
    await expect(stsCallerToken('development', STS_O11Y_API_METRICS_WRITE)).rejects.toMatchObject({
      name: 'StsCallerConfigError',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('production mints from production STS whatever STS_URL says', async () => {
    const { stsCallerToken } = await freshWithStsUrl('');
    await expect(stsCallerToken('production', STS_O11Y_API_METRICS_WRITE)).resolves.toBe(
      'held-token-1'
    );
    expect(mockFetch.mock.calls[0]?.[0]).toBe(`${STS_ISSUERS.production}/v1/token`);
  });
});

describe('stsServiceTokenWithin', () => {
  test('development mints from the canonical loopback issuer', async () => {
    const { stsServiceTokenWithin } = await freshModule();
    await expect(stsServiceTokenWithin('development', STS_O11Y_API_METRICS_WRITE)).resolves.toBe(
      'held-token-1'
    );
    expect(mockFetch.mock.calls[0]?.[0]).toBe(`${LOCAL_STS_ISSUER}/v1/token`);
  });

  test('a held token resolves inside a deadline without waiting for a mint', async () => {
    const { stsServiceTokenIfHeldFrom, stsServiceTokenWithin } = await freshModule();
    await stsServiceTokenIfHeldFrom(STS_ISSUERS.production, STS_O11Y_API_METRICS_WRITE);
    await settleBackground();

    await expect(
      stsServiceTokenWithin('production', STS_O11Y_API_METRICS_WRITE, { timeoutMs: 1 })
    ).resolves.toBe('held-token-1');
  });

  test('a mint past the deadline rejects with TimeoutError and keeps running for a later read', async () => {
    const { stsServiceTokenWithin } = await freshModule();
    const answer = Promise.withResolvers<Response>();
    mockFetch.mockReturnValue(answer.promise);

    await expect(
      stsServiceTokenWithin('production', STS_O11Y_API_METRICS_WRITE, { timeoutMs: 20 })
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    // The client's one attempt is already handed to `waitUntil` at launch.
    expect(mockWaitUntil).toHaveBeenCalled();

    answer.resolve(issued());
    await settleBackground();
  });

  test('a caller abort rejects while the mint runs on', async () => {
    const { stsServiceTokenWithin } = await freshModule();
    const answer = Promise.withResolvers<Response>();
    mockFetch.mockReturnValue(answer.promise);
    const controller = new AbortController();

    const read = stsServiceTokenWithin('production', STS_O11Y_API_METRICS_WRITE, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(read).rejects.toMatchObject({ name: 'ServiceTokenError', reason: 'unavailable' });

    answer.resolve(issued());
    await settleBackground();
  });
});
