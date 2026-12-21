import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import type * as SessionIngestClient from './session-ingest-client';

// `invalidateOrganizationSessionAccess`: the real sender resolution, the real lazy STS module and
// the shared token module, with the token client, the Vercel identity and the network faked.

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: jest.fn().mockResolvedValue('mock-jwt-token'),
}));
jest.mock('@vercel/functions', () => ({
  getCache: jest.fn(() => ({})),
  waitUntil: jest.fn(),
}));

const mockIdentity = jest.fn(async () => 'exchanged-identity-token');
jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => mockIdentity),
}));

const mockTokenGet = jest.fn<Promise<string>, [unknown, unknown]>();
const mockCreateHttpServiceTokens = jest.fn((_options: { stsUrl: string }) => ({
  get: mockTokenGet,
}));
jest.mock('@kilocode/service-token-client', () => ({
  ...(jest.requireActual('@kilocode/service-token-client') as Record<string, unknown>),
  createHttpServiceTokens: (options: { stsUrl: string }) => mockCreateHttpServiceTokens(options),
}));

const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const STAGING = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' };
const INGEST_URL = 'https://ingest.kilosessions.ai';
const SECRET = 'legacy-internal-secret';
const TOKEN = 'sts-service-token';
const USER_ID = 'usr_removed';
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';

async function credentialFailure(outcome: Promise<unknown>) {
  try {
    await outcome;
  } catch (error) {
    // The class identity differs across jest module registries; the error name
    // and its typed failure payload are the contract under test.
    if (error instanceof Error && error.name === 'ServiceSenderCredentialError') {
      const failure: unknown = 'failure' in error ? error.failure : null;
      if (
        typeof failure === 'object' &&
        failure !== null &&
        'kind' in failure &&
        (failure.kind === 'refused' || failure.kind === 'unavailable') &&
        'reason' in failure &&
        typeof failure.reason === 'string'
      ) {
        return { kind: failure.kind, reason: failure.reason };
      }
    }
    throw error;
  }
  throw new Error('expected a credential failure');
}

type Runtime = Partial<Record<(typeof runtimeNames)[number], string>>;
const runtimeNames = ['VERCEL_ENV', 'VERCEL_TARGET_ENV', 'INTERNAL_API_SECRET'] as const;
const savedRuntime = Object.fromEntries(runtimeNames.map(name => [name, process.env[name]]));

function setRuntime(values: Runtime): void {
  for (const name of runtimeNames) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

async function loadClient(config: {
  url?: string;
  runtime?: Runtime;
}): Promise<typeof SessionIngestClient> {
  setRuntime(config.runtime ?? PRODUCTION);
  jest.resetModules();
  process.env.INTERNAL_API_SECRET = SECRET;
  jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
    SESSION_INGEST_WORKER_URL: config.url ?? INGEST_URL,
  }));
  const client = await import('./session-ingest-client');
  jest.dontMock('@kilocode/web-shared/lib/config.server');
  return client;
}

let mockFetch: jest.SpiedFunction<typeof fetch>;
let consoleError: jest.SpyInstance;

beforeEach(() => {
  mockTokenGet.mockReset();
  mockCreateHttpServiceTokens.mockClear();
  mockFetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  setRuntime(savedRuntime);
  jest.restoreAllMocks();
});

describe('invalidateOrganizationSessionAccess, sts', () => {
  test.each([INGEST_URL, `${INGEST_URL}/`])(
    'production sts sends only the invalidate token: %s',
    async url => {
      mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
      mockTokenGet.mockResolvedValue(TOKEN);
      const client = await loadClient({ url });
      await client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID);

      expect(mockCreateHttpServiceTokens.mock.calls[0]?.[0].stsUrl).toBe(STS_ISSUERS.production);
      expect(mockTokenGet).toHaveBeenCalledTimes(1);
      expect(mockTokenGet.mock.calls[0]?.[0]).toEqual({
        audience: 'session-ingest',
        scope: 'session-ingest:session-access.invalidate',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [requestUrl, init] = mockFetch.mock.calls[0] ?? [];
      expect(requestUrl).toBe(`${INGEST_URL}/internal/session-access/invalidate`);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(headers.has('x-internal-secret')).toBe(false);
      expect(JSON.stringify(init)).not.toContain(SECRET);
      expect(init?.redirect).toBe('error');
      expect(init?.body).toBe(
        JSON.stringify({ kiloUserId: USER_ID, organizationId: ORGANIZATION_ID })
      );
    }
  );

  test('sends user-wide invalidation with the legacy organization field', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
    mockTokenGet.mockResolvedValue(TOKEN);
    const client = await loadClient({ url: INGEST_URL });

    await client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID, {
      allSessions: true,
    });

    expect(mockFetch.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({ kiloUserId: USER_ID, organizationId: ORGANIZATION_ID, allSessions: true })
    );
  });

  test('local sts mints from the loopback issuer for a loopback worker', async () => {
    const url = 'http://127.0.0.1:8781';
    jest.replaceProperty(process, 'env', {
      ...process.env,
      NODE_ENV: 'development',
      VERCEL: undefined,
      STS_URL: LOCAL_STS_ISSUER,
    });
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
    mockTokenGet.mockResolvedValue(TOKEN);
    const client = await loadClient({ url, runtime: {} });
    await client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID);

    expect(mockCreateHttpServiceTokens.mock.calls[0]?.[0].stsUrl).toBe(LOCAL_STS_ISSUER);
    expect(mockTokenGet).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]?.[0]).toBe(`${url}/internal/session-access/invalidate`);
  });

  test('no token fails the call and sends nothing', async () => {
    mockTokenGet.mockRejectedValue(new Error('no Vercel token for the STS audience'));
    const client = await loadClient({});
    await expect(
      credentialFailure(client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID))
    ).resolves.toEqual({ kind: 'unavailable', reason: 'mint_failed' });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      'session ingest invalidate: no STS token; request refused',
      { variable: 'session ingest invalidate sender', errorName: 'Error' }
    );
  });

  test('a mint slower than the 8 s upstream budget fails the call then; nothing is sent', async () => {
    const client = await loadClient({});
    jest.useFakeTimers();
    try {
      mockTokenGet.mockReturnValue(Promise.withResolvers<string>().promise);
      const outcome = expect(
        client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID)
      ).rejects.toMatchObject({ name: 'ServiceFetchTimeoutError', totalBudgetMs: 8_000 });
      await jest.advanceTimersByTimeAsync(7_999);
      expect(mockFetch).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await outcome;
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('the mint and the request share the 8 s upstream budget', async () => {
    const client = await loadClient({});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.useFakeTimers();
    try {
      mockTokenGet.mockImplementation(() => {
        const minted = Promise.withResolvers<string>();
        setTimeout(() => minted.resolve(TOKEN), 5_000);
        return minted.promise;
      });
      mockFetch.mockImplementation(() => Promise.withResolvers<Response>().promise);
      let settled = false;
      const call = client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID);
      call.catch(() => {}).finally(() => (settled = true));
      await jest.advanceTimersByTimeAsync(5_000);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      // The fetch gets the 3 s the mint left, not a fresh 8 s.
      await jest.advanceTimersByTimeAsync(2_999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await expect(call).rejects.toMatchObject({
        name: 'ServiceFetchTimeoutError',
        totalBudgetMs: 3_000,
      });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('invalidateOrganizationSessionAccess, pinned sender', () => {
  test('a deployment with no STS environment refuses and sends nothing', async () => {
    const client = await loadClient({ runtime: STAGING, url: 'https://ingest.example.test' });
    await expect(
      credentialFailure(client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID))
    ).resolves.toEqual({ kind: 'refused', reason: 'sts_production_only' });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockTokenGet).not.toHaveBeenCalled();
  });

  test.each([
    ['sts to a plaintext URL', { url: 'http://ingest.test.example.com' }, 'insecure_url'],
    ['sts to an unexpected host', { url: 'https://ingest.example.test' }, 'insecure_url'],
    ['sts to a nondefault port', { url: `${INGEST_URL}:8443` }, 'insecure_url'],
    ['sts with URL userinfo', { url: 'https://fixture@ingest.kilosessions.ai' }, 'insecure_url'],
  ] as const)('%s fails the call; nothing is sent', async (_name, config, reason) => {
    mockTokenGet.mockResolvedValue(TOKEN);
    const client = await loadClient(config);
    await expect(
      credentialFailure(client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID))
    ).resolves.toEqual({ kind: 'refused', reason });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockCreateHttpServiceTokens).not.toHaveBeenCalled();
    expect(mockTokenGet).not.toHaveBeenCalled();
  });

  test('an error response names the status and the endpoint and cancels its unread body', async () => {
    const response = new Response('cache unavailable', { status: 503 });
    const cancel = jest.spyOn(response.body as ReadableStream, 'cancel');
    mockFetch.mockResolvedValue(response);
    mockTokenGet.mockResolvedValue(TOKEN);
    const client = await loadClient({});
    // Read after the reset: `loadClient` reloads the registry, so this is the instance the
    // client itself imported.
    const capture = jest.requireMock<{ captureException: jest.Mock }>(
      '@sentry/nextjs'
    ).captureException;

    await expect(
      client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID)
    ).rejects.toThrow('Session access invalidation failed: 503 from invalidate-session-access');
    expect(cancel).toHaveBeenCalled();
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Session access invalidation failed: 503 from invalidate-session-access',
      }),
      expect.objectContaining({
        tags: { source: 'session-ingest-client', endpoint: 'invalidate-session-access' },
      })
    );
  });
});
