const mockNextAuthHttpHandler = jest.fn<Promise<Response>, [NextRequest, unknown]>();

jest.mock('@/lib/user/next-auth-options', () => ({
  nextAuthHttpHandler: (...args: [NextRequest, unknown]) => mockNextAuthHttpHandler(...args),
}));

const mockGetBrowserSessionState = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getBrowserSessionState: () => mockGetBrowserSessionState(),
}));

jest.mock('@/lib/auth/auth-audit', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/auth/auth-audit'),
  recordAuthEvent: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
  reserveBrowserAuthority: jest.fn(),
  releaseBrowserAuthority: jest.fn(),
  storeBrowserContinuation: jest.fn(),
}));

import { NextRequest } from 'next/server';
import { claimWebSignInDevice } from '@/lib/auth/web-sign-in-device';
import {
  legacyBrowserAttempt,
  parkLegacyBrowserVerification,
} from '@/lib/auth/legacy-browser-attempt';
import {
  readBrowserAuthority,
  releaseBrowserAuthority,
  reserveBrowserAuthority,
  storeBrowserContinuation,
  type BrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { GET, POST } from './route';

const originalUtsEnvironment = {
  vercelEnv: process.env.VERCEL_ENV,
  vercelTarget: process.env.VERCEL_TARGET_ENV,
};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockNextAuthHttpHandler.mockResolvedValue(new Response(null, { status: 200 }));
});

describe('GET /api/auth/[...nextauth]', () => {
  test.each<[string, string[]]>([
    ['callback/email', ['callback', 'email']],
    ['callback/passkey', ['callback', 'passkey']],
    ['callback/email/', ['callback', 'email']],
    ['callback/passkey/', ['callback', 'passkey']],
    ['%63allback/%65mail', ['callback', 'email']],
    ['%63allback/%70asskey', ['callback', 'passkey']],
    ['callback/email/extra', ['callback', 'email', 'extra']],
    ['callback/passkey/extra', ['callback', 'passkey', 'extra']],
  ])('rejects unsupported credentials callback %s', async (path, nextauth) => {
    mockNextAuthHttpHandler.mockResolvedValue(
      new Response('Callback for provider type credentials not supported', { status: 500 })
    );
    const request = new NextRequest(
      `https://app.kilo.ai/api/auth/${path}?code=invalid-code&state=invalid-state`
    );
    const context = { params: Promise.resolve({ nextauth }) };

    const response = await GET(request, context);

    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test.each<[string, string[]]>([
    ['callback/google', ['callback', 'google']],
    ['callback/github', ['callback', 'github']],
    ['callback/unknown', ['callback', 'unknown']],
    ['callback/email-other', ['callback', 'email-other']],
    ['callback/passkey-other', ['callback', 'passkey-other']],
    ['signin/email', ['signin', 'email']],
    ['signin/passkey', ['signin', 'passkey']],
    ['session', ['session']],
  ])('delegates allowed GET route %s to NextAuth', async (path, nextauth) => {
    // The legacy NextAuth path is what a non-serving deployment keeps.
    jest.replaceProperty(process, 'env', { ...process.env, VERCEL_TARGET_ENV: 'preview' });
    const request = new NextRequest(`https://app.kilo.ai/api/auth/${path}`);
    const context = { params: Promise.resolve({ nextauth }) };
    const nextAuthResponse = new Response(null, { status: 302 });
    mockNextAuthHttpHandler.mockResolvedValue(nextAuthResponse);

    const response = await GET(request, context);

    expect(response).toBe(nextAuthResponse);
    expect(mockNextAuthHttpHandler).toHaveBeenCalledTimes(1);
    expect(mockNextAuthHttpHandler).toHaveBeenCalledWith(request, context);
    jest.restoreAllMocks();
  });

  test('preserves genuine OAuth callback errors', async () => {
    const request = new NextRequest('https://app.kilo.ai/api/auth/callback/google');
    const context = { params: Promise.resolve({ nextauth: ['callback', 'google'] }) };
    const nextAuthResponse = new Response('OAuth callback failed', { status: 500 });
    mockNextAuthHttpHandler.mockResolvedValue(nextAuthResponse);

    const response = await GET(request, context);

    expect(response).toBe(nextAuthResponse);
    expect(response.status).toBe(500);
    expect(response.headers.has('Allow')).toBe(false);
  });

  test('preserves GitHub issuer normalization and OAuth state', async () => {
    const request = new NextRequest(
      'https://app.kilo.ai/api/auth/callback/github?code=oauth-code&state=oauth-state&iss=https://github.com/login/oauth'
    );
    const context = { params: Promise.resolve({ nextauth: ['callback', 'github'] }) };

    await GET(request, context);

    expect(mockNextAuthHttpHandler).toHaveBeenCalledTimes(1);
    const [forwardedRequest, forwardedContext] = mockNextAuthHttpHandler.mock.calls[0];
    expect(forwardedRequest.nextUrl.pathname).toBe('/api/auth/callback/github');
    expect(forwardedRequest.nextUrl.searchParams.has('iss')).toBe(false);
    expect(forwardedRequest.nextUrl.searchParams.get('code')).toBe('oauth-code');
    expect(forwardedRequest.nextUrl.searchParams.get('state')).toBe('oauth-state');
    expect(forwardedContext).toBe(context);
    expect(request.nextUrl.searchParams.has('iss')).toBe(true);
  });
});

describe('session reads where UTS browser sessions are on', () => {
  const context = { params: Promise.resolve({ nextauth: ['session'] }) };

  beforeEach(() => {
    // The pinned process env carries VERCEL_ENV=development; the fixture owns the exact
    // deployment labels its assertions exercise and restores the originals afterwards.
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
  });

  afterEach(() => {
    restoreEnv('VERCEL_ENV', originalUtsEnvironment.vercelEnv);
    restoreEnv('VERCEL_TARGET_ENV', originalUtsEnvironment.vercelTarget);
  });

  test.each([GET, POST])(
    'answer the server-decided session without NextAuth or a cookie',
    async method => {
      const status = {
        status: 'signed_in',
        family: 'uts',
        expires: '2026-12-27T00:00:00.000Z',
      };
      mockGetBrowserSessionState.mockResolvedValue({
        ...status,
        session: { user: { id: 'u1', email: 'person@example.com' } },
      });

      const response = await method(
        new NextRequest('https://app.kilo.ai/api/auth/session'),
        context
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(status);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
    }
  );

  test('a signed-out browser gets an empty session, and an unchecked one a 503', async () => {
    mockGetBrowserSessionState.mockResolvedValue({ status: 'ended', retirement: 'pending' });
    const ended = await GET(new NextRequest('https://app.kilo.ai/api/auth/session'), context);
    expect(await ended.json()).toEqual({});

    mockGetBrowserSessionState.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: 7 });
    const unchecked = await GET(new NextRequest('https://app.kilo.ai/api/auth/session'), context);
    expect(unchecked.status).toBe(503);
    expect(unchecked.headers.get('Retry-After')).toBe('7');
    expect(unchecked.headers.getSetCookie()).toEqual([]);
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test('an unexpected unscoped callback issues no state, device or session cookies', async () => {
    const headers = new Headers({ location: '/users/after-sign-in' });
    headers.append('set-cookie', 'next-auth.session-token=fixture; Path=/; HttpOnly');
    headers.append('set-cookie', 'next-auth.state=; Path=/; Max-Age=0; HttpOnly');
    headers.append('set-cookie', 'kilo-device=fixture; Path=/; HttpOnly');
    mockNextAuthHttpHandler.mockResolvedValue(new Response(null, { status: 302, headers }));

    const response = await GET(
      new NextRequest('http://localhost:3000/api/auth/callback/google', {
        headers: { cookie: 'kilo-web-session=fixture' },
      }),
      { params: Promise.resolve({ nextauth: ['callback', 'google'] }) }
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('retry-after')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get('location')).toBeNull();
    expect(mockGetBrowserSessionState).not.toHaveBeenCalled();
  });

  test('an unguarded provider-list read still goes to NextAuth', async () => {
    const request = new NextRequest('https://app.kilo.ai/api/auth/providers');
    const signInContext = { params: Promise.resolve({ nextauth: ['providers'] }) };

    await GET(request, signInContext);

    expect(mockGetBrowserSessionState).not.toHaveBeenCalled();
    expect(mockNextAuthHttpHandler).toHaveBeenCalledWith(request, signInContext);
  });
});

test('a non-serving deployment binding-only discovery does not renew or fall back to an old unscoped session', async () => {
  jest.replaceProperty(process, 'env', { ...process.env, VERCEL_TARGET_ENV: 'preview' });
  try {
    jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unavailable' });
    const cookie = 'kilo-web-binding-fixture=fixture; next-auth.session-token=old';
    const response = await GET(
      new NextRequest('https://app.kilo.ai/api/auth/session', { headers: { cookie } }),
      { params: Promise.resolve({ nextauth: ['session'] }) }
    );
    expect(await response.json()).toEqual({ browserAuthority: 'scoped' });
    expect(response.headers.getSetCookie()).toEqual([]);
    const signout = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: { cookie },
      }),
      { params: Promise.resolve({ nextauth: ['signout'] }) }
    );
    expect(signout.status).toBe(409);
    expect(signout.headers.getSetCookie()).toEqual([]);
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  } finally {
    jest.restoreAllMocks();
  }
});

test('a non-serving deployment only parks a fresh verified email callback on the original ended authority', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'preview',
  });
  const app = 'https://app.kilo.ai';
  const context = { params: Promise.resolve({ nextauth: ['callback', 'email'] }) };
  const call = (origin: string) =>
    POST(
      new NextRequest(`${app}/api/auth/callback/email`, {
        method: 'POST',
        headers: {
          origin,
          cookie: '__Host-kilo-web-binding-fixture=fixture; next-auth.session-token=older',
        },
        body: new URLSearchParams({ csrfToken: 'fixture', token: 'synthetic' }),
      }),
      context
    );
  const original: BrowserAuthority = {
    binding_hash: 'fixture-binding',
    generation: 'ca9727c1-536f-406b-89ef-f26d8fc31d60',
    state: 'ended',
    expires_at: '2099-01-01T00:00:00Z',
    binding_expires_at: '2099-01-01T00:00:00Z',
    family: null,
    credential_hash: null,
    user_id: null,
    last_end_hash: null,
    reservation_hash: null,
    reservation_action: null,
    reservation_rotated: false,
    reservation_expires_at: null,
  };
  try {
    jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unavailable' });
    expect((await call(app)).status).toBe(503);
    jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'ended', authority: original });
    expect((await call('https://other.example')).status).toBe(503);
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();

    jest.mocked(reserveBrowserAuthority).mockResolvedValue(true);
    jest.mocked(releaseBrowserAuthority).mockResolvedValue(undefined);
    jest.mocked(storeBrowserContinuation).mockResolvedValue(undefined);
    mockNextAuthHttpHandler.mockImplementationOnce(async () => {
      expect(legacyBrowserAttempt()).toMatchObject({ mode: 'reauth', original });
      const location = await parkLegacyBrowserVerification(
        {
          account: {
            provider: 'email',
            provider_account_id: 'verified-account',
            google_user_email: 'fixture@gmail.com',
            google_user_name: 'Fixture',
            google_user_image_url: '',
            hosted_domain: null,
          },
          returnPath: '/profile',
          verifiedEmail: true,
          githubMailboxProof: null,
        },
        null,
        'current-verified-account'
      );
      return new Response(null, { status: 302, headers: { location: location ?? '/refused' } });
    });
    const result = await call(app);
    expect(result.status).toBe(302);
    expect(result.headers.get('location')).toContain('/users/sign_in/finish?attempt=');
    expect(result.headers.getSetCookie()).toEqual([
      expect.stringContaining(`__Host-kilo-web-sign-in-proof-${original.generation}-`),
    ]);
    expect(storeBrowserContinuation).toHaveBeenCalledWith(
      expect.any(String),
      original,
      expect.objectContaining({
        kind: 'legacy_sign_in',
        user_id: 'current-verified-account',
        facts: expect.objectContaining({ scopedReauth: true }),
      })
    );
    expect(mockGetBrowserSessionState).not.toHaveBeenCalled();
  } finally {
    jest.restoreAllMocks();
  }
});

describe('POST /api/auth/[...nextauth]', () => {
  beforeEach(() => {
    // A one-shot implementation left by an earlier route test must never answer this delegation,
    // and the legacy NextAuth path is what a non-serving deployment keeps.
    mockNextAuthHttpHandler.mockReset();
    jest.replaceProperty(process, 'env', { ...process.env, VERCEL_TARGET_ENV: 'preview' });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each(['email', 'passkey'])('delegates credentials callback %s unchanged', async provider => {
    const request = new NextRequest(`https://app.kilo.ai/api/auth/callback/${provider}`, {
      method: 'POST',
      body: new URLSearchParams({
        csrfToken: 'test-csrf',
        token: 'test-token',
        ticket: 'test-ticket',
      }),
    });
    const context = { params: Promise.resolve({ nextauth: ['callback', provider] }) };
    const nextAuthResponse = new Response(null, { status: 302 });
    mockNextAuthHttpHandler.mockResolvedValue(nextAuthResponse);

    const response = await POST(request, context);

    expect(response).toBe(nextAuthResponse);
    expect(mockNextAuthHttpHandler).toHaveBeenCalledTimes(1);
    expect(mockNextAuthHttpHandler).toHaveBeenCalledWith(request, context);
    expect(await request.text()).toBe('csrfToken=test-csrf&token=test-token&ticket=test-ticket');
  });
});

describe('browser device cookie', () => {
  const context = { params: Promise.resolve({ nextauth: ['callback', 'google'] }) };
  const existingSecret = 'A'.repeat(43);

  function signInRequest(cookie?: string) {
    return new NextRequest('https://app.kilo.ai/api/auth/callback/google?code=c&state=s', {
      headers: cookie ? { cookie } : {},
    });
  }

  /** A NextAuth handler that completes a sign-in, as the `jwt` callback does. */
  function completeSignIn(headers: HeadersInit = {}) {
    let claimed: ReturnType<typeof claimWebSignInDevice> = null;
    mockNextAuthHttpHandler.mockImplementation(async () => {
      claimed = claimWebSignInDevice();
      const response = new Headers(headers);
      if (!response.has('set-cookie'))
        response.append('set-cookie', 'next-auth.session-token=synthetic; Path=/; HttpOnly');
      response.set('Location', 'https://app.kilo.ai/users/after-sign-in');
      return new Response(null, { status: 302, headers: response });
    });
    return () => claimed;
  }

  test('a sign-in sets the cookie whose value the detection recorded', async () => {
    const claimed = completeSignIn();

    const response = await GET(signInRequest(), context);

    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('https://app.kilo.ai/users/after-sign-in');
    const setCookie =
      response.headers.getSetCookie().find(value => value.startsWith('__Host-kilo-device=')) ?? '';
    const value = /__Host-kilo-device=([^;]+)/.exec(setCookie)?.[1];
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(claimed()?.device).toEqual({ kind: 'browser_cookie', secret: value });
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/Secure/i);
    expect(setCookie).toMatch(/SameSite=None/);
    expect(setCookie).toMatch(/Path=\//);
    expect(setCookie).toMatch(/Max-Age=34560000/);
  });

  test('a sign-in keeps the browser cookie it already holds', async () => {
    const claimed = completeSignIn();

    const response = await GET(signInRequest(`__Host-kilo-device=${existingSecret}`), context);

    expect(claimed()?.device).toEqual({ kind: 'browser_cookie', secret: existingSecret });
    expect(response.headers.get('set-cookie')).toContain(`__Host-kilo-device=${existingSecret}`);
  });

  test("Apple's cross-site form POST callback keeps the browser cookie", async () => {
    const claimed = completeSignIn();
    const request = new NextRequest('https://app.kilo.ai/api/auth/callback/apple', {
      method: 'POST',
      headers: {
        cookie: `__Host-kilo-device=${existingSecret}`,
        'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://appleid.apple.com',
      },
      body: new URLSearchParams({ code: 'c', state: 's' }),
    });

    const response = await POST(request, {
      params: Promise.resolve({ nextauth: ['callback', 'apple'] }),
    });

    expect(claimed()?.device).toEqual({ kind: 'browser_cookie', secret: existingSecret });
    const deviceCookies = response.headers
      .getSetCookie()
      .filter(cookie => cookie.startsWith('__Host-kilo-device='));
    expect(deviceCookies).toHaveLength(1);
    expect(/^__Host-kilo-device=([^;]+)/.exec(deviceCookies[0] ?? '')?.[1]).toBe(existingSecret);
  });

  test("NextAuth's own Set-Cookie headers pass through byte for byte", async () => {
    const sessionToken =
      '__Secure-next-auth.session-token=fake-session-token.part-2; Path=/; Expires=Fri, 25 Dec 2026 12:00:00 GMT; HttpOnly; Secure; SameSite=Lax';
    const clearedState =
      '__Secure-next-auth.state=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned';
    const headers = new Headers({ 'x-nextauth': 'kept' });
    headers.append('set-cookie', sessionToken);
    headers.append('set-cookie', clearedState);
    completeSignIn(headers);

    const response = await GET(signInRequest(), context);

    expect(response.status).toBe(302);
    expect(response.headers.get('x-nextauth')).toBe('kept');
    const setCookies = response.headers.getSetCookie();
    expect(setCookies).toHaveLength(3);
    expect(setCookies[0]).toBe(sessionToken);
    expect(setCookies[1]).toBe(clearedState);
    expect(setCookies[2]).toMatch(/^__Host-kilo-device=[A-Za-z0-9_-]{43}; /);
  });

  test('a malformed cookie is replaced', async () => {
    const claimed = completeSignIn();

    await GET(signInRequest('__Host-kilo-device=short'), context);

    const device = claimed()?.device;
    expect(device?.kind === 'browser_cookie' && device.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test('a claimed device is not appended if the final response never issues a session', async () => {
    mockNextAuthHttpHandler.mockImplementation(async () => {
      claimWebSignInDevice();
      return new Response(null, { status: 503 });
    });
    const response = await GET(signInRequest(), context);
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a request that signs nobody in leaves the cookie alone', async () => {
    const nextAuthResponse = new Response(null, { status: 200 });
    mockNextAuthHttpHandler.mockResolvedValue(nextAuthResponse);

    const response = await GET(signInRequest(), context);

    expect(response).toBe(nextAuthResponse);
    expect(response.headers.get('set-cookie')).toBeNull();
  });
});
