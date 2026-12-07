import { createExecutionContext } from 'cloudflare:test';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationsService } from '../index';
import { serviceClaims, signToken, testSigner, type TestSigner } from './sts-token-fixture';

const TEST_INTERNAL_SECRET = '[REDACTED by s1-secret-redact]';

type Scope = { userId: string; organizationId: string | null };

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
  const post = (options: { secret?: string | null; authorization?: string; body?: unknown }) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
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
      // The production overlay still selects the dual contract; the Worker's Web profile forces
      // STS anyway.
      INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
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
      INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT: 'sts-only',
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
