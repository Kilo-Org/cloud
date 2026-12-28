import {
  type JWK,
  SignJWT,
  decodeProtectedHeader,
  exportJWK,
  exportPKCS8,
  generateKeyPair,
  jwtVerify,
} from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import type { UtsConfig } from '../../src/env';
import { type ClientCredentials, readSignInConfig } from '../../src/signin/providers/config';
import { signInInput } from '../secrets-support';
import {
  authorizationUrl,
  normalizeEmail,
  providerIdentity,
  verifyIdToken,
  workosAuthorizationUrl,
  workosIdentity,
} from '../../src/signin/providers/exchange';
import {
  PROVIDER_SPECS,
  type OidcSpec,
  type ProviderSpec,
  WORKOS_ENDPOINTS,
  provesReauthentication,
} from '../../src/signin/providers/specs';
import { flowSecrets, returnPathOf } from '../../src/signin/flows';
import { requiresReauthentication } from '../../src/signin/reauthentication';

/** The Worker's test configuration (`wrangler.test.jsonc`), without runtime bindings. */
const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

/**
 * The provider side of a sign-in: configuration, the authorization request, and the code exchange
 * and identity check against a stand-in provider that `fetch` answers. Every key and value here is
 * synthetic.
 */

const REDIRECT = 'http://localhost:8800/signin/oauth/google/callback';
const FLOW = { state: 'state-value', challenge: 'challenge-value', nonce: 'nonce-value' };
const secret: ClientCredentials = { kind: 'secret', clientId: 'client-1', clientSecret: 'shh' };

function oidcSpec(provider: 'google' | 'openai' | 'apple' | 'anthropic' | 'linkedin'): OidcSpec {
  const spec = PROVIDER_SPECS[provider];
  if (spec.protocol !== 'oidc') throw new Error('not OpenID Connect');
  return spec;
}

describe('authorization request', () => {
  it('sends state, nonce and PKCE S256 to an OpenID Connect provider', () => {
    const url = authorizationUrl(PROVIDER_SPECS.google, 'client-1', REDIRECT, FLOW);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'client-1',
      redirect_uri: REDIRECT,
      scope: 'openid email profile',
      state: 'state-value',
      nonce: 'nonce-value',
      code_challenge: 'challenge-value',
      code_challenge_method: 'S256',
    });
  });

  it('asks Apple for form_post without PKCE, and OpenAI for its resource', () => {
    const apple = authorizationUrl(PROVIDER_SPECS.apple, 'services.id', REDIRECT, FLOW);
    expect(apple.searchParams.get('response_mode')).toBe('form_post');
    expect(apple.searchParams.has('code_challenge')).toBe(false);
    const openai = authorizationUrl(PROVIDER_SPECS.openai, 'client-1', REDIRECT, FLOW);
    expect(openai.searchParams.get('resource')).toBe('https://api.openai.com/v1');
    const linkedin = authorizationUrl(PROVIDER_SPECS.linkedin, 'client-1', REDIRECT, FLOW);
    expect(linkedin.searchParams.has('code_challenge')).toBe(false);
  });

  it('sends PKCE but no nonce to GitHub and Discord, which have no OpenID Connect', () => {
    for (const provider of ['github', 'discord'] as const) {
      const url = authorizationUrl(PROVIDER_SPECS[provider], 'client-1', REDIRECT, FLOW);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.has('nonce')).toBe(false);
    }
  });

  it('asks Anaconda for exactly what Web asks it for', () => {
    const url = authorizationUrl(PROVIDER_SPECS.anaconda, 'client-1', REDIRECT, FLOW);
    expect(url.origin + url.pathname).toBe('https://anaconda.com/api/auth/oauth2/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'client-1',
      redirect_uri: REDIRECT,
      scope: 'openid profile email',
      state: 'state-value',
      nonce: 'nonce-value',
      code_challenge: 'challenge-value',
      code_challenge_method: 'S256',
    });
  });
});

describe('new authentication', () => {
  it('is asked for by prompt=login, max_age or a browser recovery request only', () => {
    for (const query of [
      'scope=openid&prompt=login',
      'scope=openid+email&prompt=login+consent',
      'scope=openid&max_age=0',
      'scope=openid&max_age=3600',
      'client_id=kilo-web&recovery_request=signed',
      // An empty value counts as absent, as at `/authorize`.
      'scope=openid&prompt=&prompt=login',
      'scope=&scope=openid&prompt=login',
      'scope=openid&max_age=&max_age=60',
    ]) {
      expect(requiresReauthentication(`/authorize?${query}`), query).toBe(true);
    }
    for (const path of [
      '/authorize?scope=openid',
      '/authorize?scope=openid&prompt=consent',
      '/authorize?scope=openid&prompt=create',
      '/authorize?scope=openid&max_age=',
      '/authorize?scope=openid&prompt=',
      '/authorize?scope=openid&recovery_request=',
      // An OAuth request without an OIDC scope ignores both parameters.
      '/authorize?scope=kilo-gateway%3Ainference&prompt=login&max_age=0',
      '/device?prompt=login&scope=openid',
      '/signin/done',
    ]) {
      expect(requiresReauthentication(path), path).toBe(false);
    }
  });

  it('reaches every provider that can prove it as prompt=login and max_age=0', () => {
    const proving: string[] = [];
    for (const [provider, spec] of Object.entries(PROVIDER_SPECS)) {
      const plain = authorizationUrl(spec, 'client-1', REDIRECT, FLOW).searchParams;
      expect(plain.has('prompt') || plain.has('max_age')).toBe(false);
      if (!provesReauthentication(spec)) continue;
      proving.push(provider);
      const params = authorizationUrl(spec, 'client-1', REDIRECT, FLOW, true).searchParams;
      expect([params.get('prompt'), params.get('max_age')], provider).toEqual(['login', '0']);
    }
    expect(proving.sort()).toEqual(['anaconda', 'anthropic']);
  });

  it('reaches the identity provider behind WorkOS as prompt=login', () => {
    const sso = {
      status: 'on' as const,
      clientId: 'client_workos',
      apiKey: 'sk_test',
      endpoints: WORKOS_ENDPOINTS,
    };
    const url = (reauthenticate: boolean) =>
      workosAuthorizationUrl(sso, REDIRECT, FLOW, 'conn_1', { reauthenticate });
    expect(url(true).searchParams.get('prompt')).toBe('login');
    expect(url(false).searchParams.has('prompt')).toBe(false);
  });
});

describe('flow values', () => {
  it('derive the PKCE pair and the nonce from the binder', async () => {
    const binder = 'A'.repeat(43);
    const one = await flowSecrets(binder);
    expect(one).toEqual(await flowSecrets(binder));
    expect(one.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(one.verifier))
    );
    expect(one.challenge).toBe(Buffer.from(digest).toString('base64url'));
    expect(one.nonce).not.toBe(one.verifier);
    expect((await flowSecrets('B'.repeat(43))).verifier).not.toBe(one.verifier);
  });

  it('return only to the issuer sign-in destinations', () => {
    expect(returnPathOf('/authorize?client_id=kilo-cli&state=x')).toBe(
      '/authorize?client_id=kilo-cli&state=x'
    );
    // Only an authorization request keeps its query: a device code never rides in a return path.
    for (const value of ['/device?user_code=ABCD-EFGH', '/device?continuation=x', '/device#a']) {
      expect(returnPathOf(value)).toBe('/device');
    }
    expect(returnPathOf('/signin/done?x=1')).toBe('/signin/done');
    // The secret-CRUD confirmation page is NOT a sign-in return destination: recovery
    // goes through Web (which mints the BFF handle), so it falls back like any other path.
    const requestId = '11111111-1111-4111-8111-111111111111';
    const nonce = 'n'.repeat(43);
    expect(returnPathOf(`/confirm/secret-crud?request_id=${requestId}&nonce=${nonce}`)).toBe(
      '/signin/done'
    );
    for (const value of [
      null,
      'https://evil.example.com/authorize',
      '//evil.example.com/authorize',
      '/\\evil.example.com',
      '/token',
      '/authorize/../token',
    ]) {
      expect(returnPathOf(value)).toBe('/signin/done');
    }
  });

  it('normalize an address to the identity store form', () => {
    expect(normalizeEmail(' Someone@Example.COM ')).toBe('someone@example.com');
    expect(normalizeEmail('no-at-sign')).toBeNull();
    expect(normalizeEmail(`${'a'.repeat(320)}@example.com`)).toBeNull();
    expect(normalizeEmail(undefined)).toBeNull();
  });
});

describe('configuration', () => {
  it('offers a provider only when every value is set, and flags a partial one', () => {
    const settings = readSignInConfig(
      signInInput({
        SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
        SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
        SIGNIN_GITHUB_CLIENT_ID: 'github-client',
        SIGNIN_APPLE_CLIENT_ID: 'apple-client',
        SIGNIN_APPLE_TEAM_ID: 'TEAM',
      }),
      config
    );
    expect(settings.providers.google).toMatchObject({
      status: 'on',
      credentials: { kind: 'secret', clientId: 'google-client' },
    });
    expect(settings.providers.github).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_GITHUB_CLIENT_SECRET'],
    });
    expect(settings.providers.apple).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_APPLE_KEY_ID', 'SIGNIN_APPLE_PRIVATE_KEY'],
    });
    expect(settings.providers.discord).toEqual({ status: 'off' });
    expect(settings.sso).toEqual({ status: 'off' });
    expect(settings.emailHashKey).toEqual({ status: 'off' });
  });

  it('keeps a method off while all of its plain vars are unset, whatever the bundle holds', () => {
    // STS delivers every secret the policy grants, including those of methods this environment
    // has not turned on: the vars are the switch, so the method stays off, not misconfigured.
    const delivered = readSignInConfig(
      signInInput({
        SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'private-key',
        SIGNIN_GITHUB_CLIENT_SECRET: 'github-secret',
        SIGNIN_WORKOS_API_KEY: 'workos-key',
      }),
      config
    );
    expect(delivered.providers.anthropic).toEqual({ status: 'off' });
    expect(delivered.providers.github).toEqual({ status: 'off' });
    expect(delivered.sso).toEqual({ status: 'off' });
    // No usable bundle: off at once, without waiting for STS to say which secrets exist.
    expect(
      readSignInConfig({ vars: {}, secrets: { status: 'unavailable' } }, config).providers.anthropic
    ).toEqual({ status: 'off' });
  });

  it('counts a plain var that holds only whitespace as unset', () => {
    const blank = readSignInConfig(
      signInInput({
        SIGNIN_GITHUB_CLIENT_ID: '   ',
        SIGNIN_GITHUB_CLIENT_SECRET: 'github-secret',
      }),
      config
    );
    expect(blank.providers.github).toEqual({ status: 'off' });
    const partial = readSignInConfig(
      signInInput({
        SIGNIN_APPLE_CLIENT_ID: 'apple-client',
        SIGNIN_APPLE_TEAM_ID: '  ',
        SIGNIN_APPLE_KEY_ID: 'KEY',
        SIGNIN_APPLE_PRIVATE_KEY: 'private-key',
      }),
      config
    );
    expect(partial.providers.apple).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_APPLE_TEAM_ID'],
    });
  });

  it('turns a method on once its vars are set and its secret is delivered', () => {
    expect(
      readSignInConfig(
        signInInput({
          SIGNIN_GITHUB_CLIENT_ID: 'github-client',
          SIGNIN_GITHUB_CLIENT_SECRET: 'github-secret',
        }),
        config
      ).providers.github
    ).toMatchObject({
      status: 'on',
      credentials: { kind: 'secret', clientId: 'github-client', clientSecret: 'github-secret' },
    });
  });

  it('stays misconfigured when the vars are set and the secret is missing or empty', () => {
    const missing = { status: 'misconfigured', missing: ['SIGNIN_GITHUB_CLIENT_SECRET'] };
    for (const secret of [{ SIGNIN_GITHUB_CLIENT_SECRET: '' }, {}]) {
      expect(
        readSignInConfig(
          signInInput({ SIGNIN_GITHUB_CLIENT_ID: 'github-client', ...secret }),
          config
        ).providers.github
      ).toEqual(missing);
    }
  });

  it('stays misconfigured when only some plain vars of a method are set', () => {
    expect(
      readSignInConfig(
        signInInput({
          SIGNIN_ANTHROPIC_CLIENT_ID: 'anthropic-client',
          SIGNIN_ANTHROPIC_ASSERTION_PRIVATE_KEY: 'private-key',
        }),
        config
      ).providers.anthropic
    ).toEqual({
      status: 'misconfigured',
      missing: [
        'SIGNIN_ANTHROPIC_ASSERTION_AUDIENCE',
        'SIGNIN_ANTHROPIC_ASSERTION_ISSUER',
        'SIGNIN_ANTHROPIC_ASSERTION_SUBJECT',
        'SIGNIN_ANTHROPIC_ASSERTION_KEY_ID',
      ],
    });
  });

  it('accepts local stand-in endpoints in development only', () => {
    const SIGNIN_DEV_ENDPOINTS = JSON.stringify({
      github: {
        authorization: 'http://127.0.0.1:9003/login/oauth/authorize',
        token: 'http://127.0.0.1:9003/login/oauth/access_token',
        api: 'http://127.0.0.1:9003/api',
      },
    });
    const env = {
      SIGNIN_GITHUB_CLIENT_ID: 'id',
      SIGNIN_GITHUB_CLIENT_SECRET: 's',
      SIGNIN_DEV_ENDPOINTS,
    };
    expect(readSignInConfig(signInInput(env), config).providers.github).toMatchObject({
      spec: { endpoints: { api: 'http://127.0.0.1:9003/api' } },
    });
    // Outside development, or with a remote endpoint, every provider and SSO is misconfigured;
    // the rest of the Worker keeps working.
    const misconfigured = { status: 'misconfigured', missing: ['SIGNIN_DEV_ENDPOINTS'] };
    const production = readSignInConfig(
      signInInput({
        ...env,
        SIGNIN_WORKOS_CLIENT_ID: 'client_1',
        SIGNIN_WORKOS_API_KEY: 'sk_test',
      }),
      { ...config, environment: 'production' }
    );
    expect(production.providers.github).toEqual(misconfigured);
    expect(production.sso).toEqual(misconfigured);
    const remote = JSON.stringify({
      github: {
        authorization: 'https://github.example/a',
        token: 'https://github.example/t',
        api: 'https://github.example',
      },
    });
    expect(
      readSignInConfig(signInInput({ ...env, SIGNIN_DEV_ENDPOINTS: remote }), config).providers
        .github
    ).toEqual(misconfigured);
  });
});

type Recorded = { url: string; init: RequestInit | undefined };

/** The body a recorded call sent; every token request here sends a string. */
function bodyOf(call: Recorded): string {
  const body = call.init?.body;
  if (typeof body !== 'string') throw new Error('expected a string body');
  return body;
}

/** Answers `fetch` by URL prefix and records each call. */
function standIn(
  routes: Record<string, (init: RequestInit | undefined) => Response | Promise<Response>>
) {
  const calls: Recorded[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    const route = Object.keys(routes).find(prefix => url.startsWith(prefix));
    if (route === undefined) throw new TypeError(`no stand-in for ${url}`);
    return await routes[route](init);
  });
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const ISSUER = 'https://idp.test';
let signingKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  signingKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'idp-key', alg: 'RS256', use: 'sig' };
});

function testSpec(overrides: Partial<OidcSpec> = {}): OidcSpec {
  return {
    ...oidcSpec('google'),
    endpoints: {
      issuers: [ISSUER],
      authorization: `${ISSUER}/authorize`,
      token: `${ISSUER}/token`,
      jwks: `${ISSUER}/jwks-${crypto.randomUUID()}`,
    },
    ...overrides,
  };
}

async function idToken(
  claims: Record<string, unknown>,
  audience: string | string[] = 'client-1',
  { key = signingKey, kid = 'idp-key', issuedAt = Math.floor(Date.now() / 1000) } = {}
) {
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 300)
    .sign(key);
}

function oidcStandIn(spec: OidcSpec, token: string, tokenStatus = 200) {
  return standIn({
    [spec.endpoints.token]: () =>
      Response.json(tokenStatus === 200 ? { id_token: token, access_token: 'at' } : {}, {
        status: tokenStatus,
      }),
    [spec.endpoints.jwks]: () => Response.json({ keys: [publicJwk] }),
  });
}

const callback = { code: 'code-1', redirectUri: REDIRECT, verifier: 'verifier-1', nonce: 'n-1' };

describe('OpenID Connect identity', () => {
  it('accepts a new auth_time and refuses a stale, future, malformed or absent one', async () => {
    const reauthenticatedSince = new Date();
    const started = Math.floor(reauthenticatedSince.getTime() / 1000);
    const cases: [unknown, string | null][] = [
      [started, null],
      [started + 5, null],
      // Within the clock skew the two servers may have.
      [started - 30, null],
      [started - 120, 'id_token_auth_time_stale'],
      [started - 86_400, 'id_token_auth_time_stale'],
      [started + 3_600, 'id_token_auth_time_stale'],
      ['now', 'id_token_auth_time_missing'],
      [undefined, 'id_token_auth_time_missing'],
    ];
    for (const [authTime, reason] of cases) {
      const spec = testSpec({ reauthentication: 'oidc_auth_time' });
      const token = await idToken({
        sub: 'user-1',
        nonce: 'n-1',
        ...(authTime === undefined ? {} : { auth_time: authTime }),
      });
      oidcStandIn(spec, token);
      const result = await providerIdentity(spec, secret, { ...callback, reauthenticatedSince });
      if (reason !== null) {
        expect(result, String(authTime)).toEqual({
          status: 'failed',
          failure: { kind: 'stale', reason },
        });
      } else {
        if (result.status !== 'ok') throw new Error(`refused ${String(authTime)}`);
        // The skew it admits never dates the authentication before the flow or after now.
        const at = result.identity.authenticatedAt?.getTime() ?? 0;
        expect(at, String(authTime)).toBeGreaterThanOrEqual(reauthenticatedSince.getTime());
        expect(at, String(authTime)).toBeLessThanOrEqual(Date.now());
      }
      // An ordinary sign-in reads no `auth_time`, and proves no authentication.
      const ordinary = await providerIdentity(spec, secret, callback);
      if (ordinary.status !== 'ok') throw new Error('refused an ordinary sign-in');
      expect(ordinary.identity).not.toHaveProperty('authenticatedAt');
      vi.restoreAllMocks();
    }
  });

  it('never spends the code of a provider that cannot prove a new authentication', async () => {
    const calls = standIn({});
    const specs: ProviderSpec[] = [
      PROVIDER_SPECS.google,
      PROVIDER_SPECS.openai,
      PROVIDER_SPECS.gitlab,
      PROVIDER_SPECS.github,
      PROVIDER_SPECS.discord,
      PROVIDER_SPECS.linkedin,
      PROVIDER_SPECS.apple,
    ];
    for (const spec of specs) {
      expect(
        await providerIdentity(spec, secret, { ...callback, reauthenticatedSince: new Date() })
      ).toEqual({
        status: 'failed',
        failure: { kind: 'stale', reason: 'reauthentication_unsupported' },
      });
    }
    expect(calls).toEqual([]);
  });

  it('verifies the ID token and proves a Gmail or Workspace address only', async () => {
    const spec = testSpec();
    const cases: [Record<string, unknown>, string, boolean][] = [
      [{ email: 'Person@Gmail.com', email_verified: true }, 'person@gmail.com', true],
      [{ email: 'Person@Googlemail.com', email_verified: true }, 'person@googlemail.com', true],
      [
        { email: 'person@corp.example', email_verified: true, hd: 'corp.example' },
        'person@corp.example',
        true,
      ],
      // A verified address that Google does not host proves nothing.
      [
        { email: 'person@elsewhere.example', email_verified: true },
        'person@elsewhere.example',
        false,
      ],
      [{ email: 'person@gmail.com', email_verified: false }, 'person@gmail.com', false],
      [{ email: 'person@googlemail.com', email_verified: false }, 'person@googlemail.com', false],
    ];
    for (const [claims, email, proven] of cases) {
      oidcStandIn(spec, await idToken({ sub: 'user-1', nonce: 'n-1', ...claims }));
      expect(await providerIdentity(spec, secret, callback)).toEqual({
        status: 'ok',
        identity: {
          subject: 'user-1',
          issuer: ISSUER,
          email,
          emailProven: proven,
          workosConnectionId: null,
          workosOrganizationId: null,
          profile: {
            clientId: 'client-1',
            ...(typeof claims.hd === 'string' ? { hostedDomain: claims.hd } : {}),
          },
        },
      });
      vi.restoreAllMocks();
    }
  });

  it('answers retryable when the token endpoint sends an oversized body', async () => {
    const spec = testSpec();
    const token = await idToken({ sub: 'user-1', nonce: 'n-1', email: 'person@gmail.com' });
    standIn({
      [spec.endpoints.token]: () =>
        new Response(
          JSON.stringify({ id_token: token, access_token: 'at', pad: 'x'.repeat(70_000) }),
          { status: 200 }
        ),
      [spec.endpoints.jwks]: () => Response.json({ keys: [publicJwk] }),
    });
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({
      status: 'failed',
      failure: { kind: 'retryable' },
    });
  });

  it('keeps a valid name when the picture is unusable', async () => {
    const spec = testSpec();
    oidcStandIn(
      spec,
      await idToken({
        sub: 'user-1',
        nonce: 'n-1',
        email: 'person@gmail.com',
        email_verified: true,
        name: 'New Person',
        picture: `https://example.test/${'x'.repeat(2048)}`,
      })
    );
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({
      status: 'ok',
      identity: { profile: { clientId: 'client-1', name: 'New Person' } },
    });
  });

  it.each([
    [{ name: '  New Person ' }, 'New Person'],
    [{ name: '', given_name: 'New', family_name: 'Person' }, 'New Person'],
    [{ name: '   ', given_name: ' New ' }, 'New'],
    [{ family_name: 'Person' }, 'Person'],
    [{ name: 'New Person', given_name: 'Other', family_name: 'Name' }, 'New Person'],
  ])('reads the display name from %o', async (claims, name) => {
    const spec = testSpec();
    oidcStandIn(
      spec,
      await idToken({
        sub: 'user-1',
        nonce: 'n-1',
        email: 'person@gmail.com',
        email_verified: true,
        ...claims,
      })
    );
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({
      status: 'ok',
      identity: { profile: { clientId: 'client-1', name } },
    });
  });

  it.each([[{}], [{ name: '  ', given_name: '', family_name: ' ' }], [{ given_name: 7 }]])(
    'sends no display name for %o',
    async claims => {
      const spec = testSpec();
      oidcStandIn(
        spec,
        await idToken({
          sub: 'user-1',
          nonce: 'n-1',
          email: 'person@gmail.com',
          email_verified: true,
          ...claims,
        })
      );
      const result = await providerIdentity(spec, secret, callback);
      expect(result.status === 'ok' && result.identity.profile).toEqual({ clientId: 'client-1' });
    }
  );

  it.each([
    [{ name: 'a'.repeat(201), given_name: 'New', family_name: 'Person' }, 'New Person'],
    [{ name: 'Ada\u0000Lovelace', given_name: 'New', family_name: 'Person' }, 'New Person'],
    [{ name: 'Ada\u2800Lovelace', given_name: 'New', family_name: 'Person' }, 'New Person'],
    [{ name: 'undefined undefined', given_name: 'New', family_name: 'Person' }, 'New Person'],
  ])('falls back from an unsearchable display name in %o', async (claims, name) => {
    const spec = testSpec();
    oidcStandIn(
      spec,
      await idToken({
        sub: 'user-1',
        nonce: 'n-1',
        email: 'person@example.com',
        email_verified: true,
        ...claims,
      })
    );
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({
      status: 'ok',
      identity: { profile: { clientId: 'client-1', name } },
    });
  });

  it('accepts a display name of exactly 200 characters', async () => {
    const spec = testSpec();
    const name = 'a'.repeat(200);
    oidcStandIn(
      spec,
      await idToken({
        sub: 'user-1',
        nonce: 'n-1',
        email: 'person@example.com',
        email_verified: true,
        name,
      })
    );
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({
      status: 'ok',
      identity: { profile: { clientId: 'client-1', name } },
    });
  });

  it('refuses an ID token that names an untrusted extra audience', async () => {
    const spec = testSpec();
    oidcStandIn(spec, await idToken({ sub: 'u', nonce: 'n-1' }, ['client-1', 'another-client']));
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({
      status: 'failed',
      failure: { kind: 'refused', reason: 'id_token_audience' },
    });
  });

  it('accepts a native audience list only when the token names none outside it', async () => {
    const spec = testSpec();
    const named = await idToken({ sub: 'u', nonce: 'n-1' }, [
      'com.kilocode.kiloapp',
      'com.kilocode.kiloapp.dev',
    ]);
    oidcStandIn(spec, named);
    expect(
      await verifyIdToken(spec, ['com.kilocode.kiloapp', 'com.kilocode.kiloapp.dev'], named)
    ).toMatchObject({ sub: 'u' });
    vi.restoreAllMocks();
    const extra = await idToken({ sub: 'u', nonce: 'n-1' }, [
      'com.kilocode.kiloapp',
      'com.example.hostile',
    ]);
    oidcStandIn(spec, extra);
    await expect(verifyIdToken(spec, ['com.kilocode.kiloapp'], extra)).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'id_token_audience' },
    });
  });

  it('sends the code with PKCE and the client secret in the body', async () => {
    const spec = testSpec();
    const calls = oidcStandIn(spec, await idToken({ sub: 'u', nonce: 'n-1' }));
    await providerIdentity(spec, secret, callback);
    const body = new URLSearchParams(bodyOf(calls[0]));
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'authorization_code',
      code: 'code-1',
      redirect_uri: REDIRECT,
      code_verifier: 'verifier-1',
      client_id: 'client-1',
      client_secret: 'shh',
    });
  });

  it('uses HTTP Basic and repeats the resource for OpenAI', async () => {
    const spec = testSpec({
      clientAuth: 'client_secret_basic',
      resource: 'https://api.openai.com/v1',
    });
    const calls = oidcStandIn(spec, await idToken({ sub: 'u', nonce: 'n-1', sid: 'sid_openai_1' }));
    const result = await providerIdentity(spec, secret, callback);
    expect(result).toMatchObject({
      status: 'ok',
      identity: { subject: 'u', sid: 'sid_openai_1' },
    });
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get('Authorization')).toBe(`Basic ${btoa('client-1:shh')}`);
    const body = new URLSearchParams(bodyOf(calls[0]));
    expect(body.get('resource')).toBe('https://api.openai.com/v1');
    expect(body.has('client_secret')).toBe(false);
  });

  it('omits sid when blank or containing NUL and preserves opaque sid verbatim without trimming', async () => {
    const spec = testSpec({
      clientAuth: 'client_secret_basic',
      resource: 'https://api.openai.com/v1',
    });
    for (const badSid of ['   ', 'sid\u0000bad']) {
      oidcStandIn(spec, await idToken({ sub: 'u', nonce: 'n-1', sid: badSid }));
      const result = await providerIdentity(spec, secret, callback);
      expect(result.status).toBe('ok');
      if (result.status === 'ok') {
        expect(result.identity.sid).toBeUndefined();
      }
      vi.restoreAllMocks();
    }
    oidcStandIn(spec, await idToken({ sub: 'u', nonce: 'n-1', sid: ' sid_padded ' }));
    const padded = await providerIdentity(spec, secret, callback);
    expect(padded).toMatchObject({ status: 'ok', identity: { sid: ' sid_padded ' } });
  });

  it('refuses a wrong nonce, a wrong audience and another issuer', async () => {
    const spec = testSpec();
    for (const token of [
      await idToken({ sub: 'u', nonce: 'other' }),
      await idToken({ sub: 'u', nonce: 'n-1' }, 'another-client'),
    ]) {
      oidcStandIn(spec, token);
      const result = await providerIdentity(spec, secret, callback);
      expect(result).toMatchObject({ status: 'failed', failure: { kind: 'refused' } });
      vi.restoreAllMocks();
    }
    oidcStandIn(
      testSpec({ ...spec, endpoints: { ...spec.endpoints, issuers: ['https://other.test'] } }),
      await idToken({ sub: 'u', nonce: 'n-1' })
    );
    expect(
      await providerIdentity(
        { ...spec, endpoints: { ...spec.endpoints, issuers: ['https://other.test'] } },
        secret,
        callback
      )
    ).toMatchObject({
      status: 'failed',
      failure: { kind: 'refused', reason: 'id_token_ERR_JWT_CLAIM_VALIDATION_FAILED' },
    });
  });

  it('lets LinkedIn leave the nonce out but never send another, and keeps it required for Google', async () => {
    const linkedin = testSpec({ idTokenNonce: oidcSpec('linkedin').idTokenNonce });
    const google = testSpec({ idTokenNonce: oidcSpec('google').idTokenNonce });
    expect([linkedin.idTokenNonce, google.idTokenNonce]).toEqual(['if_present', 'required']);
    // LinkedIn still gets the nonce on the authorization request.
    expect(
      authorizationUrl(PROVIDER_SPECS.linkedin, 'client-1', REDIRECT, FLOW).searchParams.get(
        'nonce'
      )
    ).toBe('nonce-value');

    oidcStandIn(linkedin, await idToken({ sub: 'member-1' }));
    expect(await providerIdentity(linkedin, secret, callback)).toMatchObject({
      status: 'ok',
      identity: { subject: 'member-1' },
    });
    vi.restoreAllMocks();
    oidcStandIn(linkedin, await idToken({ sub: 'member-1', nonce: 'n-1' }));
    expect(await providerIdentity(linkedin, secret, callback)).toMatchObject({ status: 'ok' });
    vi.restoreAllMocks();
    oidcStandIn(linkedin, await idToken({ sub: 'member-1', nonce: 'other' }));
    expect(await providerIdentity(linkedin, secret, callback)).toMatchObject({
      status: 'failed',
      failure: { kind: 'refused', reason: 'id_token_nonce' },
    });
    vi.restoreAllMocks();
    oidcStandIn(google, await idToken({ sub: 'user-1' }));
    expect(await providerIdentity(google, secret, callback)).toMatchObject({
      status: 'failed',
      failure: { kind: 'refused', reason: 'id_token_ERR_JWT_CLAIM_VALIDATION_FAILED' },
    });
  });

  it('requires the nonce from every OpenID Connect provider except LinkedIn', () => {
    const rules: Record<string, OidcSpec['idTokenNonce']> = {};
    for (const [name, spec] of Object.entries(PROVIDER_SPECS)) {
      if (spec.protocol === 'oidc') rules[name] = spec.idTokenNonce;
    }
    expect(rules).toEqual({
      google: 'required',
      openai: 'required',
      anthropic: 'required',
      anaconda: 'required',
      apple: 'required',
      gitlab: 'required',
      linkedin: 'if_present',
    });
  });

  it('refuses a bad signature, a wrong audience and an expired token, with a cold or cached key set', async () => {
    const stranger = await generateKeyPair('RS256');
    const cases: [string, string][] = [
      [
        await idToken({ sub: 'u', nonce: 'n-1' }, 'client-1', { key: stranger.privateKey }),
        'id_token_ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      ],
      [
        await idToken({ sub: 'u', nonce: 'n-1' }, 'another-client'),
        'id_token_ERR_JWT_CLAIM_VALIDATION_FAILED',
      ],
      [
        await idToken({ sub: 'u', nonce: 'n-1' }, 'client-1', {
          issuedAt: Math.floor(Date.now() / 1000) - 600,
        }),
        'id_token_ERR_JWT_EXPIRED',
      ],
    ];
    for (const [token, reason] of cases) {
      const spec = testSpec();
      const calls = oidcStandIn(spec, token);
      for (const keySet of ['cold', 'cached']) {
        expect(await providerIdentity(spec, secret, callback), `${reason} ${keySet}`).toEqual({
          status: 'failed',
          failure: { kind: 'refused', reason },
        });
      }
      expect(calls.filter(call => call.url === spec.endpoints.jwks)).toHaveLength(1);
      vi.restoreAllMocks();
    }
  });

  it('retries a key that rotated in during the refresh cooldown, and accepts it after', async () => {
    const spec = testSpec();
    const rotated = await generateKeyPair('RS256', { extractable: true });
    const rotatedJwk = { ...(await exportJWK(rotated.publicKey)), kid: 'idp-key-2', alg: 'RS256' };
    const before = await idToken({ sub: 'u', nonce: 'n-1' });
    const after = await idToken({ sub: 'u', nonce: 'n-1' }, 'client-1', {
      key: rotated.privateKey,
      kid: 'idp-key-2',
    });
    let keys: JWK[] = [publicJwk];
    const calls = standIn({ [spec.endpoints.jwks]: () => Response.json({ keys }) });
    await verifyIdToken(spec, 'client-1', before);

    keys = [publicJwk, rotatedJwk];
    await expect(verifyIdToken(spec, 'client-1', after)).rejects.toMatchObject({
      failure: { kind: 'retryable', reason: 'jwks_refresh_cooldown', retryAfterSeconds: 30 },
    });
    expect(calls).toHaveLength(1);

    const later = Date.now() + 31_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    expect(await verifyIdToken(spec, 'client-1', after)).toMatchObject({ sub: 'u' });
    expect(calls).toHaveLength(2);
  });

  it('refuses a key that a freshly fetched key set does not hold', async () => {
    const spec = testSpec();
    oidcStandIn(spec, await idToken({ sub: 'u', nonce: 'n-1' }, 'client-1', { kid: 'unknown' }));
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'refused', reason: 'id_token_ERR_JWKS_NO_MATCHING_KEY' },
    });
  });

  it('answers an outage as retryable, a refused code as a denial and a redirect as final', async () => {
    const spec = testSpec();
    oidcStandIn(spec, '', 503);
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'token_503' },
    });
    vi.restoreAllMocks();
    oidcStandIn(spec, '', 400);
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'denied', reason: 'token_400' },
    });
    vi.restoreAllMocks();
    // A redirect is never followed: the upstream breaks its contract, not the sign-in.
    oidcStandIn(spec, '', 302);
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'refused', reason: 'token_302' },
    });
    vi.restoreAllMocks();
    standIn({});
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'token_unreachable' },
    });
  });

  it('retries a rate limit with its delay', async () => {
    const spec = testSpec();
    standIn({
      [spec.endpoints.token]: () =>
        Response.json({ error: 'slow_down' }, { status: 429, headers: { 'Retry-After': '20' } }),
    });
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'token_429_slow_down', retryAfterSeconds: 20 },
    });
  });

  it('treats a client-auth error as a refusal, never a denial', async () => {
    const spec = testSpec();
    const cases: [Response, string][] = [
      [
        Response.json({ error: 'incorrect_client_credentials' }),
        'token_200_incorrect_client_credentials',
      ],
      [Response.json({ error: 'invalid_client' }, { status: 401 }), 'token_401_invalid_client'],
      [new Response(null, { status: 401 }), 'token_401'],
    ];
    for (const [answer, reason] of cases) {
      standIn({ [spec.endpoints.token]: () => answer });
      expect(await providerIdentity(spec, secret, callback)).toEqual({
        status: 'failed',
        failure: { kind: 'refused', reason },
      });
      vi.restoreAllMocks();
    }
  });

  it('keeps a redirect carrying an OAuth error a refusal', async () => {
    const spec = testSpec();
    standIn({
      [spec.endpoints.token]: () => Response.json({ error: 'invalid_grant' }, { status: 302 }),
    });
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'refused', reason: 'token_302_invalid_grant' },
    });
  });

  it('retries a spent rate limit with its clamped delay', async () => {
    const spec = testSpec();
    const cases: [Record<string, string>, number | undefined][] = [
      [{ 'x-ratelimit-remaining': '0', 'Retry-After': '30' }, 30],
      // Secondary throttling: budget left, but the answer still asks for a wait.
      [{ 'x-ratelimit-remaining': '10', 'Retry-After': '45' }, 45],
      [{ 'x-ratelimit-remaining': '0', 'Retry-After': '9999' }, 300],
      [{ 'x-ratelimit-remaining': '0', 'Retry-After': 'soon' }, undefined],
    ];
    for (const [headers, delay] of cases) {
      standIn({
        [spec.endpoints.token]: () =>
          new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
            status: 403,
            headers,
          }),
      });
      expect(await providerIdentity(spec, secret, callback)).toEqual({
        status: 'failed',
        failure: {
          kind: 'retryable',
          reason: 'token_403',
          ...(delay === undefined ? {} : { retryAfterSeconds: delay }),
        },
      });
      vi.restoreAllMocks();
    }
  });

  it('reads an HTTP-date Retry-After', async () => {
    const spec = testSpec();
    const inNinety = new Date((Math.floor(Date.now() / 1000) + 90) * 1000).toUTCString();
    standIn({
      [spec.endpoints.token]: () =>
        new Response('', { status: 429, headers: { 'Retry-After': inNinety } }),
    });
    const result = await providerIdentity(spec, secret, callback);
    if (result.status !== 'failed') throw new Error('expected a refusal');
    expect(result.failure).toMatchObject({ kind: 'retryable', reason: 'token_429' });
    expect(result.failure.retryAfterSeconds).toBeGreaterThanOrEqual(85);
    expect(result.failure.retryAfterSeconds).toBeLessThanOrEqual(90);
  });

  it('keeps an ordinary forbidden 403 a denial even with a rate-limit reset', async () => {
    const spec = testSpec();
    standIn({
      [spec.endpoints.token]: () =>
        new Response(JSON.stringify({ message: 'Forbidden' }), {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '4999',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60),
          },
        }),
    });
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'denied', reason: 'token_403' },
    });
  });

  it('treats a redirect_uri_mismatch as a refusal', async () => {
    const spec = testSpec();
    standIn({
      [spec.endpoints.token]: () =>
        Response.json({ error: 'redirect_uri_mismatch' }, { status: 400 }),
    });
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'refused', reason: 'token_400_redirect_uri_mismatch' },
    });
  });

  it('retries GitHub secondary throttling named only in the message', async () => {
    const spec = testSpec();
    standIn({
      [spec.endpoints.token]: () =>
        Response.json(
          { message: 'You have exceeded a secondary rate limit.' },
          {
            status: 403,
            headers: { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': '9999999999' },
          }
        ),
    });
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'token_403', retryAfterSeconds: 60 },
    });
  });

  it('reads the rate-limit reset when the answer names no Retry-After', async () => {
    const spec = testSpec();
    standIn({
      [spec.endpoints.token]: () =>
        new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60),
          },
        }),
    });
    const result = await providerIdentity(spec, secret, callback);
    if (result.status !== 'failed') throw new Error('expected a refusal');
    expect(result.failure).toMatchObject({ kind: 'retryable', reason: 'token_403' });
    expect(result.failure.retryAfterSeconds).toBeGreaterThanOrEqual(55);
    expect(result.failure.retryAfterSeconds).toBeLessThanOrEqual(61);
  });

  it("names the provider's OAuth error code, never its description", async () => {
    const spec = testSpec();
    const answers: [Response, string][] = [
      [
        Response.json({ error: 'invalid_grant', error_description: 'code-1 shh' }, { status: 400 }),
        'token_400_invalid_grant',
      ],
      // Anaconda nests the code.
      [
        Response.json(
          { error: { code: 'flow_error', message: 'Authorization code was invalid' } },
          { status: 400 }
        ),
        'token_400_flow_error',
      ],
      // A value that is no error code stays out of the reason.
      [Response.json({ error: 'code-1 was refused' }, { status: 400 }), 'token_400'],
      [Response.json({ error: 'x'.repeat(65) }, { status: 400 }), 'token_400'],
      // Cloudflare's block page in front of Anaconda.
      [
        new Response('<title>Attention Required! | Cloudflare</title>', { status: 403 }),
        'token_403',
      ],
    ];
    for (const [answer, reason] of answers) {
      standIn({ [spec.endpoints.token]: () => answer });
      expect(await providerIdentity(spec, secret, callback)).toEqual({
        status: 'failed',
        failure: { kind: 'denied', reason },
      });
      vi.restoreAllMocks();
    }
  });

  it('sends Anaconda a form POST with the secret, PKCE and a user agent, and no resource', async () => {
    const spec = PROVIDER_SPECS.anaconda;
    if (spec.protocol !== 'oidc') throw new Error('not OpenID Connect');
    const calls = standIn({
      [spec.endpoints.token]: () =>
        Response.json({ error: { code: 'flow_error' } }, { status: 400 }),
    });
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'denied', reason: 'token_400_flow_error' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://anaconda.com/api/auth/oauth2/token');
    expect(calls[0].init?.method).toBe('POST');
    // Without a user agent, Anaconda's edge answers 403 before the token endpoint.
    expect(Object.fromEntries(new Headers(calls[0].init?.headers))).toEqual({
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'kilo-uts',
    });
    expect([...new URLSearchParams(bodyOf(calls[0]))]).toEqual([
      ['grant_type', 'authorization_code'],
      ['code', 'code-1'],
      ['redirect_uri', REDIRECT],
      ['code_verifier', 'verifier-1'],
      ['client_id', 'client-1'],
      ['client_secret', 'shh'],
    ]);
  });

  it('signs Apple a short ES256 client secret', async () => {
    const pair = await generateKeyPair('ES256', { extractable: true });
    const pem = await exportPKCS8(pair.privateKey);
    const spec = testSpec({ clientAuth: 'apple_client_secret', pkce: false });
    const calls = oidcStandIn(spec, await idToken({ sub: 'u', nonce: 'n-1' }, 'services.id'));
    const apple: ClientCredentials = {
      kind: 'apple',
      clientId: 'services.id',
      teamId: 'TEAM123',
      keyId: 'KEY123',
      privateKeyPem: pem,
    };
    expect(await providerIdentity(spec, apple, callback)).toMatchObject({ status: 'ok' });
    const body = new URLSearchParams(bodyOf(calls[0]));
    expect(body.has('code_verifier')).toBe(false);
    const clientSecret = body.get('client_secret') ?? '';
    expect(decodeProtectedHeader(clientSecret)).toMatchObject({ alg: 'ES256', kid: 'KEY123' });
    const { payload } = await jwtVerify(clientSecret, pair.publicKey, {
      issuer: 'TEAM123',
      subject: 'services.id',
      audience: 'https://appleid.apple.com',
    });
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(300);
  });

  it('sends Claude a JSON body with a private_key_jwt client assertion', async () => {
    const pair = await generateKeyPair('ES256', { extractable: true });
    const spec = testSpec({ clientAuth: 'private_key_jwt_json' });
    const calls = oidcStandIn(spec, await idToken({ sub: 'u', nonce: 'n-1' }, 'claude-client'));
    const assertion: ClientCredentials = {
      kind: 'assertion',
      clientId: 'claude-client',
      audience: 'https://auth.test/app',
      issuer: 'https://kilo.test/federation',
      subject: 'kilo-signin',
      keyId: 'fed-key',
      privateKeyPem: await exportPKCS8(pair.privateKey),
    };
    expect(await providerIdentity(spec, assertion, callback)).toMatchObject({ status: 'ok' });
    expect(new Headers(calls[0].init?.headers).get('Content-Type')).toBe('application/json');
    const body = z
      .looseObject({ client_assertion: z.string() })
      .parse(JSON.parse(bodyOf(calls[0])));
    expect(body).toMatchObject({
      grant_type: 'authorization_code',
      client_id: 'claude-client',
      code_verifier: 'verifier-1',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    });
    const jwt = body.client_assertion;
    const { payload } = await jwtVerify(jwt, pair.publicKey, {
      issuer: 'https://kilo.test/federation',
      subject: 'kilo-signin',
      audience: 'https://auth.test/app',
    });
    expect(typeof payload.jti).toBe('string');
  });
});

describe('OpenID Connect JWKS fault injection', () => {
  function jwksStandIn(
    spec: OidcSpec,
    token: string,
    faults: Array<() => Response | Promise<Response>>
  ) {
    let index = 0;
    const calls = standIn({
      [spec.endpoints.token]: () => Response.json({ id_token: token, access_token: 'at' }),
      [spec.endpoints.jwks]: () => {
        const fault = faults[Math.min(index, faults.length - 1)];
        index += 1;
        if (fault === undefined) throw new Error('no JWKS fault scripted');
        return fault();
      },
    });
    return {
      jwksCalls: () => calls.filter(call => call.url === spec.endpoints.jwks).length,
    };
  }

  it('classifies a JWKS 429 with Retry-After as retryable', async () => {
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const proxy = jwksStandIn(spec, token, [
      () => new Response(null, { status: 429, headers: { 'Retry-After': '20' } }),
    ]);
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_429', retryAfterSeconds: 20 },
    });
    expect(proxy.jwksCalls()).toBe(1);
  });

  const upstreamCases: Array<[number, Record<string, string>, string, number]> = [
    [502, {}, 'jwks_502', 1],
    [503, { 'Retry-After': '9999' }, 'jwks_503', 300],
    [429, { 'Retry-After': '0' }, 'jwks_429', 1],
  ];
  it.each(upstreamCases)(
    'classifies a JWKS %i upstream failure as retryable with a clamped delay',
    async (status, headers, reason, retryAfterSeconds) => {
      const spec = testSpec();
      const token = await idToken({ sub: 'u', nonce: 'n-1' });
      const proxy = jwksStandIn(spec, token, [() => new Response(null, { status, headers })]);
      expect(await providerIdentity(spec, secret, callback)).toEqual({
        status: 'failed',
        failure: { kind: 'retryable', reason, retryAfterSeconds },
      });
      expect(proxy.jwksCalls()).toBe(1);
    }
  );

  it('classifies a JWKS timeout as retryable', async () => {
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const proxy = jwksStandIn(spec, token, [
      () => {
        const error = new Error('The operation was aborted due to timeout');
        error.name = 'TimeoutError';
        throw error;
      },
    ]);
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_timeout', retryAfterSeconds: 1 },
    });
    expect(proxy.jwksCalls()).toBe(1);
  });

  it('classifies truncated JWKS JSON as retryable', async () => {
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const proxy = jwksStandIn(spec, token, [
      () => new Response('{"keys":[{"kty":"RSA","kid":"idp-key"', { status: 200 }),
    ]);
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_unreachable', retryAfterSeconds: 1 },
    });
    expect(proxy.jwksCalls()).toBe(1);
  });

  it('classifies a mid-stream JWKS reset as retryable', async () => {
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const proxy = jwksStandIn(spec, token, [
      () => {
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('{"keys":['));
              controller.error(new Error('connection reset'));
            },
          }),
          { status: 200 }
        );
      },
    ]);
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_unreachable', retryAfterSeconds: 1 },
    });
    expect(proxy.jwksCalls()).toBe(1);
  });

  it('suppresses JWKS refetches during backoff and recovers after it expires', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const proxy = jwksStandIn(spec, token, [
      () => new Response(null, { status: 503 }),
      () => new Response(null, { status: 503 }),
      () => Response.json({ keys: [publicJwk] }),
    ]);

    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_503', retryAfterSeconds: 1 },
    });
    expect(proxy.jwksCalls()).toBe(1);

    // During the backoff window the next call fails fast without touching the upstream.
    now += 500;
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_503', retryAfterSeconds: 1 },
    });
    expect(proxy.jwksCalls()).toBe(1);

    // Once the window expires, the next attempt fetches and doubles the backoff.
    now += 500;
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_503', retryAfterSeconds: 2 },
    });
    expect(proxy.jwksCalls()).toBe(2);

    now += 2000;
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({
      status: 'ok',
      identity: { subject: 'u' },
    });
    expect(proxy.jwksCalls()).toBe(3);

    // A successful fetch resets backoff and caches the valid key set.
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({ status: 'ok' });
    expect(proxy.jwksCalls()).toBe(3);
  });

  it('honors a Retry-After longer than the exponential backoff', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const proxy = jwksStandIn(spec, token, [
      () => new Response(null, { status: 429, headers: { 'Retry-After': '20' } }),
      () => Response.json({ keys: [publicJwk] }),
    ]);

    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_429', retryAfterSeconds: 20 },
    });
    now += 19_000;
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_429', retryAfterSeconds: 1 },
    });
    expect(proxy.jwksCalls()).toBe(1);

    now += 1000;
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({ status: 'ok' });
    expect(proxy.jwksCalls()).toBe(2);
  });

  it('honors x-ratelimit-reset on a JWKS 429 regardless of remaining budget', async () => {
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const reset = String(Math.floor(Date.now() / 1000) + 60);
    const proxy = jwksStandIn(spec, token, [
      () =>
        new Response(null, {
          status: 429,
          headers: { 'x-ratelimit-remaining': '10', 'x-ratelimit-reset': reset },
        }),
    ]);
    const result = await providerIdentity(spec, secret, callback);
    expect(result).toMatchObject({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_429' },
    });
    if (result.status !== 'failed') throw new Error('expected a failure');
    expect(result.failure.retryAfterSeconds).toBeGreaterThanOrEqual(55);
    expect(result.failure.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(proxy.jwksCalls()).toBe(1);
  });

  it('negative-caches a refused JWKS answer and recovers after the cooldown', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const proxy = jwksStandIn(spec, token, [
      () => new Response(null, { status: 403 }),
      () => Response.json({ keys: [publicJwk] }),
    ]);
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'refused', reason: 'jwks_403' },
    });
    now += 29_000;
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'refused', reason: 'jwks_403' },
    });
    expect(proxy.jwksCalls()).toBe(1);
    now += 1_000;
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({ status: 'ok' });
    expect(proxy.jwksCalls()).toBe(2);
  });

  it('bounds unknown-kid refresh attempts when the refresh is refused', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spec = testSpec();
    const valid = await idToken({ sub: 'u', nonce: 'n-1' });
    const rotated = await new SignJWT({ sub: 'u', nonce: 'n-1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'rotated-key' })
      .setIssuer(ISSUER)
      .setAudience('client-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(signingKey);
    const proxy = jwksStandIn(spec, valid, [
      () => Response.json({ keys: [publicJwk] }),
      () => new Response(null, { status: 403 }),
      () => Response.json({ keys: [publicJwk] }),
    ]);
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({ status: 'ok' });
    expect(proxy.jwksCalls()).toBe(1);

    now += 31_000;
    await expect(verifyIdToken(spec, 'client-1', rotated)).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'jwks_403' },
    });
    expect(proxy.jwksCalls()).toBe(2);
    await expect(verifyIdToken(spec, 'client-1', rotated)).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'jwks_403' },
    });
    expect(proxy.jwksCalls()).toBe(2);

    now += 31_000;
    await expect(verifyIdToken(spec, 'client-1', rotated)).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'id_token_ERR_JWKS_NO_MATCHING_KEY' },
    });
    expect(proxy.jwksCalls()).toBe(3);
  });

  it('charges concurrent JWKS failures once per backoff window', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const pending: Array<PromiseWithResolvers<Response>> = [];
    const bothRequested = Promise.withResolvers<void>();
    const calls = standIn({
      [spec.endpoints.token]: () => Response.json({ id_token: token, access_token: 'at' }),
      [spec.endpoints.jwks]: () => {
        if (pending.length < 2) {
          const deferred = Promise.withResolvers<Response>();
          pending.push(deferred);
          if (pending.length === 2) bothRequested.resolve();
          return deferred.promise;
        }
        return new Response(null, { status: 503 });
      },
    });
    const first = providerIdentity(spec, secret, callback);
    const second = providerIdentity(spec, secret, callback);
    await bothRequested.promise;
    for (const deferred of pending) {
      deferred.resolve(new Response(null, { status: 503 }));
    }
    expect(await Promise.all([first, second])).toEqual([
      {
        status: 'failed',
        failure: { kind: 'retryable', reason: 'jwks_503', retryAfterSeconds: 1 },
      },
      {
        status: 'failed',
        failure: { kind: 'retryable', reason: 'jwks_503', retryAfterSeconds: 1 },
      },
    ]);
    const jwksCalls = () => calls.filter(call => call.url === spec.endpoints.jwks).length;
    expect(jwksCalls()).toBe(2);

    now += 1_000;
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_503', retryAfterSeconds: 2 },
    });
    expect(jwksCalls()).toBe(3);
  });

  const malformedKeys: Array<[string, Record<string, unknown>]> = [
    [
      'an RSA key without a modulus',
      { kty: 'RSA', kid: 'idp-key', alg: 'RS256', use: 'sig', e: 'AQAB' },
    ],
    [
      'an RSA key with a weak modulus',
      {
        kty: 'RSA',
        kid: 'idp-key',
        alg: 'RS256',
        use: 'sig',
        n: Buffer.alloc(128, 0xff).toString('base64url'),
        e: 'AQAB',
      },
    ],
    [
      'an RSA key with an invalid exponent',
      {
        kty: 'RSA',
        kid: 'idp-key',
        alg: 'RS256',
        use: 'sig',
        n: Buffer.alloc(256, 0xff).toString('base64url'),
        e: 'AQ',
      },
    ],
    [
      'an EC key with an invalid point',
      { kty: 'EC', kid: 'idp-key', alg: 'ES256', crv: 'P-256', use: 'sig', x: 'AAAA', y: 'AAAA' },
    ],
  ];
  it.each(malformedKeys)(
    'refuses a JWKS containing %s without caching it',
    async (_description, malformed) => {
      let now = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const spec = testSpec({ idTokenAlgorithms: ['RS256', 'ES256'] });
      const token = await idToken({ sub: 'u', nonce: 'n-1' });
      const proxy = jwksStandIn(spec, token, [
        () => Response.json({ keys: [malformed] }),
        () => Response.json({ keys: [publicJwk] }),
      ]);
      expect(await providerIdentity(spec, secret, callback)).toEqual({
        status: 'failed',
        failure: { kind: 'refused', reason: 'jwks_invalid' },
      });
      now += 10_000;
      expect(await providerIdentity(spec, secret, callback)).toEqual({
        status: 'failed',
        failure: { kind: 'refused', reason: 'jwks_invalid' },
      });
      expect(proxy.jwksCalls()).toBe(1);
      now += 20_000;
      expect(await providerIdentity(spec, secret, callback)).toMatchObject({ status: 'ok' });
      expect(proxy.jwksCalls()).toBe(2);
    }
  );

  it('refuses a JWKS with duplicate signing kids before caching it', async () => {
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const duplicatePair = await generateKeyPair('RS256', { extractable: true });
    const duplicateJwk: JWK = {
      ...(await exportJWK(duplicatePair.publicKey)),
      kid: 'idp-key',
      alg: 'RS256',
      use: 'sig',
    };
    const proxy = jwksStandIn(spec, token, [
      () => Response.json({ keys: [publicJwk, duplicateJwk] }),
    ]);
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'refused', reason: 'jwks_invalid' },
    });
    expect(proxy.jwksCalls()).toBe(1);
  });

  it('does not let a stale JWKS success overwrite a newer cached key set', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const rotatedPair = await generateKeyPair('RS256', { extractable: true });
    const rotatedJwk: JWK = {
      ...(await exportJWK(rotatedPair.publicKey)),
      kid: 'rotated-key',
      alg: 'RS256',
      use: 'sig',
    };
    const rotatedToken = await new SignJWT({ sub: 'u', nonce: 'n-1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'rotated-key' })
      .setIssuer(ISSUER)
      .setAudience('client-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rotatedPair.privateKey);
    const pending: Array<PromiseWithResolvers<Response>> = [];
    const bothRequested = Promise.withResolvers<void>();
    const calls = standIn({
      [spec.endpoints.token]: () => Response.json({ id_token: token, access_token: 'at' }),
      [spec.endpoints.jwks]: () => {
        if (pending.length >= 2) throw new Error('unexpected extra JWKS fetch');
        const deferred = Promise.withResolvers<Response>();
        pending.push(deferred);
        if (pending.length === 2) bothRequested.resolve();
        return deferred.promise;
      },
    });
    const stale = providerIdentity(spec, secret, callback);
    const fresh = providerIdentity(spec, secret, callback);
    await bothRequested.promise;
    const staleFetch = pending[0];
    const freshFetch = pending[1];
    if (staleFetch === undefined || freshFetch === undefined) throw new Error('missing fetch');
    freshFetch.resolve(Response.json({ keys: [publicJwk, rotatedJwk] }));
    expect(await fresh).toMatchObject({ status: 'ok' });
    staleFetch.resolve(Response.json({ keys: [publicJwk] }));
    expect(await stale).toMatchObject({ status: 'ok' });
    await expect(verifyIdToken(spec, 'client-1', rotatedToken)).resolves.toMatchObject({
      sub: 'u',
    });
    expect(calls.filter(call => call.url === spec.endpoints.jwks)).toHaveLength(2);
  });

  it('lets a later-started JWKS success replace an earlier stale response', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const rotatedPair = await generateKeyPair('RS256', { extractable: true });
    const rotatedJwk: JWK = {
      ...(await exportJWK(rotatedPair.publicKey)),
      kid: 'rotated-key',
      alg: 'RS256',
      use: 'sig',
    };
    const rotatedToken = await new SignJWT({ sub: 'u', nonce: 'n-1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'rotated-key' })
      .setIssuer(ISSUER)
      .setAudience('client-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rotatedPair.privateKey);
    const pending: Array<PromiseWithResolvers<Response>> = [];
    const bothRequested = Promise.withResolvers<void>();
    const calls = standIn({
      [spec.endpoints.token]: () => Response.json({ id_token: token, access_token: 'at' }),
      [spec.endpoints.jwks]: () => {
        if (pending.length >= 2) throw new Error('unexpected extra JWKS fetch');
        const deferred = Promise.withResolvers<Response>();
        pending.push(deferred);
        if (pending.length === 2) bothRequested.resolve();
        return deferred.promise;
      },
    });
    const stale = providerIdentity(spec, secret, callback);
    const fresh = providerIdentity(spec, secret, callback);
    await bothRequested.promise;
    const staleFetch = pending[0];
    const freshFetch = pending[1];
    if (staleFetch === undefined || freshFetch === undefined) throw new Error('missing fetch');
    // The earlier request answers with the old key set first and installs it; the later-started
    // request then returns the rotated set and must replace those stale keys.
    staleFetch.resolve(Response.json({ keys: [publicJwk] }));
    expect(await stale).toMatchObject({ status: 'ok' });
    freshFetch.resolve(Response.json({ keys: [publicJwk, rotatedJwk] }));
    expect(await fresh).toMatchObject({ status: 'ok' });
    await expect(verifyIdToken(spec, 'client-1', rotatedToken)).resolves.toMatchObject({
      sub: 'u',
    });
    expect(calls.filter(call => call.url === spec.endpoints.jwks)).toHaveLength(2);
  });

  it('does not let a fetch in flight across an invalidation re-cache keys or clear the refusal', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spec = testSpec();
    const valid = await idToken({ sub: 'u', nonce: 'n-1' });
    const sparePair = await generateKeyPair('RS256', { extractable: true });
    const spareJwk: JWK = {
      ...(await exportJWK(sparePair.publicKey)),
      kid: 'spare-key',
      alg: 'RS256',
      use: 'sig',
    };
    const spareToken = await new SignJWT({ sub: 'u', nonce: 'n-1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'spare-key' })
      .setIssuer(ISSUER)
      .setAudience('client-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(sparePair.privateKey);
    const rotatedPair = await generateKeyPair('RS256', { extractable: true });
    const rotatedJwk: JWK = {
      ...(await exportJWK(rotatedPair.publicKey)),
      kid: 'rotated-key',
      alg: 'RS256',
      use: 'sig',
    };
    const rotatedToken = await new SignJWT({ sub: 'u', nonce: 'n-1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'rotated-key' })
      .setIssuer(ISSUER)
      .setAudience('client-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rotatedPair.privateKey);
    const deferred = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    let jwksCall = 0;
    const proxy = standIn({
      [spec.endpoints.token]: () => Response.json({ id_token: valid, access_token: 'at' }),
      [spec.endpoints.jwks]: () => {
        jwksCall += 1;
        if (jwksCall === 1) return Response.json({ keys: [publicJwk, spareJwk] });
        if (jwksCall === 2) {
          started.resolve();
          return deferred.promise;
        }
        return Response.json({ keys: [publicJwk, rotatedJwk] });
      },
    });
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({ status: 'ok' });
    now += 31_000;
    const refresh = verifyIdToken(spec, 'client-1', rotatedToken);
    await started.promise;
    // The spare key was cached with the set but never used by an earlier verification, so a
    // WebCrypto import failure exercises the non-JOSE verification failure path.
    const importKey = vi
      .spyOn(crypto.subtle, 'importKey')
      .mockRejectedValueOnce(new TypeError('unusable key material'));
    await expect(verifyIdToken(spec, 'client-1', spareToken)).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'jwks_invalid' },
    });
    importKey.mockRestore();
    deferred.resolve(Response.json({ keys: [publicJwk, rotatedJwk] }));
    await expect(refresh).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'jwks_invalid' },
    });
    await expect(verifyIdToken(spec, 'client-1', valid)).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'jwks_invalid' },
    });
    const jwksCalls = () => proxy.filter(call => call.url === spec.endpoints.jwks).length;
    expect(jwksCalls()).toBe(2);
    now += 30_000;
    await expect(verifyIdToken(spec, 'client-1', rotatedToken)).resolves.toMatchObject({
      sub: 'u',
    });
    expect(jwksCalls()).toBe(3);
  });

  it('ignores non-signing JWKS keys while validating signing keys', async () => {
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    jwksStandIn(spec, token, [
      () =>
        Response.json({
          keys: [publicJwk, { kty: 'RSA', kid: 'enc-key', alg: 'RSA-OAEP', use: 'enc' }],
        }),
    ]);
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({ status: 'ok' });
  });

  it('refuses a malformed or disallowed-algorithm ID token before fetching JWKS', async () => {
    const spec = testSpec();
    const proxy = jwksStandIn(spec, 'unused', [() => new Response(null, { status: 503 })]);
    await expect(verifyIdToken(spec, 'client-1', 'not-a-jwt')).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'id_token_ERR_JWS_INVALID' },
    });
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', kid: 'idp-key' })).toString(
      'base64url'
    );
    await expect(verifyIdToken(spec, 'client-1', `${header}.e30.c2ln`)).rejects.toMatchObject({
      failure: { kind: 'refused', reason: 'id_token_ERR_JOSE_ALG_NOT_ALLOWED' },
    });
    expect(proxy.jwksCalls()).toBe(0);
  });

  const timeoutCases: Array<[number, string]> = [
    [200, 'TimeoutError'],
    [403, 'AbortError'],
  ];
  it.each(timeoutCases)('reports a JWKS %i body %s as jwks_timeout', async (status, errorName) => {
    const spec = testSpec();
    const token = await idToken({ sub: 'u', nonce: 'n-1' });
    const proxy = jwksStandIn(spec, token, [
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"keys":['));
              const error = new Error('stream aborted');
              error.name = errorName;
              controller.error(error);
            },
          }),
          { status }
        ),
    ]);
    expect(await providerIdentity(spec, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'retryable', reason: 'jwks_timeout', retryAfterSeconds: 1 },
    });
    expect(proxy.jwksCalls()).toBe(1);
  });

  it('refreshes a rotated key after the cooldown and verifies the new token', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const spec = testSpec();
    const valid = await idToken({ sub: 'u', nonce: 'n-1' });
    const rotatedPair = await generateKeyPair('RS256', { extractable: true });
    const rotatedJwk: JWK = {
      ...(await exportJWK(rotatedPair.publicKey)),
      kid: 'rotated-key',
      alg: 'RS256',
      use: 'sig',
    };
    const rotatedToken = await new SignJWT({ sub: 'u', nonce: 'n-1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'rotated-key' })
      .setIssuer(ISSUER)
      .setAudience('client-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(rotatedPair.privateKey);
    const proxy = jwksStandIn(spec, valid, [
      () => Response.json({ keys: [publicJwk] }),
      () => Response.json({ keys: [publicJwk, rotatedJwk] }),
    ]);
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({ status: 'ok' });
    expect(proxy.jwksCalls()).toBe(1);
    await expect(verifyIdToken(spec, 'client-1', rotatedToken)).rejects.toMatchObject({
      failure: { kind: 'retryable', reason: 'jwks_refresh_cooldown', retryAfterSeconds: 30 },
    });
    expect(proxy.jwksCalls()).toBe(1);
    now += 31_000;
    await expect(verifyIdToken(spec, 'client-1', rotatedToken)).resolves.toMatchObject({
      sub: 'u',
    });
    expect(proxy.jwksCalls()).toBe(2);
  });

  it('preserves refusal semantics for non-transient JWKS answers and bad signatures', async () => {
    const cases: Array<[string, () => Response, string]> = [
      [
        'redirect',
        () => new Response(null, { status: 302, headers: { Location: 'https://other.test/jwks' } }),
        'jwks_302',
      ],
      ['forbidden', () => new Response(null, { status: 403 }), 'jwks_403'],
      [
        'forbidden with reset',
        () =>
          new Response(null, {
            status: 403,
            headers: {
              'x-ratelimit-remaining': '10',
              'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 60),
            },
          }),
        'jwks_403',
      ],
      ['not a key set', () => Response.json({ hello: 'world' }), 'jwks_invalid'],
    ];
    for (const [, respond, reason] of cases) {
      const spec = testSpec();
      const token = await idToken({ sub: 'u', nonce: 'n-1' });
      jwksStandIn(spec, token, [respond]);
      expect(await providerIdentity(spec, secret, callback)).toEqual({
        status: 'failed',
        failure: { kind: 'refused', reason },
      });
      vi.restoreAllMocks();
    }

    const other = await generateKeyPair('RS256');
    const forged = await new SignJWT({ sub: 'u', nonce: 'n-1' })
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-key' })
      .setIssuer(ISSUER)
      .setAudience('client-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(other.privateKey);
    const spec = testSpec();
    oidcStandIn(spec, forged);
    expect(await providerIdentity(spec, secret, callback)).toMatchObject({
      status: 'failed',
      failure: { kind: 'refused' },
    });
  });
});

describe('GitHub and Discord identity', () => {
  const github: ProviderSpec = {
    protocol: 'github',
    endpoints: {
      authorization: 'https://gh.test/authorize',
      token: 'https://gh.test/token',
      api: 'https://api.gh.test',
    },
    scope: 'read:user user:email',
  };

  it('takes GitHub primary address and its verified flag', async () => {
    const calls = standIn({
      'https://gh.test/token': () => Response.json({ access_token: 'gh-token' }),
      'https://api.gh.test/user/emails': () =>
        Response.json([
          { email: 'Other@Example.com', verified: true, primary: false },
          { email: 'Main@Example.com', verified: false, primary: true },
        ]),
      'https://api.gh.test/user': () => Response.json({ id: 4242, login: 'someone' }),
    });
    expect(await providerIdentity(github, secret, callback)).toEqual({
      status: 'ok',
      identity: {
        subject: '4242',
        email: 'main@example.com',
        emailProven: false,
        workosConnectionId: null,
        workosOrganizationId: null,
        profile: { clientId: 'client-1' },
      },
    });
    const userCall = calls.find(call => call.url === 'https://api.gh.test/user');
    const headers = new Headers(userCall?.init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer gh-token');
    expect(headers.get('User-Agent')).toBe('kilo-uts');
  });

  it('refuses a GitHub token answer that carries an error', async () => {
    standIn({ 'https://gh.test/token': () => Response.json({ error: 'bad_verification_code' }) });
    expect(await providerIdentity(github, secret, callback)).toEqual({
      status: 'failed',
      failure: { kind: 'denied', reason: 'token_200_bad_verification_code' },
    });
  });

  it('takes the Discord verified flag', async () => {
    const discord: ProviderSpec = {
      protocol: 'discord',
      endpoints: {
        authorization: 'https://dc.test/authorize',
        token: 'https://dc.test/token',
        user: 'https://dc.test/users/@me',
      },
      scope: 'identify email',
    };
    standIn({
      'https://dc.test/token': () => Response.json({ access_token: 'dc-token' }),
      'https://dc.test/users/@me': () =>
        Response.json({ id: '80351110224678912', email: 'a@example.com', verified: true }),
    });
    expect(await providerIdentity(discord, secret, callback)).toMatchObject({
      status: 'ok',
      identity: { subject: '80351110224678912', email: 'a@example.com', emailProven: true },
    });
  });
});

describe('WorkOS profile', () => {
  it('sends the PKCE S256 challenge and the named connection to WorkOS', () => {
    const { sso } = readSignInConfig(
      signInInput({ SIGNIN_WORKOS_CLIENT_ID: 'client_1', SIGNIN_WORKOS_API_KEY: 'sk_test' }),
      config
    );
    if (sso.status !== 'on') throw new Error('expected SSO on');
    const redirect = 'http://localhost:8800/signin/sso/callback';
    const url = workosAuthorizationUrl(sso, redirect, FLOW, 'conn_1', {
      loginHint: 'person@corp.example',
    });
    expect(url.origin + url.pathname).toBe('https://api.workos.com/sso/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'client_1',
      redirect_uri: redirect,
      state: 'state-value',
      code_challenge: 'challenge-value',
      code_challenge_method: 'S256',
      connection: 'conn_1',
      login_hint: 'person@corp.example',
    });
  });

  it('buys the profile with the API key and never counts its address as proof', async () => {
    const calls = standIn({
      'https://workos.test/sso/token': () =>
        Response.json({
          access_token: 'w',
          profile: {
            id: 'prof_1',
            connection_id: 'conn_1',
            organization_id: 'org_1',
            email: 'Person@Corp.example',
          },
        }),
    });
    expect(
      await workosIdentity('https://workos.test/sso/token', 'client_1', 'sk_test', 'c', 'v')
    ).toEqual({
      status: 'ok',
      identity: {
        subject: 'prof_1',
        email: 'person@corp.example',
        emailProven: false,
        workosConnectionId: 'conn_1',
        workosOrganizationId: 'org_1',
      },
    });
    expect(Object.fromEntries(new URLSearchParams(bodyOf(calls[0])))).toEqual({
      client_id: 'client_1',
      client_secret: 'sk_test',
      grant_type: 'authorization_code',
      code: 'c',
      code_verifier: 'v',
    });
  });

  it('extracts first_name, last_name, and picture fail-soft without leaking email names', async () => {
    standIn({
      'https://workos.test/sso/token': () =>
        Response.json({
          access_token: 'w',
          profile: {
            id: 'prof_2',
            connection_id: 'conn_1',
            organization_id: 'org_1',
            email: 'wcoyote@example.com',
            first_name: 'Wile E.',
            last_name: 'Coyote',
            raw_attributes: {
              name: 'wcoyote@example.com',
              picture: '  https://cdn.example.com/coyote.png  ',
            },
          },
        }),
    });
    expect(
      await workosIdentity('https://workos.test/sso/token', 'client_1', 'sk_test', 'c', 'v')
    ).toEqual({
      status: 'ok',
      identity: {
        subject: 'prof_2',
        email: 'wcoyote@example.com',
        emailProven: false,
        workosConnectionId: 'conn_1',
        workosOrganizationId: 'org_1',
        profile: {
          clientId: 'client_1',
          name: 'Wile E. Coyote',
          imageUrl: 'https://cdn.example.com/coyote.png',
        },
      },
    });
  });

  it.each([
    ['an over-long name', 'a'.repeat(201)],
    ['a control character', 'Wile\u0000Coyote'],
    ['an invisible filler', 'Wile\u2800Coyote'],
    ['a placeholder', 'null'],
  ])('drops %s from a WorkOS profile', async (_label, rawName) => {
    standIn({
      'https://workos.test/sso/token': () =>
        Response.json({
          access_token: 'w',
          profile: {
            id: 'prof_4',
            connection_id: 'conn_1',
            organization_id: 'org_1',
            email: 'wcoyote@example.com',
            raw_attributes: { name: rawName },
          },
        }),
    });
    const result = await workosIdentity(
      'https://workos.test/sso/token',
      'client_1',
      'sk_test',
      'c',
      'v'
    );
    if (result.status !== 'ok') throw new Error('expected a successful WorkOS identity');
    expect(result.identity).toMatchObject({ subject: 'prof_4', email: 'wcoyote@example.com' });
    expect(result.identity.profile).toBeUndefined();
  });

  it('drops email-shaped names, whitespace pictures, and malformed display fields without refusing sign-in', async () => {
    standIn({
      'https://workos.test/sso/token': () =>
        Response.json({
          access_token: 'w',
          profile: {
            id: 'prof_3',
            connection_id: 'conn_1',
            organization_id: 'org_1',
            email: 'wcoyote@example.com',
            first_name: 42,
            last_name: null,
            raw_attributes: {
              name: 'wcoyote@example.com',
              picture: '   ',
            },
          },
        }),
    });
    expect(
      await workosIdentity('https://workos.test/sso/token', 'client_1', 'sk_test', 'c', 'v')
    ).toEqual({
      status: 'ok',
      identity: {
        subject: 'prof_3',
        email: 'wcoyote@example.com',
        emailProven: false,
        workosConnectionId: 'conn_1',
        workosOrganizationId: 'org_1',
      },
    });
  });
});
