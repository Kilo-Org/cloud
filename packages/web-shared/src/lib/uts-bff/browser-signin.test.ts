import { servesUtsBrowserSignIn } from './browser-signin';

const saved = {
  UTS_BROWSER_SESSIONS: process.env.UTS_BROWSER_SESSIONS,
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};

beforeEach(() => {
  saved.UTS_BROWSER_SESSIONS = process.env.UTS_BROWSER_SESSIONS;
  saved.VERCEL = process.env.VERCEL;
  saved.VERCEL_ENV = process.env.VERCEL_ENV;
  saved.VERCEL_TARGET_ENV = process.env.VERCEL_TARGET_ENV;
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.VERCEL_ENV = 'development';
  delete process.env.VERCEL;
  delete process.env.VERCEL_TARGET_ENV;
});

afterEach(() => {
  if (saved.UTS_BROWSER_SESSIONS === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = saved.UTS_BROWSER_SESSIONS;
  if (saved.VERCEL === '1') process.env.VERCEL = '1';
  else delete process.env.VERCEL;
  if (saved.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = saved.VERCEL_ENV;
  if (saved.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = saved.VERCEL_TARGET_ENV;
});

describe('servesUtsBrowserSignIn', () => {
  test('is on only where UTS_BROWSER_SESSIONS selects a serving deployment', () => {
    expect(servesUtsBrowserSignIn()).toBe(true);
    process.env.UTS_BROWSER_SESSIONS = 'off';
    expect(servesUtsBrowserSignIn()).toBe(false);
    process.env.UTS_BROWSER_SESSIONS = 'true';
    expect(servesUtsBrowserSignIn()).toBe(false);
    process.env.UTS_BROWSER_SESSIONS = 'on';
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
    expect(servesUtsBrowserSignIn()).toBe(false);
  });
});
