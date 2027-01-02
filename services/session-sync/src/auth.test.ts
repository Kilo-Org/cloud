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
import type { BundleBinding } from '@kilocode/secrets-client';
import { stsBinding } from '../test/sts-fixture';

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
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: stsBinding({ NEXTAUTH_SECRET, SESSION_SYNC_SECRET: GRANT_SECRET }),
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

function exchangeRequest(
  token: string | undefined,
  body: unknown = { version: 1 },
  headers: Record<string, string> = {}
): Request {
  return new Request('https://session-sync.test/v1/auth/exchange', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      ...headers,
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
      await errorCode(
        await authorize(
          dataRequest(token),
          env({
            STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
            STS: stsBinding({ NEXTAUTH_SECRET, SESSION_SYNC_SECRET: 'short' }),
          })
        )
      )
    ).toEqual({ status: 503, code: 'auth_unavailable' });
  });
});

describe('exchange', () => {
  it('requires a Kilo bearer credential', async () => {
    expect(await errorCode(await exchange(exchangeRequest(undefined), env()))).toEqual({
      status: 401,
      code: 'unauthenticated',
    });
  });

  it('rate-limits service-binding exchanges per origin proof without CF-Connecting-IP', async () => {
    const limit = vi.fn(async () => ({ success: true }));
    for (const proof of ['synthetic-proof-a', 'synthetic-proof-b']) {
      await exchange(
        exchangeRequest(undefined, { version: 1 }, { 'x-kilo-runtime-proxy-origin': proof }),
        env({ EXCHANGE_IP_LIMITER: { limit } })
      );
    }
    expect(limit.mock.calls).toEqual([
      [{ key: 'cloud-agent:synthetic-proof-a' }],
      [{ key: 'cloud-agent:synthetic-proof-b' }],
    ]);
  });

  it('keys service-binding exchanges by CF-Connecting-IP when both headers are present', async () => {
    const limit = vi.fn(async () => ({ success: true }));
    await exchange(
      exchangeRequest(
        undefined,
        { version: 1 },
        {
          'CF-Connecting-IP': '192.0.2.10',
          'x-kilo-runtime-proxy-origin': 'synthetic-proof-a',
        }
      ),
      env({ EXCHANGE_IP_LIMITER: { limit } })
    );
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: '192.0.2.10' });
  });

  it('falls back to the shared local key for an overlong origin proof', async () => {
    const limit = vi.fn(async () => ({ success: true }));
    await exchange(
      exchangeRequest(
        undefined,
        { version: 1 },
        {
          'x-kilo-runtime-proxy-origin': 'p'.repeat(129),
        }
      ),
      env({ EXCHANGE_IP_LIMITER: { limit } })
    );
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: 'local' });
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
      'a non-exchangeable human-api credential',
      async () =>
        (
          await signModernKiloToken({
            userId: USER,
            pepper: PEPPER,
            secret: NEXTAUTH_SECRET,
            env: 'development',
            expiresInSeconds: 3600,
            audience: 'kilo-api',
            tokenPurpose: 'human-api',
            credentialExchange: false,
          })
        ).token,
      403,
      'unsupported_credential',
    ],
    [
      'a human-api credential bound to a device session',
      () =>
        new SignJWT({
          version: 3,
          kiloUserId: USER,
          apiTokenPepper: PEPPER,
          env: 'development',
          aud: 'kilo-api',
          tokenPurpose: 'human-api',
          credentialExchange: true,
          deviceSessionId: '00000000-0000-4000-8000-000000000002',
          iat: nowSeconds(),
          exp: nowSeconds() + THIRTY_DAYS,
        })
          .setProtectedHeader({ alg: 'HS256' })
          .sign(new TextEncoder().encode(NEXTAUTH_SECRET)),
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
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, settled } = collectingContext();
    try {
      const response = await exchange(exchangeRequest(await token()), env(), ctx);
      expect(await errorCode(response)).toEqual({ status, code });
      await settled();
      if (status === 403) {
        // The log's code is the response body's code, whichever path refused the credential.
        const line = warn.mock.calls
          .map(([value]) => String(value))
          .find(value => value.includes('session_sync.auth_exchange_denied'));
        expect(JSON.parse(line ?? '{}')).toMatchObject({ status: 403, code });
      }
    } finally {
      warn.mockRestore();
    }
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
      'an exchangeable modern human API credential with a singleton audience array',
      async () =>
        (
          await signModernKiloToken({
            userId: USER,
            pepper: PEPPER,
            secret: NEXTAUTH_SECRET,
            env: 'development',
            expiresInSeconds: THIRTY_DAYS,
            audience: ['kilo-api'],
            tokenPurpose: 'human-api',
            credentialExchange: true,
          })
        ).token,
    ],
    [
      'an exchangeable modern human API credential with a device authorization request code',
      async () =>
        (
          await signModernKiloToken({
            userId: USER,
            pepper: PEPPER,
            secret: NEXTAUTH_SECRET,
            env: 'development',
            expiresInSeconds: THIRTY_DAYS,
            audience: 'kilo-api',
            tokenPurpose: 'human-api',
            credentialExchange: true,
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
    const limit = vi.fn(async () => ({ success: false }));
    const token = await legacyApiToken({ env: 'production' });
    const response = await exchange(
      exchangeRequest(token),
      env({ ENVIRONMENT: environment, EXCHANGE_IP_LIMITER: { limit } })
    );
    expect(await errorCode(response)).toEqual({ status: 503, code: 'auth_unavailable' });
    expect(log).toHaveBeenCalledWith('Session sync auth configuration error', {
      missing: 'ENVIRONMENT',
    });
    expect(limit).not.toHaveBeenCalled();
  });

  it('refuses to issue grants with a weak grant secret', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await exchange(
      exchangeRequest(await legacyApiToken()),
      env({
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: stsBinding({ NEXTAUTH_SECRET, SESSION_SYNC_SECRET: 'short' }),
      })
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

  it('routes each bearer family to its own verifier', async () => {
    // A signed legacy grant runs the grant verifier, never the UTS verifier.
    await expect(
      authorize(
        dataRequest(await grant()),
        env({ UTS_FEED: (await fixture).feed }),
        undefined,
        gate
      )
    ).resolves.toEqual({ userID: USER, tenant: { type: 'user', id: USER } });
    // A UTS token is verified by the gate; the only database here is unreachable, so reaching it
    // proves the token passed the gate.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await errorCode(await utsAuthorize())).toEqual({
      status: 503,
      code: 'auth_unavailable',
    });
  });

  it('requires a bearer', async () => {
    expect(await errorCode(await authorize(dataRequest(), env()))).toEqual({
      status: 401,
      code: 'unauthenticated',
    });
  });
});

/** A request's `waitUntil`: the refusal returns first, and the test awaits the scheduled line. */
function collectingContext() {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (work: Promise<unknown>) => void pending.push(work) },
    settled: () => Promise.allSettled(pending),
  };
}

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
      env({ UTS_FEED: feed, ...overrides }),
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

  it('logs a refused exchange with its code and the privacy-safe client context', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { feed, mint } = await fixture;
      const token = await mint({ aud: 'session-sync', scope: SCOPE, sub: USER });
      const request = new Request('https://session-sync.test/v1/auth/exchange', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'cf-connecting-ip': '203.0.113.77',
        },
        body: JSON.stringify({ version: 1, organizationID: ORGANIZATION }),
      });
      Object.defineProperty(request, 'cf', { value: { asn: 64512, country: 'US' } });
      const { ctx, settled } = collectingContext();
      const response = await exchange(
        request,
        env({ UTS_FEED: feed, CLIENT_GEO_HASH_KEY: 'geo-test-key' }),
        ctx,
        gate
      );
      expect(response.status).toBe(403);
      await settled();
      const line = warn.mock.calls
        .map(([value]) => String(value))
        .find(value => value.includes('session_sync.auth_exchange_denied'));
      expect(line).toBeDefined();
      const record = JSON.parse(line ?? '{}');
      expect(record).toMatchObject({
        event: 'session_sync.auth_exchange_denied',
        status: 403,
        code: 'org_mismatch',
        cfAsn: 64512,
        cfCountry: 'US',
      });
      expect(record.clientIpHash).toMatch(/^[0-9a-f]{16}$/);
      expect(line).not.toContain('203.0.113.77');
    } finally {
      warn.mockRestore();
    }
  });

  it('logs the gate public code separately from its internal reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { feed, mint } = await fixture;
      const token = await mint({ aud: 'session-sync', scope: SCOPE, sub: USER, org: ORGANIZATION });
      // A personal exchange route rejects an organization-bound token: the body says
      // `org_mismatch`, while the gate's own reason is `org_forbidden`.
      const { ctx, settled } = collectingContext();
      const response = await exchange(exchangeRequest(token), env({ UTS_FEED: feed }), ctx, gate);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: 'org_mismatch' });
      await settled();
      const line = warn.mock.calls
        .map(([value]) => String(value))
        .find(value => value.includes('session_sync.auth_exchange_denied'));
      expect(JSON.parse(line ?? '{}')).toMatchObject({
        status: 403,
        code: 'org_mismatch',
        gateReason: 'org_forbidden',
      });
    } finally {
      warn.mockRestore();
    }
  });

  /** A gate that refuses with a fixed 403: these tests exercise the denial logger itself. */
  function refusingGate(): typeof gate {
    return {
      ...gate,
      decide: async () => ({
        kind: 'refused' as const,
        response: Response.json({ error: 'org_mismatch' }, { status: 403 }),
        reason: 'org_forbidden',
        code: 'org_mismatch',
      }),
    };
  }

  it('hashes a staging refusal through its direct Secrets Store binding', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { ctx, settled } = collectingContext();
      const request = new Request('https://session-sync.test/v1/auth/exchange', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer kilo_pat_${'A'.repeat(49)}`,
          'cf-connecting-ip': '203.0.113.77',
        },
        body: JSON.stringify({ version: 1, organizationID: ORGANIZATION }),
      });
      const response = await exchange(
        request,
        env({
          ENVIRONMENT: 'staging',
          // The rendered staging Worker binds the Secrets Store item, not a plain string.
          CLIENT_GEO_HASH_KEY: { get: async () => 'staging-client-geo-key' },
        }),
        ctx,
        refusingGate()
      );
      expect(response.status).toBe(403);
      await settled();
      const line = warn.mock.calls
        .map(([value]) => String(value))
        .find(value => value.includes('session_sync.auth_exchange_denied'));
      expect(JSON.parse(line ?? '{}').clientIpHash).toMatch(/^[0-9a-f]{16}$/);
    } finally {
      warn.mockRestore();
    }
  });

  it('returns a refusal without waiting for a stalled STS bundle', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pending: Promise<unknown>[] = [];
    const held = Promise.withResolvers<Awaited<ReturnType<BundleBinding['getBundle']>>>();
    const stalled: BundleBinding = { getBundle: () => held.promise };
    // Fake timers keep the client's attempt timeout and backoff controlled; wall-clock
    // promptness is still measured with `performance.now`.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    try {
      const startedAt = performance.now();
      const response = await exchange(
        exchangeRequest('kilo_pat_' + 'A'.repeat(49), { version: 1, organizationID: ORGANIZATION }),
        env({
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ENVIRONMENT: 'production',
          STS: stalled,
        }),
        { waitUntil: (work: Promise<unknown>) => void pending.push(work) },
        refusingGate()
      );
      // The refusal settles while the bundle is still held.
      expect(response.status).toBe(403);
      expect(performance.now() - startedAt).toBeLessThan(1_000);
      // The line is scheduled, not awaited: its key read is still stalled on the bundle.
      expect(pending).toHaveLength(1);
    } finally {
      // Release the held load and drain the scheduled line before the spy goes away, so the
      // client's retry timers stop and no line lands after `mockRestore`.
      held.resolve({
        status: 'ok',
        workload: 'session-sync',
        environment: 'production',
        etag: '"released-bundle"',
        stale: false,
        fetchedAt: '2026-12-02T00:00:00.000Z',
        secrets: { CLIENT_GEO_HASH_KEY: { value: 'released-client-geo-key', version: 1 } },
        missing: [],
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.allSettled(pending);
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it('refuses a PAT, which never names a session', async () => {
    const { feed } = await fixture;
    const response = await exchange(
      exchangeRequest(`kilo_pat_${'A'.repeat(49)}`),
      env({ UTS_FEED: feed }),
      undefined,
      gate
    );
    expect(response.status).toBe(401);
  });

  it('sends a legacy credential to the legacy verifier', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await exchange(
      exchangeRequest(await legacyApiToken()),
      env(),
      undefined,
      gate
    );
    // The legacy credential passes verification; the only database here is unreachable.
    expect(await errorCode(response)).toEqual({ status: 503, code: 'auth_unavailable' });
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
        getBundle: vi.fn(async (): Promise<never> => {
          throw new Error('a missing bearer read a secret');
        }),
      };
      const limit = vi.fn(async () => ({ success: admitted }));
      const request = exchangeRequest(undefined);
      const response = await exchange(
        request,
        env({
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS: secret as unknown as AuthEnv['STS'],
          EXCHANGE_IP_LIMITER: { limit },
          ...overrides,
        }),
        undefined,
        gate
      );
      expect(limit).toHaveBeenCalledWith({ key: 'local' });
      expect(request.bodyUsed).toBe(false);
      expect(secret.getBundle).not.toHaveBeenCalled();
      expect(calls).toEqual(feedCallsBefore);
      return response;
    }

    it('names the served resource metadata', async () => {
      const { feed } = await fixture;
      const response = await bareExchange({ UTS_FEED: feed });
      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('www-authenticate')).toBe(
        `Bearer resource_metadata="${METADATA}"`
      );
      expect(await response.json()).toEqual(UNAUTHENTICATED);
    });

    it('names no metadata while the deployment does not serve it', async () => {
      const response = await bareExchange({});
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBeNull();
      expect(await response.json()).toEqual(UNAUTHENTICATED);
    });

    it('answers the IP limit before any challenge', async () => {
      const { feed } = await fixture;
      const response = await bareExchange({ UTS_FEED: feed }, false);
      expect(response.status).toBe(429);
      expect(response.headers.get('www-authenticate')).toBeNull();
    });
  });
});
