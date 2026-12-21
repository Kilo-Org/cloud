import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { NextRequest } from 'next/server';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { ModelStats } from '@kilocode/db/schema';
import type * as Cache from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import type * as Enkrypt from '@kilocode/web-shared/lib/model-stats/enkrypt';
import type * as Drizzle from '@kilocode/web-shared/lib/drizzle';
import type * as ListRoute from '@/app/api/models/stats/route';
import type * as DetailRoute from '@/app/api/models/stats/[slug]/route';
import { fingerprintEnkryptScore } from '@kilocode/web-shared/lib/model-stats/enkrypt-fingerprint';

type CatalogRow = {
  openrouterId: string;
  isActive: boolean | null;
  isStealth: boolean;
  enkrypt: unknown;
  terminalBench: unknown;
  verification: unknown;
};

const mockOrderBy = jest.fn<Promise<Cache.ModelStatsCacheEntry[]>, [unknown]>();
const mockCatalogOrderBy = jest.fn<Promise<CatalogRow[]>, [unknown]>();
const mockLeftJoin = jest.fn((_table: unknown, _condition: SQL) => ({ orderBy: mockOrderBy }));
const mockFrom = jest.fn((_table: unknown) => ({ leftJoin: mockLeftJoin, orderBy: mockOrderBy }));
type Selection = {
  stat?: unknown;
  verification?: SQL;
  openrouterId?: unknown;
  isActive?: unknown;
  isStealth?: unknown;
  enkrypt?: SQL;
  terminalBench?: SQL;
};
const mockSelect = jest.fn((selection: Selection) => ({
  from: (table: unknown) => {
    mockFrom(table);
    const orderBy = selection.stat ? mockOrderBy : mockCatalogOrderBy;
    return {
      leftJoin: (joinTable: unknown, condition: SQL) => {
        mockLeftJoin(joinTable, condition);
        return { orderBy };
      },
      orderBy,
    };
  },
}));
const mockReplicaOrderBy = jest.fn<Promise<Cache.ModelStatsCacheEntry[]>, [unknown]>();
const mockCatalogReplicaOrderBy = jest.fn<Promise<CatalogRow[]>, [unknown]>();
const mockReplicaSelect = jest.fn((selection: Selection) => ({
  from: (_table: unknown) => {
    const orderBy = selection.stat ? mockReplicaOrderBy : mockCatalogReplicaOrderBy;
    return {
      leftJoin: (_table: unknown, _condition: SQL) => ({ orderBy }),
      orderBy,
    };
  },
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: mockSelect },
  readDb: { select: mockReplicaSelect },
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({ warnExceptInTest: jest.fn() }));
const mockWarn = jest.fn();
const mockRequireCustomLlmsById = jest.fn(async () => new Map([['acme/custom', {}]]));
jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog', () => ({
  requireCustomLlmsById: () => mockRequireCustomLlmsById(),
}));

const TTL = 5 * 60 * 1000;
const FAILURE_RETRY_MS = 15 * 1000;
const benchmark = {
  model_name: 'Model',
  provider: 'Provider',
  risk_score: 0,
  bias_score: null,
  ingestedAt: '2026-08-27T00:00:00.000Z',
  evaluatedAt: null,
};
const checkedAt = '2026-08-30T00:00:00.000Z';
const verification = { checkedAt, scoreHash: fingerprintEnkryptScore(benchmark) };
const siblings = { artificialAnalysis: { codingIndex: 70 }, futureBenchmark: { preserved: true } };

function entry(overrides: Partial<ModelStats> = {}): Cache.ModelStatsCacheEntry {
  return {
    stat: {
      id: 'model-id',
      openrouterId: 'provider/model',
      slug: 'model',
      name: 'Model',
      isActive: true,
      isFeatured: true,
      isStealth: false,
      isRecommended: true,
      codingIndex: '70',
      benchmarks: { ...siblings, enkrypt: benchmark },
      openrouterData: { name: 'Raw model', enkrypt: benchmark, terminalBench: { overallScore: 1 } },
      ...overrides,
    } as ModelStats,
    verification,
  };
}

let cache: typeof Cache;
let enkrypt: typeof Enkrypt;
let listRoute: typeof ListRoute;
let detailRoute: typeof DetailRoute;

beforeEach(async () => {
  jest.resetModules();
  jest.clearAllMocks();
  mockOrderBy.mockReset().mockResolvedValue([entry()]);
  mockCatalogOrderBy.mockReset().mockResolvedValue([catalogRow()]);
  mockReplicaOrderBy.mockReset().mockResolvedValue([entry()]);
  mockCatalogReplicaOrderBy.mockReset().mockResolvedValue([catalogRow()]);
  jest.useFakeTimers();
  jest.setSystemTime(Date.parse(checkedAt));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const utils = jest.requireMock<{ warnExceptInTest: jest.Mock }>(
    '@kilocode/web-shared/lib/utils.server'
  );
  mockWarn.mockReset();
  utils.warnExceptInTest.mockImplementation(mockWarn);
  [cache, enkrypt, listRoute, detailRoute] = await Promise.all([
    import('@kilocode/web-shared/lib/model-stats/model-stats-cache'),
    import('@kilocode/web-shared/lib/model-stats/enkrypt'),
    import('@/app/api/models/stats/route'),
    import('@/app/api/models/stats/[slug]/route'),
  ]);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function list() {
  return listRoute.GET(new NextRequest('http://localhost/api/models/stats'));
}

function detail(slug = 'model') {
  return detailRoute.GET(new NextRequest('http://localhost/api/models/stats/model'), {
    params: Promise.resolve({ slug }),
  });
}

async function catalog() {
  return enkrypt.enkryptFor(await enkrypt.getEnkryptBenchmarks(), 'provider/model');
}

function catalogRow(
  overrides: Partial<ModelStats> = {},
  verificationValue: unknown = verification
): CatalogRow {
  const stat = entry(overrides).stat;
  return {
    openrouterId: stat.openrouterId,
    isActive: stat.isActive,
    isStealth: stat.isStealth,
    enkrypt: stat.benchmarks?.enkrypt,
    terminalBench: stat.benchmarks?.kiloBench?.evals['terminal-bench'],
    verification: verificationValue,
  };
}

function deferredRows() {
  return Promise.withResolvers<Cache.ModelStatsCacheEntry[]>();
}

function deferredCatalogRows() {
  return Promise.withResolvers<CatalogRow[]>();
}

describe('model stats snapshot cache', () => {
  it('coalesces sequential and concurrent list, detail, and catalog requests onto one primary query each', async () => {
    const pending = deferredRows();
    const catalogPending = deferredCatalogRows();
    mockOrderBy.mockReturnValueOnce(pending.promise);
    mockCatalogOrderBy.mockReturnValueOnce(catalogPending.promise);
    const requests = Array.from({ length: 30 }, () => Promise.all([list(), detail(), catalog()]));
    await Promise.resolve();
    expect(mockOrderBy).toHaveBeenCalledTimes(1);
    expect(mockCatalogOrderBy).toHaveBeenCalledTimes(1);
    pending.resolve([entry()]);
    catalogPending.resolve([catalogRow()]);
    for (const [all, one, benchmark] of await Promise.all(requests)) {
      expect(all.status).toBe(200);
      expect(one.status).toBe(200);
      expect(benchmark?.lastCheckedAt).toBe(checkedAt);
    }
    for (let i = 0; i < 30; i++) await Promise.all([list(), detail(), catalog()]);
    expect(mockOrderBy).toHaveBeenCalledTimes(1);
    expect(mockCatalogOrderBy).toHaveBeenCalledTimes(1);
    expect(mockReplicaSelect).not.toHaveBeenCalled();
    const snapshot = await cache.getModelStatsSnapshot();
    const catalogSnapshot = await enkrypt.getEnkryptBenchmarks();
    expect(await enkrypt.getEnkryptBenchmarks()).toBe(catalogSnapshot);
    expect(snapshot.customLlmIds).toEqual(new Set(['acme/custom']));
    expect(catalogSnapshot?.customLlmIds).toEqual(new Set(['acme/custom']));
  });

  it('keeps one snapshot per read client and expires both on invalidation', async () => {
    const { readDb } = jest.requireMock<typeof Drizzle>('@kilocode/web-shared/lib/drizzle');
    mockReplicaOrderBy.mockResolvedValue([entry({ isStealth: true })]);

    const replica = await cache.getModelStatsSnapshot({ fromDb: readDb });
    const primary = await cache.getModelStatsSnapshot();

    expect(replica).not.toBe(primary);
    expect(replica.entries[0].stat.isStealth).toBe(true);
    expect(primary.entries[0].stat.isStealth).toBe(false);
    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(1);
    const { modelStats } = await import('@kilocode/db/schema');
    expect(mockReplicaSelect).toHaveBeenCalledWith({
      stat: modelStats,
      verification: expect.anything(),
    });

    expect(await cache.getModelStatsSnapshot({ fromDb: readDb })).toBe(replica);
    expect(await cache.getModelStatsSnapshot()).toBe(primary);
    expect(mockSelect).toHaveBeenCalledTimes(1);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(1);

    cache.invalidateModelStatsCache();
    expect(cache.isModelStatsSnapshotFresh(replica)).toBe(false);
    expect(cache.isModelStatsSnapshotFresh(primary)).toBe(false);
    expect(await cache.getModelStatsSnapshot({ fromDb: readDb })).not.toBe(replica);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(2);
    expect(mockSelect).toHaveBeenCalledTimes(1);
  });

  it('serves the last known-good snapshot, reports once, then retries after the cooldown', async () => {
    // The case the derived views cannot see: the cache swallows the failure and returns its cached
    // snapshot, so the report has to happen here and the caller never learns of the outage.
    const outage = new Error('unavailable');
    const first = await cache.getModelStatsSnapshot();
    jest.advanceTimersByTime(TTL);
    mockOrderBy.mockRejectedValueOnce(outage);

    expect(await cache.getModelStatsSnapshot()).toBe(first);
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      '[model-stats] snapshot unavailable: unavailable; serving the last known-good snapshot'
    );

    // Inside the failure window the cache serves itself: no new query, and no second report.
    expect(await cache.getModelStatsSnapshot()).toBe(first);
    expect(mockSelect).toHaveBeenCalledTimes(2);
    expect(mockWarn).toHaveBeenCalledTimes(1);

    // Once the cooldown passes it really retries, which is what the title claims.
    jest.advanceTimersByTime(FAILURE_RETRY_MS);
    const recovered = await cache.getModelStatsSnapshot();
    expect(recovered).not.toBe(first);
    expect(mockSelect).toHaveBeenCalledTimes(3);
    expect(mockWarn).toHaveBeenCalledTimes(1);

    // A successful load cleared the marker, so the next outage reports again even though it rejects
    // with the very same error object the first outage used.
    jest.advanceTimersByTime(TTL);
    mockOrderBy.mockRejectedValueOnce(outage);
    expect(await cache.getModelStatsSnapshot()).toBe(recovered);
    expect(mockWarn).toHaveBeenCalledTimes(2);
  });

  it('reports a cold failure as serving no model stats', async () => {
    // Nothing cached and nothing served: the message must not claim a fallback.
    mockOrderBy.mockRejectedValue(new Error('unavailable'));

    await expect(cache.getModelStatsSnapshot()).rejects.toThrow('unavailable');

    expect(mockWarn).toHaveBeenCalledWith(
      '[model-stats] snapshot unavailable: unavailable; serving no model stats'
    );
  });

  it('keeps the report per read client when two clients reject with the same error', async () => {
    // The only shape that tells a per-client marker from a module-wide one: two clients rejecting
    // with the *same* error object. Per client, the second client has no marker yet, so it reports;
    // with one shared marker it would stay silent and the count would be 1. Both calls are cold, so
    // the cooldown cannot return a cache before the catch runs.
    const { readDb } = jest.requireMock<typeof Drizzle>('@kilocode/web-shared/lib/drizzle');
    const outage = new Error('unavailable');
    mockReplicaOrderBy.mockRejectedValue(outage);
    mockOrderBy.mockRejectedValue(outage);

    await expect(cache.getModelStatsSnapshot({ fromDb: readDb })).rejects.toThrow('unavailable');
    await expect(cache.getModelStatsSnapshot()).rejects.toThrow('unavailable');

    expect(mockWarn).toHaveBeenCalledTimes(2);
  });

  it('selects only each row verification alongside nested stats in one ordered left join', async () => {
    await cache.getModelStatsSnapshot();
    const { modelStats, enkrypt_sync_state } = await import('@kilocode/db/schema');
    expect(mockFrom).toHaveBeenCalledWith(modelStats);
    expect(mockSelect).toHaveBeenCalledWith({ stat: modelStats, verification: expect.anything() });
    expect(mockLeftJoin).toHaveBeenCalledWith(enkrypt_sync_state, expect.anything());
    const selection = mockSelect.mock.calls[0][0];
    if (!selection.verification) throw new Error('Expected verification projection');
    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(selection.verification)).toMatchObject({
      sql: '"enkrypt_sync_state"."verified_models" -> "model_stats"."openrouter_id"',
      params: [],
    });
    const join = mockLeftJoin.mock.calls[0];
    expect(dialect.sqlToQuery(join[1])).toMatchObject({
      sql: '"enkrypt_sync_state"."job_name" = $1',
      params: ['enkrypt'],
    });
    expect(dialect.sqlToQuery(mockOrderBy.mock.calls[0][0] as SQL).sql).toBe(
      '"model_stats"."coding_index" desc'
    );
  });

  it('projects only the narrow catalog columns and JSONB sub-paths for hot consumers', async () => {
    await enkrypt.getEnkryptBenchmarks();
    const { modelStats, enkrypt_sync_state } = await import('@kilocode/db/schema');
    expect(mockFrom).toHaveBeenCalledWith(modelStats);
    expect(mockLeftJoin).toHaveBeenCalledWith(enkrypt_sync_state, expect.anything());
    const selection = mockSelect.mock.calls[0][0];
    expect(selection).not.toHaveProperty('stat');
    expect(selection).toMatchObject({
      openrouterId: modelStats.openrouterId,
      isActive: modelStats.isActive,
      isStealth: modelStats.isStealth,
      enkrypt: expect.anything(),
      terminalBench: expect.anything(),
      verification: expect.anything(),
    });
    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(selection.enkrypt as SQL)).toMatchObject({
      sql: '"model_stats"."benchmarks" -> \'enkrypt\'',
      params: [],
    });
    expect(dialect.sqlToQuery(selection.terminalBench as SQL)).toMatchObject({
      sql: '"model_stats"."benchmarks" #> \'{kiloBench,evals,terminal-bench}\'',
      params: [],
    });
    expect(dialect.sqlToQuery(selection.verification as SQL)).toMatchObject({
      sql: '"enkrypt_sync_state"."verified_models" -> "model_stats"."openrouter_id"',
      params: [],
    });
    expect(dialect.sqlToQuery(mockCatalogOrderBy.mock.calls[0][0] as SQL).sql).toBe(
      '"model_stats"."coding_index" desc'
    );
  });

  it('never creates cache entries or extra queries for arbitrary missing slugs', async () => {
    const snapshot = await cache.getModelStatsSnapshot();
    const responses = await Promise.all(
      Array.from({ length: 250 }, (_, i) => detail(`absent-${i}`))
    );
    expect(responses.every(response => response.status === 404)).toBe(true);
    expect(await cache.getModelStatsSnapshot()).toBe(snapshot);
    expect(snapshot.entries).toHaveLength(1);
    expect(mockSelect).toHaveBeenCalledTimes(1);
  });

  it.each([{ isStealth: true }, { isActive: false }])(
    'retains base data but revokes Enkrypt at TTL when a newly hidden model cannot refresh: %j',
    async hidden => {
      await cache.getModelStatsSnapshot();
      const old = await enkrypt.getEnkryptBenchmarks();
      expect(old).not.toBeNull();
      expect(await catalog()).toBeDefined();
      jest.advanceTimersByTime(TTL - 1);
      expect(await catalog()).toBeDefined();
      expect(mockCatalogOrderBy).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      mockOrderBy.mockRejectedValue(new Error('unavailable'));
      mockCatalogOrderBy.mockRejectedValue(new Error('unavailable'));
      const [all, one, benchmark] = await Promise.all([list(), detail(), catalog()]);
      expect((await all.json())[0].benchmarks).toEqual(siblings);
      expect((await one.json()).name).toBe('Model');
      expect(benchmark).toBeUndefined();
      expect(enkrypt.enkryptFor(old, 'provider/model')).toBeUndefined();
      for (let i = 0; i < 30; i++) await Promise.all([list(), detail(), catalog()]);
      expect(mockOrderBy).toHaveBeenCalledTimes(2);
      expect(mockCatalogOrderBy).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(15_000);
      mockOrderBy.mockResolvedValue([entry(hidden)]);
      mockCatalogOrderBy.mockResolvedValue([catalogRow(hidden)]);
      expect(await catalog()).toBeUndefined();
      expect(mockCatalogOrderBy).toHaveBeenCalledTimes(3);
      expect((await (await detail()).json()).benchmarks).toEqual(siblings);
      jest.advanceTimersByTime(48 * 60 * 60 * 1000);
      mockOrderBy.mockRejectedValue(new Error('unavailable'));
      mockCatalogOrderBy.mockRejectedValue(new Error('unavailable'));
      expect(await catalog()).toBeUndefined();
    }
  );

  it('keeps cold failures as stats 500s and backs off without caching fake empty successes', async () => {
    mockOrderBy.mockRejectedValue(new Error('unavailable'));
    mockCatalogOrderBy.mockRejectedValue(new Error('unavailable'));
    for (let i = 0; i < 10; i++) {
      const [all, one, benchmark] = await Promise.all([list(), detail(), catalog()]);
      expect(all.status).toBe(500);
      expect(one.status).toBe(500);
      expect(all.headers.get('Cache-Control')).toBe('no-store');
      expect(benchmark).toBeUndefined();
    }
    expect(mockOrderBy).toHaveBeenCalledTimes(1);
    expect(mockCatalogOrderBy).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(14_999);
    expect((await list()).status).toBe(500);
    expect(mockOrderBy).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    mockOrderBy.mockResolvedValue([]);
    expect(await (await list()).json()).toEqual([]);
    expect((await detail()).status).toBe(404);
    expect(mockOrderBy).toHaveBeenCalledTimes(2);
  });

  it('fails a cold snapshot instead of treating an unreadable custom LLM catalog as empty', async () => {
    mockRequireCustomLlmsById
      .mockRejectedValueOnce(new Error('catalog unavailable'))
      .mockRejectedValueOnce(new Error('catalog unavailable'));

    const [all, benchmark] = await Promise.all([list(), catalog()]);

    expect(all.status).toBe(500);
    expect(benchmark).toBeUndefined();
  });

  it('invalidates fallback eligibility immediately and bypasses failure cooldown', async () => {
    const snapshot = await cache.getModelStatsSnapshot();
    const catalogSnapshot = await enkrypt.getEnkryptBenchmarks();
    cache.invalidateModelStatsCache();
    expect(cache.isModelStatsSnapshotFresh(snapshot)).toBe(false);
    expect(enkrypt.enkryptFor(catalogSnapshot, 'provider/model')).toBeUndefined();
    mockOrderBy.mockRejectedValueOnce(new Error('unavailable'));
    expect((await (await detail()).json()).benchmarks).toEqual(siblings);
    expect(await cache.getModelStatsSnapshot()).toBe(snapshot);
    expect(mockOrderBy).toHaveBeenCalledTimes(2);
    cache.invalidateModelStatsCache();
    const next = await cache.getModelStatsSnapshot();
    expect(next).not.toBe(snapshot);
    expect(cache.isModelStatsSnapshotFresh(next)).toBe(true);
    expect(mockOrderBy).toHaveBeenCalledTimes(3);
  });

  it.each(['resolve', 'reject'] as const)(
    'does not let invalidated in-flight %s overwrite or clear a newer load',
    async outcome => {
      const oldRows = deferredRows();
      const newRows = deferredRows();
      mockOrderBy.mockReturnValueOnce(oldRows.promise).mockReturnValueOnce(newRows.promise);
      const oldResponse = detail();
      await Promise.resolve();
      cache.invalidateModelStatsCache();
      const newResponse = detail();
      await Promise.resolve();
      if (outcome === 'resolve') oldRows.resolve([entry()]);
      else oldRows.reject(new Error('old query failed'));
      const outdated = await oldResponse;
      if (outcome === 'resolve') expect((await outdated.json()).benchmarks).toEqual(siblings);
      else expect(outdated.status).toBe(500);
      const concurrent = cache.getModelStatsSnapshot();
      expect(mockSelect).toHaveBeenCalledTimes(2);
      newRows.resolve([entry({ isStealth: true })]);
      expect((await (await newResponse).json()).benchmarks).toEqual(siblings);
      const current = await concurrent;
      expect(await cache.getModelStatsSnapshot()).toBe(current);
      expect(current.entries[0].stat.isStealth).toBe(true);
      expect(mockSelect).toHaveBeenCalledTimes(2);
    }
  );

  it('never lets a late old query repopulate a completed newer generation', async () => {
    const pending = deferredRows();
    mockOrderBy.mockReturnValueOnce(pending.promise);
    const old = cache.getModelStatsSnapshot();
    cache.invalidateModelStatsCache();
    mockOrderBy.mockResolvedValue([entry({ isStealth: true })]);
    const current = await cache.getModelStatsSnapshot();
    pending.resolve([entry()]);
    expect(enkrypt.enkryptFor(await old, 'provider/model')).toBeUndefined();
    expect(await cache.getModelStatsSnapshot()).toBe(current);
    expect(mockSelect).toHaveBeenCalledTimes(2);
  });

  it('starts the deadline at query start, not completion', async () => {
    const pending = deferredRows();
    mockOrderBy.mockReturnValueOnce(pending.promise);
    const observedAt = Date.now();
    const response = list();
    jest.advanceTimersByTime(TTL);
    pending.resolve([entry()]);
    expect((await (await response).json())[0].benchmarks).toEqual(siblings);
    mockOrderBy.mockRejectedValueOnce(new Error('unavailable'));
    const expired = await cache.getModelStatsSnapshot();
    expect(expired.observedAt).toBe(observedAt);
    expect(cache.isModelStatsSnapshotFresh(expired)).toBe(false);
    expect(mockSelect).toHaveBeenCalledTimes(2);
  });

  it.each(['deadline', 'invalidation'] as const)(
    'rechecks %s at publication after another await, not when loading benchmarks',
    async boundary => {
      const snapshot = await enkrypt.getEnkryptBenchmarks();
      expect(enkrypt.enkryptFor(snapshot, 'provider/model')).toBeDefined();
      await Promise.resolve();
      if (boundary === 'deadline') jest.advanceTimersByTime(TTL);
      else cache.invalidateModelStatsCache();
      expect(enkrypt.enkryptFor(snapshot, 'provider/model')).toBeUndefined();
      const { publishEnkryptModelStats } =
        await import('@kilocode/web-shared/lib/model-stats/enkrypt-publication');
      if (!snapshot) throw new Error('Expected loaded snapshot');
      expect(publishEnkryptModelStats(entry().stat, snapshot, verification).benchmarks).toEqual(
        siblings
      );
    }
  );

  it('keeps hash-bound checks and internal cache fields private without mutating cached rows', async () => {
    const stored = entry();
    Object.freeze(stored.stat);
    Object.freeze(stored.stat.benchmarks);
    Object.freeze(stored.stat.openrouterData);
    mockOrderBy.mockResolvedValue([stored]);
    const [all, one, published] = await Promise.all([list(), detail(), catalog()]);
    for (const model of [(await all.json())[0], await one.json()]) {
      expect(model.benchmarks.enkrypt.lastCheckedAt).toBe(checkedAt);
      expect(model.benchmarks.enkrypt.freshness).toBe('fresh');
      expect(model.benchmarks.futureBenchmark).toEqual(siblings.futureBenchmark);
      expect(model.openrouterData).toEqual({
        name: 'Raw model',
        terminalBench: { overallScore: 1 },
      });
      expect(model).toMatchObject({ isFeatured: true, isRecommended: true, isStealth: false });
      for (const privateField of [
        'scoreHash',
        'verification',
        'observedAt',
        'generation',
        'entries',
      ]) {
        expect(JSON.stringify(model)).not.toContain(privateField);
      }
    }
    expect(published?.lastCheckedAt).toBe(checkedAt);
    expect(stored.stat.benchmarks?.enkrypt).toEqual(benchmark);
    expect(stored.stat.openrouterData).toHaveProperty('enkrypt');
  });
});
