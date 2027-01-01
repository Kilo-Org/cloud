import { createExecutionContext, env, runInDurableObject } from 'cloudflare:test';
import { STS_ISSUERS, STS_WEB_GLANCEABLE_SNAPSHOT_READ } from '@kilocode/sts-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationChannelSqlDO, NotificationsService } from '../index';
import type { TraceContext } from '../trace';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

const TEST_INTERNAL_SECRET = '[REDACTED by s1-secret-redact]';

type Scope = { userId: string; organizationId: string | null };
type RefreshCall = Scope & { traceContext?: TraceContext };

function setupRoute(overrides: Record<string, string | undefined> = {}) {
  const refreshes: RefreshCall[] = [];
  const serviceEnv = {
    WORKER_ENV: 'development',
    INTERNAL_API_SECRET: { get: async () => TEST_INTERNAL_SECRET },
    NOTIFICATION_CHANNEL_DO: {
      idFromName: (userId: string) => userId,
      get: () => ({
        refreshGlanceableSnapshot: async (scope: RefreshCall) => {
          refreshes.push(scope);
        },
      }),
    },
    ...overrides,
  };
  const service = new NotificationsService(createExecutionContext(), serviceEnv as never);
  const post = (options: {
    secret?: string | null;
    authorization?: string;
    body?: unknown;
    traceparent?: string;
    tracestate?: string;
  }) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (options.authorization !== undefined) {
      headers.authorization = options.authorization;
    }
    if (options.secret !== null && options.secret !== undefined) {
      headers['X-Internal-Secret'] = options.secret;
    }
    if (options.traceparent !== undefined) {
      headers.traceparent = options.traceparent;
    }
    if (options.tracestate !== undefined) {
      headers.tracestate = options.tracestate;
    }
    return service.fetch(
      new Request('https://example.com/internal/v1/glanceable-refresh', {
        method: 'POST',
        headers,
        body: JSON.stringify(options.body ?? { userId: 'user-a', organizationId: null }),
      })
    );
  };
  return { post, refreshes };
}

describe('POST /internal/v1/glanceable-refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 when X-Internal-Secret header is missing', async () => {
    const { post, refreshes } = setupRoute();

    const res = await post({ secret: null, body: { userId: 'user-a', organizationId: null } });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(refreshes).toEqual([]);
  });

  it('returns 401 when X-Internal-Secret is wrong', async () => {
    const { post, refreshes } = setupRoute();

    const res = await post({
      secret: 'wrong-secret',
      body: { userId: 'user-a', organizationId: null },
    });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(refreshes).toEqual([]);
  });

  it('returns 400 when the body is not a scope', async () => {
    const { post, refreshes } = setupRoute();

    const res = await post({ secret: TEST_INTERNAL_SECRET, body: { userId: '' } });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid body' });
    expect(refreshes).toEqual([]);
  });

  it('refreshes the personal scope and answers ok', async () => {
    const { post, refreshes } = setupRoute();

    const res = await post({
      secret: TEST_INTERNAL_SECRET,
      body: { userId: 'user-a', organizationId: null },
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(refreshes).toEqual([{ userId: 'user-a', organizationId: null }]);
  });

  it('refreshes the organization scope that the caller names', async () => {
    const { post, refreshes } = setupRoute();

    const res = await post({
      secret: TEST_INTERNAL_SECRET,
      body: { userId: 'user-b', organizationId: 'org-1' },
    });

    expect(res.status).toBe(200);
    expect(refreshes).toEqual([{ userId: 'user-b', organizationId: 'org-1' }]);
  });

  it('forwards a validated inbound trace context to the Durable Object', async () => {
    const { post, refreshes } = setupRoute();
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'rojo=00f067aa0ba902b7';

    const res = await post({
      secret: TEST_INTERNAL_SECRET,
      traceparent,
      tracestate,
      body: { userId: 'user-a', organizationId: null },
    });

    expect(res.status).toBe(200);
    expect(refreshes).toEqual([
      {
        userId: 'user-a',
        organizationId: null,
        traceContext: {
          traceparent,
          tracestate,
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        },
      },
    ]);
  });

  it('drops a malformed traceparent and keeps a valid one when tracestate is malformed', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const malformed = setupRoute();
    const rejected = await malformed.post({
      secret: TEST_INTERNAL_SECRET,
      traceparent: 'not-a-traceparent',
      tracestate: 'rojo=00f067aa0ba902b7',
      body: { userId: 'user-a', organizationId: null },
    });
    expect(rejected.status).toBe(200);
    expect(malformed.refreshes).toEqual([{ userId: 'user-a', organizationId: null }]);

    const partial = setupRoute();
    const accepted = await partial.post({
      secret: TEST_INTERNAL_SECRET,
      traceparent,
      tracestate: 'a'.repeat(513),
      body: { userId: 'user-a', organizationId: null },
    });
    expect(accepted.status).toBe(200);
    expect(partial.refreshes).toEqual([
      {
        userId: 'user-a',
        organizationId: null,
        traceContext: {
          traceparent,
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        },
      },
    ]);
  });
});

describe('glanceable refresh trace propagation through the Durable Object', () => {
  const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const TRACESTATE = 'rojo=00f067aa0ba902b7';

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setupE2E() {
    const snapshotFetches: { url: string; headers: Headers }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        snapshotFetches.push({ url, headers: new Headers(init?.headers) });
        return Response.json({ error: 'unavailable' }, { status: 503 });
      })
    );
    const prefix = crypto.randomUUID();
    const serviceEnv = {
      WORKER_ENV: 'development',
      INTERNAL_API_SECRET: { get: async () => TEST_INTERNAL_SECRET },
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-notifications-test-broker-key',
      STS: {
        mintTokens: async () => ({
          status: 'ok',
          tokens: [
            {
              ...STS_WEB_GLANCEABLE_SNAPSHOT_READ,
              status: 'issued',
              token: 'snapshot-fixture',
              jti: 'snapshot-fixture',
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            },
          ],
        }),
      },
      NOTIFICATION_CHANNEL_DO: {
        idFromName: (userId: string) =>
          env.NOTIFICATION_CHANNEL_DO.idFromName(`${prefix}:${userId}`),
        get: (id: DurableObjectId) => ({
          refreshGlanceableSnapshot: (params: RefreshCall) =>
            runInDurableObject(env.NOTIFICATION_CHANNEL_DO.get(id), async (_instance, state) => {
              await new NotificationChannelSqlDO(
                state,
                serviceEnv as never
              ).refreshGlanceableSnapshot(params);
            }),
        }),
      },
    };
    const service = new NotificationsService(createExecutionContext(), serviceEnv as never);
    const post = (options: { userId: string; traceparent?: string; tracestate?: string }) =>
      service.fetch(
        new Request('https://example.com/internal/v1/glanceable-refresh', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Internal-Secret': TEST_INTERNAL_SECRET,
            ...(options.traceparent === undefined ? {} : { traceparent: options.traceparent }),
            ...(options.tracestate === undefined ? {} : { tracestate: options.tracestate }),
          },
          body: JSON.stringify({ userId: options.userId, organizationId: null }),
        })
      );
    const callDo = (params: RefreshCall) =>
      runInDurableObject(
        env.NOTIFICATION_CHANNEL_DO.get(
          env.NOTIFICATION_CHANNEL_DO.idFromName(`${prefix}:${params.userId}`)
        ),
        async (_instance, state) => {
          await new NotificationChannelSqlDO(state, serviceEnv as never).refreshGlanceableSnapshot(
            params
          );
        }
      );
    return { post, callDo, snapshotFetches };
  }

  it('propagates inbound trace headers through the route and DO to the outbound snapshot fetch', async () => {
    const { post, snapshotFetches } = setupE2E();

    const res = await post({
      userId: 'user-e2e',
      traceparent: TRACEPARENT,
      tracestate: TRACESTATE,
    });

    expect(res.status).toBe(200);
    expect(snapshotFetches).toHaveLength(1);
    expect(snapshotFetches[0]?.url).toBe(
      'https://app.kilo.ai/api/internal/glanceable-agents-snapshot'
    );
    const headers = snapshotFetches[0]!.headers;
    expect(headers.get('traceparent')).toBe(TRACEPARENT);
    expect(headers.get('tracestate')).toBe(TRACESTATE);
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('authorization')).toBe('Bearer snapshot-fixture');
  });

  it('drops malformed trace headers before the outbound snapshot fetch', async () => {
    const { post, snapshotFetches } = setupE2E();

    const res = await post({
      userId: 'user-malformed',
      traceparent: 'not-a-traceparent',
      tracestate: TRACESTATE,
    });

    expect(res.status).toBe(200);
    expect(snapshotFetches).toHaveLength(1);
    expect(snapshotFetches[0]!.headers.has('traceparent')).toBe(false);
    expect(snapshotFetches[0]!.headers.has('tracestate')).toBe(false);
  });

  it('re-validates trace context inside the DO before outbound delivery', async () => {
    const { callDo, snapshotFetches } = setupE2E();

    await callDo({
      userId: 'user-do-malformed',
      organizationId: null,
      traceContext: {
        traceparent: 'not-a-traceparent',
        tracestate: TRACESTATE,
        traceId: 'unused',
      },
    });
    expect(snapshotFetches).toHaveLength(1);
    expect(snapshotFetches[0]!.headers.has('traceparent')).toBe(false);
    expect(snapshotFetches[0]!.headers.has('tracestate')).toBe(false);

    await callDo({
      userId: 'user-do-oversized-state',
      organizationId: null,
      traceContext: {
        traceparent: TRACEPARENT,
        tracestate: 'a'.repeat(513),
        traceId: TRACEPARENT.split('-')[1]!,
      },
    });
    expect(snapshotFetches).toHaveLength(2);
    expect(snapshotFetches[1]!.headers.get('traceparent')).toBe(TRACEPARENT);
    expect(snapshotFetches[1]!.headers.has('tracestate')).toBe(false);
  });
});

describe('POST /internal/v1/glanceable-refresh in production', () => {
  const ORIGIN = 'https://example.com';
  const JWKS_URL = `${STS_ISSUERS.production}/.well-known/jwks.json`;
  let signer: TestSigner;

  beforeAll(async () => {
    signer = await testSigner();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('admits the Web STS token and refuses the shared secret', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === JWKS_URL) return Response.json(signer.jwks);
        return new Response('unexpected', { status: 599 });
      })
    );
    const { post, refreshes } = setupRoute({
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: ORIGIN,
    });
    const token = await signToken(
      signer,
      serviceClaims({
        issuer: STS_ISSUERS.production,
        workload: 'web',
        audience: 'notifications',
        scope: 'notifications:internal.call',
      })
    );

    const admitted = await post({
      authorization: `Bearer ${token}`,
      body: { userId: 'user-a', organizationId: null },
    });
    expect(admitted.status).toBe(200);
    expect(await admitted.json()).toEqual({ ok: true });
    expect(refreshes).toEqual([{ userId: 'user-a', organizationId: null }]);

    const refused = await post({
      secret: TEST_INTERNAL_SECRET,
      body: { userId: 'user-a', organizationId: null },
    });
    expect(refused.status).toBe(401);
    expect(refreshes).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses the AI gateway low-balance token on the refresh route', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === JWKS_URL) return Response.json(signer.jwks);
        return new Response('unexpected', { status: 599 });
      })
    );
    const { post, refreshes } = setupRoute({
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: ORIGIN,
    });
    const token = await signToken(
      signer,
      serviceClaims({
        issuer: STS_ISSUERS.production,
        workload: 'ai-gateway',
        audience: 'notifications',
        scope: 'notifications:low-balance.dispatch',
      })
    );

    const refused = await post({
      authorization: `Bearer ${token}`,
      body: { userId: 'user-a', organizationId: null },
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: 'insufficient_scope',
      scope: 'notifications:internal.call',
    });
    expect(refreshes).toEqual([]);
  });
});
