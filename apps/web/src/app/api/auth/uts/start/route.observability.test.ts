import { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { startBrowserSignIn } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBindingWithContinuation,
  readBrowserAuthority,
  recoverBrowserAuthority,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getBrowserSessionStateWithAuthority } from '@kilocode/web-shared/lib/user/server';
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
  jest.mocked(startBrowserSignIn).mockReturnValue(pending);
});

afterEach(() => {
  errorSpy.mockRestore();
});

test('an unexpected authority exception is attributed without leaking request values', async () => {
  const failure = Object.assign(
    new Error(`callback=${callbackPath} reauth=${reauth} cookie=${sessionCookie} state=${state}`),
    {
      code: '57014',
      cause: new Error(`cause-state=${state}`),
      stack: `stack-callback=${callbackPath}`,
    }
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
  const [captured, options] = jest.mocked(captureException).mock.calls[0] ?? [];
  expect(captured).toBeInstanceOf(Error);
  expect(captured).not.toBe(failure);
  expect((captured as Error).name).toBe('Error');
  expect((captured as Error).message).toBe('UTS start failed: read_authority');
  expect((captured as Error).cause).toBeUndefined();
  expect(options).toEqual({
    tags: {
      route: '/api/auth/uts/start',
      operation: 'read_authority',
      errorCode: '57014',
    },
  });
  const forwarded = `${(captured as Error).stack ?? ''} ${JSON.stringify(captured)} ${JSON.stringify(options)}`;
  expect(forwarded).not.toContain(callbackPath);
  expect(forwarded).not.toContain(reauth);
  expect(forwarded).not.toContain(sessionCookie);
  expect(forwarded).not.toContain(state);
  expect(forwarded).not.toContain(failure.message);
  expect(forwarded).not.toContain(`cause-state=${state}`);
  expect(forwarded).not.toContain(`stack-callback=${callbackPath}`);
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
  const [captured, options] = jest.mocked(captureException).mock.calls[0] ?? [];
  expect(captured).toBeInstanceOf(Error);
  expect((captured as Error).message).toBe(`UTS start failed: ${operation}`);
  expect(options).toEqual({ tags: { route: '/api/auth/uts/start', operation } });
});

test.each([
  ['a non-Error throw', 'sensitive-string-throw', 'NonError'],
  [
    'a malformed error name',
    Object.assign(new Error('state leak'), {
      name: 'bad name state=sensitive',
      code: 'NOTSQL',
      cause: new Error(`callback=${callbackPath}`),
    }),
    'Error',
  ],
])('attributes %s with a bounded error name', async (_label, thrown, expectedName) => {
  jest.mocked(readBrowserAuthority).mockRejectedValue(thrown);

  await start();

  const events = errorEvents(errorSpy);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ errorName: expectedName });
  expect(events[0]).not.toHaveProperty('errorCode');
  const [captured, options] = jest.mocked(captureException).mock.calls[0] ?? [];
  expect(captured).toBeInstanceOf(Error);
  expect(captured).not.toBe(thrown);
  expect((captured as Error).name).toBe(expectedName);
  expect((captured as Error).message).toBe('UTS start failed: read_authority');
  expect((captured as Error).cause).toBeUndefined();
  expect(options).toEqual({
    tags: { route: '/api/auth/uts/start', operation: 'read_authority' },
  });
  const forwarded = `${(captured as Error).stack ?? ''} ${JSON.stringify(captured)} ${JSON.stringify(options)}`;
  expect(forwarded).not.toContain('sensitive-string-throw');
  expect(forwarded).not.toContain('state leak');
  expect(forwarded).not.toContain('bad name');
  expect(forwarded).not.toContain('state=sensitive');
  expect(forwarded).not.toContain('NOTSQL');
  expect(forwarded).not.toContain(callbackPath);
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
