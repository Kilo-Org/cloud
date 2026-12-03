import { describe, expect, test } from '@jest/globals';
import {
  browserSessionCookieNames,
  browserSessionPepperBinding,
  cookieValues,
  hasNextAuthSessionCookie,
  isBrowserSessionBindingCurrent,
  utsBrowserSessionEnvironment,
  utsBrowserSessionServingEnvironment,
} from './browser-session-config';

describe('utsBrowserSessionEnvironment', () => {
  test.each([
    [{}, 'development'],
    [{ UTS_BROWSER_SESSIONS: 'off' }, 'development'],
    [{ VERCEL: '1' }, null],
    [{ VERCEL: '1', VERCEL_ENV: 'production' }, null],
    [{ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' }, 'production'],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }, 'staging'],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }, null],
    [{ VERCEL_ENV: 'development' }, 'development'],
    [{ VERCEL_ENV: 'development', VERCEL_TARGET_ENV: 'development' }, 'development'],
    [{ VERCEL: '1', VERCEL_ENV: 'development' }, null],
    [{ VERCEL_ENV: 'development', VERCEL_TARGET_ENV: 'production' }, null],
    [{ VERCEL_TARGET_ENV: 'staging' }, null],
  ])('%j serves %s', (runtime, expected) => {
    expect(utsBrowserSessionEnvironment(runtime)).toBe(expected);
  });
});

test('a retired switch value cannot turn a serving deployment off', () => {
  const staging = {
    UTS_BROWSER_SESSIONS: 'off',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'staging',
  };
  expect(utsBrowserSessionEnvironment(staging)).toBe('staging');
  expect(utsBrowserSessionServingEnvironment(staging)).toBe('staging');
  expect(
    utsBrowserSessionServingEnvironment({ ...staging, VERCEL_TARGET_ENV: 'preview' })
  ).toBeNull();
});

describe('hasNextAuthSessionCookie', () => {
  test('answers presence of the retired cookie and its chunks only', () => {
    expect(hasNextAuthSessionCookie('next-auth.session-token=a')).toBe(true);
    expect(hasNextAuthSessionCookie('__Secure-next-auth.session-token.1=a')).toBe(true);
    expect(hasNextAuthSessionCookie('kilo-web-session=a; next-auth.session-token=b')).toBe(true);
    expect(hasNextAuthSessionCookie('next-auth.session-token-other=a')).toBe(false);
    expect(hasNextAuthSessionCookie('kilo-web-session=a')).toBe(false);
    expect(hasNextAuthSessionCookie(null)).toBe(false);
  });
});

describe('browserSessionCookieNames', () => {
  test('deployed environments use __Host- cookies; local development does not', () => {
    expect(browserSessionCookieNames('production')).toEqual({
      session: '__Host-kilo-web-session',
      transaction: '__Host-kilo-web-tx',
    });
    expect(browserSessionCookieNames('staging').session).toBe('__Host-kilo-web-session');
    expect(browserSessionCookieNames('development')).toEqual({
      session: 'kilo-web-session',
      transaction: 'kilo-web-tx',
    });
  });
});

describe('cookieValues', () => {
  test('returns every value of the exact name only', () => {
    const header = 'a=1; kilo-web-session=x; __Host-kilo-web-session=y; kilo-web-session=z';
    expect(cookieValues(header, 'kilo-web-session')).toEqual(['x', 'z']);
    expect(cookieValues(null, 'kilo-web-session')).toEqual([]);
  });
});

describe('pepper binding', () => {
  test('binds to the pepper without revealing it, and to an absent pepper', () => {
    const binding = browserSessionPepperBinding('pepper-1');
    expect(binding).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(binding).not.toContain('pepper-1');
    expect(isBrowserSessionBindingCurrent(binding, 'pepper-1')).toBe(true);
    expect(isBrowserSessionBindingCurrent(binding, 'pepper-2')).toBe(false);
    expect(isBrowserSessionBindingCurrent(binding, null)).toBe(false);
    expect(browserSessionPepperBinding(null)).toBe('none');
    expect(isBrowserSessionBindingCurrent('none', null)).toBe(true);
    expect(isBrowserSessionBindingCurrent('none', 'pepper-1')).toBe(false);
  });
});
