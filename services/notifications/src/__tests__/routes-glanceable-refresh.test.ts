import { createExecutionContext, env, runInDurableObject } from 'cloudflare:test';
import { STS_ISSUERS, STS_WEB_GLANCEABLE_SNAPSHOT_READ } from '@kilocode/sts-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationChannelDO } from '../dos/NotificationChannelDO';
import { NotificationsService } from '../index';
import { parseTraceContext, runWithTraceContext } from '../trace';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

const TEST_INTERNAL_SECRET = '[REDACTED by s1-secret-redact]';

type Scope = {
  userId: string;
  organizationId: string | null;
  traceContext?: { traceparent: string; tracestate?: string };
};

function setupRoute(overrides: Record<string, string | undefined> = {}) {
  const refreshes: Scope[] = [];
  const serviceEnv = {
    WORKER_ENV: 'development',
    INTERNAL_API_SECRET: { get: async () => TEST_INTERNAL_SECRET },
    NOTIFICATION_CHANNEL_DO: {
      idFromName: (userId: string) => userId,
      get: () => ({
        refreshGlanceableSnapshot: async (scope: Scope) => {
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
    headers?: Record<string, string>;
  }) => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...options.headers,
    };
    if (options.authorization !== undefined) {
      headers.authorization = options.authorization;
    }
    if (options.secret !== null && options.secret !== undefined) {
      headers['X-Internal-Secret'] = options.secret;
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

  const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

  it('forwards validated trace context to the channel Durable Object', async () => {
    const { post, refreshes } = setupRoute();

    const res = await post({
      secret: TEST_INTERNAL_SECRET,
      headers: { traceparent: TRACEPARENT, tracestate: 'vendor=value' },
    });

    expect(res.status).toBe(200);
    expect(refreshes).toEqual([
      {
        userId: 'user-a',
        organizationId: null,
        traceContext: { traceparent: TRACEPARENT, tracestate: 'vendor=value' },
      },
    ]);
  });

  it('keeps a valid traceparent when tracestate is malformed', async () => {
    const { post, refreshes } = setupRoute();

    const res = await post({
      secret: TEST_INTERNAL_SECRET,
      headers: { traceparent: TRACEPARENT, tracestate: 'a'.repeat(513) },
    });

    expect(res.status).toBe(200);
    expect(refreshes).toEqual([
      {
        userId: 'user-a',
        organizationId: null,
        traceContext: { traceparent: TRACEPARENT },
      },
    ]);
  });

  it('drops trace context when traceparent is malformed', async () => {
    const { post, refreshes } = setupRoute();

    const res = await post({
      secret: TEST_INTERNAL_SECRET,
      headers: {
        traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        tracestate: 'vendor=value',
      },
    });

    expect(res.status).toBe(200);
    expect(refreshes).toEqual([{ userId: 'user-a', organizationId: null }]);
  });
});

describe('NotificationChannelDO.refreshGlanceableSnapshot trace context', () => {
  const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const AMBIENT_TRACEPARENT = '00-11111111111111111111111111111111-2222222222222222-01';
  const LEGACY_FROZEN_KEY = 'meta:frozen_for_v2';

  function objectEnv(extra: Record<string, unknown> = {}) {
    return {
      WORKER_ENV: 'development',
      KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-notifications-test-broker-key',
      STS: {
        mintTokens: async () => ({
          status: 'ok',
          tokens: [
            {
              ...STS_WEB_GLANCEABLE_SNAPSHOT_READ,
              status: 'issued',
              token: 'fixture-glanceable-snapshot-token',
              jti: 'fixture-glanceable-snapshot-jti',
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            },
          ],
        }),
      },
      ...extra,
    };
  }

  function captureFetches() {
    const headers: Headers[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        headers.push(new Headers(init.headers));
        return new Response(null, { status: 503 });
      })
    );
    return headers;
  }

  async function refreshOnRealObject(
    userId: string,
    params: {
      userId: string;
      organizationId: string | null;
      traceContext?: { traceparent: string; tracestate?: string };
    },
    extraEnv: Record<string, unknown> = {}
  ) {
    const id = env.NOTIFICATION_CHANNEL_DO.idFromName(userId);
    return runInDurableObject(env.NOTIFICATION_CHANNEL_DO.get(id), (_instance, state) =>
      new NotificationChannelDO(state, objectEnv(extraEnv) as never).refreshGlanceableSnapshot(
        params
      )
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not inherit unrelated ambient trace context on an untraced DO call', async () => {
    const headers = captureFetches();
    const ambient = runWithTraceContext(
      parseTraceContext(
        new Headers({ traceparent: AMBIENT_TRACEPARENT, tracestate: 'ambient=value' })
      ),
      () =>
        refreshOnRealObject('do-untraced-trace', {
          userId: 'do-untraced-trace',
          organizationId: null,
        })
    );

    await ambient;

    expect(headers).toHaveLength(1);
    expect(headers[0].has('traceparent')).toBe(false);
    expect(headers[0].has('tracestate')).toBe(false);
  });

  it('re-validates params.traceContext and carries it into the snapshot fetch', async () => {
    const headers = captureFetches();

    await runWithTraceContext(
      parseTraceContext(
        new Headers({ traceparent: AMBIENT_TRACEPARENT, tracestate: 'ambient=value' })
      ),
      () =>
        refreshOnRealObject('do-valid-trace', {
          userId: 'do-valid-trace',
          organizationId: null,
          traceContext: { traceparent: TRACEPARENT, tracestate: 'explicit=value' },
        })
    );

    expect(headers).toHaveLength(1);
    expect(headers[0].get('traceparent')).toBe(TRACEPARENT);
    expect(headers[0].get('tracestate')).toBe('explicit=value');
  });

  it('drops malformed params.traceContext without falling back to ambient context', async () => {
    const headers = captureFetches();

    await runWithTraceContext(
      parseTraceContext(
        new Headers({ traceparent: AMBIENT_TRACEPARENT, tracestate: 'ambient=value' })
      ),
      () =>
        refreshOnRealObject('do-malformed-trace', {
          userId: 'do-malformed-trace',
          organizationId: null,
          traceContext: {
            traceparent: 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
            tracestate: 'explicit=value',
          },
        })
    );

    expect(headers).toHaveLength(1);
    expect(headers[0].has('traceparent')).toBe(false);
    expect(headers[0].has('tracestate')).toBe(false);
  });

  it('forwards params.traceContext unchanged to the SQLite destination when frozen', async () => {
    const userId = 'do-frozen-trace';
    const forwarded: unknown[] = [];
    const destination = {
      getByName: (name: string) => ({
        refreshGlanceableSnapshot: async (params: unknown) => {
          forwarded.push({ name, params });
        },
      }),
    };
    const id = env.NOTIFICATION_CHANNEL_DO.idFromName(userId);
    await runInDurableObject(env.NOTIFICATION_CHANNEL_DO.get(id), async (_instance, state) => {
      await state.storage.put(LEGACY_FROZEN_KEY, { userId });
      await new NotificationChannelDO(
        state,
        objectEnv({ NOTIFICATION_CHANNEL_SQL_DO: destination }) as never
      ).refreshGlanceableSnapshot({
        userId,
        organizationId: null,
        traceContext: { traceparent: TRACEPARENT, tracestate: 'forwarded=value' },
      });
    });

    expect(forwarded).toEqual([
      {
        name: userId,
        params: {
          userId,
          organizationId: null,
          traceContext: { traceparent: TRACEPARENT, tracestate: 'forwarded=value' },
        },
      },
    ]);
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
