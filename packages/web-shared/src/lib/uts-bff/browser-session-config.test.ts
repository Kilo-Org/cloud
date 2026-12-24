import { describe, expect, test } from '@jest/globals';
import {
  browserAuthorityCookiePrefixes,
  browserSessionCookieNames,
  browserSessionPepperBinding,
  cookieValues,
  formatBrowserAuthorityCookie,
  hasBrowserBindingCookie,
  hasNextAuthSessionCookie,
  hasScopedBrowserAuthorityCookie,
  isBrowserSessionBindingCurrent,
  isSecureBrowserAuthority,
  matchBrowserAuthorityCookiePair,
  utsBrowserSessionEnvironment,
  utsBrowserSessionServingEnvironment,
} from './browser-session-config';

describe('utsBrowserSessionEnvironment', () => {
  test.each([
    [{}, 'development'],
    [{ VERCEL: '1' }, null],
    [{ VERCEL: '1', VERCEL_ENV: 'production' }, null],
    [{ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' }, 'production'],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }, null],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }, null],
    [{ VERCEL_ENV: 'development' }, 'development'],
    [{ VERCEL_ENV: 'development', VERCEL_TARGET_ENV: 'development' }, 'development'],
    [{ VERCEL: '1', VERCEL_ENV: 'development' }, null],
    [{ VERCEL_ENV: 'development', VERCEL_TARGET_ENV: 'production' }, null],
    [{ VERCEL_TARGET_ENV: 'staging' }, null],
  ])('%j serves %s', (runtime, expected) => {
    expect(utsBrowserSessionEnvironment(runtime)).toBe(expected);
    expect(utsBrowserSessionServingEnvironment(runtime)).toBe(expected);
  });
});

describe('hasNextAuthSessionCookie', () => {
  test('answers presence of the retired cookie and its chunks only', () => {
    expect(hasNextAuthSessionCookie('next-auth.session-token=a')).toBe(true);
    expect(hasNextAuthSessionCookie('__Secure-next-auth.session-token.1=a')).toBe(true);
    expect(hasNextAuthSessionCookie('kilo-web-session=a; next-auth.session-token=b')).toBe(true);
    expect(hasNextAuthSessionCookie('next-auth.session-token-other=a')).toBe(false);
    expect(hasNextAuthSessionCookie('next-auth.session-token=')).toBe(false);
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

describe('isSecureBrowserAuthority', () => {
  test('derives the flag from the setup origin when a setup is given', () => {
    expect(isSecureBrowserAuthority({ appOrigin: 'https://app.example.test' }, {})).toBe(true);
    expect(
      isSecureBrowserAuthority({ appOrigin: 'http://app.example.test' }, { VERCEL: '1' })
    ).toBe(true);
    expect(isSecureBrowserAuthority({ appOrigin: 'http://app.example.test' }, {})).toBe(false);
  });

  test('keeps a production process Secure even when its development setup uses an HTTP origin', () => {
    expect(
      isSecureBrowserAuthority({ appOrigin: 'http://app.example.test' }, { NODE_ENV: 'production' })
    ).toBe(true);
    expect(
      isSecureBrowserAuthority(
        { appOrigin: 'http://app.example.test' },
        { NODE_ENV: 'production', VERCEL_ENV: 'development' }
      )
    ).toBe(true);
    expect(
      isSecureBrowserAuthority(
        { appOrigin: 'http://app.example.test' },
        { APP_URL_OVERRIDE: 'https://app.example.test' }
      )
    ).toBe(true);
    expect(isSecureBrowserAuthority({ appOrigin: 'http://app.example.test' }, {})).toBe(false);
  });

  test('falls back to the serving runtime without a setup', () => {
    expect(isSecureBrowserAuthority(undefined, { VERCEL: '1' })).toBe(true);
    expect(
      isSecureBrowserAuthority(undefined, {
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
      })
    ).toBe(true);
    expect(
      isSecureBrowserAuthority(undefined, { APP_URL_OVERRIDE: 'https://app.example.test' })
    ).toBe(true);
    expect(
      isSecureBrowserAuthority(undefined, {
        APP_URL_OVERRIDE: 'http://app.example.test',
        NODE_ENV: 'production',
      })
    ).toBe(false);
    expect(isSecureBrowserAuthority(undefined, { NODE_ENV: 'production' })).toBe(true);
    expect(isSecureBrowserAuthority(undefined, { NODE_ENV: 'test' })).toBe(false);
  });
});

describe('browser authority cookie rules', () => {
  test('builds prefixes and formats cookies from one secure flag', () => {
    expect(browserAuthorityCookiePrefixes(true)).toEqual({
      host: '__Host-',
      binding: '__Host-kilo-web-binding-',
      session: '__Host-kilo-web-authority-',
    });
    expect(browserAuthorityCookiePrefixes(false)).toEqual({
      host: '',
      binding: 'kilo-web-binding-',
      session: 'kilo-web-authority-',
    });
    expect(formatBrowserAuthorityCookie(true, 'kilo-web-authority-gen', 'v', 'Max-Age=0')).toBe(
      '__Host-kilo-web-authority-gen=v; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure'
    );
    expect(formatBrowserAuthorityCookie(false, 'kilo-web-binding-hash', 'v', 'Max-Age=60')).toBe(
      'kilo-web-binding-hash=v; Path=/; Max-Age=60; HttpOnly; SameSite=Lax'
    );
  });

  test('matches pairs case-sensitively and reports exact spellings', () => {
    expect(matchBrowserAuthorityCookiePair('__Host-kilo-web-binding-abc=1')).toEqual({
      kind: 'binding',
      hostPrefixed: true,
      exact: true,
    });
    expect(matchBrowserAuthorityCookiePair('kilo-web-authority-0000=v')).toEqual({
      kind: 'session',
      hostPrefixed: false,
      exact: true,
    });
    expect(matchBrowserAuthorityCookiePair('__Host-KILO-WEB-BINDING-abc=1')).toEqual({
      kind: 'binding',
      hostPrefixed: true,
      exact: false,
    });
    expect(matchBrowserAuthorityCookiePair('__HOST-kilo-web-authority-0000=v')).toMatchObject({
      kind: 'session',
      hostPrefixed: true,
      exact: false,
    });
    expect(matchBrowserAuthorityCookiePair('kilo-web-binding-extra=1')).toMatchObject({
      kind: 'binding',
      exact: true,
    });
    expect(matchBrowserAuthorityCookiePair('kilo-web-bindingless=1')).toBeNull();
    expect(matchBrowserAuthorityCookiePair('next-auth.session-token=x')).toBeNull();
  });

  test('binding and authority presence share the strict parser spelling rules', () => {
    const secure = { VERCEL: '1' };
    expect(hasBrowserBindingCookie('__Host-kilo-web-binding-abc=1', secure)).toBe(true);
    expect(hasBrowserBindingCookie('kilo-web-binding-abc=1', secure)).toBe(false);
    expect(hasBrowserBindingCookie('__Host-KILO-WEB-BINDING-abc=1', secure)).toBe(false);
    expect(hasBrowserBindingCookie('kilo-web-binding-abc=1', {})).toBe(true);
    expect(hasScopedBrowserAuthorityCookie('__Host-kilo-web-authority-0000=v', secure)).toBe(true);
    expect(hasScopedBrowserAuthorityCookie('kilo-web-authority-0000=v', secure)).toBe(false);
    expect(hasScopedBrowserAuthorityCookie('__Host-KILO-WEB-AUTHORITY-0000=v', secure)).toBe(false);
    expect(hasScopedBrowserAuthorityCookie('kilo-web-authority-0000=v', {})).toBe(true);
    expect(hasBrowserBindingCookie(null, secure)).toBe(false);
    expect(hasScopedBrowserAuthorityCookie(null, secure)).toBe(false);
  });

  test.each([
    ['confirmed production labels', { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' }],
    ['production NODE_ENV', { NODE_ENV: 'production' }],
    ['an HTTPS app origin override', { APP_URL_OVERRIDE: 'https://app.example.test' }],
  ])('presence ignores bare planted cookies on an HTTPS runtime (%s)', (_label, runtime) => {
    expect(hasBrowserBindingCookie('kilo-web-binding-abc=1', runtime)).toBe(false);
    expect(hasBrowserBindingCookie('__Host-kilo-web-binding-abc=1', runtime)).toBe(true);
    expect(hasScopedBrowserAuthorityCookie('kilo-web-authority-0000=v', runtime)).toBe(false);
    expect(hasScopedBrowserAuthorityCookie('__Host-kilo-web-authority-0000=v', runtime)).toBe(true);
  });

  test('presence keeps bare cookies when an explicit HTTP override serves development', () => {
    const runtime = { NODE_ENV: 'production', APP_URL_OVERRIDE: 'http://app.example.test' };
    expect(hasBrowserBindingCookie('kilo-web-binding-abc=1', runtime)).toBe(true);
    expect(hasScopedBrowserAuthorityCookie('kilo-web-authority-0000=v', runtime)).toBe(true);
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
