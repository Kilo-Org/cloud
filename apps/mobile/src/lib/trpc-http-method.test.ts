/**
 * The tRPC links must send queries as POST. `trpc.test.ts` mocks
 * `@trpc/client`, so it can only observe the options the app passes; this
 * suite runs the real links and asserts the HTTP request they produce for a
 * no-input procedure, including the `{}` body the batched link sends and
 * `withJsonBody` restores for the single link.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { trpcClient } from './trpc';

vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
  E2E_LATENCY_MESSAGES_MS: 0,
  E2E_LATENCY_SESSION_MS: 0,
  E2E_SECURE_STORE_FAULT_MS: 0,
  LATENCY_INGEST_URL: undefined,
}));

vi.mock('@/lib/auth/uts-api', () => ({
  kiloApiAccessToken: () => Promise.resolve('test-token'),
  kiloApiOrigin: () => 'https://api.example.com',
}));

vi.mock('@/lib/auth/uts-session', () => ({
  mobileAccessToken: () => Promise.resolve('test-token'),
}));

vi.mock('@/lib/client-metadata', () => ({ buildClientMetadataHeaders: () => ({}) }));

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(() => Promise.resolve(null)),
  setItemAsync: vi.fn(() => Promise.resolve(undefined)),
  deleteItemAsync: vi.fn(() => Promise.resolve(undefined)),
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
}));

vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  APP_UNLOCK_ENABLED_KEY: 'app-unlock-enabled',
  AUTH_TOKEN_KEY: 'auth-token',
  LIVE_ACTIVITY_KEY: 'live-activity-enabled',
  ORGANIZATION_STORAGE_KEY: 'organization',
  TOKEN_EXPIRES_AT_KEY: 'token-expires-at',
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
}));

vi.mock('expo-application', () => ({
  nativeApplicationVersion: '1.0.4',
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
