import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { clientReturnOrigin } from '../../src/signin/form-action';

/**
 * The client origin a sign-in page's `form-action` names: only the registered callback origin of
 * the web client's authorization request in `returnTo`, checked the way `/authorize` checks it.
 */

const CALLBACKS: Record<UtsEnvironment, string> = {
  production: 'https://app.kilo.ai/api/auth/uts/callback',
  development: 'http://localhost:3000/api/auth/uts/callback',
};

function authorizePath(params: readonly (readonly [string, string])[]): string {
  const search = new URLSearchParams();
  for (const [name, value] of params) search.append(name, value);
  return `/authorize?${search.toString()}`;
}

function webRequest(redirectUri: string, extra: readonly (readonly [string, string])[] = []) {
  return authorizePath([
    ['client_id', 'kilo-web'],
    ['redirect_uri', redirectUri],
    ['response_type', 'code'],
    ['state', 's-1'],
    ...extra,
  ]);
}

describe('clientReturnOrigin', () => {
  it.each([
    ['production', 'https://app.kilo.ai'],
    ['development', 'http://localhost:3000'],
  ] as const)(
    'gives the registered callback origin of a %s web client request',
    (environment, origin) => {
      expect(clientReturnOrigin(webRequest(CALLBACKS[environment]), environment)).toBe(origin);
    }
  );

  it.each([
    ['another origin', 'https://evil.example/api/auth/uts/callback'],
    ['another path on the registered origin', 'https://app.kilo.ai/api/auth/uts/other'],
    ['a trailing slash', 'https://app.kilo.ai/api/auth/uts/callback/'],
    ['a query', 'https://app.kilo.ai/api/auth/uts/callback?next=https://evil.example'],
    ['the development callback', CALLBACKS.development],
  ])('gives null for a redirect URI that is not registered: %s', (_name, redirectUri) => {
    expect(clientReturnOrigin(webRequest(redirectUri), 'production')).toBeNull();
  });

  it('gives null for a development request whose callback is not registered there', () => {
    expect(clientReturnOrigin(webRequest(CALLBACKS.production), 'development')).toBeNull();
  });

  it('accepts only a parsed HTTP loopback callback in development', () => {
    for (const origin of ['http://localhost:4100', 'http://127.0.0.1:4100']) {
      expect(clientReturnOrigin(webRequest(`${origin}/api/auth/uts/callback`), 'development')).toBe(
        origin
      );
    }
    for (const redirectUri of [
      'https://localhost:4100/api/auth/uts/callback',
      'http://0.0.0.0:4100/api/auth/uts/callback',
      'http://localhost:4100/api/auth/uts/callback?x=1',
      'http://localhost:4100/api/auth/uts/callback#x',
      'http://user@localhost:4100/api/auth/uts/callback',
      'http://localhost:4100/api/auth/uts/other',
      'http://localhost:4101/api/auth/uts/callback/',
    ]) {
      expect(clientReturnOrigin(webRequest(redirectUri), 'development')).toBeNull();
    }
  });

  it.each(['production', 'development'] as const)(
    'gives the sole registered origin for an omitted redirect_uri in %s',
    environment => {
      const returnTo = authorizePath([['client_id', 'kilo-web']]);
      expect(clientReturnOrigin(returnTo, environment)).toBe(
        new URL(CALLBACKS[environment]).origin
      );
    }
  );

  it('gives null when client_id is missing or repeated', () => {
    for (const params of [
      [['redirect_uri', CALLBACKS.production]],
      [
        ['client_id', 'kilo-web'],
        ['client_id', 'kilo-web'],
      ],
      [
        ['client_id', 'kilo-web'],
        ['client_id', 'kilo-web'],
        ['redirect_uri', CALLBACKS.production],
      ],
    ] as const) {
      expect(clientReturnOrigin(authorizePath(params), 'production')).toBeNull();
    }
  });

  it('gives null when redirect_uri is repeated', () => {
    const returnTo = authorizePath([
      ['client_id', 'kilo-web'],
      ['redirect_uri', CALLBACKS.production],
      ['redirect_uri', 'https://evil.example/api/auth/uts/callback'],
    ]);
    expect(clientReturnOrigin(returnTo, 'production')).toBeNull();
  });

  it('gives null for every client but the web client', () => {
    // A native client always shows the confirm page, and a third-party client the consent page.
    for (const [clientId, redirectUri] of [
      ['kilo-cli', 'http://127.0.0.1:4100/callback'],
      ['kilo-mobile', 'com.kilocode.kiloapp:/oauth/callback'],
      ['https://client.example.com/metadata', 'https://client.example.com/callback'],
      ['unknown-client', CALLBACKS.production],
    ] as const) {
      const returnTo = authorizePath([
        ['client_id', clientId],
        ['redirect_uri', redirectUri],
      ]);
      expect(clientReturnOrigin(returnTo, 'production')).toBeNull();
      expect(clientReturnOrigin(returnTo, 'development')).toBeNull();
    }
  });

  it('gives null without an authorization request', () => {
    const query = new URLSearchParams([
      ['client_id', 'kilo-web'],
      ['redirect_uri', CALLBACKS.production],
    ]).toString();
    for (const returnTo of [
      null,
      '/signin/done',
      `/device?${query}`,
      `/authorize/other?${query}`,
      `//evil.example/authorize?${query}`,
      `https://evil.example/authorize?${query}`,
    ]) {
      expect(clientReturnOrigin(returnTo, 'production')).toBeNull();
    }
  });
});
