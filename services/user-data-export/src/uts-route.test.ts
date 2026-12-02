import { describe, expect, it, vi } from 'vitest';
import { decodeJwt } from 'jose';
import type { BundleBinding } from '@kilocode/secrets-client';
import { createUtsUserGate, type UtsUserGate } from '@kilocode/worker-uts-auth';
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

const INTERNAL_KEY = 'fixture-internal-key';
const NEXTAUTH_SECRET = 'fixture-nextauth-secret-that-is-long-enough';
const DISPATCH_SCOPE = USER_DATA_EXPORT_UTS_ROUTES.dispatch.scope;
const DOWNLOAD_SCOPE = USER_DATA_EXPORT_UTS_ROUTES.download.scope;
/** The web BFF: the one client the shipped registry lets hold either export scope. */
const WEB_CLIENT = 'kilo-web';
/** The CLI: a real first-party client the shipped registry does not allow on these routes. */
const CLI_CLIENT = 'kilo-cli';

function exportEnv(fixture: UtsFixture, mode: string | undefined): ExportEnv {
  return {
    INTERNAL_API_SECRET: INTERNAL_KEY,
    NEXTAUTH_SECRET,
    ...(mode !== undefined && { USER_BEARER_ACCEPT: mode }),
    WORKER_ENV: fixture.environment,
    UTS_FEED: fixture.feed,
  } as unknown as ExportEnv;
}

function request(
  path: string,
  bearer: string | null,
  internalKey: string | null = INTERNAL_KEY
): Request {
  const headers = new Headers();
  if (internalKey !== null) headers.set('x-internal-api-key', internalKey);
  if (bearer !== null) headers.set('authorization', `Bearer ${bearer}`);
  return new Request(`https://user-data-export.kilosessions.ai${path}`, {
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
 * `mode` is required, never defaulted: `undefined` must reach the env as an unset
 * `USER_BEARER_ACCEPT`. The default gate is built exactly as `userDataExportGate` is (the shipped
 * scope registry and resource origins, nothing injected), fresh because each fixture has its own
 * keys. Tokens default to the web BFF's dispatch token with a live session.
 */
async function setup(
  mode: string | undefined,
  gate: UtsUserGate<UserDataExportUtsRouteName> = createUtsUserGate({
    audience: USER_DATA_EXPORT_AUDIENCE,
    routes: USER_DATA_EXPORT_UTS_ROUTES,
  })
) {
  const fixture = await createUtsFixture();
  const env = exportEnv(fixture, mode);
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
  it('in the default mode sends every bearer to the legacy check and reads no feed', async () => {
    const { fixture, env, mint, authenticate } = await setup(undefined);
    expect('USER_BEARER_ACCEPT' in env).toBe(false);
    await expect(authenticate(request(DISPATCH, await mint()))).resolves.toEqual({
      status: 'unauthorized',
    });
    await expect(authenticate(request(DISPATCH, await legacyAssertion()))).resolves.toEqual({
      status: 'authenticated',
      userId: 'legacy-user',
    });
    expect(fixture.calls).toEqual({ head: 0, list: 0, bootstrap: 0, jwks: 0 });
  });

  // The one test on the module's own gate: its verifier keeps the first fixture's keys.
  it('admits the web BFF on both routes through the shipped gate and refuses the CLI', async () => {
    const { mint, authenticate } = await setup('legacy-and-uts', userDataExportGate);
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
    const { mint, authenticate } = await setup('legacy-and-uts');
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

  it('compares the API key after UTS admission and NEXTAUTH only after a legacy assertion', async () => {
    const { env, gate, mint } = await setup('legacy-and-uts');
    const getBundle = vi.fn<BundleBinding['getBundle']>().mockResolvedValue({
      status: 'ok',
      workload: 'user-data-export',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-11-27T00:00:00.000Z',
      secrets: {
        INTERNAL_API_SECRET: { value: INTERNAL_KEY, version: 1 },
        NEXTAUTH_SECRET: { value: NEXTAUTH_SECRET, version: 1 },
      },
      missing: [],
    });
    const mintTokens = vi.fn(async () => {
      throw new Error('no service token mint expected');
    });
    env.STS = { getBundle, mintTokens };
    env.SECRETS_COMPARE_ENABLED = 'true';
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const results = () =>
      log.mock.calls.filter(([event]) => event === 'user_data_export_secrets_compare');
    const auth = (req: Request) => __test__.authenticatedUserId(req, env, { waitUntil }, gate);
    try {
      await expect(auth(request(DISPATCH, await mint()))).resolves.toMatchObject({
        status: 'authenticated',
      });
      await Promise.all(waitUntil.mock.calls.map(([work]) => work));
      expect(results()).toEqual([
        [
          'user_data_export_secrets_compare',
          {
            route: 'dispatch',
            secret: 'INTERNAL_API_SECRET',
            source: 'secrets-store',
            result: 'match',
          },
        ],
      ]);

      await expect(auth(request(DOWNLOAD, await legacyAssertion()))).resolves.toMatchObject({
        status: 'authenticated',
      });
      await Promise.all(waitUntil.mock.calls.map(([work]) => work));
      expect(results()).toHaveLength(2);
      expect(results()[1]).toEqual([
        'user_data_export_secrets_compare',
        { route: 'download', secret: 'NEXTAUTH_SECRET', source: 'secrets-store', result: 'match' },
      ]);
      expect(getBundle).toHaveBeenCalledOnce();
      expect(mintTokens).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('checks the internal API key first, whatever the bearer', async () => {
    const { fixture, mint, authenticate } = await setup('legacy-and-uts');
    const token = await mint();
    await expect(authenticate(request(DISPATCH, token, null))).resolves.toEqual({
      status: 'unauthorized',
    });
    await expect(authenticate(request(DISPATCH, token, 'wrong-key'))).resolves.toEqual({
      status: 'unauthorized',
    });
    expect(fixture.calls).toEqual({ head: 0, list: 0, bootstrap: 0, jwks: 0 });
  });

  it('refuses a UTS token that lives longer than the 5-minute assertion', async () => {
    const { mint, authenticate, now } = await setup('legacy-and-uts');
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
    const { fixture, mint, authenticate, now } = await setup('legacy-and-uts');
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
    const { fixture, mint, authenticate } = await setup('legacy-and-uts');
    fixture.setAvailable(false);
    const result = await authenticate(request(DISPATCH, await mint()));
    expect(result.status).toBe('refused');
    if (result.status === 'refused') {
      expect(result.response.status).toBe(503);
      expect(result.response.headers.get('retry-after')).not.toBeNull();
    }
  });

  it('refuses a legacy assertion in uts-only mode and every bearer under an unknown mode', async () => {
    const legacy = await setup('uts-only');
    const refusedLegacy = await legacy.authenticate(request(DISPATCH, await legacyAssertion()));
    expect(refusedLegacy.status).toBe('refused');
    const unknown = await setup('legacy-and-sts');
    const refusedUnknown = await unknown.authenticate(request(DISPATCH, await legacyAssertion()));
    expect(refusedUnknown.status).toBe('refused');
    if (refusedUnknown.status === 'refused') expect(refusedUnknown.response.status).toBe(500);
  });
});
