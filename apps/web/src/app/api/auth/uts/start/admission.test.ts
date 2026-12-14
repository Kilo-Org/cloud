jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(async () => ({ status: 'signed_out' })),
  getBrowserSessionStateWithAuthority: jest.fn(async () => ({
    state: { status: 'signed_out' },
  })),
}));

import { NextRequest } from 'next/server';
import { GET } from './route';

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
