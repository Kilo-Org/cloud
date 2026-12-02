import { fileURLToPath } from 'node:url';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { unstable_readConfig } from 'wrangler';
import type { BundleBinding } from '@kilocode/secrets-client';
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./sync.js', () => ({
  createPromotionStore: vi.fn(),
  syncPromotionsFromBench: vi.fn(),
}));

const SELECTED = 'internal-secret';
const SYNC_RESULT = { fetched: 0, inserted: 0, alreadyHad: 0, cacheRecomputes: 0 };

/** An `undefined` value is a bundle that does not serve INTERNAL_API_SECRET. */
function okBundle(value: string | undefined) {
  const secrets: Record<string, { value: string; version: number }> =
    value === undefined ? {} : { INTERNAL_API_SECRET: { value, version: 1 } };
  return {
    status: 'ok' as const,
    workload: 'model-eval-ingest',
    environment: 'production' as const,
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-28T00:00:00.000Z',
    secrets,
    missing: value === undefined ? ['INTERNAL_API_SECRET'] : [],
  };
}

/**
 * A render with fixture bindings: both bindings are present, so `ENVIRONMENT` alone decides which
 * one a sync key check reads.
 */
function renderEnv(environment: string, bundleValue: string | undefined, legacy = 'legacy-only') {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => okBundle(bundleValue));
  const legacyGet = vi.fn(async () => legacy);
  const env = {
    ENVIRONMENT: environment,
    HYPERDRIVE: { connectionString: 'postgres://test' },
    BENCH_DASHBOARD: {},
    INTERNAL_API_SECRET: { get: legacyGet },
    STS: { getBundle },
  } as unknown as CloudflareEnv;
  return { env, getBundle, legacyGet };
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

function markerLines(log: MockInstance<typeof console.log>) {
  return log.mock.calls.filter(([event]) => event === 'model_eval_ingest_secret_source_read');
}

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
  it('admits signed Web and legacy calls separately, never mixed credentials', async () => {
    const { vars } = unstable_readConfig({ config });
    const { worker, syncPromotionsFromBench } = await freshWorker();
    const { env, getBundle, legacyGet } = renderEnv('production', SELECTED);
    const runtime = { ...env, ...vars };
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
    expect(getBundle).not.toHaveBeenCalled();
    expect(legacyGet).not.toHaveBeenCalled();

    const { request, fetchJwks } = signedSyncFixture();
    try {
      expect((await worker.fetch(request('web'), runtime, ctx)).status).toBe(200);
      expect(syncPromotionsFromBench).toHaveBeenCalledOnce();
      expect(getBundle).not.toHaveBeenCalled();
      expect(legacyGet).not.toHaveBeenCalled();
    } finally {
      fetchJwks.mockRestore();
    }

    expect((await worker.fetch(syncRequest(SELECTED), runtime, ctx)).status).toBe(200);
    expect(syncPromotionsFromBench).toHaveBeenCalledTimes(2);
    expect(getBundle).toHaveBeenCalledOnce();
    expect(legacyGet).not.toHaveBeenCalled();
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
  ])('refuses $reason without reading a secret or starting sync', async test => {
    const { vars } = unstable_readConfig({ config });
    const { worker, syncPromotionsFromBench } = await freshWorker();
    const { env, getBundle, legacyGet } = renderEnv('production', SELECTED);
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
      expect(getBundle).not.toHaveBeenCalled();
      expect(legacyGet).not.toHaveBeenCalled();
      expect(syncPromotionsFromBench).not.toHaveBeenCalled();
    } finally {
      fetchJwks.mockRestore();
    }
  });

  it('accepts the bundle key with no legacy read and marks the source once', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { worker, syncPromotionsFromBench } = await freshWorker();
    const { env, getBundle, legacyGet } = renderEnv('production', SELECTED);
    const { ctx, settled } = executionContext();

    const first = await worker.fetch(syncRequest(SELECTED), env, ctx);
    const second = await worker.fetch(syncRequest(SELECTED), env, ctx);
    await settled();

    for (const response of [first, second]) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, ...SYNC_RESULT });
    }
    expect(syncPromotionsFromBench).toHaveBeenCalledTimes(2);
    expect(getBundle).toHaveBeenCalledOnce();
    expect(legacyGet).not.toHaveBeenCalled();
    expect(markerLines(log)).toEqual([['model_eval_ingest_secret_source_read', { source: 'sts' }]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(SELECTED);
  });

  it('refuses a key that only the legacy binding holds, never reading it', async () => {
    const { worker, syncPromotionsFromBench } = await freshWorker();
    const { env, legacyGet } = renderEnv('production', SELECTED);
    const { ctx } = executionContext();

    const response = await worker.fetch(syncRequest('legacy-only'), env, ctx);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(syncPromotionsFromBench).not.toHaveBeenCalled();
    expect(legacyGet).not.toHaveBeenCalled();
  });

  it('fails a bundle refusal without falling back to the legacy binding', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { worker, syncPromotionsFromBench } = await freshWorker();
    const { env, legacyGet } = renderEnv('production', undefined);
    const { ctx } = executionContext();

    await expect(worker.fetch(syncRequest('legacy-only'), env, ctx)).rejects.toThrow();

    expect(syncPromotionsFromBench).not.toHaveBeenCalled();
    expect(legacyGet).not.toHaveBeenCalled();
    expect(markerLines(log)).toEqual([]);
  });

  it('refuses a keyless request before any read', async () => {
    const { worker } = await freshWorker();
    const { env, getBundle, legacyGet } = renderEnv('production', SELECTED);
    const { ctx } = executionContext();

    const response = await worker.fetch(syncRequest(), env, ctx);

    expect(response.status).toBe(401);
    expect(getBundle).not.toHaveBeenCalled();
    expect(legacyGet).not.toHaveBeenCalled();
  });
});

describe('sync route outside production', () => {
  it('reads the Secrets Store binding in development, never the bundle or the marker', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { worker } = await freshWorker();
    const { env, getBundle, legacyGet } = renderEnv('development', 'bundle-only', SELECTED);
    const { ctx } = executionContext();

    const accepted = await worker.fetch(syncRequest(SELECTED), env, ctx);
    const refused = await worker.fetch(syncRequest('bundle-only'), env, ctx);

    expect(accepted.status).toBe(200);
    expect(refused.status).toBe(401);
    expect(legacyGet).toHaveBeenCalledTimes(2);
    expect(getBundle).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
    expect(markerLines(log)).toEqual([]);
  });

  it('refuses a keyed request in another environment without reading either binding', async () => {
    const { worker, syncPromotionsFromBench } = await freshWorker();
    const { env, getBundle, legacyGet } = renderEnv('staging', SELECTED, SELECTED);
    const { ctx } = executionContext();

    await expect(worker.fetch(syncRequest(SELECTED), env, ctx)).rejects.toThrow(/ENVIRONMENT/);

    expect(syncPromotionsFromBench).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
    expect(legacyGet).not.toHaveBeenCalled();
  });
});
