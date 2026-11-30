import type { BundleBinding } from '@kilocode/secrets-client';
import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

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

describe('sync route in production', () => {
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
