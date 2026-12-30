jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(),
  getBrowserSessionStateWithAuthority: jest.fn(),
}));
jest.mock('@/lib/auth/firewall-rate-limit', () => ({
  checkFirewallRateLimit: jest.fn(async () => 'allowed'),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  startBrowserRecovery: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/signup-ja4', () => ({
  registerSignupJa4: jest.fn(async () => undefined),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => {
  const actual = jest.requireActual<typeof AuthorityModule>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  );
  return {
    ...actual,
    createBrowserBindingWithAuthority: jest.fn(async () => ({
      authority: {
        id: 'synthetic-initial-mode-authority',
        user_id: null,
        family: null,
        state: 'initial',
        generation: '00000000-0000-4000-8000-000000000001',
        binding_hash: 'a'.repeat(64),
        credential_hash: null,
        reservation_hash: null,
        reservation_action: null,
        reservation_expires_at: null,
        reservation_rotated: false,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        binding_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        last_end_hash: null,
      },
      cookie: 'kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax',
    })),
    readBrowserAuthority: jest.fn(),
    recoverBrowserAuthority: jest.fn(),
    staleBrowserAuthorityCookies: jest.fn(() => []),
    storeBrowserContinuation: jest.fn(),
    createBrowserBindingWithContinuation: jest.fn(async () => ({
      authority: {
        id: 'synthetic-initial-mode-authority',
        user_id: null,
        family: null,
        state: 'initial',
        generation: '00000000-0000-4000-8000-000000000001',
        binding_hash: 'a'.repeat(64),
        credential_hash: null,
        reservation_hash: null,
        reservation_action: null,
        reservation_expires_at: null,
        reservation_rotated: false,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        binding_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        last_end_hash: null,
      },
      cookie: 'kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax',
    })),
  };
});

import { NextRequest } from 'next/server';
import { getBrowserSessionStateWithAuthority } from '@kilocode/web-shared/lib/user/server';
import { startBrowserRecovery } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  createBrowserBindingWithContinuation,
  readBrowserAuthority,
  recoverBrowserAuthority,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as AuthorityModule from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { registerSignupJa4 } from '@kilocode/web-shared/lib/uts-bff/signup-ja4';
import { checkFirewallRateLimit } from '@/lib/auth/firewall-rate-limit';
import { GET, POST } from './route';

const state = jest.mocked(getBrowserSessionStateWithAuthority);
const store = jest.mocked(storeBrowserContinuation);
const createBinding = jest.mocked(createBrowserBindingWithContinuation);
const recoverWrite = jest.mocked(recoverBrowserAuthority);
const authority = jest.mocked(readBrowserAuthority);
const registerJa4 = jest.mocked(registerSignupJa4);
const recovery = jest.mocked(startBrowserRecovery);
const APP = 'http://localhost:3000';
const initialAuthority = {
  binding_hash: 'a'.repeat(64),
  generation: '00000000-0000-4000-8000-000000000001',
  state: 'initial' as const,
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

const prior = {
  UTS_BROWSER_SESSIONS: process.env.UTS_BROWSER_SESSIONS,
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};

beforeAll(() => {
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.VERCEL_ENV = 'development';
  delete process.env.VERCEL;
  delete process.env.VERCEL_TARGET_ENV;
});

afterAll(() => {
  if (prior.UTS_BROWSER_SESSIONS === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = prior.UTS_BROWSER_SESSIONS;
  if (prior.VERCEL === '1') process.env.VERCEL = '1';
  else delete process.env.VERCEL;
  if (prior.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = prior.VERCEL_ENV;
  if (prior.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = prior.VERCEL_TARGET_ENV;
});

beforeEach(() => {
  state.mockReset();
  state.mockResolvedValue({ state: { status: 'signed_out' } });
  store.mockReset();
  createBinding.mockClear();
  recoverWrite.mockReset();
  authority.mockReset();
  authority.mockResolvedValue({ kind: 'unbound' });
  registerJa4.mockReset();
  registerJa4.mockResolvedValue(undefined);
  recovery.mockReset();
});

function start(path = '/api/auth/uts/start?callbackPath=%2Fprofile', cookie?: string) {
  return new NextRequest(`${APP}${path}`, {
    headers: {
      host: 'localhost:3000',
      'sec-fetch-site': 'same-origin',
      ...(cookie === undefined ? {} : { cookie }),
    },
  });
}

describe('start liveness', () => {
  test('a signed-in browser redirects to the app without writes', async () => {
    state.mockResolvedValue({
      state: {
        status: 'signed_in',
        family: 'nextauth',
        expires: new Date(Date.now() + 60_000).toISOString(),
        isNewUser: false,
      },
    });
    const response = await GET(
      start('/api/auth/uts/start?callbackPath=%2Fprofile', 'kilo-web-session=handle')
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${APP}/profile`);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('the former internal opt-in never converts a signed-in browser', async () => {
    state.mockResolvedValue({
      state: {
        status: 'signed_in',
        family: 'nextauth',
        expires: new Date(Date.now() + 60_000).toISOString(),
        isNewUser: false,
      },
    });
    const response = await GET(
      start('/api/auth/uts/start?callbackPath=%2Fprofile&entry=internal', 'kilo-web-session=handle')
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(`${APP}/profile`);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(store).not.toHaveBeenCalled();
  });

  test('an unavailable read answers the styled retry page with Retry-After and no writes', async () => {
    state.mockResolvedValue({ state: { status: 'unavailable', retryAfterSeconds: 9 } });
    const response = await GET(start(undefined, 'kilo-web-session=handle'));
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('9');
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await response.text();
    expect(html).toContain('Could not check your sign-in');
    expect(html).toContain('Wait 9 seconds, then try again.');
    expect(html).toContain('href="/api/auth/uts/start?callbackPath=%2Fprofile"');
    expect(html).toContain('href="/"');
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a POST liveness failure retries by POST, not by GET link', async () => {
    state.mockResolvedValue({ state: { status: 'unavailable', retryAfterSeconds: 9 } });
    const response = await POST(
      new NextRequest(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, {
        method: 'POST',
        headers: {
          host: 'localhost:3000',
          origin: APP,
          'sec-fetch-site': 'same-origin',
          cookie: 'kilo-web-session=handle',
        },
      })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('9');
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    expect(response.headers.get('content-security-policy')).toContain(`form-action 'self' ${APP};`);
    const html = await response.text();
    expect(html).toContain('Could not check your sign-in');
    expect(html).toContain(
      `<form method="post" action="${APP}/api/auth/uts/start?callbackPath=%2Fprofile">`
    );
    expect(html).toContain('>Try again</button>');
  });

  test('competing sign-ins answer the reset page, not a retry that cannot resolve them', async () => {
    state.mockResolvedValue({
      state: { status: 'unavailable', retryAfterSeconds: null },
      authorityRead: { kind: 'unavailable', competing: true },
    });
    const response = await GET(start(undefined, 'kilo-web-session=handle'));
    expect(response.status).toBe(503);
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    expect(response.headers.get('content-security-policy')).toContain(`form-action 'self' ${APP};`);
    const html = await response.text();
    expect(html).toContain(`<form method="post" action="${APP}/api/auth/uts/reset-browser">`);
    expect(html).not.toContain('Try again');
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(authority).not.toHaveBeenCalled();
  });

  test('a competing authority read without a session cookie answers the reset page', async () => {
    authority.mockResolvedValue({ kind: 'unavailable', competing: true });
    const response = await GET(start());
    expect(response.status).toBe(503);
    const html = await response.text();
    expect(html).toContain(`<form method="post" action="${APP}/api/auth/uts/reset-browser">`);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(store).not.toHaveBeenCalled();
    expect(createBinding).not.toHaveBeenCalled();
  });

  test('a signed-out browser starts a flow with its binding in the same request', async () => {
    const response = await GET(start(undefined, 'kilo-web-session=handle'));
    expect(response.status).toBe(303);
    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toContain('kilo-web-tx-');
    expect(cookies[1]).toContain('kilo-web-binding-test=binding');
  });

  function trustedStart(cookie?: string) {
    return new NextRequest(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, {
      headers: {
        host: 'localhost:3000',
        'sec-fetch-site': 'same-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'sec-fetch-user': '?1',
        referer: 'https://kilo.ai/pricing',
        ...(cookie === undefined ? {} : { cookie }),
      },
    });
  }

  test('a recoverable authority on a trusted GET continues through the same-origin form', async () => {
    authority.mockResolvedValue({
      kind: 'recoverable',
      authority: {} as never,
      retirement: 'expired',
    } as never);
    const response = await GET(trustedStart('kilo-web-authority-old=handle'));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('Finish signing in from this page.');
    expect(html).toContain('method="post"');
  });

  test('a trusted GET mints the binding and starts the flow in one request', async () => {
    authority.mockResolvedValue({ kind: 'unbound' });
    const response = await GET(trustedStart());
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.pathname).toBe('/authorize');
    const setCookies = response.headers.getSetCookie();
    expect(setCookies).toHaveLength(2);
    expect(setCookies[0]).toMatch(/^kilo-web-tx-/);
    expect(setCookies[1]).toContain('kilo-web-binding-test=binding');
    // A fresh binding and its continuation are created atomically, not stored afterwards.
    expect(store).not.toHaveBeenCalled();
    expect(createBinding).toHaveBeenCalledTimes(1);
    expect(createBinding.mock.calls[0]?.[1]).toBe(location.searchParams.get('state'));
    expect(createBinding.mock.calls[0]?.[2]).toBe(600);
  });

  test('returns 429 before DB insert when uts-browser-start is limited, and fails open on unavailable', async () => {
    authority.mockResolvedValueOnce({ kind: 'unbound' });
    jest.mocked(checkFirewallRateLimit).mockResolvedValueOnce('limited');
    const limited = await GET(trustedStart());
    expect(limited.status).toBe(429);
    expect(createBinding).not.toHaveBeenCalled();
    expect(registerJa4).not.toHaveBeenCalled();

    authority.mockResolvedValueOnce({ kind: 'unbound' });
    jest.mocked(checkFirewallRateLimit).mockResolvedValueOnce('unavailable');
    const failedOpen = await GET(trustedStart());
    expect(failedOpen.status).toBe(303);
    expect(createBinding).toHaveBeenCalledTimes(1);
  });

  test('returns 429 when storeBrowserContinuation rejects at the uts_start live cap', async () => {
    authority.mockResolvedValueOnce({
      kind: 'initial',
      authority: initialAuthority,
    });
    store.mockResolvedValueOnce(false);
    let admitted: Promise<boolean> | undefined;
    registerJa4.mockImplementationOnce(async (_request, _location, _setup, options) => {
      admitted = options?.admitted;
    });
    const response = await GET(trustedStart());
    expect(response.status).toBe(429);
    expect(store).toHaveBeenCalledTimes(1);
    expect(registerJa4).toHaveBeenCalledTimes(1);
    await expect(admitted).resolves.toBe(false);
  });

  test('refuses JA4 admission on failed recovery writes and thrown binding writes', async () => {
    authority.mockResolvedValueOnce({
      kind: 'recoverable',
      authority: initialAuthority,
      retirement: 'expired',
    });
    recovery.mockResolvedValueOnce({
      state: 's'.repeat(43),
      location: `https://issuer.example.test/authorize?state=${'s'.repeat(43)}`,
      setCookie: 'kilo-web-tx-test=transaction-cookie; Path=/; HttpOnly; SameSite=Lax',
    });
    recoverWrite.mockResolvedValueOnce(undefined);
    let admitted: Promise<boolean> | undefined;
    registerJa4.mockImplementationOnce(async (_request, _location, _setup, options) => {
      admitted = options?.admitted;
    });
    const recovered = await POST(
      new NextRequest(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, {
        method: 'POST',
        headers: {
          host: 'localhost:3000',
          origin: APP,
          'sec-fetch-site': 'same-origin',
        },
      })
    );
    expect(recovered.status).toBe(503);
    await expect(admitted).resolves.toBe(false);

    authority.mockResolvedValueOnce({ kind: 'unbound' });
    createBinding.mockRejectedValueOnce(new Error('db unavailable'));
    let failedAdmitted: Promise<boolean> | undefined;
    registerJa4.mockImplementationOnce(async (_request, _location, _setup, options) => {
      failedAdmitted = options?.admitted;
    });
    const failed = await GET(trustedStart());
    expect(failed.status).toBe(503);
    await expect(failedAdmitted).resolves.toBe(false);
  });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(res => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function flushEventLoop() {
    return new Promise<void>(resolve => setImmediate(resolve));
  }

  async function expectOverlap(options: {
    readonly dbWrite: jest.Mock;
    readonly dbResult: unknown;
    readonly request: () => NextRequest;
    readonly arrange: () => void;
    readonly expectedStatus?: number;
  }) {
    const dbDeferred = deferred<unknown>();
    const registerDeferred = deferred<void>();
    const dbStarted = deferred<void>();
    let registerCalls = 0;
    options.arrange();
    options.dbWrite.mockImplementationOnce(() => {
      dbStarted.resolve(undefined);
      return dbDeferred.promise;
    });
    registerJa4.mockImplementationOnce(() => {
      registerCalls++;
      return registerDeferred.promise;
    });
    let settled = false;
    const request = options.request();
    const responsePromise = (request.method === 'POST' ? POST : GET)(request);
    void responsePromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    await dbStarted.promise;
    await flushEventLoop();
    // The JA4 registration must already be in flight while the DB write is still pending.
    expect(registerCalls).toBe(1);
    expect(settled).toBe(false);

    dbDeferred.resolve(options.dbResult);
    await flushEventLoop();
    // The response must wait for the JA4 registration to settle as well.
    expect(settled).toBe(false);

    expect(registerJa4).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ admitted: expect.any(Promise) })
    );
    registerDeferred.resolve(undefined);
    const response = await responsePromise;
    expect(response.status).toBe(options.expectedStatus ?? 303);
    expect(registerJa4).toHaveBeenCalledTimes(1);
    const registeredLocation = registerJa4.mock.calls[0]?.[1];
    if (options.expectedStatus === 200) {
      const html = await response.text();
      const match = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(html);
      expect(match?.[1].replaceAll('&amp;', '&')).toBe(registeredLocation);
    } else {
      expect(registeredLocation).toBe(response.headers.get('location'));
    }
  }

  const overlapCases: Array<{
    readonly name: string;
    readonly dbWrite: jest.Mock;
    readonly dbResult: unknown;
    readonly request: () => NextRequest;
    readonly arrange: () => void;
    readonly expectedStatus?: number;
  }> = [
    {
      name: 'create_binding',
      dbWrite: createBinding,
      dbResult: {
        cookie: 'kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax',
      },
      request: () => trustedStart(),
      arrange: () => {
        authority.mockResolvedValueOnce({ kind: 'unbound' });
      },
    },
    {
      name: 'store_continuation',
      dbWrite: store,
      dbResult: true,
      request: () => trustedStart(),
      arrange: () => {
        authority.mockResolvedValueOnce({ kind: 'initial', authority: initialAuthority });
      },
    },
    {
      name: 'recover_authority',
      dbWrite: recoverWrite,
      dbResult: { setCookies: [] },
      request: () =>
        new NextRequest(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, {
          method: 'POST',
          headers: {
            host: 'localhost:3000',
            origin: APP,
            'sec-fetch-site': 'same-origin',
          },
        }),
      arrange: () => {
        authority.mockResolvedValueOnce({
          kind: 'recoverable',
          authority: initialAuthority,
          retirement: 'expired',
        });
        recovery.mockResolvedValueOnce({
          state: 's'.repeat(43),
          location: `https://issuer.example.test/authorize?state=${'s'.repeat(43)}`,
          setCookie: 'kilo-web-tx-test=transaction-cookie; Path=/; HttpOnly; SameSite=Lax',
        });
      },
      expectedStatus: 200,
    },
  ];

  test.each(overlapCases)(
    'overlaps JA4 registration with the $name authority write',
    async options => {
      await expectOverlap(options);
    }
  );
});
