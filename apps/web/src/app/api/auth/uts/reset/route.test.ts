import { NextRequest } from 'next/server';
import { GET } from './route';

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

function request(cookie: string | null, fetchSite = 'same-origin') {
  return new NextRequest(`${APP}/api/auth/uts/reset`, {
    headers: {
      host: 'localhost:3000',
      'sec-fetch-site': fetchSite,
      ...(cookie === null ? {} : { cookie }),
    },
  });
}

const cookieOf = (response: Response) =>
  response.headers.getSetCookie().map(value => value.split(';')[0].split('=')[0]);

describe('UTS stale-cookie reset', () => {
  test('clears the session and every scoped authority, then returns to sign-in', async () => {
    const response = await GET(
      request('other=1; kilo-web-session=handle; kilo-web-authority-0f0e=credential')
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/users/sign_in?uts_reset=1');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const names = cookieOf(response);
    expect(names).toContain('kilo-web-session');
    expect(names).toContain('kilo-web-authority-0f0e');
    expect(names).not.toContain('other');
    expect(response.headers.getSetCookie().every(value => value.includes('Max-Age=0'))).toBe(true);
  });

  test('clears nothing for a cross-site arrival', async () => {
    const response = await GET(request('kilo-web-session=handle', 'cross-site'));
    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('clears nothing where the deployment cannot serve UTS', async () => {
    process.env.UTS_BROWSER_SESSIONS = 'off';
    try {
      const response = await GET(request('kilo-web-session=handle'));
      expect(response.status).toBe(303);
      expect(response.headers.getSetCookie()).toEqual([]);
    } finally {
      process.env.UTS_BROWSER_SESSIONS = 'on';
    }
  });
});
