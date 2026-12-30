// @jest-needs-db
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(async () => ({ status: 'signed_out' })),
  getBrowserSessionStateWithAuthority: jest.fn(async () => ({
    state: { status: 'signed_out' },
  })),
}));
// The production setup differs from the development one only in its environment here: the
// route's own decisions read it, while every URL stays the local issuer's.
let mockProduction = false;
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => {
  const actual = jest.requireActual<typeof BrowserSessionModule>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  );
  return {
    ...actual,
    browserSessionSetup: (...args: Parameters<typeof actual.browserSessionSetup>) => {
      const setup = actual.browserSessionSetup(...args);
      return setup !== null && mockProduction ? { ...setup, environment: 'production' } : setup;
    },
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => {
  const actual = jest.requireActual<typeof AuthorityModule>(
    '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
  );
  return {
    ...actual,
    readBrowserAuthority: jest.fn(actual.readBrowserAuthority),
    staleBrowserAuthorityCookies: jest.fn(actual.staleBrowserAuthorityCookies),
    storeBrowserContinuation: jest.fn(async () => true),
    recoverBrowserAuthority: jest.fn(async () => undefined),
  };
});

import { NextRequest } from 'next/server';
import {
  readBrowserAuthority,
  recoverBrowserAuthority,
  staleBrowserAuthorityCookies,
  storeBrowserContinuation,
  type BrowserAuthority,
  type BrowserAuthorityRead,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as AuthorityModule from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import type * as BrowserSessionModule from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { GET, POST } from './route';

/**
 * The start route's admission of the sign-in page's display mode: a cross-site arrival gets the
 * state-free Continue page, which carries `mode=signup` into its same-origin form and drops a
 * repeated or unknown value. The mode changes no authority; only the form action carries it.
 */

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
  for (const [name, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function arrival(query: string): NextRequest {
  return new NextRequest(`${APP}/api/auth/uts/start?${query}`, {
    headers: { host: 'localhost:3000', 'sec-fetch-site': 'cross-site' },
  });
}

describe('start route sign-in mode', () => {
  it('carries mode=signup into the Continue form action', async () => {
    const response = await GET(arrival('callbackPath=%2Fprofile&mode=signup'));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(
      'action="http://localhost:3000/api/auth/uts/start?callbackPath=%2Fprofile&amp;mode=signup"'
    );
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toContain(
      "form-action 'self' http://localhost:3000"
    );
    expect(html).toContain('class="card"');
    expect(html).toContain('Sign in to Kilo.');
    expect(html).toContain('Finish signing in from this page.');
    expect(html).toContain('Continue to Kilo');
  });

  it('links a refused noncanonical host back to the canonical app origin', async () => {
    const response = await GET(
      new NextRequest(`${APP}/api/auth/uts/start`, {
        headers: { host: 'evil.example', 'sec-fetch-site': 'cross-site' },
      })
    );
    expect(response.status).toBe(403);
    const html = await response.text();
    expect(html).toContain('Start the sign-in from the app.');
    expect(html).toContain(`href="${APP}/users/sign_in"`);
    expect(html).toContain(`href="${APP}/"`);
  });

  it.each([
    ['a repeated mode', 'callbackPath=%2Fprofile&mode=signup&mode=signup'],
    ['an unknown mode', 'callbackPath=%2Fprofile&mode=other'],
  ])('drops %s', async (_label, query) => {
    const html = await (await GET(arrival(query))).text();
    expect(html).toContain(
      'action="http://localhost:3000/api/auth/uts/start?callbackPath=%2Fprofile"'
    );
    expect(html).not.toContain('mode=');
  });

  function trustedArrival(query: string, headers: Record<string, string>): NextRequest {
    return new NextRequest(`${APP}/api/auth/uts/start?${query}`, {
      headers: {
        host: 'localhost:3000',
        'sec-fetch-site': 'same-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'sec-fetch-user': '?1',
        ...headers,
      },
    });
  }

  describe('a browser that still owes a sign-out', () => {
    const read = jest.mocked(readBrowserAuthority);
    const store = jest.mocked(storeBrowserContinuation);
    const recover = jest.mocked(recoverBrowserAuthority);
    const FINISH = `${APP}/users/finish-sign-out?callbackPath=%2Fprofile`;

    const past = () => new Date(Date.now() - 10_000).toISOString();
    const expiredEnd = {
      reservation_action: 'end',
      reservation_rotated: false,
      reservation_expires_at: past(),
    } as const;
    const expiredRotatedEndAll = {
      reservation_action: 'end_all',
      reservation_rotated: true,
      reservation_expires_at: past(),
    } as const;

    function authority(reservation: Partial<BrowserAuthority>): BrowserAuthority {
      const future = new Date(Date.now() + 86_400_000).toISOString();
      return {
        user_id: 'pending-end-account',
        family: 'uts',
        state: 'live',
        generation: '00000000-0000-4000-8000-00000000e4d0',
        binding_hash: 'a'.repeat(64),
        credential_hash: 'c'.repeat(64),
        reservation_hash: 'r'.repeat(64),
        expires_at: future,
        binding_expires_at: future,
        last_end_hash: null,
        ...reservation,
      } as BrowserAuthority;
    }

    function current(reservation: Partial<BrowserAuthority>): BrowserAuthorityRead {
      return { kind: 'current', authority: authority(reservation), credential: 'opaque' };
    }

    function sameOrigin(method: 'GET' | 'POST', query = 'callbackPath=%2Fprofile'): NextRequest {
      return new NextRequest(`${APP}/api/auth/uts/start?${query}`, {
        method,
        headers: {
          host: 'localhost:3000',
          'sec-fetch-site': 'same-origin',
          cookie: 'kilo-web-session=handle',
          ...(method === 'POST' ? { origin: APP } : {}),
        },
      });
    }

    beforeEach(() => {
      mockProduction = false;
      read.mockReset();
      store.mockClear();
      recover.mockClear();
      jest.mocked(staleBrowserAuthorityCookies).mockReturnValue([]);
    });

    afterAll(() => {
      mockProduction = false;
      const actual = jest.requireActual<typeof AuthorityModule>(
        '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
      );
      read.mockImplementation(actual.readBrowserAuthority);
      jest
        .mocked(staleBrowserAuthorityCookies)
        .mockImplementation(actual.staleBrowserAuthorityCookies);
    });

    it.each([
      ['a current browser with an expired end', current(expiredEnd)],
      ['a current browser with an expired rotated end_all', current(expiredRotatedEndAll)],
      [
        'a recoverable browser with an expired rotated end_all',
        {
          kind: 'recoverable',
          authority: authority(expiredRotatedEndAll),
          retirement: 'expired',
        } satisfies BrowserAuthorityRead,
      ],
    ])('sends %s to finish signing out, not to UTS', async (_label, selected) => {
      read.mockResolvedValue(selected);
      const response = await GET(sameOrigin('GET'));
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(FINISH);
      expect(response.headers.getSetCookie().some(c => c.startsWith('kilo-web-tx-'))).toBe(false);
      expect(store).not.toHaveBeenCalled();
      expect(recover).not.toHaveBeenCalled();
    });

    it('in production sends a browser that lost its credential to finish a rotated end_all', async () => {
      mockProduction = true;
      read.mockResolvedValue({
        kind: 'missing_credential',
        authority: authority(expiredRotatedEndAll),
      });
      const response = await GET(sameOrigin('GET'));
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(FINISH);
      expect(store).not.toHaveBeenCalled();
    });

    it('in production sends a browser that lost its credential to wait out a rotated end_all still in flight', async () => {
      mockProduction = true;
      read.mockResolvedValue({
        kind: 'missing_credential',
        authority: authority({
          reservation_action: 'end_all',
          reservation_rotated: true,
          reservation_expires_at: new Date(Date.now() + 90_000).toISOString(),
        }),
      });
      const response = await GET(sameOrigin('GET'));
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(FINISH);
      expect(response.headers.getSetCookie().some(c => c.startsWith('kilo-web-tx-'))).toBe(false);
      expect(store).not.toHaveBeenCalled();
    });

    it('still starts a sign-in for a browser that lost its credential under a live issue', async () => {
      mockProduction = true;
      read.mockResolvedValue({
        kind: 'missing_credential',
        authority: authority({
          reservation_action: 'issue',
          reservation_rotated: false,
          reservation_expires_at: new Date(Date.now() + 90_000).toISOString(),
        }),
      });
      const response = await GET(sameOrigin('GET'));
      expect(response.headers.get('location') ?? '').not.toContain('/users/finish-sign-out');
      expect(store).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a rotated end_all outside production', expiredRotatedEndAll, false],
      ['a plain end in production', expiredEnd, true],
      ['a plain end outside production', expiredEnd, false],
    ] as const)(
      'never sends a browser that lost its credential to finish %s it cannot end without it',
      async (_label, reservation, production) => {
        mockProduction = production;
        read.mockResolvedValue({ kind: 'missing_credential', authority: authority(reservation) });
        const response = await GET(sameOrigin('GET'));
        expect(response.headers.get('location') ?? '').not.toContain('/users/finish-sign-out');
      }
    );

    it('hands a POST off to finish signing out without a transaction', async () => {
      read.mockResolvedValue(current(expiredEnd));
      const response = await POST(sameOrigin('POST'));
      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
      expect(await response.text()).toContain(
        `<meta http-equiv="refresh" content="0;url=${FINISH}"`
      );
      expect(response.headers.getSetCookie().some(c => c.startsWith('kilo-web-tx-'))).toBe(false);
      expect(store).not.toHaveBeenCalled();
    });

    it('drops an unsafe callback path from the finish page', async () => {
      read.mockResolvedValue(current(expiredEnd));
      const response = await GET(sameOrigin('GET', 'callbackPath=%2F%2Fevil.example'));
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(`${APP}/users/finish-sign-out`);
    });

    it.each([
      [
        'an expired issue',
        { reservation_action: 'issue', reservation_rotated: false, reservation_expires_at: past() },
      ],
      [
        'an expired unrotated end_all',
        {
          reservation_action: 'end_all',
          reservation_rotated: false,
          reservation_expires_at: past(),
        },
      ],
    ] as const)('still starts a sign-in over %s', async (_label, reservation) => {
      read.mockResolvedValue(current(reservation));
      const response = await GET(sameOrigin('GET'));
      expect(response.status).toBe(303);
      expect(new URL(response.headers.get('location') ?? '').pathname).toBe('/authorize');
      expect(store).toHaveBeenCalledTimes(1);
      expect(store.mock.calls[0]?.[2]).toEqual({ kind: 'uts_start' });
    });
  });

  describe('start route trusted first-party navigation', () => {
    it.each(['https://kilo.ai/pricing', 'https://app.kilo.ai/docs', 'https://docs.kilo.ai/start'])(
      'admits a user-activated document navigation from %s without the Continue page',
      async referer => {
        const response = await GET(trustedArrival('callbackPath=%2Fprofile', { referer }));
        const html = await response.text();
        expect(html).not.toContain('Finish signing in from this page.');
      }
    );

    it.each([
      ['a missing Referer', {}],
      ['an untrusted Referer', { referer: 'https://evil.example/phish' }],
      ['a subdomain lookalike', { referer: 'https://kilo.ai.evil.example/phish' }],
      ['a plain-http kilo.ai Referer', { referer: 'http://kilo.ai/pricing' }],
      ['an arbitrary kilo.ai subdomain', { referer: 'https://evil-preview.kilo.ai/phish' }],
    ])('keeps the Continue page for %s', async (_label, headers) => {
      const response = await GET(trustedArrival('callbackPath=%2Fprofile', headers));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('Finish signing in from this page.');
    });

    it('keeps the Continue page without user activation', async () => {
      const response = await GET(
        trustedArrival('callbackPath=%2Fprofile', {
          referer: 'https://kilo.ai/pricing',
          'sec-fetch-user': '',
        })
      );
      expect(await response.text()).toContain('Finish signing in from this page.');
    });

    it('never admits a reauth request through the trusted-navigation path', async () => {
      const response = await GET(
        trustedArrival('callbackPath=%2Fprofile&reauth=some-ref', {
          referer: 'https://kilo.ai/pricing',
        })
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('Start the sign-in from the app.');
    });
  });
});
