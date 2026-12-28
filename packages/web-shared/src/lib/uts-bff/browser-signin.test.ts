import { servesUtsBrowserSignIn } from './browser-signin';

const saved = {
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};

beforeEach(() => {
  saved.VERCEL = process.env.VERCEL;
  saved.VERCEL_ENV = process.env.VERCEL_ENV;
  saved.VERCEL_TARGET_ENV = process.env.VERCEL_TARGET_ENV;
  process.env.VERCEL_ENV = 'development';
  delete process.env.VERCEL;
  delete process.env.VERCEL_TARGET_ENV;
});

afterEach(() => {
  if (saved.VERCEL === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = saved.VERCEL;
  if (saved.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = saved.VERCEL_ENV;
  if (saved.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = saved.VERCEL_TARGET_ENV;
});

describe('servesUtsBrowserSignIn', () => {
  test('is on only on a serving deployment', () => {
    expect(servesUtsBrowserSignIn()).toBe(true);
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
    expect(servesUtsBrowserSignIn()).toBe(false);
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    expect(servesUtsBrowserSignIn()).toBe(true);
  });
});
