import { beforeAll, describe, expect, it, vi } from 'vitest';
import { calculateJwkThumbprint, decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { testSts } from './sts-test-fixture';
import {
  STS_ISSUERS,
  STS_USER_DATA_EXPORT_DISPATCH,
  STS_USER_DATA_EXPORT_DOWNLOAD,
} from '@kilocode/sts-contracts';
import { INTERNAL_SERVICE_AUTHORIZATION_HEADER } from '@kilocode/worker-utils/internal-auth-observation';
import {
  USER_DATA_EXPORT_DISPATCH_SCOPE,
  USER_DATA_EXPORT_DOWNLOAD_SCOPE,
  createUtsUserGate,
  type UtsUserGate,
} from '@kilocode/worker-uts-auth';
import {
  FIXTURE_BLOCKED_SUBJECT,
  FIXTURE_REVOKED_SESSION,
  createUtsFixture,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import { signKiloToken } from '@kilocode/worker-utils/kilo-token';
import { USER_DATA_EXPORT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { __test__ } from './index';
import {
  USER_DATA_EXPORT_UTS_ROUTES,
  userDataExportGate,
  userDataExportUtsRouteName,
  withinExportAssertionBounds,
  type UserDataExportUtsRouteName,
} from './uts-route';
import type { ExportEnv } from './worker';

const NEXTAUTH_SECRET = 'fixture-nextauth-secret-that-is-long-enough';
const DISPATCH_SCOPE = USER_DATA_EXPORT_UTS_ROUTES.dispatch.scope;
const DOWNLOAD_SCOPE = USER_DATA_EXPORT_UTS_ROUTES.download.scope;
const ORIGIN = 'https://user-data-export.kilosessions.ai';
/** The web BFF: the one client the shipped registry lets hold either export scope. */
const WEB_CLIENT = 'kilo-web';
/** The CLI: a real first-party client the shipped registry does not allow on these routes. */
const CLI_CLIENT = 'kilo-cli';

const serviceTokens: Record<'dispatch' | 'download', string> = { dispatch: '', download: '' };

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
  const key = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(key);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = input instanceof Request ? input.url : String(input);
    return url === `${STS_ISSUERS.production}/.well-known/jwks.json`
      ? Response.json({ keys: [{ ...key, kid, alg: 'EdDSA', use: 'sig' }] })
      : new Response('unexpected', { status: 599 });
  });
  const now = Math.floor(Date.now() / 1000);
  for (const [route, scope] of [
    ['dispatch', STS_USER_DATA_EXPORT_DISPATCH.scope],
    ['download', STS_USER_DATA_EXPORT_DOWNLOAD.scope],
  ] as const) {
    serviceTokens[route] = await new SignJWT({
      iss: STS_ISSUERS.production,
      aud: STS_USER_DATA_EXPORT_DISPATCH.audience,
      sub: 'service:web',
      client_id: 'web',
      exp: now + 300,
      iat: now,
      jti: crypto.randomUUID(),
      scope,
      req: 'web',
      env: 'production',
    })
      .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
      .sign(privateKey);
  }
});

function exportEnv(fixture: UtsFixture): ExportEnv {
  return {
    STS: testSts({ NEXTAUTH_SECRET }),
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-user-data-export-test-broker-key',
    WORKER_ENV: fixture.environment,
    UTS_FEED: fixture.feed,
    STS_ENVIRONMENT: 'production',
    STS_RESOURCE_ORIGIN: ORIGIN,
  } as unknown as ExportEnv;
}

function request(
  path: string,
  bearer: string | null,
  service: string | null = path === DOWNLOAD ? serviceTokens.download : serviceTokens.dispatch
): Request {
  const headers = new Headers();
  if (service !== null) headers.set(INTERNAL_SERVICE_AUTHORIZATION_HEADER, `Bearer ${service}`);
  if (bearer !== null) headers.set('authorization', `Bearer ${bearer}`);
  return new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers,
  });
}

const DISPATCH = '/internal/exports/dispatch';
const DOWNLOAD = '/internal/exports/download';
const ctx = { waitUntil: (promise: Promise<unknown>) => void promise };

async function legacyAssertion(expiresInSeconds = 300): Promise<string> {
  const { token } = await signKiloToken({
    userId: 'legacy-user',
    pepper: null,
    secret: NEXTAUTH_SECRET,
    expiresInSeconds,
    audience: USER_DATA_EXPORT_AUDIENCE,
  });
  return token;
}

/** The same token with one signature character changed: a known key, a signature that fails. */
function withBrokenSignature(token: string): string {
  const [header, payload, signature] = token.split('.');
  if (header === undefined || payload === undefined || signature === undefined) {
    throw new Error('not a compact JWS');
  }
  const replacement = signature[10] === 'A' ? 'B' : 'A';
  return `${header}.${payload}.${signature.slice(0, 10)}${replacement}${signature.slice(11)}`;
}

/**
 * The default gate is built exactly as `userDataExportGate` is (the shipped scope registry and
 * resource origins, nothing injected), fresh because each fixture has its own keys. Tokens default
 * to the web BFF's dispatch token with a live session.
 */
async function setup(
  gate: UtsUserGate<UserDataExportUtsRouteName> = createUtsUserGate({
    audience: USER_DATA_EXPORT_AUDIENCE,
    routes: USER_DATA_EXPORT_UTS_ROUTES,
  })
) {
  const fixture = await createUtsFixture();
  const env = exportEnv(fixture);
  const now = Math.floor(Date.now() / 1000);
  const mint = (claims: Partial<Parameters<UtsFixture['mint']>[0]> = {}) =>
    fixture.mint({
      aud: USER_DATA_EXPORT_AUDIENCE,
      scope: DISPATCH_SCOPE,
      sub: 'uts-user',
      client_id: WEB_CLIENT,
      iat: now,
      exp: now + 300,
      ...claims,
    });
  const authenticate = (req: Request) => __test__.authenticatedUserId(req, env, ctx, gate);
  return { fixture, gate, env, mint, authenticate, now };
}

function expectRefused(
  result: { status: string; response?: Response },
  status: number,
  challenge?: string
) {
  expect(result.status).toBe('refused');
  expect(result.response?.status).toBe(status);
  if (challenge !== undefined) {
    expect(result.response?.headers.get('www-authenticate')).toContain(challenge);
  }
}

describe('user-data-export UTS routes', () => {
  it('keeps the canonical route paths and scopes aligned', () => {
    expect(USER_DATA_EXPORT_UTS_ROUTES).toEqual({
      dispatch: {
        path: '/internal/exports/dispatch',
        scope: USER_DATA_EXPORT_DISPATCH_SCOPE,
        requiresSession: true,
        org: 'forbidden',
      },
      download: {
        path: '/internal/exports/download',
        scope: USER_DATA_EXPORT_DOWNLOAD_SCOPE,
        requiresSession: true,
        org: 'forbidden',
      },
    });
  });

  it('maps only the two POST user routes', () => {
    expect(userDataExportUtsRouteName('POST', DISPATCH)).toBe('dispatch');
    expect(userDataExportUtsRouteName('POST', DOWNLOAD)).toBe('download');
    expect(userDataExportUtsRouteName('GET', DISPATCH)).toBeNull();
    expect(userDataExportUtsRouteName('POST', '/internal/exports/other')).toBeNull();
  });

  it('keeps the legacy assertion bounds on UTS claims', () => {
    const now = 1_000_000;
    expect(withinExportAssertionBounds({ iat: now, exp: now + 300 }, now)).toBe(true);
    expect(withinExportAssertionBounds({ iat: now, exp: now + 301 }, now)).toBe(false);
    expect(withinExportAssertionBounds({ iat: now + 30, exp: now + 60 }, now)).toBe(true);
    expect(withinExportAssertionBounds({ iat: now + 31, exp: now + 60 }, now)).toBe(false);
  });
});

describe('user-data-export authentication', () => {
  it('sends a legacy assertion to the legacy check and reads no feed', async () => {
    const { fixture, authenticate } = await setup();
    await expect(authenticate(request(DISPATCH, await legacyAssertion()))).resolves.toEqual({
      status: 'authenticated',
      userId: 'legacy-user',
    });
    expect(fixture.calls).toEqual({ head: 0, list: 0, bootstrap: 0, jwks: 0 });
  });

  // The one test on the module's own gate: its verifier keeps the first fixture's keys.
  it('admits the web BFF on both routes through the shipped gate and refuses the CLI', async () => {
    const { mint, authenticate } = await setup(userDataExportGate);
    for (const [path, scope] of [
      [DISPATCH, DISPATCH_SCOPE],
      [DOWNLOAD, DOWNLOAD_SCOPE],
    ] as const) {
      const token = await mint({ scope });
      await expect(authenticate(request(path, token))).resolves.toEqual({
        status: 'authenticated',
        userId: 'uts-user',
        ...(path === DISPATCH ? { utsDispatchJti: decodeJwt(token).jti } : {}),
      });
      expectRefused(
        await authenticate(request(path, await mint({ scope, client_id: CLI_CLIENT }))),
        403,
        `scope="${scope}"`
      );
      await expect(authenticate(request(path, await legacyAssertion()))).resolves.toEqual({
        status: 'authenticated',
        userId: 'legacy-user',
      });
    }
  });

  it('admits a UTS token for the route scope and keeps the legacy assertion', async () => {
    const { mint, authenticate } = await setup();
    const token = await mint();
    await expect(authenticate(request(DISPATCH, token))).resolves.toEqual({
      status: 'authenticated',
      userId: 'uts-user',
      utsDispatchJti: decodeJwt(token).jti,
    });
    await expect(authenticate(request(DISPATCH, await legacyAssertion()))).resolves.toEqual({
      status: 'authenticated',
      userId: 'legacy-user',
    });
  });

  it('checks the service token first, whatever the bearer', async () => {
    const { fixture, mint, authenticate } = await setup();
    const token = await mint();
    expectRefused(await authenticate(request(DISPATCH, token, null)), 401);
    expectRefused(await authenticate(request(DISPATCH, token, 'wrong-key')), 401);
    expect(fixture.calls).toEqual({ head: 0, list: 0, bootstrap: 0, jwks: 0 });
  });

  it('refuses a UTS token that lives longer than the 5-minute assertion', async () => {
    const { mint, authenticate, now } = await setup();
    // The shipped registry caps both scopes at 300 s, so the gate refuses first.
    expectRefused(
      await authenticate(request(DISPATCH, await mint({ exp: now + 301 }))),
      401,
      'invalid_token'
    );
    // Inside the registry cap and the verifier's 60 s skew, but past the assertion's 30 s.
    await expect(
      authenticate(request(DISPATCH, await mint({ iat: now + 45, exp: now + 100 })))
    ).resolves.toEqual({ status: 'unauthorized' });
  });

  it('never retries a refused UTS token as a legacy assertion', async () => {
    const { fixture, mint, authenticate, now } = await setup();
    const cases = [
      { token: await mint({ scope: DOWNLOAD_SCOPE }), status: 403 },
      { token: await mint({ aud: 'kilo-api', scope: 'kilo-api:profile.read' }), status: 403 },
      { token: await mint({ sub: FIXTURE_BLOCKED_SUBJECT }), status: 401 },
      { token: await mint({ sid: undefined }), status: 401 },
      { token: await mint({ org: 'org-1' }), status: 403 },
      { token: await mint({ client_id: 'other-client' }), status: 403 },
      { token: await mint({ client_id: CLI_CLIENT }), status: 403 },
      { token: await mint({ iat: now - 600, exp: now - 300 }), status: 401 },
      { token: await mint({ sid: FIXTURE_REVOKED_SESSION }), status: 401 },
      { token: withBrokenSignature(await mint()), status: 401 },
      {
        token: await fixture.mintWithUnknownKey({
          aud: USER_DATA_EXPORT_AUDIENCE,
          scope: DISPATCH_SCOPE,
          client_id: WEB_CLIENT,
        }),
        status: 401,
      },
    ];
    for (const { token, status } of cases) {
      expectRefused(await authenticate(request(DISPATCH, token)), status);
    }
  });

  it('answers 503 with Retry-After while the feed is unavailable', async () => {
    const { fixture, mint, authenticate } = await setup();
    fixture.setAvailable(false);
    const result = await authenticate(request(DISPATCH, await mint()));
    expect(result.status).toBe('refused');
    if (result.status === 'refused') {
      expect(result.response.status).toBe(503);
      expect(result.response.headers.get('retry-after')).not.toBeNull();
    }
  });
});
