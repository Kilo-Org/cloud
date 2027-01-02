import { createExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signKiloToken } from '@kilocode/worker-utils';
import { getWorkerDb } from '@kilocode/db/client';
import {
  EVENT_SERVICE_AUDIENCE,
  KILO_CHAT_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  NOTIFICATIONS_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import type { BundleBinding } from '@kilocode/secrets-client';
import {
  STS_UTS_FEED_WIDGET_READ,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import {
  FIXTURE_BLOCKED_SUBJECT,
  FIXTURE_CLIENT,
  createUtsFixture,
  fixtureScopeRegistry,
} from '@kilocode/worker-uts-auth/testing';
import { createUtsUserGate } from '@kilocode/worker-uts-auth';
import {
  authMiddleware,
  badgeRoutes,
  checkWidgetGrantRevocations,
  createAuthMiddleware,
  notificationsUserGate,
  type AuthContext,
} from '../auth';
import { okBundle, stsBinding } from './sts-bundle';

type MockEnv = {
  STS: BundleBinding;
  STS_BROKER_CALLER_HMAC_KEY: string;
  HYPERDRIVE: { connectionString: string };
  WORKER_ENV: string;
};

it('uses the widget-read STS scope to check production widget revocations', async () => {
  const sid = '00000000-0000-4000-8000-000000000001';
  const token = 'widget-read-service-token';
  const mintTokens = vi.fn(async (request: MintRequest): Promise<MintResult> => ({
    status: 'ok',
    tokens: request.tokens.map(scope => ({
      ...scope,
      status: 'issued',
      token,
      jti: crypto.randomUUID(),
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  }));
  const widgetRevocations = vi.fn(async () => ({ status: 'ok', revoked: [sid] }));
  const result = await checkWidgetGrantRevocations(
    {
      WORKER_ENV: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-notifications-widget-broker-key',
      STS: { mintTokens },
      UTS_FEED: {
        head: async () => null,
        list: async () => null,
        bootstrap: async () => null,
        jwks: async () => null,
        widgetRevocations,
      },
    },
    [sid]
  );

  expect(result).toEqual({ status: 'ok', revoked: [sid] });
  expect(mintTokens).toHaveBeenCalledExactlyOnceWith(
    { tokens: [STS_UTS_FEED_WIDGET_READ] },
    expect.any(String)
  );
  expect(widgetRevocations).toHaveBeenCalledExactlyOnceWith([sid], { held: true }, token);
});

const TEST_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256';
const dbState = vi.hoisted(() => ({ lookupCount: 0, fails: false }));
const userRow = vi.hoisted(() => ({
  pepper: 'pepper-current' as string | null,
  blockedReason: null as string | null,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(() => ({
    select: (fields: Record<string, unknown> = {}) => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            dbState.lookupCount++;
            if (dbState.fails) throw new Error('connection refused');
            return [
              {
                api_token_pepper: userRow.pepper,
                blocked_at: null,
                blocked_reason: userRow.blockedReason,
                ...('device_session_active' in fields
                  ? { device_session_active: true, checked_at: new Date() }
                  : {}),
              },
            ];
          },
        }),
      }),
    }),
  })),
}));

// Production reads the signer from the STS bundle; one shared binding serves the whole file.
const defaultEnv: MockEnv = {
  STS: stsBinding(okBundle({ NEXTAUTH_SECRET: TEST_JWT_SECRET })).binding,
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-notifications-test-broker-key',
  HYPERDRIVE: { connectionString: 'postgres://test' },
  WORKER_ENV: 'production',
};

function makeApp() {
  let downstreamCalls = 0;
  const app = new Hono<{ Bindings: MockEnv; Variables: AuthContext }>();
  app.use('*', authMiddleware);
  app.get('/test', c => {
    downstreamCalls++;
    return c.json({ callerId: c.get('callerId'), callerKind: c.get('callerKind') });
  });
  return { app, downstreamCalls: () => downstreamCalls };
}

async function signToken(
  params: {
    audience?: string;
    secret?: string;
    expiresInSeconds?: number;
    pepper?: string | null;
    env?: string;
    extra?: { tokenSource?: string; botId?: string; deviceSessionId?: string };
  } = {}
) {
  return (
    await signKiloToken({
      userId: 'user-xyz-789',
      pepper: 'pepper' in params ? params.pepper : 'pepper-current',
      secret: params.secret ?? TEST_JWT_SECRET,
      expiresInSeconds: params.expiresInSeconds ?? 3600,
      env: 'env' in params ? params.env : 'production',
      audience: params.audience,
      extra: params.extra ?? { tokenSource: 'kilo-chat' },
    })
  ).token;
}

async function signWithAudience(
  aud: unknown,
  claims: Record<string, unknown> = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const encode = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
  const json = (value: unknown) => encode(new TextEncoder().encode(JSON.stringify(value)));
  const input = `${json({ alg: 'HS256', typ: 'JWT' })}.${json({
    version: 3,
    kiloUserId: 'user-xyz-789',
    apiTokenPepper: 'pepper-current',
    env: 'production',
    aud,
    iat: now,
    exp: now + 3600,
    ...claims,
  })}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(TEST_JWT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input));
  return `${input}.${encode(new Uint8Array(signature))}`;
}

async function request(token: string, env = defaultEnv) {
  const testApp = makeApp();
  const response = await testApp.app.request(
    '/test',
    { headers: { authorization: `Bearer ${token}` } },
    env,
    createExecutionContext()
  );
  return { response, ...testApp };
}

describe('authMiddleware', () => {
  beforeEach(() => {
    vi.mocked(getWorkerDb).mockClear();
    dbState.lookupCount = 0;
    dbState.fails = false;
    userRow.pepper = 'pepper-current';
    userRow.blockedReason = null;
  });

  it('returns 401 with no authorization header', async () => {
    const testApp = makeApp();
    const response = await testApp.app.request('/test', {}, defaultEnv);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
  });

  it.each([
    ['a matching string audience', () => signToken({ audience: NOTIFICATIONS_AUDIENCE })],
    [
      'a matching array audience',
      () => signWithAudience([NOTIFICATIONS_AUDIENCE, 'other-service']),
    ],
    [
      'a legacy kilo-chat JWT with a device session',
      () =>
        signWithAudience(NOTIFICATIONS_AUDIENCE, {
          tokenSource: 'kilo-chat',
          deviceSessionId: '11111111-1111-4111-8111-111111111111',
        }),
    ],
    [
      'a legacy JWT with organization memberships',
      () =>
        signWithAudience(NOTIFICATIONS_AUDIENCE, {
          tokenSource: 'kilo-chat',
          orgMemberships: [{ orgId: 'org-123', role: 'member' }],
        }),
    ],
    [
      'a legacy JWT with the human API purpose',
      () =>
        signWithAudience(NOTIFICATIONS_AUDIENCE, {
          tokenSource: 'kilo-chat',
          tokenPurpose: 'human-api',
        }),
    ],
    [
      'a legacy JWT with the device access purpose',
      () =>
        signWithAudience(NOTIFICATIONS_AUDIENCE, {
          tokenSource: 'kilo-chat',
          tokenPurpose: 'device-access',
        }),
    ],
  ])('authenticates %s', async (_name, createToken) => {
    const { response } = await request(await createToken());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ callerId: 'user-xyz-789', callerKind: 'user' });
  });

  it.each<[string, Record<string, unknown>]>([
    ['an organization-scoped JWT', { organizationId: 'org-123' }],
    ['a JWT with an organization role', { organizationRole: 'member' }],
    ['an SSO organization-scoped JWT', { ssoOrganizationId: 'org-sso-123' }],
    ['a bot JWT', { botId: 'bot-123' }],
    [
      'a JWT with cloud agent authority',
      {
        cloudAgentAuthority: {
          version: 1,
          ownerId: 'user-xyz-789',
          parentSessionId: 'agent-session-1',
          organizationId: null,
          authorizationId: '00000000-0000-4000-8000-000000000001',
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        },
      },
    ],
    [
      'a JWT with runtime authorization',
      {
        runtimeAuthorization: {
          id: '00000000-0000-4000-8000-000000000001',
          resourceKind: 'cloud-agent-next',
          resourceId: 'runtime-1',
        },
      },
    ],
    [
      'a JWT with user runtime admission',
      {
        runtimeAdmission: {
          source: 'user',
          authorizationUserId: 'user-xyz-789',
          authorizationPepper: 'pepper-current',
        },
      },
    ],
    [
      'a JWT with automation runtime admission',
      {
        runtimeAdmission: {
          source: 'automation',
          authorizationUserId: 'user-xyz-789',
          authorizationPepper: 'pepper-current',
        },
      },
    ],
    ['a JWT marked for internal API use', { internalApiUse: true }],
    [
      'a relay grant JWT',
      { relayGrant: { sid: '00000000-0000-4000-8000-000000000001', issuedAt: 1, expiresAt: 2 } },
    ],
    ['a JWT with a relay grant identifier', { relayGrantKid: 'kid-1' }],
    ['a JWT with relay grant SSO authentication', { relayGrantSsoAuthenticated: true }],
    ['a JWT with a relay grant SSO organization', { relayGrantSsoOrganizationId: 'org-sso-1' }],
    ['a JWT from a non-interactive source', { tokenSource: 'cloud-agent' }],
    ['a JWT with a delegated workload purpose', { tokenPurpose: 'delegated-workload' }],
    ['a JWT with an internal service purpose', { tokenPurpose: 'internal-service' }],
    ['a JWT with a raw org claim', { org: 'org-raw' }],
    ['a JWT with a raw act claim', { act: { sub: 'user-other' } }],
  ])('returns 401 for %s before database or downstream access', async (_name, claims) => {
    const { response, downstreamCalls } = await request(
      await signWithAudience(NOTIFICATIONS_AUDIENCE, claims)
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls()).toBe(0);
  });

  it.each([
    [
      'an expired JWT',
      () => signToken({ audience: NOTIFICATIONS_AUDIENCE, expiresInSeconds: -60 }),
    ],
    ['a malformed bearer', () => 'not-a-jwt'],
    [
      'a JWT signed with the wrong secret',
      () =>
        signToken({
          audience: NOTIFICATIONS_AUDIENCE,
          secret: 'wrong-test-secret-at-least-32-characters',
        }),
    ],
  ])('returns 401 for %s before database or downstream access', async (_name, createToken) => {
    const { response, downstreamCalls } = await request(await createToken());

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(getWorkerDb).not.toHaveBeenCalled();
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls()).toBe(0);
  });

  it.each([
    ['another batch', KILO_CHAT_AUDIENCE],
    ['the gateway', KILO_GATEWAY_AUDIENCE],
    ['another service', EVENT_SERVICE_AUDIENCE],
  ])('rejects an audience for %s before database access', async (_name, audience) => {
    const { response, downstreamCalls } = await request(await signToken({ audience }));
    expect(response.status).toBe(401);
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls()).toBe(0);
  });

  it.each([null, '', ['notifications', 'notifications'], ['notifications', 1], []])(
    'rejects malformed audience claims before database access',
    async audience => {
      const { response, downstreamCalls } = await request(await signWithAudience(audience));
      expect(response.status).toBe(401);
      expect(dbState.lookupCount).toBe(0);
      expect(downstreamCalls()).toBe(0);
    }
  );

  it.each([
    ['a stale string pepper', 'pepper-stale', 'pepper-current', 401],
    ['a null claim against a non-null pepper', null, 'pepper-current', 401],
    ['a null claim against a null pepper', null, null, 200],
  ])('preserves pepper semantics for %s', async (_name, pepper, currentPepper, status) => {
    userRow.pepper = currentPepper;
    const { response } = await request(
      await signToken({ audience: NOTIFICATIONS_AUDIENCE, pepper })
    );
    expect(response.status).toBe(status);
  });

  it('refuses a token without a pepper claim', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: NOTIFICATIONS_AUDIENCE,
    });
    const { response } = await request(token);
    expect(response.status).toBe(401);
  });

  it.each([
    ['a blocked account', () => (userRow.blockedReason = 'manual block'), defaultEnv, 'production'],
    ['a missing env claim', () => undefined, defaultEnv, undefined],
    ['a mismatched environment', () => undefined, defaultEnv, 'development'],
  ])('returns 401 for %s', async (_name, arrange, env, tokenEnv) => {
    arrange();
    const { response } = await request(
      await signToken({ audience: NOTIFICATIONS_AUDIENCE, env: tokenEnv }),
      env
    );
    expect(response.status).toBe(401);
  });

  it('maps dependency failures to 401', async () => {
    dbState.fails = true;
    const { response } = await request(await signToken({ audience: NOTIFICATIONS_AUDIENCE }));
    expect(response.status).toBe(401);
  });
});

it('derives every badge route from one canonical definition', () => {
  expect(badgeRoutes).toEqual({
    badgesRead: {
      methods: ['GET', 'HEAD'],
      path: '/v1/badges',
      guard: 'badges',
      uts: { scope: 'notifications:badges.read', requiresSession: true, org: 'forbidden' },
    },
    badgesWrite: {
      methods: ['POST'],
      path: '/v1/badges/mark-read',
      guard: 'badges_mark_read',
      uts: { scope: 'notifications:badges.write', requiresSession: true, org: 'forbidden' },
    },
  });
});

describe('UTS bearer on the badge routes', () => {
  const READ = 'notifications:badges.read';
  const WRITE = 'notifications:badges.write';
  const gate = createUtsUserGate({
    audience: NOTIFICATIONS_AUDIENCE,
    resourceOriginOf: () => 'https://notifications.kiloapps.io',
    routes: {
      badgesRead: { scope: READ, requiresSession: true, org: 'forbidden' },
      badgesWrite: { scope: WRITE, requiresSession: true, org: 'forbidden' },
    },
    scopeRegistry: fixtureScopeRegistry({
      [READ]: { allowedClients: [FIXTURE_CLIENT] },
      [WRITE]: { allowedClients: [FIXTURE_CLIENT] },
    }),
  });
  const fixture = createUtsFixture();

  beforeEach(() => {
    dbState.lookupCount = 0;
    dbState.fails = false;
    userRow.pepper = 'pepper-current';
    userRow.blockedReason = null;
  });

  async function utsRequest(
    token: string | null,
    {
      method = 'GET',
      path = '/v1/badges',
      feed = undefined as unknown,
      env: overrides = {} as Record<string, unknown>,
    } = {}
  ) {
    const fixtureFeed = (await fixture).feed;
    let downstreamCalls = 0;
    const app = new Hono<{ Bindings: Env; Variables: AuthContext }>();
    app.use('/v1/*', createAuthMiddleware(gate));
    app.on(['GET', 'POST'], '/v1/*', c => {
      downstreamCalls++;
      return c.json({ callerId: c.get('callerId') });
    });
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
      passThroughOnException: () => undefined,
      props: {},
    } as unknown as ExecutionContext;
    const env = {
      ...defaultEnv,
      WORKER_ENV: 'development',
      NEXTAUTH_SECRET: { get: async () => TEST_JWT_SECRET },
      UTS_FEED: feed === undefined ? fixtureFeed : feed,
      ...overrides,
    } as unknown as Env;
    const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
    const response = await app.request(path, { method, headers }, env, ctx);
    await Promise.allSettled(pending);
    return { response, downstreamCalls };
  }

  const mint = async (claims: { scope?: string; sub?: string; org?: string; aud?: string } = {}) =>
    (await fixture).mint({
      aud: NOTIFICATIONS_AUDIENCE,
      scope: READ,
      sub: 'user-uts-1',
      ...claims,
    });

  it('admits the read scope and keys the caller on the token subject', async () => {
    const { response } = await utsRequest(await mint());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ callerId: 'user-uts-1' });
    expect(dbState.lookupCount).toBe(1);
  });

  it('admits the write scope on mark-read only', async () => {
    const write = await mint({ scope: WRITE });
    const markRead = await utsRequest(write, { method: 'POST', path: '/v1/badges/mark-read' });
    expect(markRead.response.status).toBe(200);
    const read = await utsRequest(await mint(), { method: 'POST', path: '/v1/badges/mark-read' });
    expect(read.response.status).toBe(403);
    expect(read.downstreamCalls).toBe(0);
  });

  // A feed binding that fails the test on any use: a missing bearer must reach no feed.
  const untouchableFeed = () => {
    const touched = vi.fn();
    const feed = new Proxy(
      {},
      {
        get(_target, property) {
          touched(property);
          throw new Error('a missing bearer must not reach the feed');
        },
      }
    );
    return { feed, touched };
  };
  const METADATA_CHALLENGE =
    'Bearer resource_metadata="https://notifications.kiloapps.io/.well-known/oauth-protected-resource"';

  it.each([
    ['GET', '/v1/badges'],
    ['POST', '/v1/badges/mark-read'],
  ])(
    'names the served metadata on a missing bearer to %s %s in legacy-and-uts, reading no feed or database',
    async (method, path) => {
      const { feed, touched } = untouchableFeed();
      const { response, downstreamCalls } = await utsRequest(null, { method, path, feed });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
      expect(response.headers.get('www-authenticate')).toBe(METADATA_CHALLENGE);
      expect(touched).not.toHaveBeenCalled();
      expect(dbState.lookupCount).toBe(0);
      expect(downstreamCalls).toBe(0);
    }
  );

  it('names no metadata on a missing bearer while the deployment has no feed binding', async () => {
    const { response } = await utsRequest(null, { env: { UTS_FEED: undefined } });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBeNull();
  });

  it('keeps the legacy refusal for a missing bearer with no signer, before any database read', async () => {
    const { response, downstreamCalls } = await utsRequest(null, {
      env: {
        WORKER_ENV: 'development',
        NEXTAUTH_SECRET: undefined,
        UTS_FEED: undefined,
      },
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);
  });

  it('answers 503 with Retry-After when production cannot read the signer, never 401', async () => {
    const token = await signToken({ audience: NOTIFICATIONS_AUDIENCE, env: 'production' });
    const unavailable = stsBinding({
      status: 'unavailable',
      reason: 'manager_unreachable_no_copy',
      retryAfterSeconds: 5,
    });
    vi.useFakeTimers();
    try {
      const pending = utsRequest(token, {
        env: { STS: unavailable.binding, WORKER_ENV: 'production' },
      });
      await vi.advanceTimersByTimeAsync(25_000);
      const { response, downstreamCalls } = await pending;
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'Signer is temporarily unavailable' });
      expect(response.headers.get('retry-after')).toBe('5');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(downstreamCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 500 for a UTS bearer while the deployment has no UTS configuration', async () => {
    const { response, downstreamCalls } = await utsRequest(await mint(), {
      env: {
        WORKER_ENV: 'development',
        NEXTAUTH_SECRET: undefined,
        UTS_FEED: undefined,
      },
    });
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'server_misconfigured' });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a UTS token on a path with no registered UTS route', async () => {
    const { response, downstreamCalls } = await utsRequest(await mint(), {
      path: '/v1/other',
    });
    expect(response.status).toBe(401);
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);
  });

  it('admits a legacy token', async () => {
    const legacy = await signToken({ audience: NOTIFICATIONS_AUDIENCE, env: 'development' });
    const { response } = await utsRequest(legacy);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ callerId: 'user-xyz-789' });
  });

  it.each([
    ['the write scope on the read route', { scope: WRITE }, 403],
    ['another audience', { aud: 'kilo-chat', scope: 'kilo-chat:chat.use' }, 403],
    ['an organization-bound token', { org: 'org-1' }, 403],
    ['a blocked account in the feed', { sub: FIXTURE_BLOCKED_SUBJECT }, 401],
  ])('refuses %s before the database and the route', async (_name, claims, status) => {
    const { response, downstreamCalls } = await utsRequest(await mint(claims));
    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses an account the database marks blocked', async () => {
    userRow.blockedReason = 'manual block';
    const { response, downstreamCalls } = await utsRequest(await mint());
    expect(response.status).toBe(401);
    expect(downstreamCalls).toBe(0);
  });

  it('answers 503 with Retry-After when the account check fails, never 401', async () => {
    dbState.fails = true;
    const { response } = await utsRequest(await mint());
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
  });

  it('serves no protected-resource metadata while UTS is unconfigured', () => {
    const env = { environment: 'production', feed: undefined };
    expect(notificationsUserGate.metadata(env).status).toBe(404);
  });
});
