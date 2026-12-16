import { testSts } from './sts-test-fixture';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as jwtAuth from './middleware/kilo-jwt-auth';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

vi.mock('./middleware/kilo-jwt-auth', async importOriginal => ({
  ...(await importOriginal<typeof jwtAuth>()),
  kiloJwtAuthMiddleware: vi.fn(
    async (
      c: {
        req: { header(name: string): string | undefined };
        set(name: string, value: string): void;
      },
      next: () => Promise<void>
    ) => {
      if (c.req.header('Authorization') !== 'Bearer valid-user-token') {
        return new Response('Unauthorized', { status: 401 });
      }
      c.set('user_id', 'usr_from_jwt');
      await next();
    }
  ),
}));

vi.mock('./routes/cloud-agent-session-scope', async () => {
  const cloudAgentSessionScopeApi = new Hono();
  cloudAgentSessionScopeApi.post('/session', c => c.body(null, 204));
  return { cloudAgentSessionScopeApi };
});

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./dos/SessionIngestDO', () => ({ getSessionIngestDO: vi.fn() }));
vi.mock('./dos/SessionAccessCacheDO', () => ({ getSessionAccessCacheDO: vi.fn() }));

const { app } = await import('./app');

const env = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  STS: testSts({ INTERNAL_API_SECRET: 'valid-internal-secret' }),
} as never;

describe('Cloud Agent session scope internal authentication', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects an internal-secret-only request', async () => {
    const response = await app.request(
      '/internal/cloud-agent/v1/session',
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        method: 'POST',
        headers: { 'X-Internal-Secret': 'valid-internal-secret' },
      },
      env
    );

    expect(response.status).toBe(401);
  });

  it('rejects a JWT-only request even with a trusted lineage marker', async () => {
    const response = await app.request(
      '/internal/cloud-agent/v1/session',
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-user-token',
          'X-Kilo-Trusted-Session-Lineage': '1',
        },
      },
      env
    );

    expect(response.status).toBe(401);
  });

  it('requires both JWT and internal secret before dispatching', async () => {
    const response = await app.request(
      '/internal/cloud-agent/v1/session',
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-user-token',
          'X-Internal-Secret': 'valid-internal-secret',
        },
      },
      env
    );

    expect(response.status).toBe(204);
  });

  it.each(['development', 'production'] as const)(
    'admits the binding and JWT in %s',
    async mode => {
      const get = vi.fn();
      const response = await app.request(
        '/internal/cloud-agent/v1/session',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          method: 'POST',
          headers: { Authorization: 'Bearer valid-user-token' },
        },
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          WORKER_ENV: mode,
          STS: testSts({ INTERNAL_API_SECRET: get }),
        },
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          props: { caller: 'cloud-agent-next' },
        } as never
      );
      expect(response.status).toBe(204);
      expect(get).not.toHaveBeenCalled();
    }
  );

  it('still refuses the right binding without a user JWT', async () => {
    const response = await app.request(
      '/internal/cloud-agent/v1/session',
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        method: 'POST',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        WORKER_ENV: 'production',
      } as never,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        props: { caller: 'cloud-agent-next' },
      } as never
    );
    expect(response.status).toBe(401);
  });

  it('refuses an unauthorized binding before user JWT storage work', async () => {
    const response = await app.request(
      '/internal/cloud-agent/v1/session',
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        method: 'POST',
        headers: { Authorization: 'Bearer valid-user-token' },
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        WORKER_ENV: 'production',
        STS: testSts({ INTERNAL_API_SECRET: 'valid-internal-secret' }),
      } as never,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        props: { caller: 'web' },
      } as never
    );
    expect(response.status).toBe(401);
    expect(jwtAuth.kiloJwtAuthMiddleware).not.toHaveBeenCalled();
  });

  it('keeps JWT validation ahead of the secret read in local development', async () => {
    const get = vi.fn();
    const response = await app.request(
      '/internal/cloud-agent/v1/session',
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        method: 'POST',
        headers: { 'X-Internal-Secret': 'valid-internal-secret' },
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        STS: testSts({ INTERNAL_API_SECRET: get }),
      }
    );
    expect(response.status).toBe(401);
    expect(jwtAuth.kiloJwtAuthMiddleware).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
  });

  it.each([undefined, {}, { caller: 'web' }, { caller: 'cloud-agent-next', extra: true }])(
    'refuses export credentials %+ in binding-only mode',
    async props => {
      const response = await app.request(
        '/internal/session/ses_12345678901234567890123456/export',
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          headers: { 'X-Internal-Secret': 'valid-internal-secret' },
        },
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          WORKER_ENV: 'production',
        } as never,
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          props,
        } as never
      );
      expect(response.status).toBe(401);
    }
  );

  it('checks the export user header after admitting the binding', async () => {
    const response = await app.request(
      '/internal/session/ses_12345678901234567890123456/export',
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      },
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        WORKER_ENV: 'production',
      } as never,
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        props: { caller: 'cloud-agent-next' },
      } as never
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'Missing X-Kilo-User-Id' });
  });
});
