import { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { startBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBindingWithContinuation,
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getBrowserSessionStateWithAuthority } from '@kilocode/web-shared/lib/user/server';
import { startSignupJa4 } from '@kilocode/web-shared/lib/uts-bff/signup-ja4';
import { isUtsBrowserStartRateLimited } from '@/lib/auth/uts-browser-start-rate-limit';
import { GET, POST } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionStateWithAuthority: jest.fn(async () => ({
    state: { status: 'signed_out' },
  })),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    appOrigin: 'https://app.example.test',
    environment: 'development',
    cookies: { session: 'kilo-web-session', transaction: 'kilo-web-tx' },
  }),
  startBrowserSignIn: jest.fn(),
  startBrowserRecovery: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  createBrowserBindingWithContinuation: jest.fn(),
  readBrowserAuthority: jest.fn(),
  recoverBrowserAuthority: jest.fn(),
  staleBrowserAuthorityCookies: jest.fn(() => []),
  storeBrowserContinuation: jest.fn(),
}));
jest.mock('@/lib/auth/uts-browser-start-rate-limit', () => ({
  isUtsBrowserStartRateLimited: jest.fn(async () => false),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/signup-ja4', () => ({
  startSignupJa4: jest.fn(),
}));

function registration(
  overrides: Partial<{ commit: () => Promise<void>; cancel: () => void }> = {}
) {
  return {
    commit: jest.fn(async () => undefined),
    cancel: jest.fn(),
    ...overrides,
  };
}

const APP = 'https://app.example.test';
const state = 's'.repeat(43);
const callbackPath = '/profile';
const reauth = 'reauth-secret';
const sessionCookie = 'kilo-web-session=sensitive-cookie-value';
const pending = {
  state,
  location: `https://issuer.example.test/authorize?state=${state}`,
  setCookie: 'kilo-web-tx-test=transaction-cookie; Path=/; HttpOnly; SameSite=Lax',
};
const authority: BrowserAuthority = {
  binding_hash: 'a'.repeat(64),
  generation: '00000000-0000-4000-8000-000000000001',
  state: 'initial',
  family: null,
  user_id: null,
  credential_hash: null,
  reservation_hash: null,
  reservation_action: null,
  reservation_expires_at: null,
  reservation_rotated: false,
  expires_at: new Date(Date.now() + 60_000).toISOString(),
  binding_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  last_end_hash: null,
};

function start(
  method: 'GET' | 'POST' = 'GET',
  extra: Record<string, string> = {}
): Promise<Response> {
  const query = new URLSearchParams({
    callbackPath,
    state,
    ...extra,
  });
  return (method === 'GET' ? GET : POST)(
    new NextRequest(`${APP}/api/auth/uts/start?${query}`, {
      method,
      headers: {
        host: 'app.example.test',
        'sec-fetch-site': 'same-origin',
        cookie: sessionCookie,
        ...(method === 'POST' ? { origin: APP } : {}),
      },
    })
  );
}

function errorEvents(spy: jest.SpyInstance): Array<Record<string, unknown>> {
  return spy.mock.calls.flatMap(call => {
    try {
      const parsed = JSON.parse(String(call[0]));
      return parsed?.event === 'uts.start.error' ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

let errorSpy: jest.SpyInstance;

beforeEach(() => {
  jest.resetAllMocks();
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.mocked(getBrowserSessionStateWithAuthority).mockResolvedValue({
    state: { status: 'signed_out' },
  } as Awaited<ReturnType<typeof getBrowserSessionStateWithAuthority>>);
  jest.mocked(isUtsBrowserStartRateLimited).mockResolvedValue(false);
  jest.mocked(staleBrowserAuthorityCookies).mockReturnValue([]);
  jest.mocked(startBrowserSignIn).mockReturnValue(pending);
  jest.mocked(startSignupJa4).mockReturnValue(registration());
});

afterEach(() => {
  errorSpy.mockRestore();
});

test('an unexpected authority exception is attributed without leaking request values', async () => {
  const failure = Object.assign(
    new Error(`callback=${callbackPath} reauth=${reauth} cookie=${sessionCookie} state=${state}`),
    { code: '57014' }
  );
  jest.mocked(readBrowserAuthority).mockRejectedValue(failure);

  const response = await start('GET', { reauth });

  expect(response.status).toBe(503);
  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toEqual({
    event: 'uts.start.error',
    route: '/api/auth/uts/start',
    operation: 'read_authority',
    errorName: 'Error',
    errorCode: '57014',
  });
  const logged = String(errorSpy.mock.calls[0]?.[0]);
  expect(logged).not.toContain(callbackPath);
  expect(logged).not.toContain(reauth);
  expect(logged).not.toContain(sessionCookie);
  expect(logged).not.toContain(state);
  expect(logged).not.toContain(failure.message);
  expect(captureException).toHaveBeenCalledTimes(1);
  expect(captureException).toHaveBeenCalledWith(failure, {
    tags: { route: '/api/auth/uts/start', operation: 'read_authority' },
  });
});

test.each<[string, () => void | Promise<void>]>([
  [
    'start_sign_in',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
      jest.mocked(startBrowserSignIn).mockImplementation(() => {
        throw new Error('issuer unavailable');
      });
    },
  ],
  [
    'create_binding',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
      jest
        .mocked(createBrowserBindingWithContinuation)
        .mockRejectedValue(new Error('insert failed'));
    },
  ],
  [
    'store_continuation',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority });
      jest.mocked(storeBrowserContinuation).mockRejectedValue(new Error('update failed'));
    },
  ],
  [
    'recover_authority',
    () => {
      jest.mocked(readBrowserAuthority).mockResolvedValue({
        kind: 'recoverable',
        authority,
        retirement: 'expired',
      });
      jest.mocked(recoverBrowserAuthority).mockRejectedValue(new Error('recovery failed'));
    },
  ],
])('attributes %s failures with the active operation', async (operation, arrange) => {
  await arrange();
  const response = await start(operation === 'recover_authority' ? 'POST' : 'GET');

  expect(response.status).toBe(503);
  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    event: 'uts.start.error',
    route: '/api/auth/uts/start',
    operation,
    errorName: 'Error',
  });
  expect(captureException).toHaveBeenCalledWith(expect.any(Error), {
    tags: { route: '/api/auth/uts/start', operation },
  });
});

test.each([
  ['a non-Error throw', 'sensitive-string-throw', 'NonError'],
  [
    'a malformed error name',
    Object.assign(new Error('state leak'), { name: 'bad name state=sensitive' }),
    'Error',
  ],
])('attributes %s with a bounded error name', async (_label, thrown, expectedName) => {
  jest.mocked(readBrowserAuthority).mockRejectedValue(thrown);

  await start();

  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ errorName: expectedName });
  expect(events[0]).not.toHaveProperty('errorCode');
  expect(captureException).toHaveBeenCalledWith(thrown, {
    tags: { route: '/api/auth/uts/start', operation: 'read_authority' },
  });
});

test('normal non-throwing 503 and 429 answers do not report errors', async () => {
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'unavailable' });
  expect((await start()).status).toBe(503);
  expect(errorEvents(errorSpy)).toEqual([]);
  expect(captureException).not.toHaveBeenCalled();

  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'unbound' });
  jest.mocked(isUtsBrowserStartRateLimited).mockResolvedValueOnce(true);
  expect((await start()).status).toBe(429);
  expect(errorEvents(errorSpy)).toEqual([]);
  expect(captureException).not.toHaveBeenCalled();

  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'initial', authority });
  jest.mocked(storeBrowserContinuation).mockResolvedValueOnce(false);
  expect((await start()).status).toBe(429);
  expect(errorEvents(errorSpy)).toEqual([]);
  expect(captureException).not.toHaveBeenCalled();

  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({
    kind: 'recoverable',
    authority,
    retirement: 'expired',
  });
  jest.mocked(recoverBrowserAuthority).mockResolvedValueOnce(undefined);
  expect((await start('POST')).status).toBe(503);
  expect(errorEvents(errorSpy)).toEqual([]);
  expect(captureException).not.toHaveBeenCalled();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

test('starts JA4 registration alongside the binding write and commits after it', async () => {
  const write = deferred<{ cookie: string }>();
  const ja4 = registration();
  jest.mocked(startSignupJa4).mockReturnValue(ja4);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
  jest.mocked(createBrowserBindingWithContinuation).mockReturnValue(write.promise);

  const responsePromise = start('GET');
  await flushMicrotasks();

  expect(startSignupJa4).toHaveBeenCalledTimes(1);
  expect(startSignupJa4).toHaveBeenCalledWith(
    expect.any(NextRequest),
    pending.location,
    expect.objectContaining({ appOrigin: APP })
  );
  expect(createBrowserBindingWithContinuation).toHaveBeenCalledTimes(1);
  expect(ja4.commit).not.toHaveBeenCalled();
  expect(ja4.cancel).not.toHaveBeenCalled();

  write.resolve({ cookie: 'kilo-web-binding=test; Path=/' });
  expect((await responsePromise).status).toBe(303);
  expect(ja4.commit).toHaveBeenCalledTimes(1);
  expect(ja4.cancel).not.toHaveBeenCalled();
});

test('starts JA4 registration alongside the continuation write and commits after it', async () => {
  const write = deferred<boolean>();
  const ja4 = registration();
  jest.mocked(startSignupJa4).mockReturnValue(ja4);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority });
  jest.mocked(storeBrowserContinuation).mockReturnValue(write.promise);

  const responsePromise = start('GET');
  await flushMicrotasks();

  expect(startSignupJa4).toHaveBeenCalledTimes(1);
  expect(startSignupJa4).toHaveBeenCalledWith(
    expect.any(NextRequest),
    pending.location,
    expect.objectContaining({ appOrigin: APP })
  );
  expect(storeBrowserContinuation).toHaveBeenCalledTimes(1);
  expect(ja4.commit).not.toHaveBeenCalled();
  expect(ja4.cancel).not.toHaveBeenCalled();

  write.resolve(true);
  expect((await responsePromise).status).toBe(303);
  expect(ja4.commit).toHaveBeenCalledTimes(1);
  expect(ja4.cancel).not.toHaveBeenCalled();
});

test('starts JA4 registration alongside the recovery write and commits after it', async () => {
  const write = deferred<{ authority: BrowserAuthority; setCookies: readonly string[] }>();
  const ja4 = registration();
  jest.mocked(startSignupJa4).mockReturnValue(ja4);
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'recoverable',
    authority,
    retirement: 'expired',
  });
  jest.mocked(recoverBrowserAuthority).mockReturnValue(write.promise);

  const responsePromise = start('POST');
  await flushMicrotasks();

  expect(startSignupJa4).toHaveBeenCalledTimes(1);
  expect(startSignupJa4).toHaveBeenCalledWith(
    expect.any(NextRequest),
    pending.location,
    expect.objectContaining({ appOrigin: APP })
  );
  expect(recoverBrowserAuthority).toHaveBeenCalledTimes(1);
  expect(ja4.commit).not.toHaveBeenCalled();
  expect(ja4.cancel).not.toHaveBeenCalled();

  write.resolve({ authority, setCookies: [] });
  expect((await responsePromise).status).toBe(200);
  expect(ja4.commit).toHaveBeenCalledTimes(1);
  expect(ja4.cancel).not.toHaveBeenCalled();
});

test('cancels JA4 registration without waiting on a refused recovery start', async () => {
  const neverSettles = deferred<void>();
  const ja4 = registration({ commit: jest.fn(() => neverSettles.promise) });
  jest.mocked(startSignupJa4).mockReturnValue(ja4);
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    kind: 'recoverable',
    authority,
    retirement: 'expired',
  });
  jest.mocked(recoverBrowserAuthority).mockResolvedValue(undefined);

  expect((await start('POST')).status).toBe(503);
  expect(ja4.cancel).toHaveBeenCalledTimes(1);
  expect(ja4.commit).not.toHaveBeenCalled();
});

test('cancels JA4 registration without waiting on a refused continuation write', async () => {
  const neverSettles = deferred<void>();
  const ja4 = registration({ commit: jest.fn(() => neverSettles.promise) });
  jest.mocked(startSignupJa4).mockReturnValue(ja4);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'initial', authority });
  jest.mocked(storeBrowserContinuation).mockResolvedValue(false);

  expect((await start('GET')).status).toBe(429);
  expect(ja4.cancel).toHaveBeenCalledTimes(1);
  expect(ja4.commit).not.toHaveBeenCalled();
});

test('cancels JA4 registration when the authority write rejects', async () => {
  const ja4 = registration();
  jest.mocked(startSignupJa4).mockReturnValue(ja4);
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
  jest.mocked(createBrowserBindingWithContinuation).mockRejectedValue(new Error('insert failed'));

  expect((await start('GET')).status).toBe(503);
  expect(ja4.cancel).toHaveBeenCalledTimes(1);
  expect(ja4.commit).not.toHaveBeenCalled();
});

test('skips JA4 registration on a 503 unavailable start and a 429 rate limit', async () => {
  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'unbound' });
  jest.mocked(startBrowserSignIn).mockReturnValueOnce(null as never);
  expect((await start()).status).toBe(503);
  expect(startSignupJa4).not.toHaveBeenCalled();

  jest.mocked(readBrowserAuthority).mockResolvedValueOnce({ kind: 'unbound' });
  jest.mocked(startBrowserSignIn).mockReturnValueOnce(pending);
  jest.mocked(isUtsBrowserStartRateLimited).mockResolvedValueOnce(true);
  expect((await start()).status).toBe(429);
  expect(startSignupJa4).not.toHaveBeenCalled();
});
