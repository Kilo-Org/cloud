const mockNextAuthHttpHandler = jest.fn<Promise<Response>, [NextRequest, unknown]>();

jest.mock('@/lib/user/next-auth-options', () => ({
  nextAuthHttpHandler: (...args: [NextRequest, unknown]) => mockNextAuthHttpHandler(...args),
}));

jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  readNextAuthSecret: jest.fn(async () => 'nextauth-proof-test-secret'),
}));

const mockWithLegacyBrowserAttempt = jest.fn<
  Promise<Response>,
  Parameters<typeof WithLegacyBrowserAttempt>
>();

jest.mock('@/lib/auth/legacy-browser-attempt', () => ({
  ...jest.requireActual('@/lib/auth/legacy-browser-attempt'),
  withLegacyBrowserAttempt: (...args: Parameters<typeof WithLegacyBrowserAttempt>) =>
    mockWithLegacyBrowserAttempt(...args),
}));

const mockPeekAccountLinkingSession = jest.fn();

jest.mock('@/lib/account-linking-session', () => ({
  ...jest.requireActual('@/lib/account-linking-session'),
  peekAccountLinkingSession: () => mockPeekAccountLinkingSession(),
}));

const mockRevokeLocalWebSession = jest.fn<Promise<boolean>, [string, string]>();

jest.mock('@/lib/auth/revoke-local-web-session', () => ({
  revokeLocalWebSession: (...args: [string, string]) => mockRevokeLocalWebSession(...args),
}));

const mockRevokeWebSessions = jest.fn();
const mockGetBrowserSessionState = jest.fn();
const mockReadBrowserAuthority = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getBrowserSessionState: () => mockGetBrowserSessionState(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: (...args: unknown[]) => mockReadBrowserAuthority(...args),
}));

let mockBrowserSessionSetupFault: Error | null = null;

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual<typeof BrowserSessionModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  );
  return {
    ...actual,
    browserSessionSetup: (...args: Parameters<typeof actual.browserSessionSetup>) => {
      if (mockBrowserSessionSetupFault !== null) throw mockBrowserSessionSetupFault;
      return actual.browserSessionSetup(...args);
    },
  };
});

jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/web-session-revocation'),
  revokeWebSessions: (...args: unknown[]) => mockRevokeWebSessions(...args),
}));

import { NextRequest } from 'next/server';
import { encode } from 'next-auth/jwt';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import type * as BrowserSessionModule from '@kilocode/web-shared/lib/uts-bff/browser-session';
import type { withLegacyBrowserAttempt as WithLegacyBrowserAttempt } from '@/lib/auth/legacy-browser-attempt';
import {
  AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE,
  claimAfterSignInAttributionProofUser,
  verifyAfterSignInAttributionProof,
} from '@/lib/auth/after-sign-in-attribution-proof';
import { GET, POST } from './route';

const SERVING_ENV = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' } as const;

function servingDeployment() {
  delete process.env.VERCEL;
  Object.assign(process.env, SERVING_ENV);
}

const context = (nextauth: string[]) => ({ params: Promise.resolve({ nextauth }) });

beforeEach(() => {
  jest.clearAllMocks();
  servingDeployment();
  mockNextAuthHttpHandler.mockResolvedValue(new Response(null, { status: 200 }));
  mockWithLegacyBrowserAttempt.mockImplementation(
    jest.requireActual<{ withLegacyBrowserAttempt: typeof WithLegacyBrowserAttempt }>(
      '@/lib/auth/legacy-browser-attempt'
    ).withLegacyBrowserAttempt
  );
  mockGetBrowserSessionState.mockResolvedValue({ status: 'signed_out' });
  mockReadBrowserAuthority.mockReset().mockResolvedValue({ kind: 'initial' });
  mockPeekAccountLinkingSession.mockReset().mockResolvedValue(null);
  mockRevokeLocalWebSession.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  mockBrowserSessionSetupFault = null;
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
});

describe('GET /api/auth/[...nextauth]', () => {
  test.each([
    [
      'a serving deployment',
      { VERCEL: undefined, VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' } as const,
    ],
    [
      'an unregistered Vercel preview deployment',
      { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' } as const,
    ],
  ])('refuses extra session path segments on %s', async (_case, env) => {
    const replaced = jest.replaceProperty(process, 'env', {
      ...process.env,
      ...env,
    });
    try {
      const request = new NextRequest('https://app.kilo.ai/api/auth/session/extra');
      const response = await GET(request, context(['session', 'extra']));

      expect(response.status).toBe(404);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
      expect(mockGetBrowserSessionState).not.toHaveBeenCalled();
    } finally {
      replaced.restore();
    }
  });

  test.each([GET, POST])('answers 404 to the retired Factory approval auth path', async method => {
    const request = new NextRequest('https://app.kilo.ai/api/auth/factory/workflow-approval', {
      method: method === GET ? 'GET' : 'POST',
    });
    const response = await method(request, context(['factory', 'workflow-approval']));

    expect(response.status).toBe(404);
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test.each([
    [
      'on a preview deployment',
      { VERCEL: undefined, VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' } as const,
    ],
    [
      'on an unregistered Vercel preview deployment',
      { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' } as const,
    ],
  ])('every NextAuth action is served by NextAuth as before when %s', async (_case, env) => {
    const replaced = jest.replaceProperty(process, 'env', { ...process.env, ...env });
    try {
      for (const path of ['signin/google', 'callback/google?code=x&state=y', 'session', 'csrf']) {
        const response = await GET(
          new NextRequest(`https://app.kilo.ai/api/auth/${path}`),
          context(path.split('?')[0].split('/'))
        );
        expect(response.status).toBe(200);
      }
      const signIn = await POST(
        new NextRequest('https://app.kilo.ai/api/auth/signin/google', {
          method: 'POST',
          headers: { origin: 'https://app.kilo.ai' },
          body: new URLSearchParams({ callbackUrl: '/profile' }),
        }),
        context(['signin', 'google'])
      );
      expect(signIn.status).toBe(200);
      expect(mockNextAuthHttpHandler).toHaveBeenCalledTimes(5);
      expect(mockGetBrowserSessionState).not.toHaveBeenCalled();
    } finally {
      replaced.restore();
    }
  });

  test('callback wrapper adds X-Frame-Options DENY and Referrer-Policy no-referrer while keeping Set-Cookie on NextAuth responses', async () => {
    const replaced = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    mockNextAuthHttpHandler.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: {
          location: 'https://app.kilo.ai/profile',
          'set-cookie': 'next-auth.session-token=fixture; Path=/; HttpOnly',
        },
      })
    );
    try {
      const response = await GET(
        new NextRequest('https://app.kilo.ai/api/auth/callback/google?code=x&state=y'),
        context(['callback', 'google'])
      );
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe('https://app.kilo.ai/profile');
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.getSetCookie()).toContain(
        'next-auth.session-token=fixture; Path=/; HttpOnly'
      );
    } finally {
      replaced.restore();
    }
  });

  test('issues a sign-in-bound attribution proof cookie when a session redirects to /users/after-sign-in', async () => {
    const replaced = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    mockNextAuthHttpHandler.mockImplementationOnce(async () => {
      claimAfterSignInAttributionProofUser('proof-user');
      return new Response(null, {
        status: 302,
        headers: {
          location:
            'https://app.kilo.ai/users/after-sign-in?im_ref=click-1&callbackPath=%2Fprofile',
          'set-cookie': 'next-auth.session-token=fixture; Path=/; HttpOnly',
        },
      });
    });
    try {
      const response = await GET(
        new NextRequest('https://app.kilo.ai/api/auth/callback/google?code=x&state=y'),
        context(['callback', 'google'])
      );
      expect(response.status).toBe(302);
      const proofCookie = response.headers
        .getSetCookie()
        .find(value => value.startsWith(`${AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE}=`));
      expect(proofCookie).toContain('Path=/');
      expect(proofCookie).toContain('HttpOnly');
      expect(proofCookie).toContain('SameSite=Lax');
      const token = proofCookie?.split(';')[0]?.split('=')[1];
      expect(
        verifyAfterSignInAttributionProof({
          token,
          userId: 'proof-user',
          requestUrl:
            'https://app.kilo.ai/users/after-sign-in?im_ref=click-1&callbackPath=%2Fprofile',
          secret: 'nextauth-proof-test-secret',
        })
      ).toBe(true);
    } finally {
      replaced.restore();
    }
  });

  test.each<[string, Record<string, string>]>([
    [
      'without a session cookie',
      {
        location: 'https://app.kilo.ai/users/after-sign-in?im_ref=click-1',
      },
    ],
    [
      'for another destination',
      {
        location: 'https://app.kilo.ai/profile',
        'set-cookie': 'next-auth.session-token=fixture; Path=/; HttpOnly',
      },
    ],
  ])('does not emit an attribution proof cookie %s', async (_case, headers) => {
    const replaced = jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });
    mockNextAuthHttpHandler.mockImplementationOnce(async () => {
      claimAfterSignInAttributionProofUser('proof-user');
      return new Response(null, { status: 302, headers });
    });
    try {
      const response = await GET(
        new NextRequest('https://app.kilo.ai/api/auth/callback/google?code=x&state=y'),
        context(['callback', 'google'])
      );
      expect(
        response.headers
          .getSetCookie()
          .some(value => value.startsWith(`${AFTER_SIGN_IN_ATTRIBUTION_PROOF_COOKIE}=`))
      ).toBe(false);
    } finally {
      replaced.restore();
    }
  });

  test.each([
    ['callback/email', ['callback', 'email']],
    ['callback/passkey', ['callback', 'passkey']],
    ['%63allback/%65mail', ['callback', 'email']],
  ])('rejects unsupported credentials callback %s', async (path, nextauth) => {
    const response = await GET(
      new NextRequest(`https://app.kilo.ai/api/auth/${path}?code=x&state=y`),
      context(nextauth)
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('POST');
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test.each([
    ['callback/email', ['callback', 'email']],
    ['signin/email', ['signin', 'email']],
  ])('a retired sign-up magic link at %s returns a JSON restart', async (path, nextauth) => {
    const response = await POST(
      new NextRequest(`https://app.kilo.ai/api/auth/${path}`, {
        method: 'POST',
        headers: { origin: 'https://app.kilo.ai' },
        body: new URLSearchParams({
          token: 'fixture-token',
          callbackUrl: '/users/after-sign-in?signup=true',
        }),
      }),
      context(nextauth)
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: '/users/sign_up' });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test('a retired sign-up magic link navigation redirects to the create entry', async () => {
    const callbackUrl = encodeURIComponent('/users/after-sign-in?signup=true');
    const response = await GET(
      new NextRequest(
        `https://app.kilo.ai/api/auth/callback/email?token=fixture-token&callbackUrl=${callbackUrl}`
      ),
      context(['callback', 'email'])
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/users/sign_up');
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test.each([
    [
      'an ended authority',
      'ended',
      '__Host-kilo-web-authority-fixture=value; __Host-kilo-web-binding-fixture=value',
    ],
    ['an unbound orphan authority', 'unbound', '__Host-kilo-web-authority-fixture=value'],
  ])('a retired sign-up magic link restarts from %s', async (_case, kind, cookie) => {
    mockReadBrowserAuthority.mockResolvedValue({ kind });
    const callbackUrl = '/users/after-sign-in?signup=true';
    for (const method of ['GET', 'POST'] as const) {
      const request =
        method === 'GET'
          ? new NextRequest(
              `https://app.kilo.ai/api/auth/callback/email?token=fixture-token&callbackUrl=${encodeURIComponent(callbackUrl)}`,
              { headers: { cookie } }
            )
          : new NextRequest('https://app.kilo.ai/api/auth/callback/email', {
              method: 'POST',
              headers: { origin: 'https://app.kilo.ai', cookie },
              body: new URLSearchParams({ token: 'fixture-token', callbackUrl }),
            });
      const response =
        method === 'GET'
          ? await GET(request, context(['callback', 'email']))
          : await POST(request, context(['callback', 'email']));
      if (method === 'GET') {
        expect(response.status).toBe(303);
        expect(response.headers.get('location')).toBe('/users/sign_up');
      } else {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ url: '/users/sign_up' });
      }
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
    }
  });

  test('an unscoped sign-in is sent to the UTS entry with its callback path', async () => {
    const response = await GET(
      new NextRequest(
        'https://app.kilo.ai/api/auth/signin/google?callbackUrl=https%3A%2F%2Fapp.kilo.ai%2Fprofile'
      ),
      context(['signin', 'google'])
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      'https://app.kilo.ai/api/auth/uts/start?callbackPath=%2Fprofile'
    );
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test.each([
    ['/admin/secrets?tab=production', '?callbackPath=%2Fadmin%2Fsecrets%3Ftab%3Dproduction'],
    ['https://other.invalid/admin/secrets?tab=production', ''],
  ])(
    'the UTS sign-in preserves only same-origin callback paths (%s)',
    async (callbackUrl, query) => {
      const response = await GET(
        new NextRequest(
          `https://app.kilo.ai/api/auth/signin/google?callbackUrl=${encodeURIComponent(callbackUrl)}`
        ),
        context(['signin', 'google'])
      );

      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(
        `https://app.kilo.ai/api/auth/uts/start${query}`
      );
    }
  );

  test('a foreign Host header never becomes the sign-in redirect target', async () => {
    const response = await GET(
      new NextRequest('https://other.invalid/api/auth/signin/google', {
        headers: { host: 'other.invalid', 'x-forwarded-host': 'other.invalid' },
      }),
      context(['signin', 'google'])
    );

    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe('https://app.kilo.ai');
    expect(location.pathname).toBe('/api/auth/uts/start');
  });

  test('a browser-session setup fault still redirects to the configured origin', async () => {
    mockBrowserSessionSetupFault = new Error('Browser session setup unavailable');

    const response = await GET(
      new NextRequest('https://other.invalid/api/auth/signin/google', {
        headers: { host: 'other.invalid', 'x-forwarded-host': 'other.invalid' },
      }),
      context(['signin', 'google'])
    );

    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe(new URL(NEXTAUTH_URL).origin);
    expect(location.pathname).toBe('/api/auth/uts/start');
  });

  test('an unscoped callback cannot complete a NextAuth sign-in', async () => {
    const response = await GET(
      new NextRequest('https://app.kilo.ai/api/auth/callback/google?code=x&state=y'),
      context(['callback', 'google'])
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('The sign-in moved. Start the sign-in again.');
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test('an unscoped callback with a trailing slash keeps the strict HTML headers', async () => {
    const response = await GET(
      new NextRequest('https://app.kilo.ai/api/auth/callback/google/?code=x&state=y'),
      context(['callback', 'google'])
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response.text()).toContain('The sign-in moved. Start the sign-in again.');
  });

  test.each([
    ['a form post', {}, 303],
    ['the NextAuth client (json=true)', { json: 'true' }, 200],
  ] as const)(
    'a plain provider sign-in POST from %s starts at UTS',
    async (_case, extra, status) => {
      const response = await POST(
        new NextRequest('https://app.kilo.ai/api/auth/signin/google', {
          method: 'POST',
          headers: { origin: 'https://app.kilo.ai' },
          body: new URLSearchParams({ callbackUrl: 'https://app.kilo.ai/profile', ...extra }),
        }),
        context(['signin', 'google'])
      );
      const start = 'https://app.kilo.ai/api/auth/uts/start?callbackPath=%2Fprofile';
      expect(response.status).toBe(status);
      if (status === 303) expect(response.headers.get('location')).toBe(start);
      else expect(await response.json()).toEqual({ url: start });
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
    }
  );

  const linkSignInPost = (cookie: string) =>
    POST(
      new NextRequest('https://app.kilo.ai/api/auth/signin/google', {
        method: 'POST',
        headers: { origin: 'https://app.kilo.ai', cookie },
        body: new URLSearchParams({ callbackUrl: '/profile', json: 'true' }),
      }),
      context(['signin', 'google'])
    );

  test.each([
    ['a pending account link for this provider', 'account-linking-session=fixture', 'google'],
    ['an account-linking session that cannot be read', 'account-linking-session=fixture', 'throw'],
  ])('a provider sign-in POST with %s stays on the link check', async (_case, cookie, target) => {
    if (target === 'throw') mockPeekAccountLinkingSession.mockRejectedValue(new Error('fixture'));
    else
      mockPeekAccountLinkingSession.mockResolvedValue({
        session: { targetProvider: target },
        fingerprint: 'fixture',
      });
    mockWithLegacyBrowserAttempt.mockImplementationOnce(async () =>
      Response.json({}, { status: 503 })
    );
    const response = await linkSignInPost(cookie);
    expect(response.status).toBe(503);
    expect(mockWithLegacyBrowserAttempt).toHaveBeenCalledTimes(1);
    expect(mockWithLegacyBrowserAttempt.mock.calls[0]?.[3]).toBe('link');
  });

  test.each([
    ['an expired or malformed account-linking session', null],
    [
      "another provider's account-linking session",
      { session: { targetProvider: 'github' }, fingerprint: 'fixture' },
    ],
  ])('a provider sign-in POST with %s starts at UTS', async (_case, pending) => {
    mockPeekAccountLinkingSession.mockResolvedValue(pending);
    const response = await linkSignInPost('account-linking-session=fixture');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      url: 'https://app.kilo.ai/api/auth/uts/start?callbackPath=%2Fprofile',
    });
    expect(mockWithLegacyBrowserAttempt).not.toHaveBeenCalled();
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test.each(['ended', 'stale', 'unbound', 'recoverable', 'missing_credential'])(
    'a provider sign-in POST from a signed-out browser whose binding is %s starts at UTS',
    async kind => {
      mockReadBrowserAuthority.mockResolvedValue({ kind });
      const response = await linkSignInPost(
        '__Host-kilo-web-authority-fixture=value; __Host-kilo-web-binding-fixture=value'
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        url: 'https://app.kilo.ai/api/auth/uts/start?callbackPath=%2Fprofile',
      });
      expect(mockWithLegacyBrowserAttempt).not.toHaveBeenCalled();
    }
  );

  test.each(['current', 'unavailable'])(
    'a provider sign-in POST from a browser whose binding is %s stays on the link check',
    async kind => {
      mockReadBrowserAuthority.mockResolvedValue({ kind });
      mockWithLegacyBrowserAttempt.mockImplementationOnce(async () =>
        Response.json({}, { status: 503 })
      );
      const response = await linkSignInPost(
        '__Host-kilo-web-authority-fixture=value; __Host-kilo-web-binding-fixture=value'
      );
      expect(response.status).toBe(503);
      expect(mockWithLegacyBrowserAttempt.mock.calls[0]?.[3]).toBe('link');
    }
  );

  test('a provider sign-in POST from a recoverable browser with a pending link stays on the link check', async () => {
    mockReadBrowserAuthority.mockResolvedValue({ kind: 'recoverable' });
    mockPeekAccountLinkingSession.mockResolvedValue({
      session: { targetProvider: 'google' },
      fingerprint: 'fixture',
    });
    mockWithLegacyBrowserAttempt.mockImplementationOnce(async () =>
      Response.json({}, { status: 503 })
    );
    const response = await linkSignInPost(
      'account-linking-session=fixture; __Host-kilo-web-authority-fixture=value; ' +
        '__Host-kilo-web-binding-fixture=value'
    );
    expect(response.status).toBe(503);
    expect(mockWithLegacyBrowserAttempt.mock.calls[0]?.[3]).toBe('link');
  });

  test('a production process without deployment labels keeps authority cookies Secure', async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'production' };
    delete env.VERCEL;
    delete env.VERCEL_ENV;
    delete env.VERCEL_TARGET_ENV;
    delete env.APP_URL_OVERRIDE;
    const replaced = jest.replaceProperty(process, 'env', env);
    try {
      mockReadBrowserAuthority.mockResolvedValue({ kind: 'stale' });
      const response = await linkSignInPost('__Host-kilo-web-binding-fixture=value');
      expect(response.status).toBe(200);
      expect(mockReadBrowserAuthority).toHaveBeenCalledWith(
        '__Host-kilo-web-binding-fixture=value',
        true
      );
    } finally {
      replaced.restore();
    }
  });

  test('a magic link POST reaches the NextAuth email callback inside an issue attempt', async () => {
    // The email credentials provider authorizes only inside a browser attempt, so the callback
    // must run within the attempt the wrapper sets up.
    let insideAttempt = false;
    mockWithLegacyBrowserAttempt.mockImplementationOnce(async (_request, _path, handle) => {
      insideAttempt = true;
      try {
        return await handle();
      } finally {
        insideAttempt = false;
      }
    });
    mockNextAuthHttpHandler.mockImplementationOnce(async () =>
      insideAttempt
        ? Response.json({ url: 'https://app.kilo.ai/profile' })
        : new Response(null, { status: 401 })
    );
    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/callback/email', {
        method: 'POST',
        headers: { origin: 'https://app.kilo.ai' },
        body: new URLSearchParams({
          token: 'fixture-token',
          callbackUrl: '/profile',
          csrfToken: 'fixture',
          json: 'true',
        }),
      }),
      context(['callback', 'email'])
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ url: 'https://app.kilo.ai/profile' });
    expect(mockWithLegacyBrowserAttempt).toHaveBeenCalledTimes(1);
    expect(mockWithLegacyBrowserAttempt.mock.calls[0]?.[1]).toEqual(['callback', 'email']);
    expect(mockWithLegacyBrowserAttempt.mock.calls[0]?.[3]).toBe('issue');
    expect(mockNextAuthHttpHandler).toHaveBeenCalledTimes(1);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
  });

  test.each([
    ['ended', 'issue'],
    ['current', 'reauth'],
  ] as const)(
    'a magic link POST from a browser whose binding is %s runs a %s attempt',
    async (kind, mode) => {
      mockReadBrowserAuthority.mockResolvedValue({ kind });
      mockWithLegacyBrowserAttempt.mockImplementationOnce(async () =>
        Response.json({ url: 'https://app.kilo.ai/profile' })
      );
      const response = await POST(
        new NextRequest('https://app.kilo.ai/api/auth/callback/email', {
          method: 'POST',
          headers: {
            origin: 'https://app.kilo.ai',
            cookie: '__Host-kilo-web-authority-x=v; __Host-kilo-web-binding-x=v',
          },
          body: new URLSearchParams({ token: 'fixture-token', callbackUrl: '/profile' }),
        }),
        context(['callback', 'email'])
      );
      expect(response.status).toBe(200);
      expect(mockWithLegacyBrowserAttempt).toHaveBeenCalledTimes(1);
      expect(mockWithLegacyBrowserAttempt.mock.calls[0]?.[3]).toBe(mode);
    }
  );

  test.each([
    [
      'a serving deployment',
      { VERCEL: undefined, VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' } as const,
    ],
    [
      'an unregistered Vercel preview deployment',
      { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' } as const,
    ],
  ])('rejects unsafe errors before dispatch on %s', async (_case, env) => {
    const replaced = jest.replaceProperty(process, 'env', {
      ...process.env,
      ...env,
    });
    try {
      for (const cookie of ['', '__Host-kilo-web-authority-fixture=value']) {
        const response = await GET(
          new NextRequest('https://app.kilo.ai/api/auth/error?error=bad%0d%0avalue', {
            headers: { cookie },
          }),
          context(['error'])
        );
        expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
        expect(mockWithLegacyBrowserAttempt).not.toHaveBeenCalled();
        expect(mockReadBrowserAuthority).not.toHaveBeenCalled();
        expect(response.status).toBe(400);
      }
    } finally {
      replaced.restore();
    }
  });

  test('a scoped browser reaches the NextAuth error page', async () => {
    const response = await GET(
      new NextRequest('https://app.kilo.ai/api/auth/error?error=Configuration', {
        headers: { cookie: '__Host-kilo-web-authority-fixture=value' },
      }),
      context(['error'])
    );
    expect(response.status).toBe(200);
    expect(mockNextAuthHttpHandler).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['unscoped single segment', '', ['_log'], true],
    ['scoped single segment', '__Host-kilo-web-authority-fixture=value', ['_log'], true],
    ['extra path segment', '', ['_log', 'extra'], true],
    ['legacy non-UTS mode', '', ['_log'], false],
  ] as const)(
    'the client logger is acknowledged without reaching NextAuth (%s)',
    async (_label, cookie, segments, utsOn) => {
      if (!utsOn) {
        delete process.env.VERCEL_ENV;
        delete process.env.VERCEL_TARGET_ENV;
      }
      const response = await POST(
        new NextRequest(`https://app.kilo.ai/api/auth/${segments.join('/')}`, {
          method: 'POST',
          headers: { cookie },
          body: new URLSearchParams({
            level: 'error',
            code: 'OAUTH_CALLBACK_ERROR',
            providerId: 'google',
            message: 'forged',
          }),
        }),
        context([...segments])
      );
      expect(response.status).toBe(204);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
    }
  );

  test.each([
    [
      '/api/auth/pending-link/complete',
      '/users/after-sign-in?callbackPath=%2Fapi%2Fauth%2Fpending-link%2Fcomplete',
    ],
    ['/api/secret', null],
  ])(
    'a plain provider sign-in POST to %s keeps only an allowed API destination',
    async (path, callbackPath) => {
      const response = await POST(
        new NextRequest('https://app.kilo.ai/api/auth/signin/google', {
          method: 'POST',
          headers: { origin: 'https://app.kilo.ai' },
          body: new URLSearchParams({ callbackUrl: `https://app.kilo.ai${path}` }),
        }),
        context(['signin', 'google'])
      );
      expect(response.status).toBe(303);
      const location = new URL(response.headers.get('location') ?? '');
      expect(location.pathname).toBe('/api/auth/uts/start');
      expect(location.searchParams.get('callbackPath')).toBe(callbackPath);
    }
  );

  test.each(['email'])('an unbound %s POST cannot start a legacy sign-in', async provider => {
    const response = await POST(
      new NextRequest(`https://app.kilo.ai/api/auth/signin/${provider}`, {
        method: 'POST',
        headers: { origin: 'https://app.kilo.ai' },
        body: new URLSearchParams({ callbackUrl: '/profile' }),
      }),
      context(['signin', provider])
    );
    expect(response.status).toBe(503);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test.each(['providers', 'csrf'])('a scoped browser can read %s before linking', async action => {
    mockNextAuthHttpHandler.mockResolvedValueOnce(Response.json({ [action]: 'fixture' }));
    const request = new NextRequest(`https://app.kilo.ai/api/auth/${action}`, {
      headers: { cookie: '__Host-kilo-web-authority-fixture=value' },
    });
    const response = await GET(request, context([action]));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ [action]: 'fixture' });
  });

  test('a scoped sign-out is refused; UTS owns the sign-out', async () => {
    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: { cookie: '__Host-kilo-web-authority-fixture=value' },
      }),
      context(['signout'])
    );
    expect(response.status).toBe(409);
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/signout legacy named webSessionId revocation', () => {
  const secret = 'nextauth-proof-test-secret';
  const expireCookie = (name = '__Secure-next-auth.session-token') =>
    `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

  function signOutClearingResponse(setCookies: string[] = [expireCookie()]) {
    const headers = new Headers({ location: 'https://app.kilo.ai/' });
    for (const value of setCookies) headers.append('set-cookie', value);
    return new Response(null, { status: 302, headers });
  }

  test.each([
    [
      'an unregistered preview deployment',
      { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' } as const,
    ],
    [
      'a serving deployment',
      { VERCEL: undefined, VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' } as const,
    ],
  ])(
    'revokes a named webSessionId server-side before clearing cookies on %s',
    async (_case, env) => {
      const replaced = jest.replaceProperty(process, 'env', { ...process.env, ...env });
      try {
        const token = await encode({
          token: { kiloUserId: 'user-named-1', webSessionId: 'session-named-1' },
          secret,
        });
        mockNextAuthHttpHandler.mockResolvedValueOnce(signOutClearingResponse());

        const response = await POST(
          new NextRequest('https://app.kilo.ai/api/auth/signout', {
            method: 'POST',
            headers: {
              cookie: `__Secure-next-auth.session-token=${token}`,
              'content-type': 'application/x-www-form-urlencoded',
            },
            body: 'csrfToken=valid',
          }),
          context(['signout'])
        );

        expect(response.status).toBe(302);
        expect(response.headers.getSetCookie()).toEqual([expireCookie()]);
        expect(mockRevokeLocalWebSession).toHaveBeenCalledTimes(1);
        expect(mockRevokeLocalWebSession).toHaveBeenCalledWith('user-named-1', 'session-named-1');
        expect(mockRevokeWebSessions).not.toHaveBeenCalled();
      } finally {
        replaced.restore();
      }
    }
  );

  test('reassembles chunked NextAuth session cookies and revokes their named webSessionId', async () => {
    const token = await encode({
      token: { kiloUserId: 'user-chunked', webSessionId: 'session-chunked' },
      secret,
    });
    const midpoint = Math.floor(token.length / 2);
    const part0 = token.slice(0, midpoint);
    const part1 = token.slice(midpoint);
    const clears = [
      expireCookie('__Secure-next-auth.session-token.0'),
      expireCookie('__Secure-next-auth.session-token.1'),
    ];
    mockNextAuthHttpHandler.mockResolvedValueOnce(signOutClearingResponse(clears));

    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: {
          cookie: `__Secure-next-auth.session-token.1=${part1}; __Secure-next-auth.session-token.0=${part0}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'csrfToken=valid',
      }),
      context(['signout'])
    );

    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie()).toEqual(clears);
    expect(mockRevokeLocalWebSession).toHaveBeenCalledWith('user-chunked', 'session-chunked');
    expect(mockRevokeWebSessions).not.toHaveBeenCalled();
  });

  test('revokes the first-occurrence named webSessionId when duplicate same-name cookies are present', async () => {
    const token = await encode({
      token: { kiloUserId: 'user-dup', webSessionId: 'session-dup-first' },
      secret,
    });
    mockNextAuthHttpHandler.mockResolvedValueOnce(signOutClearingResponse());

    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: {
          cookie: `__Secure-next-auth.session-token=${token}; __Secure-next-auth.session-token=stale`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'csrfToken=valid',
      }),
      context(['signout'])
    );

    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie()).toEqual([expireCookie()]);
    expect(mockRevokeLocalWebSession).toHaveBeenCalledTimes(1);
    expect(mockRevokeLocalWebSession).toHaveBeenCalledWith('user-dup', 'session-dup-first');
    expect(mockRevokeWebSessions).not.toHaveBeenCalled();
  });

  test('answers 503 without clearing cookies when server-side revocation fails', async () => {
    const token = await encode({
      token: { kiloUserId: 'user-retry', webSessionId: 'session-retry' },
      secret,
    });
    mockNextAuthHttpHandler.mockResolvedValueOnce(signOutClearingResponse());
    mockRevokeLocalWebSession.mockResolvedValueOnce(false);

    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: {
          cookie: `__Secure-next-auth.session-token=${token}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'csrfToken=valid',
      }),
      context(['signout'])
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'revocation_unavailable', retryable: true });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(mockRevokeLocalWebSession).toHaveBeenCalledWith('user-retry', 'session-retry');
  });

  test('answers 503 with Retry-After without clearing cookies when the signer is unavailable', async () => {
    const token = await encode({
      token: { kiloUserId: 'user-signer', webSessionId: 'session-signer' },
      secret,
    });
    mockNextAuthHttpHandler.mockResolvedValueOnce(signOutClearingResponse());
    jest.mocked(readNextAuthSecret).mockRejectedValueOnce(new Error('STS unavailable'));

    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: {
          cookie: `__Secure-next-auth.session-token=${token}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'csrfToken=valid',
      }),
      context(['signout'])
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(mockRevokeLocalWebSession).not.toHaveBeenCalled();
  });

  test('clears ID-less legacy NextAuth cookies cleanly without rotating global user pepper', async () => {
    const token = await encode({
      token: { kiloUserId: 'user-idless', webSessionPepper: null },
      secret,
    });
    mockNextAuthHttpHandler.mockResolvedValueOnce(signOutClearingResponse());

    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: {
          cookie: `__Secure-next-auth.session-token=${token}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'csrfToken=valid',
      }),
      context(['signout'])
    );

    expect(response.status).toBe(302);
    expect(response.headers.getSetCookie()).toEqual([expireCookie()]);
    expect(mockRevokeLocalWebSession).not.toHaveBeenCalled();
    expect(mockRevokeWebSessions).not.toHaveBeenCalled();
  });

  test('does not revoke when NextAuth refuses CSRF and expires no session cookie', async () => {
    const token = await encode({
      token: { kiloUserId: 'user-csrf', webSessionId: 'session-csrf' },
      secret,
    });
    mockNextAuthHttpHandler.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: 'https://app.kilo.ai/api/auth/signout?csrf=true' },
      })
    );

    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: { cookie: `__Secure-next-auth.session-token=${token}` },
      }),
      context(['signout'])
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://app.kilo.ai/api/auth/signout?csrf=true');
    expect(mockRevokeLocalWebSession).not.toHaveBeenCalled();
    expect(mockRevokeWebSessions).not.toHaveBeenCalled();
  });

  test('ignores a scoped bridge JWT placed in a legacy NextAuth cookie', async () => {
    const bridgeToken = await encode({
      token: {
        kiloUserId: 'user-bridge',
        webSessionId: 'session-bridge',
        webBridgeGeneration: '00351116-daae-4d18-82be-9f619180090e',
      },
      secret,
    });
    mockNextAuthHttpHandler.mockResolvedValueOnce(signOutClearingResponse());

    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: {
          cookie: `__Secure-next-auth.session-token=${bridgeToken}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'csrfToken=valid',
      }),
      context(['signout'])
    );

    expect(response.status).toBe(302);
    expect(mockRevokeLocalWebSession).not.toHaveBeenCalled();
    expect(mockRevokeWebSessions).not.toHaveBeenCalled();
  });
});

describe('POST bodies NextAuth parses', () => {
  test.each([
    ['application/json', ' '.repeat(64 * 1024) + '{}'],
    ['application/x-www-form-urlencoded', 'csrfToken=' + 'x'.repeat(64 * 1024)],
  ])('refuses oversized %s bodies without dispatching', async (contentType, body) => {
    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/callback/google', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body,
      }),
      context(['callback', 'google'])
    );

    expect(response.status).toBe(413);
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test.each(["'{}'", '{"csrfToken":', '   '])(
    'answers 400 to a malformed JSON body %j without reaching NextAuth',
    async body => {
      const response = await POST(
        new NextRequest('https://app.kilo.ai/api/auth/signup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }),
        context(['signup'])
      );
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'Invalid JSON' });
      expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['application/json', '{"csrfToken":"fixture"}', { csrfToken: 'fixture' }],
    ['application/x-www-form-urlencoded', 'csrfToken=fixture', 'csrfToken=fixture'],
  ])('passes a valid %s body through to NextAuth unread', async (contentType, body, expected) => {
    mockNextAuthHttpHandler.mockImplementationOnce(async request =>
      Response.json({
        received: contentType === 'application/json' ? await request.json() : await request.text(),
      })
    );
    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body,
      }),
      context(['signout'])
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: expected });
  });

  test('answers 400 to an application/json POST with no body', async () => {
    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      }),
      context(['signup'])
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'Invalid JSON' });
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test('keeps callback framing headers on a malformed JSON callback POST', async () => {
    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/callback/google', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid',
      }),
      context(['callback', 'google'])
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test('cancels both teed stream branches and returns 413 on a chunked oversized POST body', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(16 * 1024).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = await POST(
      new NextRequest('https://app.kilo.ai/api/auth/callback/google', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: stream,
        duplex: 'half',
      }),
      context(['callback', 'google'])
    );

    expect(response.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });

  test('returns 400 and cancels the body stream when an in-flight POST request aborts', async () => {
    let cancelled = false;
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode('csrfToken='));
      },
      cancel() {
        cancelled = true;
      },
    });
    const pending = POST(
      new NextRequest('https://app.kilo.ai/api/auth/signout', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: stream,
        signal: controller.signal,
        duplex: 'half',
      }),
      context(['signout'])
    );
    controller.abort();
    const response = await pending;

    expect(response.status).toBe(400);
    expect(cancelled).toBe(true);
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });
});

describe('session reads where UTS browser sessions are on', () => {
  const sessionContext = context(['session']);

  test.each([GET, POST])(
    'answer the server-decided session without NextAuth or a cookie',
    async method => {
      const status = {
        status: 'signed_in',
        family: 'uts',
        expires: '2026-12-27T00:00:00.000Z',
        isNewUser: false,
      };
      mockGetBrowserSessionState.mockResolvedValue(status);
      const response = await method(
        new NextRequest('https://app.kilo.ai/api/auth/session'),
        sessionContext
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        status: 'signed_in',
        family: 'uts',
        expires: status.expires,
      });
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
    }
  );

  test('a signed-out browser gets an empty session, and an unchecked one a 503', async () => {
    mockGetBrowserSessionState.mockResolvedValue({ status: 'signed_out', retirement: 'pending' });
    const ended = await GET(
      new NextRequest('https://app.kilo.ai/api/auth/session'),
      sessionContext
    );
    expect(await ended.json()).toEqual({});

    mockGetBrowserSessionState.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: 7 });
    const unchecked = await GET(
      new NextRequest('https://app.kilo.ai/api/auth/session'),
      sessionContext
    );
    expect(unchecked.status).toBe(503);
    expect(unchecked.headers.get('Retry-After')).toBe('7');
    expect(mockNextAuthHttpHandler).not.toHaveBeenCalled();
  });
});
