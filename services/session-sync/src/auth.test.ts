import { signKiloToken, type SignKiloTokenExtra } from '@kilocode/worker-utils/kilo-token';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { createUtsUserGate } from '@kilocode/worker-uts-auth';
import {
  FIXTURE_CLIENT,
  FIXTURE_REVOKED_SESSION,
  createUtsFixture,
  fixtureScopeRegistry,
  type FixtureClaims,
} from '@kilocode/worker-uts-auth/testing';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { authorize, exchange, type AuthEnv } from './auth';

const NEXTAUTH_SECRET = 'synthetic-nextauth-secret-0123456789abcdef';
const GRANT_SECRET = 'synthetic-session-sync-secret-0123456789abcdef';
const USER = 'oauth/google:synthetic-user';
const ORGANIZATION = '00000000-0000-4000-8000-000000000001';
const PEPPER = 'synthetic-pepper';
const FIVE_YEARS = 157_680_000;
const THIRTY_DAYS = 30 * 24 * 60 * 60;
// Nothing listens on port 1, so any database access fails like an outage.
const UNREACHABLE_DATABASE = 'postgresql://synthetic:synthetic@127.0.0.1:1/none';

function env(overrides: Partial<AuthEnv> = {}): AuthEnv {
  return {
    NEXTAUTH_SECRET,
    SESSION_SYNC_SECRET: GRANT_SECRET,
    HYPERDRIVE: { connectionString: UNREACHABLE_DATABASE } as Hyperdrive,
    ENVIRONMENT: 'development',
    ...overrides,
  };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

async function grant(
  claims: Record<string, unknown> = {},
  options: { secret?: string; alg?: string } = {}
): Promise<string> {
  const now = nowSeconds();
  return new SignJWT({
    version: 1,
    iss: 'session-sync',
    aud: 'session-sync',
    env: 'development',
    sub: USER,
    iat: now,
    exp: now + 60,
    tenant: { type: 'user', id: USER },
    ...claims,
  })
    .setProtectedHeader({ alg: options.alg ?? 'HS256', typ: 'JWT' })
    .sign(new TextEncoder().encode(options.secret ?? GRANT_SECRET));
}

function dataRequest(token?: string): Request {
  return new Request('https://session-sync.test/v1/sessions/ses_synthetic', {
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
  });
}

function exchangeRequest(token: string | undefined, body: unknown = { version: 1 }): Request {
  return new Request('https://session-sync.test/v1/auth/exchange', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function errorCode(result: unknown): Promise<{ status: number; code: unknown }> {
  if (!(result instanceof Response)) throw new Error('Expected an error response');
  const body: { error?: { code?: unknown } } = await result.json();
  return { status: result.status, code: body.error?.code };
}

async function legacyApiToken(
  options: { lifetime?: number; env?: string; extra?: SignKiloTokenExtra } = {}
): Promise<string> {
  // Signed directly: the default is the five-year lifetime that `signKiloToken`
  // no longer mints and the exchange must keep accepting.
  return new SignJWT({
    version: 3,
    kiloUserId: USER,
    apiTokenPepper: PEPPER,
    env: options.env ?? 'development',
    ...(options.extra ?? { deviceAuthRequestCode: 'SYNTH-0001' }),
    iat: nowSeconds(),
    exp: nowSeconds() + (options.lifetime ?? FIVE_YEARS),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new TextEncoder().encode(NEXTAUTH_SECRET));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('authorize', () => {
  it('returns the principal bound in a personal grant', async () => {
    await expect(authorize(dataRequest(await grant()), env())).resolves.toEqual({
      userID: USER,
      tenant: { type: 'user', id: USER },
    });
  });

  it('returns the organization tenant bound in an organization grant', async () => {
    const token = await grant({ tenant: { type: 'organization', id: ORGANIZATION } });
    await expect(authorize(dataRequest(token), env())).resolves.toEqual({
      userID: USER,
      tenant: { type: 'organization', id: ORGANIZATION },
    });
  });

  it.each([0, 5, 6])('allows at most five seconds of grant issue-time skew: %s', async skew => {
    const now = nowSeconds();
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const token = await grant({ iat: now + skew, exp: now + 120 });
    const result = await authorize(dataRequest(token), env());
    if (skew <= 5) {
      expect(result).toMatchObject({ userID: USER });
    } else {
      expect(await errorCode(result)).toEqual({ status: 401, code: 'invalid_grant' });
    }
  });

  it('requires a bearer grant', async () => {
    expect(await errorCode(await authorize(dataRequest(), env()))).toEqual({
      status: 401,
      code: 'unauthenticated',
    });
  });

  it.each<[string, () => Promise<string>]>([
    ['another signing secret', () => grant({}, { secret: `${GRANT_SECRET}-other` })],
    ['the Kilo account secret', () => grant({}, { secret: NEXTAUTH_SECRET })],
    ['a non-HS256 algorithm', () => grant({}, { alg: 'HS384' })],
    ['a foreign audience', () => grant({ aud: 'kilo-api' })],
    ['an audience array', () => grant({ aud: ['session-sync'] })],
    ['a foreign issuer', () => grant({ iss: 'kilo' })],
    ['a missing environment', () => grant({ env: undefined })],
    ['a foreign environment', () => grant({ env: 'production' })],
    ['an expired grant', () => grant({ iat: nowSeconds() - 120, exp: nowSeconds() - 60 })],
    ['a lifetime above five minutes', () => grant({ exp: nowSeconds() + 301 })],
    ['a future issue time', () => grant({ iat: nowSeconds() + 30, exp: nowSeconds() + 60 })],
    ['a fractional issue time', () => grant({ iat: nowSeconds() - 0.5 })],
    ['a missing subject', () => grant({ sub: undefined })],
    ['an unknown claim', () => grant({ admin: true })],
    ['an unknown protocol version', () => grant({ version: 2 })],
    ['a personal tenant for another user', () => grant({ tenant: { type: 'user', id: 'other' } })],
    [
      'a malformed organization tenant',
      () => grant({ tenant: { type: 'organization', id: 'not-a-uuid' } }),
    ],
    ['an extra tenant field', () => grant({ tenant: { type: 'user', id: USER, role: 'owner' } })],
    ['a raw Kilo API credential', () => legacyApiToken()],
  ])('rejects a grant with %s', async (_name, token) => {
    expect(await errorCode(await authorize(dataRequest(await token()), env()))).toEqual({
      status: 401,
      code: 'invalid_grant',
    });
  });

  it('reports a weak or missing grant secret as unavailable, not invalid', async () => {
    const token = await grant({}, { secret: 'short' });
    expect(
      await errorCode(await authorize(dataRequest(token), env({ SESSION_SYNC_SECRET: 'short' })))
    ).toEqual({ status: 503, code: 'auth_unavailable' });
  });

  it('retries a failed secret fetch and caches only the resolved value', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const get = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('secret store unavailable'))
      .mockResolvedValue(GRANT_SECRET);
    const bindingEnv = env({ SESSION_SYNC_SECRET: { get } });
    const token = await grant();

    expect(await errorCode(await authorize(dataRequest(token), bindingEnv))).toEqual({
      status: 503,
      code: 'auth_unavailable',
    });
    await expect(authorize(dataRequest(token), bindingEnv)).resolves.toMatchObject({
      userID: USER,
    });
    await expect(authorize(dataRequest(token), bindingEnv)).resolves.toMatchObject({
      userID: USER,
    });
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('exchange', () => {
  it('requires a Kilo bearer credential', async () => {
    expect(await errorCode(await exchange(exchangeRequest(undefined), env()))).toEqual({
      status: 401,
      code: 'unauthenticated',
    });
  });

  it.each<[string, unknown, number, string]>([
    ['invalid JSON', '{', 400, 'invalid_request'],
    ['an unknown protocol version', { version: 2 }, 400, 'invalid_request'],
    ['a client-supplied user', { version: 1, userID: 'other' }, 400, 'invalid_request'],
    ['a malformed organization', { version: 1, organizationID: 'org' }, 400, 'invalid_request'],
    [
      'an oversized body',
      { version: 1, organizationID: 'x'.repeat(2048) },
      413,
      'payload_too_large',
    ],
  ])('rejects %s', async (_name, body, status, code) => {
    const response = await exchange(exchangeRequest(await legacyApiToken(), body), env());
    expect(await errorCode(response)).toEqual({ status, code });
  });

  it.each<[string, () => Promise<string>, number, string]>([
    [
      'a forged signature',
      async () =>
        (
          await signKiloToken({
            userId: USER,
            pepper: PEPPER,
            secret: `${NEXTAUTH_SECRET}-forged`,
            expiresInSeconds: THIRTY_DAYS,
            env: 'development',
          })
        ).token,
      401,
      'invalid_credential',
    ],
    [
      'an expired credential',
      () =>
        new SignJWT({
          version: 3,
          kiloUserId: USER,
          apiTokenPepper: PEPPER,
          env: 'development',
          iat: nowSeconds() - FIVE_YEARS - 60,
          exp: nowSeconds() - 60,
        })
          .setProtectedHeader({ alg: 'HS256' })
          .sign(new TextEncoder().encode(NEXTAUTH_SECRET)),
      401,
      'invalid_credential',
    ],
    [
      'a gateway audience',
      async () =>
        (
          await signModernKiloToken({
            userId: USER,
            pepper: PEPPER,
            secret: NEXTAUTH_SECRET,
            env: 'development',
            expiresInSeconds: 3600,
            audience: 'kilo-gateway',
            tokenPurpose: 'human-api',
            credentialExchange: false,
          })
        ).token,
      401,
      'invalid_credential',
    ],
    ['another environment', () => legacyApiToken({ env: 'production' }), 401, 'invalid_credential'],
    [
      'a delegated workload credential',
      async () =>
        (
          await signModernKiloToken({
            userId: USER,
            pepper: PEPPER,
            secret: NEXTAUTH_SECRET,
            env: 'development',
            expiresInSeconds: 3600,
            audience: 'kilo-api',
            tokenPurpose: 'delegated-workload',
            credentialExchange: false,
          })
        ).token,
      403,
      'unsupported_credential',
    ],
    [
      'a multi-audience credential',
      async () =>
        (
          await signModernKiloToken({
            userId: USER,
            pepper: PEPPER,
            secret: NEXTAUTH_SECRET,
            env: 'development',
            expiresInSeconds: 3600,
            audience: ['kilo-api', 'kilo-gateway'],
            tokenPurpose: 'human-api',
            credentialExchange: false,
          })
        ).token,
      403,
      'unsupported_credential',
    ],
    [
      'a service credential without a pepper',
      async () =>
        (
          await signKiloToken({
            userId: USER,
            secret: NEXTAUTH_SECRET,
            expiresInSeconds: THIRTY_DAYS,
            env: 'development',
          })
        ).token,
      403,
      'unsupported_credential',
    ],
    [
      'a bot credential',
      () => legacyApiToken({ extra: { botId: 'reviewer' } }),
      403,
      'unsupported_credential',
    ],
    [
      'an organization-scoped credential',
      () => legacyApiToken({ extra: { organizationId: ORGANIZATION, organizationRole: 'owner' } }),
      403,
      'unsupported_credential',
    ],
    [
      'a short-lived legacy credential without a device session',
      () => legacyApiToken({ lifetime: 3600 }),
      403,
      'unsupported_credential',
    ],
    [
      'a device credential with an unknown lifetime',
      () =>
        legacyApiToken({
          lifetime: 7 * 24 * 3600,
          extra: { deviceSessionId: '00000000-0000-4000-8000-000000000002' },
        }),
      403,
      'unsupported_credential',
    ],
  ])('rejects %s before any account lookup', async (_name, token, status, code) => {
    const response = await exchange(exchangeRequest(await token()), env());
    expect(await errorCode(response)).toEqual({ status, code });
  });

  it.each<[string, () => Promise<string>]>([
    ['a five-year API credential', () => legacyApiToken()],
    ['a 30-day API credential', () => legacyApiToken({ lifetime: THIRTY_DAYS })],
    [
      'a 30-day API credential minted by the shared signer',
      async () =>
        (
          await signKiloToken({
            userId: USER,
            pepper: PEPPER,
            secret: NEXTAUTH_SECRET,
            expiresInSeconds: THIRTY_DAYS,
            env: 'development',
            extra: { deviceAuthRequestCode: 'SYNTH-0001' },
          })
        ).token,
    ],
    [
      'a five-year device credential',
      () => legacyApiToken({ extra: { deviceSessionId: '00000000-0000-4000-8000-000000000002' } }),
    ],
    [
      'a 30-day device credential',
      () =>
        legacyApiToken({
          lifetime: THIRTY_DAYS,
          extra: { deviceSessionId: '00000000-0000-4000-8000-000000000002' },
        }),
    ],
  ])('admits %s to the account lookup', async (_name, token) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The only database here is unreachable, so reaching it proves the
    // credential passed every check that precedes the account lookup.
    const response = await exchange(exchangeRequest(await token()), env());
    expect(await errorCode(response)).toEqual({ status: 503, code: 'auth_unavailable' });
  });

  it('reports an account database outage as unavailable without logging secrets', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const token = await legacyApiToken();
    const response = await exchange(
      exchangeRequest(token, { version: 1, organizationID: ORGANIZATION }),
      env()
    );

    expect(await errorCode(response)).toEqual({ status: 503, code: 'auth_unavailable' });
    const logged = JSON.stringify(log.mock.calls);
    for (const secret of [token, NEXTAUTH_SECRET, GRANT_SECRET, PEPPER, UNREACHABLE_DATABASE]) {
      expect(logged).not.toContain(secret);
    }
  });

  it.each([undefined, ''])('fails closed when ENVIRONMENT is %s', async environment => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const token = await legacyApiToken({ env: 'production' });
    const response = await exchange(exchangeRequest(token), env({ ENVIRONMENT: environment }));
    expect(await errorCode(response)).toEqual({ status: 503, code: 'auth_unavailable' });
    expect(log).toHaveBeenCalledWith('Session sync auth configuration error', {
      missing: 'ENVIRONMENT',
    });
  });

  it('refuses to issue grants with a weak grant secret', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await exchange(
      exchangeRequest(await legacyApiToken()),
      env({ SESSION_SYNC_SECRET: 'short' })
    );
    expect(await errorCode(response)).toEqual({ status: 503, code: 'auth_unavailable' });
  });
});

it('limits a verified exchange account before SQL and supplies retry instructions', async () => {
  const limit = vi.fn(async () => ({ success: false }));
  const response = await exchange(
    exchangeRequest(await legacyApiToken()),
    env({
      EXCHANGE_ACCOUNT_LIMITER: { limit },
    })
  );
  expect(response.status).toBe(429);
  expect(limit).toHaveBeenCalledWith({ key: USER });
  expect(response.headers.get('Retry-After')).toBe('60');
  expect(await response.json()).toMatchObject({
    error: { code: 'rate_limited', retryAt: expect.any(Number) },
  });
});

describe('authorize with a UTS access token', () => {
  const SCOPE = 'session-sync:grants.exchange';
  const gate = createUtsUserGate({
    audience: 'session-sync',
    resourceOriginOf: () => 'https://session-sync.kiloapps.io',
    routes: {
      exchange: { scope: SCOPE, requiresSession: true, org: 'forbidden' },
      organizationExchange: { scope: SCOPE, requiresSession: true, org: 'required' },
    },
    scopeRegistry: fixtureScopeRegistry({ [SCOPE]: { allowedClients: [FIXTURE_CLIENT] } }),
  });
  const fixture = createUtsFixture();

  async function utsAuthorize(
    claims: Partial<FixtureClaims> = {},
    overrides: Partial<AuthEnv> = {}
  ) {
    const { feed, mint } = await fixture;
    const token = await mint({ aud: 'session-sync', scope: SCOPE, sub: USER, ...claims });
    const pending: Promise<unknown>[] = [];
    const result = await authorize(
      dataRequest(token),
      env({
        USER_BEARER_ACCEPT: 'legacy-and-uts',
        UTS_SESSION_SYNC_ENABLED: 'true',
        UTS_FEED: feed,
        ...overrides,
      }),
      { waitUntil: promise => void pending.push(promise) },
      gate
    );
    await Promise.allSettled(pending);
    return result;
  }

  it('fails closed if the local account database cannot confirm access', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await errorCode(await utsAuthorize())).toEqual({
      status: 503,
      code: 'auth_unavailable',
    });
  });

  it('keeps direct UTS admission off until explicitly enabled', async () => {
    expect(
      await errorCode(await utsAuthorize({}, { UTS_SESSION_SYNC_ENABLED: undefined }))
    ).toEqual({
      status: 401,
      code: 'invalid_grant',
    });
  });

  it('refuses a revoked device session and a token without one', async () => {
    expect(await errorCode(await utsAuthorize({ sid: FIXTURE_REVOKED_SESSION }))).toEqual({
      status: 401,
      code: 'invalid_grant',
    });
    expect(await errorCode(await utsAuthorize({ sid: undefined }))).toEqual({
      status: 401,
      code: 'invalid_grant',
    });
  });

  it('never falls back between bearer families', async () => {
    // Direct admission requires the original UTS family in uts-only mode.
    expect(
      await errorCode(
        await authorize(
          dataRequest(await grant()),
          env({ USER_BEARER_ACCEPT: 'uts-only', UTS_SESSION_SYNC_ENABLED: 'true' }),
          undefined,
          gate
        )
      )
    ).toEqual({ status: 401, code: 'invalid_grant' });
    // A UTS token is refused in legacy-only mode.
    expect(await errorCode(await utsAuthorize({}, { USER_BEARER_ACCEPT: undefined }))).toEqual({
      status: 401,
      code: 'invalid_grant',
    });
  });

  it('requires a bearer', async () => {
    expect(await errorCode(await authorize(dataRequest(), env()))).toEqual({
      status: 401,
      code: 'unauthenticated',
    });
  });
});

describe('exchange with a UTS access token', () => {
  const SCOPE = 'session-sync:grants.exchange';
  const OTHER_ORGANIZATION = '00000000-0000-4000-8000-000000000002';
  const gate = createUtsUserGate({
    audience: 'session-sync',
    resourceOriginOf: () => 'https://session-sync.kiloapps.io',
    routes: {
      exchange: { scope: SCOPE, requiresSession: true, org: 'forbidden' },
      organizationExchange: { scope: SCOPE, requiresSession: true, org: 'required' },
    },
    scopeRegistry: fixtureScopeRegistry({ [SCOPE]: { allowedClients: [FIXTURE_CLIENT] } }),
  });
  const fixture = createUtsFixture();

  async function utsExchange(
    claims: Partial<FixtureClaims> = {},
    overrides: Partial<AuthEnv> = {},
    organizationID?: string
  ): Promise<Response> {
    const { feed, mint } = await fixture;
    const token = await mint({ aud: 'session-sync', scope: SCOPE, sub: USER, ...claims });
    const pending: Promise<unknown>[] = [];
    const body = organizationID === undefined ? undefined : { version: 1, organizationID };
    const response = await exchange(
      exchangeRequest(token, body),
      env({ USER_BEARER_ACCEPT: 'legacy-and-uts', UTS_FEED: feed, ...overrides }),
      { waitUntil: promise => void pending.push(promise) },
      gate
    );
    await Promise.allSettled(pending);
    return response;
  }

  it('admits a session-bound personal token to the account lookup', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The only database here is unreachable, so reaching it proves the token passed the gate.
    expect(await errorCode(await utsExchange())).toEqual({ status: 503, code: 'auth_unavailable' });
  });

  it('admits a token bound to the organization the body names to the account lookup', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await utsExchange({ org: ORGANIZATION }, {}, ORGANIZATION);
    expect(await errorCode(response)).toEqual({ status: 503, code: 'auth_unavailable' });
  });

  it.each<[string, Partial<FixtureClaims>, string | undefined]>([
    ['a personal token naming an organization', {}, ORGANIZATION],
    ['a token bound to another organization', { org: OTHER_ORGANIZATION }, ORGANIZATION],
    ['an organization-bound token naming no organization', { org: ORGANIZATION }, undefined],
  ])('refuses %s with 403 before the account lookup', async (_name, claims, organizationID) => {
    const limit = vi.fn(async () => ({ success: true }));
    const overrides = { EXCHANGE_ACCOUNT_LIMITER: { limit } };
    const response = await utsExchange(claims, overrides, organizationID);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'org_mismatch' });
    expect(limit).not.toHaveBeenCalled();
  });

  it('sends a UTS token to the legacy verifier, which refuses it, in legacy-only mode', async () => {
    const response = await utsExchange({}, { USER_BEARER_ACCEPT: undefined });
    expect(await errorCode(response)).toEqual({ status: 401, code: 'invalid_credential' });
  });

  it.each<[string, Partial<FixtureClaims>, number]>([
    ['an organization-bound token', { org: ORGANIZATION }, 403],
    ['a delegated token', { act: { sub: 'sandbox-1' } }, 403],
    ['a token without a session', { sid: undefined }, 401],
    ['a revoked session', { sid: FIXTURE_REVOKED_SESSION }, 401],
    ['another audience', { aud: 'kilo-chat', scope: 'kilo-chat:chat.use' }, 403],
    ['an unlisted client', { client_id: 'kilo-web' }, 403],
  ])('refuses %s before the account lookup', async (_name, claims, status) => {
    const limit = vi.fn(async () => ({ success: true }));
    const response = await utsExchange(claims, { EXCHANGE_ACCOUNT_LIMITER: { limit } });
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(limit).not.toHaveBeenCalled();
  });

  it('refuses a PAT, which never names a session', async () => {
    const { feed } = await fixture;
    const response = await exchange(
      exchangeRequest(`kilo_pat_${'A'.repeat(49)}`),
      env({ USER_BEARER_ACCEPT: 'uts-only', UTS_FEED: feed }),
      undefined,
      gate
    );
    expect(response.status).toBe(401);
  });

  it('refuses a legacy credential in uts-only mode', async () => {
    const response = await exchange(
      exchangeRequest(await legacyApiToken()),
      env({ USER_BEARER_ACCEPT: 'uts-only' }),
      undefined,
      gate
    );
    expect(response.status).toBe(401);
  });

  it('limits the verified UTS subject before SQL', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const response = await utsExchange({}, { EXCHANGE_ACCOUNT_LIMITER: { limit } });
    expect(response.status).toBe(429);
    expect(limit).toHaveBeenCalledWith({ key: USER });
  });

  describe('without a bearer', () => {
    const METADATA = 'https://session-sync.kiloapps.io/.well-known/oauth-protected-resource';
    const UNAUTHENTICATED = {
      error: { code: 'unauthenticated', message: 'A Kilo bearer credential is required' },
    };

    /**
     * An exchange with no bearer. It must pass the IP limiter and then read no body, no secret
     * (both fail the test if read) and nothing from the feed.
     */
    async function bareExchange(overrides: Partial<AuthEnv>, admitted = true) {
      const { calls } = await fixture;
      const feedCallsBefore = { ...calls };
      const secret = {
        get: vi.fn(async (): Promise<string> => {
          throw new Error('a missing bearer read a secret');
        }),
      };
      const limit = vi.fn(async () => ({ success: admitted }));
      const request = exchangeRequest(undefined);
      const response = await exchange(
        request,
        env({
          NEXTAUTH_SECRET: secret,
          SESSION_SYNC_SECRET: secret,
          EXCHANGE_IP_LIMITER: { limit },
          ...overrides,
        }),
        undefined,
        gate
      );
      expect(limit).toHaveBeenCalledWith({ key: 'local' });
      expect(request.bodyUsed).toBe(false);
      expect(secret.get).not.toHaveBeenCalled();
      expect(calls).toEqual(feedCallsBefore);
      return response;
    }

    it.each([undefined, 'legacy-only'])(
      'keeps the legacy answer exactly in mode %s',
      async mode => {
        const { feed } = await fixture;
        const response = await bareExchange({ USER_BEARER_ACCEPT: mode, UTS_FEED: feed });
        expect(response.status).toBe(401);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('www-authenticate')).toBeNull();
        expect(await response.json()).toEqual(UNAUTHENTICATED);
      }
    );

    it.each(['legacy-and-uts', 'uts-only'])(
      'names the served resource metadata in mode %s',
      async mode => {
        const { feed } = await fixture;
        const response = await bareExchange({ USER_BEARER_ACCEPT: mode, UTS_FEED: feed });
        expect(response.status).toBe(401);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('www-authenticate')).toBe(
          `Bearer resource_metadata="${METADATA}"`
        );
        expect(await response.json()).toEqual(UNAUTHENTICATED);
      }
    );

    it('names no metadata in legacy-and-uts while the deployment does not serve it', async () => {
      const response = await bareExchange({ USER_BEARER_ACCEPT: 'legacy-and-uts' });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBeNull();
      expect(await response.json()).toEqual(UNAUTHENTICATED);
    });

    it('answers 500 naming no metadata in uts-only while UTS is unconfigured', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const response = await bareExchange({ USER_BEARER_ACCEPT: 'uts-only' });
      expect(response.status).toBe(500);
      expect(response.headers.get('www-authenticate')).toBeNull();
    });

    it('keeps the disabled challenge, which names no metadata', async () => {
      const { feed } = await fixture;
      const response = await bareExchange({ USER_BEARER_ACCEPT: 'disabled', UTS_FEED: feed });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    });

    it('answers the IP limit before any challenge', async () => {
      const { feed } = await fixture;
      const response = await bareExchange(
        { USER_BEARER_ACCEPT: 'uts-only', UTS_FEED: feed },
        false
      );
      expect(response.status).toBe(429);
      expect(response.headers.get('www-authenticate')).toBeNull();
    });
  });
});
