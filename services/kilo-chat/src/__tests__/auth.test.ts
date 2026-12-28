import { stsBinding } from '../test-support/sts';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { signKiloToken } from '@kilocode/worker-utils';
import { getWorkerDb } from '@kilocode/db/client';
import { createPatString } from '@kilocode/verify';
import { LOCAL_STS_ISSUER, ServiceTokenClaimsSchema } from '@kilocode/sts-contracts';
import { ulid } from 'ulid';
import { z } from 'zod';
import {
  EVENT_SERVICE_AUDIENCE,
  KILO_CHAT_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  NOTIFICATIONS_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  USER_AUTH_OBSERVATION_EVENT,
  resetUserAuthObservation,
} from '@kilocode/worker-utils/user-auth-observation';
import {
  FIXTURE_REVOKED_SESSION,
  FIXTURE_REVOKED_SUBJECT,
  FIXTURE_SESSION,
  createUtsFixture,
  type FixtureClaims,
} from '@kilocode/worker-uts-auth/testing';
import { authMiddleware, type AuthContext } from '../auth';
import { POST_AS_USER_STS } from '../auth-internal';
import { KiloChatService } from '../index';
import { bootstrapConversationForTest, unwrap } from './helpers';
import {
  serviceClaims,
  signToken as signAccessToken,
  testSigner,
} from '@kilocode/sts-contracts/testing';

type MockEnv = {
  STS: Env['STS'];
  STS_BROKER_CALLER_HMAC_KEY?: string;
  HYPERDRIVE: { connectionString: string };
  WORKER_ENV: string;
};

const TEST_JWT_SECRET = 'test-secret-that-is-long-enough-for-hs256';
const dbState = vi.hoisted(() => ({
  lookupCount: 0,
  fails: false,
  device: 'active' as 'active' | 'revoked' | 'offline',
}));
const userRow = vi.hoisted(() => ({
  pepper: 'pepper-current' as string | null,
  blockedReason: null as string | null,
  exists: true,
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(() => ({
    select: (fields: Record<string, unknown> = {}) => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            dbState.lookupCount++;
            if ('id' in fields && dbState.device === 'offline')
              throw new Error('Query params: synthetic-private-value');
            if ('id' in fields && dbState.device === 'revoked') return [];
            if (dbState.fails) throw new Error('connection refused');
            if (!userRow.exists) return [];
            return [{ api_token_pepper: userRow.pepper, blocked_reason: userRow.blockedReason }];
          },
        }),
      }),
    }),
  })),
}));

const defaultEnv: MockEnv = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  STS: stsBinding({ NEXTAUTH_SECRET: TEST_JWT_SECRET }),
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
      extra: params.extra,
    })
  ).token;
}

async function signWithAudience(aud: unknown): Promise<string> {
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
    env
  );
  return { response, ...testApp };
}

describe('authMiddleware', () => {
  beforeEach(() => {
    vi.mocked(getWorkerDb).mockClear();
    dbState.lookupCount = 0;
    dbState.fails = false;
    dbState.device = 'active';
    userRow.pepper = 'pepper-current';
    userRow.blockedReason = null;
  });

  it.each([
    ['offline', 503, 'device_session_check_failed'],
    ['revoked', 401, 'device_session_revoked'],
  ] as const)('refuses a device lookup that is %s', async (device, status, event) => {
    dbState.device = device;
    const log = vi.spyOn(console, status === 503 ? 'error' : 'warn').mockImplementation(() => {});
    try {
      const token = await signToken({ extra: { deviceSessionId: crypto.randomUUID() } });
      const { response } = await request(token);
      expect(response.status).toBe(status);
      if (status === 503) expect(response.headers.get('Retry-After')).toBe('5');
      expect(log).toHaveBeenCalledWith(
        JSON.stringify({ event, receiver: 'kilo-chat', stage: 'legacy_auth' })
      );
      expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic-private-value');
    } finally {
      log.mockRestore();
    }
  });

  it('returns 401 with no authorization header', async () => {
    const testApp = makeApp();
    const response = await testApp.app.request('/test', {}, defaultEnv);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
  });

  it.each([
    ['a matching string audience', () => signToken({ audience: KILO_CHAT_AUDIENCE })],
    [
      'a legacy token from another source',
      () => signToken({ extra: { tokenSource: 'cloud-agent' } }),
    ],
    ['a matching array audience', () => signWithAudience([KILO_CHAT_AUDIENCE, 'other-service'])],
    [
      'a legacy kilo-chat token with bot and device-session claims',
      () =>
        signToken({
          extra: {
            tokenSource: 'kilo-chat',
            botId: 'bot-123',
            deviceSessionId: '11111111-1111-4111-8111-111111111111',
          },
        }),
    ],
  ])('authenticates %s', async (_name, createToken) => {
    const { response } = await request(await createToken());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ callerId: 'user-xyz-789', callerKind: 'user' });
  });

  it('re-reads the signer for a rotated bundle instead of pinning the first value', async () => {
    const token = await signToken({ audience: KILO_CHAT_AUDIENCE });
    expect((await request(token)).response.status).toBe(200);

    // The bundle rotates: the same token no longer verifies, so no isolate-lifetime cache may
    // keep serving the first value.
    const rotated = {
      ...defaultEnv,
      STS: stsBinding({ NEXTAUTH_SECRET: 'rotated-secret-that-is-long-enough-for-hs256' }),
    };
    expect((await request(token, rotated)).response.status).toBe(401);
  });

  it('answers 503 to retry when STS cannot serve the signer', async () => {
    vi.useFakeTimers();
    try {
      const token = await signToken({ audience: KILO_CHAT_AUDIENCE });
      const unavailable = {
        ...defaultEnv,
        STS: {
          getBundle: async () => ({ status: 'unavailable' as const, retryAfterSeconds: 5 }),
        },
      };
      const pending = request(token, unavailable);
      await vi.advanceTimersByTimeAsync(25_500);
      const { response, downstreamCalls } = await pending;
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('retry-after')).toBe('5');
      expect(await response.json()).toEqual({ error: 'Signer is temporarily unavailable' });
      expect(downstreamCalls()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers 401 when the signer is missing rather than waiting for it', async () => {
    const token = await signToken({ audience: KILO_CHAT_AUDIENCE });
    const missing = {
      ...defaultEnv,
      STS: {
        getBundle: async () => ({
          status: 'ok' as const,
          workload: 'kilo-chat',
          environment: 'production' as const,
          etag: '"0123456789abcdef"',
          stale: false,
          fetchedAt: new Date().toISOString(),
          secrets: {},
          missing: ['NEXTAUTH_SECRET'],
        }),
      },
    };
    const { response, downstreamCalls } = await request(token, missing);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(downstreamCalls()).toBe(0);
  });

  it.each([
    ['an expired JWT', () => signToken({ audience: KILO_CHAT_AUDIENCE, expiresInSeconds: -60 })],
    ['a malformed bearer', () => 'not-a-jwt'],
    [
      'a JWT signed with the wrong secret',
      () =>
        signToken({
          audience: KILO_CHAT_AUDIENCE,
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
    ['another batch', NOTIFICATIONS_AUDIENCE],
    ['the gateway', KILO_GATEWAY_AUDIENCE],
    ['another service', EVENT_SERVICE_AUDIENCE],
  ])('rejects an audience for %s before database access', async (_name, audience) => {
    const { response, downstreamCalls } = await request(await signToken({ audience }));
    expect(response.status).toBe(401);
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls()).toBe(0);
  });

  it.each([null, '', ['kilo-chat', 'kilo-chat'], ['kilo-chat', 1], []])(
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
    const { response } = await request(await signToken({ audience: KILO_CHAT_AUDIENCE, pepper }));
    expect(response.status).toBe(status);
  });

  it('refuses a token without a pepper claim', async () => {
    const { token } = await signKiloToken({
      userId: 'user-xyz-789',
      secret: TEST_JWT_SECRET,
      expiresInSeconds: 3600,
      env: 'production',
      audience: KILO_CHAT_AUDIENCE,
    });
    const { response } = await request(token);
    expect(response.status).toBe(401);
  });

  it.each([
    ['a blocked account', () => (userRow.blockedReason = 'manual block'), 'production'],
    ['a missing env claim', () => undefined, undefined],
    ['a mismatched environment', () => undefined, 'development'],
  ])('returns 401 for %s', async (_name, arrange, tokenEnv) => {
    arrange();
    const { response } = await request(
      await signToken({ audience: KILO_CHAT_AUDIENCE, env: tokenEnv })
    );
    expect(response.status).toBe(401);
  });

  it('maps dependency failures to 401', async () => {
    dbState.fails = true;
    const { response } = await request(await signToken({ audience: KILO_CHAT_AUDIENCE }));
    expect(response.status).toBe(401);
  });
});

describe('UTS bearer on the chat routes', () => {
  const CHAT = 'kilo-chat:chat.use';
  const fixture = Promise.all([
    createUtsFixture(),
    testSigner('uts-token-01-audience-fixture'),
  ]).then(([uts, signer]) => {
    const keySetReply = z.looseObject({
      status: z.literal('ok'),
      jwks: z.object({ keys: z.array(z.unknown()) }),
    });
    function withSigner(answer: unknown) {
      const reply = keySetReply.parse(answer);
      return { ...reply, jwks: { keys: [...reply.jwks.keys, ...signer.jwks.keys] } };
    }
    return {
      ...uts,
      signer,
      feed: {
        ...uts.feed,
        bootstrap: async () => withSigner(await uts.feed.bootstrap()),
        jwks: async () => withSigner(await uts.feed.jwks()),
      },
    };
  });
  // The local service bindings expose the chat RPCs, which Wrangler types as plain Fetchers.
  const workerEnv = env as Env;

  beforeEach(() => {
    dbState.lookupCount = 0;
    dbState.fails = false;
    userRow.pepper = 'pepper-current';
    userRow.blockedReason = null;
    userRow.exists = true;
  });

  const developmentSts = stsBinding({ NEXTAUTH_SECRET: TEST_JWT_SECRET });

  async function utsRequest(
    token: string,
    options: { feed?: Env['UTS_FEED'] | null; workerEnv?: string } = {}
  ) {
    const feed = options.feed === undefined ? (await fixture).feed : options.feed;
    let downstreamCalls = 0;
    const app = new Hono<{ Bindings: Env; Variables: AuthContext }>();
    app.use('*', authMiddleware);
    app.get('/test', c => {
      downstreamCalls++;
      return c.json({ callerId: c.get('callerId'), callerKind: c.get('callerKind') });
    });
    const ctx = createExecutionContext();
    const testEnv: Env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...workerEnv,
      STS: developmentSts,
      WORKER_ENV: options.workerEnv ?? 'development',
      UTS_FEED: feed ?? undefined,
    };
    const response = await app.request(
      '/test',
      { headers: { authorization: `Bearer ${token}` } },
      testEnv,
      ctx
    );
    await waitOnExecutionContext(ctx);
    return { response, downstreamCalls };
  }

  const chatClaims = {
    aud: KILO_CHAT_AUDIENCE,
    scope: CHAT,
    sub: 'user-uts-1',
    client_id: 'kilo-web',
  };
  const mint = async (claims: Partial<FixtureClaims> = {}) =>
    (await fixture).mint({ ...chatClaims, ...claims });

  it('admits a legacy token without touching the feed', async () => {
    const { calls } = await fixture;
    const before = { ...calls };
    const legacy = await signToken({ audience: KILO_CHAT_AUDIENCE, env: 'development' });
    expect((await utsRequest(legacy, {})).response.status).toBe(200);
    expect(calls).toEqual(before);
    expect(dbState.lookupCount).toBe(1);
  });

  it('admits the exact web client and session-bound scope as a user caller', async () => {
    const { response } = await utsRequest(await mint());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ callerId: 'user-uts-1', callerKind: 'user' });
  });

  it('refuses a token whose signature was changed before the account lookup', async () => {
    const [header, payload, signature] = (await mint()).split('.');
    if (!signature) throw new Error('fixture did not produce a signed JWT');
    const first = signature[0] === 'A' ? 'B' : 'A';
    const { response, downstreamCalls } = await utsRequest(
      `${header}.${payload}.${first}${signature.slice(1)}`
    );
    expect(response.status).toBe(401);
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);
  });

  it.each<[string, Partial<FixtureClaims>, number]>([
    ['a revoked session', { sid: FIXTURE_REVOKED_SESSION }, 401],
    ['a revoked subject with a live session', { sub: FIXTURE_REVOKED_SUBJECT }, 401],
    ['a delegated actor', { act: { sub: 'sandbox-1' } }, 403],
    ['an unregistered scope of this audience', { scope: 'kilo-chat:badges.read' }, 403],
    ['a combined scope', { scope: `${CHAT} kilo-chat:badges.read` }, 401],
    ['the wrong environment', { env: 'production' }, 401],
    ['an expired token', { iat: 1, exp: 2 }, 401],
    ['the mobile client', { client_id: 'kilo-mobile' }, 403],
    ['no session', { sid: undefined }, 401],
    [
      'a bot identity',
      { bot_user: true, sub: 'bot-user-1', client_id: 'kiloclaw', sid: undefined },
      401,
    ],
    ['an organization claim', { org: 'other-org' }, 403],
  ])('refuses %s before the database and the route', async (_name, claims, status) => {
    const { response, downstreamCalls } = await utsRequest(await mint(claims));
    expect(response.status).toBe(status);
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a token for another audience with 403 insufficient_scope', async () => {
    const { response, downstreamCalls } = await utsRequest(
      await mint({ aud: EVENT_SERVICE_AUDIENCE })
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toContain(
      `error="insufficient_scope", scope="${CHAT}"`
    );
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a signed token with multiple audiences', async () => {
    const { signer, issuer, environment } = await fixture;
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      ...chatClaims,
      iss: issuer,
      env: environment,
      sid: FIXTURE_SESSION,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + 300,
    };
    const token = await signAccessToken(signer, {
      ...claims,
      aud: [KILO_CHAT_AUDIENCE, EVENT_SERVICE_AUDIENCE],
    });
    const { response, downstreamCalls } = await utsRequest(token);
    expect(response.status).toBe(401);
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);

    const singleAudience = await signAccessToken(signer, { ...claims, jti: crypto.randomUUID() });
    expect((await utsRequest(singleAudience)).response.status).toBe(200);
  });

  it('refuses a signed STS service token before the account lookup', async () => {
    const claims = ServiceTokenClaimsSchema.parse(
      serviceClaims({
        ...POST_AS_USER_STS,
        issuer: LOCAL_STS_ISSUER,
        workload: 'web',
        environment: 'development',
      })
    );
    const token = await signAccessToken(await testSigner(), claims);
    const { response, downstreamCalls } = await utsRequest(token);
    expect(response.status).toBe(401);
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses PATs before the account lookup', async () => {
    const { response, downstreamCalls } = await utsRequest(createPatString());
    expect(response.status).toBe(401);
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a UTS subject missing from the app database', async () => {
    userRow.exists = false;
    const { response, downstreamCalls } = await utsRequest(await mint());
    expect(response.status).toBe(401);
    expect(dbState.lookupCount).toBe(1);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a UTS token without a feed binding and leaves legacy usable', async () => {
    const options = { feed: null };
    const { response, downstreamCalls } = await utsRequest(await mint(), options);
    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);

    const legacy = await signToken({ audience: KILO_CHAT_AUDIENCE, env: 'development' });
    expect((await utsRequest(legacy, options)).response.status).toBe(200);
  });

  it('refuses when the only signed feed head is stale', async () => {
    const stale = await createUtsFixture('production');
    const oldTime = Date.now() - 15 * 60 * 1_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(oldTime);
    const [bootstrap, head] = await Promise.all([
      stale.feed.bootstrap(),
      stale.feed.head(),
    ]).finally(() => clock.mockRestore());
    const { response, downstreamCalls } = await utsRequest(await stale.mint(chatClaims), {
      workerEnv: 'production',
      feed: { ...stale.feed, bootstrap: async () => bootstrap, head: async () => head },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).not.toBeNull();
    expect(dbState.lookupCount).toBe(0);
    expect(downstreamCalls).toBe(0);
  });

  it('refuses a non-member with a valid UTS bearer before chat writes and fanout', async () => {
    const conversationId = ulid();
    const ownerId = 'fixture-member';
    const sandboxId = 'fixture-sandbox';
    const conversation = workerEnv.CONVERSATION_DO.getByName(conversationId);
    const seeded = await bootstrapConversationForTest(conversation, {
      conversationId,
      creatorId: ownerId,
      otherMembers: [{ id: `bot:kiloclaw:${sandboxId}`, kind: 'bot' }],
    });
    if (!seeded.ok) throw new Error(seeded.error);
    const { messageId } = await unwrap(
      conversation.createMessage({ senderId: ownerId, content: [{ type: 'text', text: 'Seed' }] })
    );
    const ownerMembership = workerEnv.MEMBERSHIP_DO.getByName(ownerId);
    await ownerMembership.addConversation({
      conversationId,
      title: null,
      sandboxId,
      joinedAt: Date.now(),
    });
    const outsiderMembership = workerEnv.MEMBERSHIP_DO.getByName(chatClaims.sub);
    const before = await Promise.all([
      conversation.getInfo(),
      ownerMembership.listConversations(),
      outsiderMembership.listConversations(),
    ]);

    const pushEvent = vi.fn(async () => true);
    const clearBadgeBucketForUser = vi.fn(async () => ({ badgeCount: 0 }));
    const ctx = createExecutionContext();
    const worker = new KiloChatService(ctx, {
      ...workerEnv,
      WORKER_ENV: 'development',
      UTS_FEED: (await fixture).feed,
      EVENT_SERVICE: { ...workerEnv.EVENT_SERVICE, pushEvent },
      NOTIFICATIONS: { ...workerEnv.NOTIFICATIONS, clearBadgeBucketForUser },
    });
    const token = await mint();
    const url = `http://localhost:8808/v1/conversations/${conversationId}`;
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const rename = await worker.fetch(
      new Request(url, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ title: 'Refused title' }),
      })
    );
    const markRead = await worker.fetch(
      new Request(`${url}/mark-read`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ lastSeenMessageId: messageId }),
      })
    );
    await waitOnExecutionContext(ctx);

    expect([rename.status, markRead.status]).toEqual([403, 403]);
    expect(dbState.lookupCount).toBe(2);
    const after = await Promise.all([
      conversation.getInfo(),
      ownerMembership.listConversations(),
      outsiderMembership.listConversations(),
    ]);
    expect(after).toEqual(before);
    expect(pushEvent).not.toHaveBeenCalled();
    expect(clearBadgeBucketForUser).not.toHaveBeenCalled();
  });

  it('does not accept the user bearer on bot HTTP, internal HTTP, or an RPC-shaped URL', async () => {
    const { feed } = await fixture;
    const ctx = createExecutionContext();
    const worker = new KiloChatService(ctx, {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...workerEnv,
      STS: stsBinding({ NEXTAUTH_SECRET: TEST_JWT_SECRET, GATEWAY_TOKEN_SECRET: TEST_JWT_SECRET }),
      WORKER_ENV: 'development',
      UTS_FEED: feed,
    });
    const token = await mint();
    const internalPost = {
      userId: chatClaims.sub,
      sandboxId: 'sandbox-1',
      message: 'This must not be posted',
      source: 'test',
    };
    const cases = [
      {
        path: '/bot/v1/sandboxes/sandbox-1/messages',
        status: 401,
        body: {
          conversationId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
          content: [{ type: 'text', text: 'This must not be posted' }],
        },
      },
      { path: '/internal/v1/post-message-as-user', status: 403, body: internalPost },
      { path: '/rpc/postMessageAsUser', status: 404, body: internalPost },
    ];
    for (const { path, status, body } of cases) {
      const response = await worker.fetch(
        new Request(`http://localhost:8808${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      );
      expect(response.status, path).toBe(status);
    }
    await waitOnExecutionContext(ctx);
    expect(dbState.lookupCount).toBe(0);
  });

  it('refuses a blocked account and answers 503 while the account check fails', async () => {
    userRow.blockedReason = 'synthetic block';
    expect((await utsRequest(await mint())).response.status).toBe(401);
    userRow.blockedReason = null;
    dbState.fails = true;
    const { response, downstreamCalls } = await utsRequest(await mint());
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect(downstreamCalls).toBe(0);
  });

  it('observes verified UTS and legacy user bearers and emits nothing for invalid legacy bearers', async () => {
    resetUserAuthObservation();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const observed = () =>
      info.mock.calls
        .map(call => {
          if (typeof call[0] !== 'string') return null;
          try {
            return JSON.parse(call[0]) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter(line => line?.event === USER_AUTH_OBSERVATION_EVENT);
    try {
      const invalidLegacy = await signToken({
        audience: KILO_CHAT_AUDIENCE,
        env: 'development',
        secret: 'wrong-secret-that-must-fail-verification',
      });
      expect((await utsRequest(invalidLegacy)).response.status).toBe(401);
      expect(observed()).toEqual([]);

      expect((await utsRequest(await mint())).response.status).toBe(200);
      const legacy = await signToken({ audience: KILO_CHAT_AUDIENCE, env: 'development' });
      expect((await utsRequest(legacy)).response.status).toBe(200);
      expect(observed()).toEqual([
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'kilo-chat',
          route: 'chat.use',
          kind: 'uts',
          count: 1,
        }),
        expect.objectContaining({
          event: USER_AUTH_OBSERVATION_EVENT,
          v: 1,
          receiver: 'kilo-chat',
          route: 'chat.use',
          kind: 'legacy',
          count: 1,
        }),
      ]);
    } finally {
      info.mockRestore();
      resetUserAuthObservation();
    }
  });
});
