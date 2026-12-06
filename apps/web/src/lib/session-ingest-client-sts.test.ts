import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { LOCAL_STS_ISSUER, STS_ISSUERS } from '@kilocode/sts-contracts';
import type * as SessionIngestClient from './session-ingest-client';

// `invalidateOrganizationSessionAccess` under `SESSION_INGEST_SENDER_AUTH`: the real switch, the
// real lazy STS module and the shared token module, with the token client, the Vercel identity and
// the network faked. The legacy request shape is pinned in session-ingest-client.test.ts.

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
  auth?: string;
  url?: string;
  runtime?: Runtime;
}): Promise<typeof SessionIngestClient> {
  setRuntime(config.runtime ?? PRODUCTION);
  jest.resetModules();
  process.env.INTERNAL_API_SECRET = SECRET;
  jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
    SESSION_INGEST_WORKER_URL: config.url ?? INGEST_URL,
    SESSION_INGEST_SENDER_AUTH: config.auth ?? '',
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
      const client = await loadClient({ auth: 'sts', url });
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
    const client = await loadClient({ auth: 'sts', url, runtime: {} });
    await client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID);

    expect(mockCreateHttpServiceTokens.mock.calls[0]?.[0].stsUrl).toBe(LOCAL_STS_ISSUER);
    expect(mockTokenGet).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]?.[0]).toBe(`${url}/internal/session-access/invalidate`);
  });

  test('no token fails the call and sends nothing', async () => {
    mockTokenGet.mockRejectedValue(new Error('no Vercel token for the STS audience'));
    const client = await loadClient({ auth: 'sts' });
    await expect(
      credentialFailure(client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID))
    ).resolves.toEqual({ kind: 'unavailable', reason: 'mint_failed' });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      'session ingest invalidate: no STS token; request refused',
      { variable: 'SESSION_INGEST_SENDER_AUTH', errorName: 'Error' }
    );
  });

  test('a mint slower than the 8 s upstream budget fails the call then; nothing is sent', async () => {
    const client = await loadClient({ auth: 'sts' });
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
    const client = await loadClient({ auth: 'sts' });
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

describe('invalidateOrganizationSessionAccess, legacy and refused', () => {
  for (const auth of [undefined, 'legacy'] as const) {
    test(`Vercel production pins STS even when the switch is ${auth ?? 'unset'}`, async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
      mockTokenGet.mockResolvedValue(TOKEN);
      const client = await loadClient({ auth });
      await client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID);

      expect(mockTokenGet.mock.calls[0]?.[0]).toEqual({
        audience: 'session-ingest',
        scope: 'session-ingest:session-access.invalidate',
      });
      const init = mockFetch.mock.calls[0]?.[1];
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(new Headers(init?.headers).has('x-internal-secret')).toBe(false);
      expect(init?.redirect).toBe('error');
    });
  }

  test('staging keeps the internal secret when the switch is unset', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
    const client = await loadClient({ runtime: STAGING, url: 'https://ingest.example.test' });
    await client.invalidateOrganizationSessionAccess(USER_ID, ORGANIZATION_ID);
    const init = mockFetch.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get('x-internal-secret')).toBe(SECRET);
    expect(init?.redirect).toBeUndefined();
    expect(mockCreateHttpServiceTokens).not.toHaveBeenCalled();
  });

  test.each([
    ['an invalid switch', { auth: 'dual', runtime: STAGING }, 'invalid_auth'],
    ['sts on staging', { auth: 'sts', runtime: STAGING }, 'sts_production_only'],
    [
      'sts to a plaintext URL',
      { auth: 'sts', url: 'http://ingest.test.example.com' },
      'insecure_url',
    ],
    [
      'sts to an unexpected host',
      { auth: 'sts', url: 'https://ingest.example.test' },
      'insecure_url',
    ],
    ['sts to a nondefault port', { auth: 'sts', url: `${INGEST_URL}:8443` }, 'insecure_url'],
    [
      'sts with URL userinfo',
      { auth: 'sts', url: 'https://fixture@ingest.kilosessions.ai' },
      'insecure_url',
    ],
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
});
