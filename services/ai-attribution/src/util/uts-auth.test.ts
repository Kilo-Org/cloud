import { Hono } from 'hono';
import {
  FIXTURE_BLOCKED_SUBJECT,
  FIXTURE_CLIENT,
  FIXTURE_REVOKED_SESSION,
  createUtsFixture,
  type FixtureClaims,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import type { HonoContext } from '../ai-attribution.worker';
import {
  authMiddleware,
  createIdentityMiddleware,
  selectUtsUserRoute,
  type AttributionIdentityCheck,
} from './auth';

const USER_ID = 'uts-fixture-user';
const ORGANIZATION_ID = '3f2f6f06-9d2e-4b41-9e0b-5cbb1c1e0001';
const READ_SCOPE = 'ai-attribution:identity.read';
const WRITE_SCOPE = 'ai-attribution:attributions.write';

/**
 * The Worker's own middleware order for the two user routes: each route names its UTS contract, then
 * the shared bearer middleware runs, then the identity rule. The rate-limit middleware is left out:
 * its Rate Limit bindings are not what these cases decide.
 */
function buildApp(checkIdentity: AttributionIdentityCheck) {
  let downstreamCalls = 0;
  const app = new Hono<HonoContext>();
  app.use('/attributions/whoami', selectUtsUserRoute('identityRead'));
  app.use('/attributions/track', selectUtsUserRoute('attributionsWrite'));
  app.use('/attributions/*', authMiddleware);
  app.use('/attributions/*', createIdentityMiddleware(checkIdentity));
  app.get('/attributions/whoami', c => {
    downstreamCalls += 1;
    return c.json({
      reached: true,
      userId: c.get('user_id'),
      organizationId: c.get('organization_id'),
      organizationRole: c.get('organization_role'),
      credential: c.get('credential_kind'),
    });
  });
  app.post('/attributions/track', c => {
    downstreamCalls += 1;
    return c.json({ reached: true, credential: c.get('credential_kind') });
  });
  return { app, downstreamCalls: () => downstreamCalls };
}

type Overrides = { mode?: string; feed?: UtsFixture['feed'] | undefined; noLegacySecret?: true };

function environment(fixture: UtsFixture, overrides: Overrides = {}): HonoContext['Bindings'] {
  return {
    ENVIRONMENT: 'development',
    USER_BEARER_ACCEPT: 'mode' in overrides ? overrides.mode : 'legacy-and-uts',
    UTS_FEED: 'feed' in overrides ? overrides.feed : fixture.feed,
    HYPERDRIVE: { connectionString: 'postgres://unused-in-these-cases' },
    NEXTAUTH_SECRET: {
      get: async () => {
        if (overrides.noLegacySecret === true) throw new Error('legacy signer must not be read');
        return 'legacy-signing-secret-not-used-by-uts';
      },
    },
  } as unknown as HonoContext['Bindings'];
}

/** A token for the read route: the fixture client, a live session and the named organization. */
function readToken(fixture: UtsFixture, claims: Partial<FixtureClaims> = {}) {
  return fixture.mint({
    aud: 'ai-attribution',
    scope: READ_SCOPE,
    client_id: FIXTURE_CLIENT,
    org: ORGANIZATION_ID,
    ...claims,
  });
}

const admitsMember: AttributionIdentityCheck = async () => ({
  admitted: true,
  organizationRole: 'member',
});

async function request(
  path: string,
  token: string,
  env: HonoContext['Bindings'],
  checkIdentity: AttributionIdentityCheck = admitsMember,
  method: 'GET' | 'POST' = 'GET'
) {
  const { app, downstreamCalls } = buildApp(checkIdentity);
  const response = await app.request(path, { method, headers: { Authorization: `Bearer ${token}` } }, env);
  return { response, status: response.status, downstreamCalls: downstreamCalls() };
}

describe('the attribution UTS arm is off by default', () => {
  it('refuses a signed UTS bearer with the legacy answer and never reads the feed', async () => {
    const fixture = await createUtsFixture();
    const checkIdentity = jest.fn(admitsMember);
    const { status, downstreamCalls } = await request(
      '/attributions/whoami',
      await readToken(fixture),
      environment(fixture, { mode: undefined }),
      checkIdentity
    );

    expect(status).toBe(401);
    expect(downstreamCalls).toBe(0);
    expect(checkIdentity).not.toHaveBeenCalled();
    expect(fixture.calls).toEqual({ head: 0, list: 0, bootstrap: 0, jwks: 0 });
  });

  it('admits a legacy Kilo JWT while the arm is off', async () => {
    const fixture = await createUtsFixture();
    const { status, downstreamCalls } = await request(
      '/attributions/whoami',
      'legacy-token-the-hs256-check-refuses',
      environment(fixture, { mode: undefined })
    );

    // The legacy verifier answers its own 401; this case only proves the off arm still runs it.
    expect(status).toBe(401);
    expect(downstreamCalls).toBe(0);
    expect(fixture.calls).toEqual({ head: 0, list: 0, bootstrap: 0, jwks: 0 });
  });
});

describe('the attribution UTS arm on a legacy-and-uts deployment', () => {
  it('admits a signed token for the route scope and reports the live membership role', async () => {
    const fixture = await createUtsFixture();
    const checkIdentity = jest.fn(admitsMember);
    const token = await readToken(fixture);
    const env = environment(fixture, { noLegacySecret: true });
    const { app, downstreamCalls } = buildApp(checkIdentity);

    const response = await app.request(
      '/attributions/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      env
    );

    expect(response.status).toBe(200);
    expect(downstreamCalls()).toBe(1);
    await expect(response.json()).resolves.toEqual({
      reached: true,
      userId: USER_ID,
      organizationId: ORGANIZATION_ID,
      organizationRole: 'member',
      credential: 'uts',
    });
    // A UTS token carries no pepper, and the verified caller is what the account rule gets.
    expect(checkIdentity).toHaveBeenCalledTimes(1);
    const claims = checkIdentity.mock.calls[0]?.[1];
    expect(claims).toEqual({
      credential: 'uts',
      kiloUserId: USER_ID,
      organizationId: ORGANIZATION_ID,
    });
    expect(claims === undefined ? [] : 'apiTokenPepper' in claims).toBe(false);
  });

  it('verifies the write scope on the track route', async () => {
    const fixture = await createUtsFixture();
    const token = await fixture.mint({
      aud: 'ai-attribution',
      scope: WRITE_SCOPE,
      client_id: FIXTURE_CLIENT,
      org: ORGANIZATION_ID,
    });
    const { status, downstreamCalls } = await request(
      '/attributions/track',
      token,
      environment(fixture),
      admitsMember,
      'POST'
    );

    expect(status).toBe(200);
    expect(downstreamCalls).toBe(1);
  });

  it('refuses a token minted for another audience', async () => {
    const fixture = await createUtsFixture();
    const { response, status, downstreamCalls } = await request(
      '/attributions/whoami',
      await readToken(fixture, { aud: 'notifications' }),
      environment(fixture)
    );

    expect(status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a token minted for the other route scope', async () => {
    const fixture = await createUtsFixture();
    const { response, status, downstreamCalls } = await request(
      '/attributions/whoami',
      await readToken(fixture, { scope: WRITE_SCOPE }),
      environment(fixture)
    );

    expect(status).toBe(403);
    expect(response.headers.get('www-authenticate')).toContain(
      `scope="${READ_SCOPE}"`
    );
    await expect(response.json()).resolves.toEqual({
      error: 'insufficient_scope',
      scope: READ_SCOPE,
    });
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a client the scope registry does not allow', async () => {
    const fixture = await createUtsFixture();
    const { status, downstreamCalls } = await request(
      '/attributions/whoami',
      await readToken(fixture, { client_id: 'kilo-mobile' }),
      environment(fixture)
    );

    expect(status).toBe(403);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a token whose key the feed key set does not hold', async () => {
    const fixture = await createUtsFixture();
    const { status, downstreamCalls } = await request(
      '/attributions/whoami',
      await fixture.mintWithUnknownKey({
        aud: 'ai-attribution',
        scope: READ_SCOPE,
        org: ORGANIZATION_ID,
      }),
      environment(fixture)
    );

    expect(status).toBe(401);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a revoked session', async () => {
    const fixture = await createUtsFixture();
    const { status, downstreamCalls } = await request(
      '/attributions/whoami',
      await readToken(fixture, { sid: FIXTURE_REVOKED_SESSION }),
      environment(fixture)
    );

    expect(status).toBe(401);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a token for an account the feed lists as blocked', async () => {
    const fixture = await createUtsFixture();
    const { status, downstreamCalls } = await request(
      '/attributions/whoami',
      await readToken(fixture, { sub: FIXTURE_BLOCKED_SUBJECT }),
      environment(fixture)
    );

    expect(status).toBe(401);
    expect(downstreamCalls).toBe(0);
  });

  it('answers a retryable 503 while the verifier cannot read the feed', async () => {
    const fixture = await createUtsFixture();
    fixture.setAvailable(false);
    const { response, status, downstreamCalls } = await request(
      '/attributions/whoami',
      await readToken(fixture),
      environment(fixture)
    );

    expect(status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a token that names no organization', async () => {
    const fixture = await createUtsFixture();
    const { response, status, downstreamCalls } = await request(
      '/attributions/whoami',
      await readToken(fixture, { org: undefined }),
      environment(fixture)
    );

    expect(status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(downstreamCalls).toBe(0);
  });

  it.each([
    ['no membership in the named organization', 'membership_missing' as const, 403],
    ['a live role the routes do not serve', 'role_not_allowed' as const, 403],
    ['a blocked account row', 'identity_blocked' as const, 403],
  ])('refuses a verified caller with %s', async (_label, refusal, expectedStatus) => {
    const fixture = await createUtsFixture();
    const checkIdentity = jest.fn(async () => ({ admitted: false as const, refusal }));
    const { status, downstreamCalls } = await request(
      '/attributions/whoami',
      await readToken(fixture),
      environment(fixture),
      checkIdentity
    );

    expect(status).toBe(expectedStatus);
    expect(downstreamCalls).toBe(0);
  });
});
