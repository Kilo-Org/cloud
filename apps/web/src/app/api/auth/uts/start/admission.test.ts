jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getBrowserSessionState: jest.fn(async () => ({ status: 'signed_out' })),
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
});
