import { describe, expect, test } from '@jest/globals';
import { LOCAL_STS_ISSUER, type MintRequest, type MintResult } from '@kilocode/sts-contracts';
import type * as ServiceTokenClient from '@kilocode/service-token-client';
import {
  ALWAYS_STS,
  PRODUCTION_STS,
  SECRET,
  SECURITY_EDGES as EDGES,
  STAGING,
  URLS,
  load,
  registerSenderLifecycle,
  securityFailure,
  setRuntime,
} from './__fixtures__/worker-internal-senders-helpers';

// The web app's senders to the six Workers' `/internal` routes under their deployment policies: the real
// resolver (`service-sender-auth.ts`), the real lazy STS module, the shared token module and the real
// token client with its cache, with only the STS mint call, the Vercel identity and the network
// faked. Do not import `jest` from '@jest/globals': the SWC transform hoists these `jest.mock`
// calls only with the global `jest`.

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@vercel/functions', () => ({
  getCache: jest.fn(() => ({})),
  waitUntil: jest.fn(),
}));
jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => async () => 'exchanged-identity-token'),
}));

const mockMint = jest.fn<Promise<MintResult>, [MintRequest]>();
jest.mock('@kilocode/service-token-client', () => {
  const actual: typeof ServiceTokenClient = jest.requireActual('@kilocode/service-token-client');
  return {
    ...actual,
    // Longer than every call's budget, so a hung mint is ended by the sender, not the client.
    createHttpServiceTokens: () =>
      actual.createServiceTokens(request => mockMint(request), { attemptTimeoutMs: 60_000 }),
  };
});
const mockAssertion = jest.fn(async () => 'bounded-token');
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: mockAssertion,
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));

let mockFetch: jest.SpiedFunction<typeof fetch>;
let consoleError: jest.SpyInstance;

registerSenderLifecycle({
  mockMint,
  mockAssertion,
  assignSpies: spies => {
    mockFetch = spies.mockFetch;
    consoleError = spies.consoleError;
  },
});

describe.each(EDGES)('$name', edge => {
  if (ALWAYS_STS[edge.variable] === true) {
    test('production sends only the token and never the secret', async () => {
      mockFetch.mockImplementation(async () => edge.answer());
      const call = await load(edge);
      await call();

      expect(mockMint).toHaveBeenCalledTimes(1);
      expect(mockMint.mock.calls[0]?.[0]).toEqual({ tokens: [edge.target] });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0] ?? [];
      expect(String(url)).toBe(edge.url);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer token:${edge.target.scope}`);
      expect(headers.has(edge.legacyHeader)).toBe(false);
      expect(JSON.stringify(init)).not.toContain(SECRET);
    });

    test('sends nothing from a retired staging target', async () => {
      setRuntime(STAGING);
      const call = await load(edge);
      await edge.expectFailure(call(), 'refused');

      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockMint).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('invalid sender configuration; request refused'),
        { variable: edge.variable, reason: 'sts_production_only' }
      );
    });
  } else if (PRODUCTION_STS[edge.variable] === true) {
    test('production sends only the token and never the secret', async () => {
      mockFetch.mockImplementation(async () => edge.answer());
      const call = await load(edge);
      await call();

      expect(mockMint).toHaveBeenCalledTimes(1);
      expect(mockMint.mock.calls[0]?.[0]).toEqual({ tokens: [edge.target] });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0] ?? [];
      expect(String(url)).toBe(edge.url);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer token:${edge.target.scope}`);
      expect(headers.has(edge.legacyHeader)).toBe(false);
      expect(JSON.stringify(init)).not.toContain(SECRET);
      expect(init?.redirect).toBe('error');
    });

    test('outside production keeps the internal secret', async () => {
      setRuntime(STAGING);
      mockFetch.mockImplementation(async () => edge.answer());
      const call = await load(edge);
      await call();

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const headers = new Headers(mockFetch.mock.calls[0]?.[1]?.headers);
      expect(headers.get(edge.legacyHeader)).toBe(SECRET);
      expect(headers.has('authorization')).toBe(false);
      expect(mockMint).not.toHaveBeenCalled();
    });
  }

  test('sts sends exactly one bearer for the route scope and never the secret', async () => {
    mockFetch.mockImplementation(async () => edge.answer());
    const call = await load(edge);
    await call();

    expect(mockMint).toHaveBeenCalledTimes(1);
    expect(mockMint.mock.calls[0]?.[0]).toEqual({ tokens: [edge.target] });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(String(url)).toBe(edge.url);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer token:${edge.target.scope}`);
    expect(headers.has(edge.legacyHeader)).toBe(false);
    expect(JSON.stringify(init)).not.toContain(SECRET);
    expect(init?.redirect).toBe('error');
  });

  test('sts holds the token per audience and scope: two calls, one mint', async () => {
    mockFetch.mockImplementation(async () => edge.answer());
    const call = await load(edge);
    await call();
    await call();

    expect(mockMint).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const [, init] of mockFetch.mock.calls) {
      expect(new Headers(init?.headers).get('authorization')).toBe(
        `Bearer token:${edge.target.scope}`
      );
    }
  });

  test('a mint failure under sts fails the call closed: no request, no secret', async () => {
    mockMint.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: 5 });
    const call = await load(edge);
    await edge.expectFailure(call(), 'no_token');

    expect(mockMint).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('no STS token; request refused'),
      expect.objectContaining({ reason: 'unavailable' })
    );
  });

  const { mintBudgetMs } = edge;
  if (mintBudgetMs !== null) {
    test(`a mint still pending after ${mintBudgetMs} ms fails the call then; nothing is sent`, async () => {
      mockMint.mockReturnValue(Promise.withResolvers<MintResult>().promise);
      const call = await load(edge);
      jest.useFakeTimers();
      let settled = false;
      const result = call();
      const markSettled = () => {
        settled = true;
      };
      result.then(markSettled, markSettled);

      await jest.advanceTimersByTimeAsync(mintBudgetMs - 1);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await edge.expectFailure(result, 'no_token');
      expect(mockMint).toHaveBeenCalledTimes(1);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  }
});

describe.each(EDGES.filter(edge => edge.variable === 'security sync sender'))(
  '$name production origin',
  edge => {
    test.each([
      ['an unexpected origin', 'https://security-sync.test.example.com'],
      ['a path', `${URLS.SECURITY_SYNC_WORKER_URL}/extra`],
      ['a query', `${URLS.SECURITY_SYNC_WORKER_URL}?extra=1`],
      ['a fragment', `${URLS.SECURITY_SYNC_WORKER_URL}#extra`],
      ['userinfo', 'https://user:pass@security-sync.kilosessions.ai'],
    ])('refuses %s in production before mint or fetch', async (_kind, url) => {
      const call = await load(edge, SECRET, { SECURITY_SYNC_WORKER_URL: url });
      await edge.expectFailure(call(), 'refused');

      expect(mockMint).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    test('a trailing slash still sends to exactly the command path', async () => {
      mockFetch.mockImplementation(async () => edge.answer());
      const call = await load(edge, SECRET, {
        SECURITY_SYNC_WORKER_URL: `${URLS.SECURITY_SYNC_WORKER_URL}/`,
      });
      await call();

      expect(mockMint).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(edge.url);
    });
  }
);

describe.each(
  EDGES.filter(edge =>
    // `apps/web` installs one sender for both edges; its legacy arm is gone, so the
    // shared origin checks run on the sts path only.
    ['security auto-analysis sender', 'session sync user erase sender'].includes(edge.variable)
  )
)('$name production origin', edge => {
  const variable =
    edge.variable === 'session sync user erase sender'
      ? 'SESSION_SYNC_WORKER_URL'
      : 'SECURITY_AUTO_ANALYSIS_WORKER_URL';
  const origin = URLS[variable];

  test.each([
    ['an unexpected host', 'https://other.example.test'],
    ['a nondefault port', `${origin}:8443`],
    ['URL userinfo', origin.replace('://', '://fixture@')],
  ])('refuses %s before mint or fetch', async (_kind, url) => {
    const call = await load(edge, SECRET, { [variable]: url });
    await edge.expectFailure(call(), 'refused');

    expect(mockMint).not.toHaveBeenCalled();
    expect(mockAssertion).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('invalid sender configuration; request refused'),
      { variable: edge.variable, reason: 'insecure_url' }
    );
  });

  test('a trailing slash still sends to the canonical command path', async () => {
    mockFetch.mockImplementation(async () => edge.answer());
    const call = await load(edge, SECRET, { [variable]: `${origin}/` });
    await call();

    expect(mockMint).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe(edge.url);
  });

  test('local sts mints from the loopback issuer at the configured loopback origin', async () => {
    const loopback = 'http://127.0.0.1:8787';
    setRuntime({});
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'development',
      VERCEL: undefined,
      STS_URL: LOCAL_STS_ISSUER,
    });
    mockFetch.mockImplementation(async () => edge.answer());
    const call = await load(edge, SECRET, {
      [variable]: loopback,
      ...(variable === 'SESSION_SYNC_WORKER_URL'
        ? { SESSION_INGEST_WORKER_URL: 'http://localhost:8821' }
        : {}),
    });
    await call();

    expect(mockMint).toHaveBeenCalledWith({ tokens: [edge.target] });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(String(url)).toBe(edge.url.replace(origin, loopback));
    expect(init?.redirect).toBe('error');
  });
});

describe.each(EDGES.filter(edge => edge.security))('$name, legacy', edge => {
  test('an empty internal secret is the not-configured precondition; nothing is sent', async () => {
    setRuntime(STAGING);
    const call = await load(edge, '');
    await securityFailure(call(), 'secret_missing');

    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
  });
});
