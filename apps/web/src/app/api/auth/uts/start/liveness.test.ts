jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => {
  const actual = jest.requireActual<typeof AuthorityModule>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  );
  return {
    ...actual,
    createBrowserBinding: jest.fn(
      async () => 'kilo-web-binding-test=binding; Path=/; HttpOnly; SameSite=Lax'
    ),
    readBrowserAuthority: jest.fn(),
    staleBrowserAuthorityCookies: jest.fn(() => []),
    storeBrowserContinuation: jest.fn(),
  };
});

import { NextRequest } from 'next/server';
import { getBrowserSessionState } from '@kilocode/web-shared/lib/user/server';
import {
  readBrowserAuthority,
  storeBrowserContinuation,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as AuthorityModule from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { GET, POST } from './route';

const state = jest.mocked(getBrowserSessionState);
const store = jest.mocked(storeBrowserContinuation);
const authority = jest.mocked(readBrowserAuthority);
const APP = 'http://localhost:3000';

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
  state.mockResolvedValue({ status: 'signed_out' });
  store.mockReset();
  authority.mockReset();
  authority.mockResolvedValue({ kind: 'unbound' });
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
      status: 'signed_in',
      family: 'nextauth',
      expires: new Date(Date.now() + 60_000).toISOString(),
      isNewUser: false,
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
      status: 'signed_in',
      family: 'nextauth',
      expires: new Date(Date.now() + 60_000).toISOString(),
      isNewUser: false,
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
    state.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: 9 });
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
    state.mockResolvedValue({ status: 'unavailable', retryAfterSeconds: 9 });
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

  test('a signed-out browser starts a flow', async () => {
    const response = await GET(start(undefined, 'kilo-web-session=handle'));
    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()).toHaveLength(1);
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

  test('a trusted GET bootstraps the binding through a 200 handoff, then admits the same-origin hop', async () => {
    authority.mockResolvedValue({ kind: 'unbound' });
    const first = await GET(trustedStart());
    expect(first.status).toBe(200);
    expect(first.headers.get('location')).toBeNull();
    const setCookies = first.headers.getSetCookie();
    expect(setCookies).toHaveLength(1);
    expect(setCookies[0]).toContain('kilo-web-binding-test=binding');
    const firstHtml = await first.text();
    expect(firstHtml).toContain(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`);
    expect(firstHtml).not.toContain('Finish signing in from this page.');
    // The second hop arrives same-origin with the binding cookie already set and starts a flow.
    authority.mockResolvedValueOnce({
      kind: 'initial',
      authority: {
        id: 'auth-1',
        state: 'initial',
        reservation_hash: null,
        reservation_action: null,
        reservation_expires_at: null,
        reservation_rotated: false,
      } as never,
    });
    const cookiePair = setCookies[0]?.split(';')[0] ?? '';
    const second = await GET(
      new NextRequest(`${APP}/api/auth/uts/start?callbackPath=%2Fprofile`, {
        headers: { host: 'localhost:3000', 'sec-fetch-site': 'same-origin', cookie: cookiePair },
      })
    );
    expect(second.status).toBe(303);
    expect(second.headers.get('location')).toContain('/authorize?');
    expect(store).toHaveBeenCalledTimes(1);
  });
});
