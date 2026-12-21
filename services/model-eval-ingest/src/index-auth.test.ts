import { fileURLToPath } from 'node:url';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { unstable_readConfig } from 'wrangler';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./sync.js', () => ({
  createPromotionStore: vi.fn(),
  syncPromotionsFromBench: vi.fn(),
}));

const SELECTED = 'internal-secret';
const SYNC_RESULT = { fetched: 0, inserted: 0, alreadyHad: 0, cacheRecomputes: 0 };

function renderEnv() {
  return {
    ENVIRONMENT: 'production',
    HYPERDRIVE: { connectionString: 'postgres://test' },
    BENCH_DASHBOARD: {
      listPromotions: async () => [],
      getPromotion: async () => null,
    },
  };
}

function executionContext() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: vi.fn((promise: Promise<unknown>) => {
      pending.push(promise);
    }),
    passThroughOnException: vi.fn(),
  };
  return { ctx, settled: () => Promise.all(pending) };
}

function syncRequest(key?: string) {
  return new Request('https://model-eval-ingest/internal/sync', {
    method: 'POST',
    headers: key === undefined ? {} : { 'x-internal-api-key': key },
  });
}

/**
 * A fresh module graph per test, imported dynamically on purpose: the source marker latches once
 * per isolate, so each test needs its own module instance. The mocks come from the same graph.
 */
async function freshWorker() {
  vi.resetModules();
  const { getWorkerDb } = await import('@kilocode/db/client');
  const sync = await import('./sync.js');
  const { default: worker } = await import('./index.js');
  vi.mocked(getWorkerDb).mockReturnValue({} as never);
  vi.mocked(sync.syncPromotionsFromBench).mockResolvedValue(SYNC_RESULT);
  return { worker, syncPromotionsFromBench: sync.syncPromotionsFromBench };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);
const SCOPE = 'model-eval-ingest:internal.call';

function signedSyncFixture() {
  const issuer = STS_ISSUERS.production;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const kid = 'model-eval-ingest-test';
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'EdDSA', use: 'sig' };
  const fetchJwks = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    expect(input).toBe(`${issuer}/.well-known/jwks.json`);
    return Response.json({ keys: [jwk] });
  });

  function request(workload: string, trustedSignature = true): Request {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ typ: 'at+jwt', kid, alg: 'EdDSA' }));
    const claims = Buffer.from(
      JSON.stringify({
        iss: issuer,
        aud: 'model-eval-ingest',
        scope: SCOPE,
        sub: `service:${workload}`,
        client_id: workload,
        req: workload,
        iat: now,
        exp: now + 300,
        jti: crypto.randomUUID(),
        env: 'production',
      })
    );
    const unsigned = `${header.toString('base64url')}.${claims.toString('base64url')}`;
    const signer = trustedSignature ? privateKey : generateKeyPairSync('ed25519').privateKey;
    const token = `${unsigned}.${sign(null, Buffer.from(unsigned), signer).toString('base64url')}`;
    const signed = syncRequest();
    signed.headers.set('authorization', `Bearer ${token}`);
    return signed;
  }

  return { request, fetchJwks };
}

describe('sync route in production', () => {
  it('admits only a signed Web token, not shared or mixed credentials', async () => {
    const { vars } = unstable_readConfig({ config });
    const { worker, syncPromotionsFromBench } = await freshWorker();
    const runtime = { ...renderEnv(), ...vars };
    const info = vi.spyOn(console, 'info');
    const { ctx } = executionContext();

    const metadata = await worker.fetch(
      new Request('https://model-eval-ingest/.well-known/oauth-protected-resource'),
      runtime,
      ctx
    );
    expect(metadata.status).toBe(200);
    await expect(metadata.json()).resolves.toEqual({
      resource: 'https://model-eval-ingest.engineering-e11.workers.dev',
      authorization_servers: [STS_ISSUERS.production],
      bearer_methods_supported: ['header'],
      scopes_supported: [SCOPE],
    });

    const mixed = syncRequest(SELECTED);
    mixed.headers.set('authorization', 'Bearer not-a-jwt');
    const refusal = await worker.fetch(mixed, runtime, ctx);
    expect(refusal.status).toBe(400);
    await expect(refusal.json()).resolves.toEqual({ error: 'invalid_request' });
    expect(syncPromotionsFromBench).not.toHaveBeenCalled();
    const legacy = await worker.fetch(syncRequest(SELECTED), runtime, ctx);
    expect(legacy.status).toBe(401);
    expect(syncPromotionsFromBench).not.toHaveBeenCalled();

    const { request, fetchJwks } = signedSyncFixture();
    try {
      const accepted = await worker.fetch(request('web'), runtime, ctx);
      expect(accepted.status).toBe(200);
      await expect(accepted.json()).resolves.toEqual({ success: true, ...SYNC_RESULT });
      expect(syncPromotionsFromBench).toHaveBeenCalledOnce();
      expect(info).not.toHaveBeenCalled();
    } finally {
      fetchJwks.mockRestore();
    }
  });

  it('refuses to emit a sync result that violates the shared response contract', async () => {
    const { vars } = unstable_readConfig({ config });
    const { worker, syncPromotionsFromBench } = await freshWorker();
    vi.mocked(syncPromotionsFromBench).mockResolvedValueOnce({
      ...SYNC_RESULT,
      inserted: -1,
    });
    const { ctx } = executionContext();
    const { request, fetchJwks } = signedSyncFixture();
    try {
      await expect(
        worker.fetch(request('web'), { ...renderEnv(), ...vars }, ctx)
      ).rejects.toThrow();
    } finally {
      fetchJwks.mockRestore();
    }
  });

  it.each([
    {
      reason: 'a Web bearer with an invalid signature',
      workload: 'web',
      trustedSignature: false,
      status: 401,
      body: { error: 'invalid_token' },
    },
    {
      reason: 'a correctly signed bearer from a non-Web workload',
      workload: 'cloud-agent-next',
      trustedSignature: true,
      status: 403,
      body: { error: 'insufficient_scope', scope: SCOPE },
    },
  ])('refuses $reason without starting sync', async test => {
    const { vars } = unstable_readConfig({ config });
    const { worker, syncPromotionsFromBench } = await freshWorker();
    const env = renderEnv();
    const { ctx, settled } = executionContext();
    const { request, fetchJwks } = signedSyncFixture();
    try {
      const response = await worker.fetch(
        request(test.workload, test.trustedSignature),
        { ...env, ...vars },
        ctx
      );
      expect(response.status).toBe(test.status);
      await expect(response.json()).resolves.toEqual(test.body);
      await settled();
      expect(fetchJwks).toHaveBeenCalledOnce();
      expect(syncPromotionsFromBench).not.toHaveBeenCalled();
    } finally {
      fetchJwks.mockRestore();
    }
  });
});
