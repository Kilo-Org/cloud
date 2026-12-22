import { Hono } from 'hono';
import {
  AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE,
  AI_ATTRIBUTION_IDENTITY_READ_SCOPE,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { createUtsUserGate } from '@kilocode/worker-uts-auth';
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
  ATTRIBUTION_UTS_ROUTES,
  createAuthMiddleware,
  createIdentityMiddleware,
  selectUtsUserRoute,
  type AttributionIdentityCheck,
  type AttributionUserRoute,
} from './auth';

const USER_ID = 'uts-fixture-user';
const ORGANIZATION_ID = '3f2f6f06-9d2e-4b41-9e0b-5cbb1c1e0001';
const AUDIENCE = 'ai-attribution';
const READ_SCOPE = AI_ATTRIBUTION_IDENTITY_READ_SCOPE;
const WRITE_SCOPE = AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE;

/**
 * A cold gate with its own keys per case: the isolation the gate's own suite uses, so one case
 * never verifies against a key set an earlier case cached.
 */
async function harnessWith(fixture: UtsFixture, checkIdentity: AttributionIdentityCheck) {
  const gate = createUtsUserGate({ audience: AUDIENCE, routes: ATTRIBUTION_UTS_ROUTES });
  let downstreamCalls = 0;
  const app = new Hono<HonoContext>();
  app.use('/attributions/whoami', selectUtsUserRoute('identityRead'));
  app.use('/attributions/track', selectUtsUserRoute('attributionsWrite'));
  app.use('/attributions/*', createAuthMiddleware(gate));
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
  return { fixture, app, downstreamCalls: () => downstreamCalls };
}

async function setup(checkIdentity: AttributionIdentityCheck) {
  return harnessWith(await createUtsFixture(), checkIdentity);
}

type Overrides = { feed?: UtsFixture['feed'] | undefined; noLegacySecret?: true };

function environment(fixture: UtsFixture, overrides: Overrides = {}): HonoContext['Bindings'] {
  return {
    ENVIRONMENT: 'development',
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
    aud: AUDIENCE,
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

async function call(
  fixture: UtsFixture,
  route: AttributionUserRoute,
  token: string,
  checkIdentity: AttributionIdentityCheck = admitsMember
) {
  const harness = await harnessWith(fixture, checkIdentity);
  const env = environment(fixture);
  const response = await harness.app.request(
    route === 'identityRead' ? '/attributions/whoami' : '/attributions/track',
    {
      method: route === 'identityRead' ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}` },
    },
    env
  );
  return { ...harness, response, status: response.status, calls: harness.downstreamCalls() };
}

describe('the attribution UTS arm', () => {
  it('binds each route to its canonical registry scope and constraints', () => {
    expect(ATTRIBUTION_UTS_ROUTES).toEqual({
      identityRead: {
        scope: AI_ATTRIBUTION_IDENTITY_READ_SCOPE,
        requiresSession: true,
        org: 'required',
      },
      attributionsWrite: {
        scope: AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE,
        requiresSession: true,
        org: 'required',
      },
    });
    for (const route of Object.values(ATTRIBUTION_UTS_ROUTES)) {
      expect(utsScopeEntry(route.scope)).toMatchObject({
        audience: AUDIENCE,
        requiresSession: true,
        requiresOrgClaim: true,
      });
    }
  });

  it('consults the canonical scope registry when constructing each route', async () => {
    const contracts = jest.requireActual('@kilocode/uts-contracts') as typeof UtsContracts;
    const lookup = jest.fn(contracts.utsScopeEntry);
    jest.resetModules();
    jest.doMock('@kilocode/uts-contracts', () => ({
      ...contracts,
      utsScopeEntry: lookup,
    }));
    try {
      const { ATTRIBUTION_UTS_ROUTES: routes } = await import('./auth');
      expect(lookup).toHaveBeenCalledWith(AI_ATTRIBUTION_IDENTITY_READ_SCOPE);
      expect(lookup).toHaveBeenCalledWith(AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE);
      expect(routes.identityRead.scope).toBe(AI_ATTRIBUTION_IDENTITY_READ_SCOPE);
      expect(routes.attributionsWrite.scope).toBe(AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE);
    } finally {
      jest.dontMock('@kilocode/uts-contracts');
      jest.resetModules();
    }
  });

  it('admits a signed token for the route scope and reports the live membership role', async () => {
    const checkIdentity = jest.fn(admitsMember);
    const harness = await setup(checkIdentity);
    const token = await readToken(harness.fixture);
    // The legacy signer is unreadable here: a UTS request never reaches the legacy check.
    const env = environment(harness.fixture, { noLegacySecret: true });

    const response = await harness.app.request(
      '/attributions/whoami',
      { headers: { Authorization: `Bearer ${token}` } },
      env
    );

    expect(response.status).toBe(200);
    expect(harness.downstreamCalls()).toBe(1);
    await expect(response.json()).resolves.toEqual({
      reached: true,
      userId: USER_ID,
      organizationId: ORGANIZATION_ID,
      organizationRole: 'member',
      credential: 'uts',
    });
    // The verified caller is what the account rule gets, and a UTS token carries no pepper.
    expect(checkIdentity).toHaveBeenCalledTimes(1);
    const claims = checkIdentity.mock.calls[0]?.[1];
    expect(claims).toEqual({
      credential: 'uts',
      kiloUserId: USER_ID,
      organizationId: ORGANIZATION_ID,
      amr: undefined,
      interactive: true,
      tokenOrganizationId: ORGANIZATION_ID,
      ssoOrganizationId: undefined,
    });
    expect(claims === undefined ? [] : 'apiTokenPepper' in claims).toBe(false);
  });

  it('verifies the write scope on the track route', async () => {
    const fixture = await createUtsFixture();
    const { status, calls } = await call(
      fixture,
      'attributionsWrite',
      await fixture.mint({
        aud: AUDIENCE,
        scope: WRITE_SCOPE,
        client_id: FIXTURE_CLIENT,
        org: ORGANIZATION_ID,
      })
    );

    expect(status).toBe(200);
    expect(calls).toBe(1);
  });

  it('refuses a token minted for another audience', async () => {
    const fixture = await createUtsFixture();
    const { response, status, calls } = await call(
      fixture,
      'identityRead',
      await fixture.mint({
        aud: 'notifications',
        scope: READ_SCOPE,
        org: ORGANIZATION_ID,
      })
    );

    // The verifier answers an audience that is not this resource's as a scope refusal.
    expect(status).toBe(403);
    expect(response.headers.get('www-authenticate')).toContain(`scope="${READ_SCOPE}"`);
    expect(calls).toBe(0);
  });

  it('refuses a token minted for the other route scope', async () => {
    const fixture = await createUtsFixture();
    const { response, status, calls } = await call(
      fixture,
      'identityRead',
      await fixture.mint({
        aud: AUDIENCE,
        scope: WRITE_SCOPE,
        org: ORGANIZATION_ID,
      })
    );

    expect(status).toBe(403);
    expect(response.headers.get('www-authenticate')).toContain(`scope="${READ_SCOPE}"`);
    await expect(response.json()).resolves.toEqual({
      error: 'insufficient_scope',
      scope: READ_SCOPE,
    });
    expect(calls).toBe(0);
  });

  it('refuses a client the scope registry does not allow', async () => {
    const fixture = await createUtsFixture();
    const { status, calls } = await call(
      fixture,
      'identityRead',
      await fixture.mint({
        aud: AUDIENCE,
        scope: READ_SCOPE,
        client_id: 'kilo-mobile',
        org: ORGANIZATION_ID,
      })
    );

    expect(status).toBe(403);
    expect(calls).toBe(0);
  });

  it('refuses a token whose key the feed key set does not hold', async () => {
    const fixture = await createUtsFixture();
    const { status, calls } = await call(
      fixture,
      'identityRead',
      await fixture.mintWithUnknownKey({
        aud: AUDIENCE,
        scope: READ_SCOPE,
        org: ORGANIZATION_ID,
      })
    );

    expect(status).toBe(401);
    expect(calls).toBe(0);
  });

  it('refuses a revoked session', async () => {
    const fixture = await createUtsFixture();
    const { status, calls } = await call(
      fixture,
      'identityRead',
      await readToken(fixture, { sid: FIXTURE_REVOKED_SESSION })
    );

    expect(status).toBe(401);
    expect(calls).toBe(0);
  });

  it('refuses a subject the feed lists as blocked', async () => {
    const fixture = await createUtsFixture();
    const { status, calls } = await call(
      fixture,
      'identityRead',
      await readToken(fixture, { sub: FIXTURE_BLOCKED_SUBJECT })
    );

    expect(status).toBe(401);
    expect(calls).toBe(0);
  });

  it('answers a retryable 503 while the verifier cannot read the feed', async () => {
    const fixture = await createUtsFixture();
    fixture.setAvailable(false);
    const { response, status, calls } = await call(
      fixture,
      'identityRead',
      await readToken(fixture)
    );

    expect(status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(calls).toBe(0);
  });

  it('refuses a token that names no organization', async () => {
    const fixture = await createUtsFixture();
    const { response, status, calls } = await call(
      fixture,
      'identityRead',
      await readToken(fixture, { org: undefined })
    );

    expect(status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'org_mismatch' });
    expect(calls).toBe(0);
  });

  it.each([
    ['no membership in the named organization', 'membership_missing' as const],
    ['a live role the routes do not serve', 'role_not_allowed' as const],
    ['a blocked account row', 'identity_blocked' as const],
  ])('refuses a verified caller with %s', async (_label, refusal) => {
    const fixture = await createUtsFixture();
    const { status, calls } = await call(
      fixture,
      'identityRead',
      await readToken(fixture),
      async () => ({ admitted: false, refusal })
    );

    expect(status).toBe(403);
    expect(calls).toBe(0);
  });

  it('refuses a caller whose organization requires SSO without caching the answer', async () => {
    const fixture = await createUtsFixture();
    const { response, status, calls } = await call(
      fixture,
      'identityRead',
      await readToken(fixture),
      async () => ({ admitted: false, refusal: 'sso_required' })
    );

    expect(status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'sso_required',
    });
    expect(calls).toBe(0);
  });

  it('answers a retryable, uncached 503 while the account check is unavailable', async () => {
    const fixture = await createUtsFixture();
    const { response, status, calls } = await call(
      fixture,
      'identityRead',
      await readToken(fixture),
      async () => {
        throw new Error('account check unavailable');
      }
    );

    expect(status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(calls).toBe(0);
  });
});
