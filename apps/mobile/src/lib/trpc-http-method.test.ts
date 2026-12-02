/**
 * The tRPC links must send queries as POST. `trpc.test.ts` mocks
 * `@trpc/client`, so it can only observe the options the app passes; this
 * suite runs the real links and asserts the HTTP request they produce for a
 * no-input procedure, including the `{}` body the batched link sends and
 * `withJsonBody` restores for the single link.
 */
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { trpcClient } from './trpc';

vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'http://localhost:3000',
  E2E_LATENCY_MESSAGES_MS: 0,
  E2E_LATENCY_SESSION_MS: 0,
  E2E_SECURE_STORE_FAULT_MS: 0,
  LATENCY_INGEST_URL: undefined,
}));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(() => Promise.resolve(null)),
  setItemAsync: vi.fn(() => Promise.resolve(undefined)),
  deleteItemAsync: vi.fn(() => Promise.resolve(undefined)),
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
}));

vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  AUTH_TOKEN_KEY: 'auth-token',
  ORGANIZATION_STORAGE_KEY: 'organization',
  TOKEN_EXPIRES_AT_KEY: 'token-expires-at',
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
}));

vi.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.4',
}));

const hostedWire = vi.hoisted(() => vi.fn());
vi.mock('expo/fetch', () => ({ fetch: hostedWire }));
vi.mock('./auth/uts-session', () => ({
  mobileAccessToken: vi.fn().mockResolvedValue('fixture-managed'),
}));

type CapturedRequest = { url: string; init: RequestInit };

// The client module captures the global `fetch` when it evaluates, so the stub
// installs before the import of `./trpc` resolves.
const fetchStub = vi.hoisted(() => {
  const originalFetch = globalThis.fetch;
  const requests: { url: string; init: RequestInit }[] = [];
  function requestUrl(url: string | URL | Request): string {
    if (typeof url === 'string') {
      return url;
    }
    return url instanceof URL ? url.toString() : url.url;
  }
  const envelope = { result: { data: null } };
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    const requested = requestUrl(url);
    requests.push({ url: requested, init: init ?? {} });
    // A batch is answered with one envelope per call, as the server does.
    const body = requested.includes('?batch=1') ? [envelope] : envelope;
    return Promise.resolve(
      Response.json(body, { headers: { 'content-type': 'application/json' } })
    );
  }) as typeof fetch;
  return { originalFetch, requests };
});

const capturedRequests: CapturedRequest[] = fetchStub.requests;

function lastRequest(): CapturedRequest {
  const request = capturedRequests.at(-1);
  if (!request) {
    throw new Error('no HTTP request was made');
  }
  return request;
}

beforeEach(() => {
  capturedRequests.length = 0;
});

afterAll(() => {
  globalThis.fetch = fetchStub.originalFetch;
});

describe('tRPC HTTP method', () => {
  it('sends an unbatched no-input query as POST with an empty JSON body', async () => {
    await trpcClient.user.getMe.query();

    expect(capturedRequests).toHaveLength(1);
    const request = lastRequest();
    expect(request.url).toBe('https://api.example.com/api/trpc/user.getMe');
    expect(request.init.method).toBe('POST');
    expect(request.init.body).toBe('{}');
  });

  it('sends a batched no-input query as POST with an empty JSON body', async () => {
    await trpcClient.kiloPass.getState.query();

    expect(capturedRequests).toHaveLength(1);
    const request = lastRequest();
    expect(request.url).toBe('https://api.example.com/api/trpc/kiloPass.getState?batch=1');
    expect(request.init.method).toBe('POST');
    expect(request.init.body).toBe('{}');
  });
});

it('uses the restored incumbent until cutover and never sends a legacy batch across it', async () => {
  vi.stubEnv('EXPO_PUBLIC_MOBILE_TOKEN_ISSUER', 'uts');
  vi.stubEnv('EXPO_PUBLIC_MOBILE_UTS_GUIDED_RECONNECT', 'true');
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.resetModules();
  const { trpcClient: client } = await import('./trpc');
  const { setActiveToken, clearActiveToken } = await import('./auth/token-owner');
  const { bumpAuthEpoch } = await import('./auth/auth-epoch');
  hostedWire.mockResolvedValue(Response.json([{ result: { data: { id: 'fixture-account' } } }]));

  setActiveToken('fixture-incumbent', Date.now() + 600_000);
  await client.user.getMe.query();
  expect(lastRequest().url).toBe('https://api.example.com/api/trpc/user.getMe');
  expect(new Headers(lastRequest().init.headers).get('Authorization')).toBe(
    'Bearer fixture-incumbent'
  );

  const queued = client.kiloPass.getState.query();
  bumpAuthEpoch();
  clearActiveToken();
  await expect(queued).rejects.toMatchObject({ cause: { code: 'superseded' } });
  await expect(client.user.getMe.query()).resolves.toEqual({ id: 'fixture-account' });
  await expect(client.kiloPass.getState.query()).rejects.toMatchObject({
    cause: { code: 'route_not_available' },
  });
  expect(capturedRequests).toHaveLength(1);
  expect(hostedWire).toHaveBeenCalledExactlyOnceWith(
    'http://localhost:3000/api/trpc/user.getMe?batch=1',
    expect.objectContaining({
      headers: expect.objectContaining({ Authorization: 'Bearer fixture-managed' }),
    })
  );
});
