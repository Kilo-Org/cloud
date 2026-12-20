import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import type * as UtilsServer from '@kilocode/web-shared/lib/utils.server';
import { direct_byok_model_lists } from '@kilocode/db/schema';

const mockWarnExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<typeof UtilsServer>('@kilocode/web-shared/lib/utils.server'),
  warnExceptInTest: (...args: unknown[]) => mockWarnExceptInTest(...args),
}));
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  cachedDirectByokModelList,
  invalidateDirectByokModelLists,
  preloadDirectByokModelLists,
} from './model-list';
import { FAILURE_BACKOFF_MS as failureBackoffMs } from '@kilocode/web-shared/lib/cached-fetch';
import type { DirectByokModel } from './types';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: jest.fn() },
  readDb: { select: jest.fn() },
}));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { get: jest.fn() };
  return { redisClient, getRedisClient: async () => redisClient };
});

const { redisClient } = jest.requireMock<{ redisClient: RedisClient }>(
  '@kilocode/web-shared/lib/redis'
);

const mockLimit = jest.fn<Promise<{ models: unknown }[]>, [limit: number]>();
let batchRows: { provider_id: string; models: unknown }[] = [];
const mockWhere = jest.fn<
  Promise<{ provider_id: string; models: unknown }[]> & { limit: typeof mockLimit },
  [condition: SQL]
>();
const mockFrom = jest.fn<{ where: typeof mockWhere }, [table: typeof direct_byok_model_lists]>();
const { readDb: mockReadDb } = jest.requireMock<{
  readDb: {
    select: jest.Mock<
      { from: typeof mockFrom },
      [fields: { models: typeof direct_byok_model_lists.models }]
    >;
  };
}>('@kilocode/web-shared/lib/drizzle');
const mockReplicaSelect = mockReadDb.select;
const ttl = 600_000;

function model(id: string, overrides: Partial<DirectByokModel> = {}): DirectByokModel {
  return { id, name: id, context_length: 4096, max_completion_tokens: 1024, ...overrides };
}

const failures = [
  { name: 'malformed JSONB', failure: [model('valid'), { id: 'invalid' }] },
  { name: 'null JSONB', failure: null },
  { name: 'replica read error', failure: new Error('replica unavailable') },
];
let now: number;
let getModels: ReturnType<typeof cachedDirectByokModelList>;

function failNextRead(failure: unknown) {
  if (failure instanceof Error) {
    mockLimit.mockRejectedValueOnce(failure);
  } else {
    mockLimit.mockResolvedValueOnce([{ models: failure }]);
  }
}

function expectProviderReads(...providerIds: string[]) {
  expect(mockReplicaSelect.mock.calls).toEqual(
    providerIds.map(() => [{ models: direct_byok_model_lists.models }])
  );
  expect(mockFrom.mock.calls).toEqual(providerIds.map(() => [direct_byok_model_lists]));
  expect(mockLimit.mock.calls).toEqual(providerIds.map(() => [1]));
  expect(mockWhere.mock.calls.map(([condition]) => new PgDialect().sqlToQuery(condition))).toEqual(
    providerIds.map(providerId =>
      expect.objectContaining({
        sql: '"direct_byok_model_lists"."provider_id" = $1',
        params: [providerId],
      })
    )
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  now = 1_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  mockLimit.mockResolvedValue([]);
  batchRows = [];
  mockWhere.mockImplementation(() =>
    Object.assign(Promise.resolve(batchRows), { limit: mockLimit })
  );
  mockFrom.mockReturnValue({ where: mockWhere });
  mockReplicaSelect.mockReturnValue({ from: mockFrom });
  getModels = cachedDirectByokModelList('chutes-byok');
});

afterEach(() => {
  jest.restoreAllMocks();
  expect(db.select).not.toHaveBeenCalled();
  expect(redisClient.get).not.toHaveBeenCalled();
});

describe('cachedDirectByokModelList', () => {
  test.each([
    { name: 'missing row', rows: [] },
    { name: 'empty list', rows: [{ models: [] }] },
  ])('returns no models for a $name using only the replica', async ({ rows }) => {
    mockLimit.mockResolvedValueOnce(rows);

    const result = await getModels();

    expect(result).toStrictEqual([]);
    now += ttl - 1;
    await expect(getModels()).resolves.toBe(result);
    expectProviderReads('chutes-byok');
  });

  test('returns only synced models with their metadata and order unchanged', async () => {
    const synced = [
      model('beta', {
        name: 'Synced beta',
        context_length: 9999,
        max_completion_tokens: 8888,
        flags: ['vision', 'reasoning'],
        reasoning_options: [{ type: 'effort', values: ['low'] }],
        catalog_model_id: 'vendor/beta',
      }),
      model('alpha', { reasoning_options: [], catalog_model_id: 'vendor/alpha' }),
    ];
    const originalSynced = structuredClone(synced);
    mockLimit.mockResolvedValueOnce([{ models: synced }]);

    await expect(getModels()).resolves.toStrictEqual(synced);
    expect(synced).toEqual(originalSynced);
    expectProviderReads('chutes-byok');
  });

  test.each(failures)(
    'falls back on cold $name and refreshes after the backoff',
    async ({ failure }) => {
      failNextRead(failure);

      const fallback = await getModels();
      expect(fallback).toStrictEqual([]);
      expectProviderReads('chutes-byok');

      now += failureBackoffMs - 1;
      await expect(getModels()).resolves.toBe(fallback);
      expectProviderReads('chutes-byok');

      now += 1;

      mockLimit.mockResolvedValueOnce([{ models: [model('recovered')] }]);
      const recovered = await getModels();
      expect(recovered).toStrictEqual([model('recovered')]);
      await expect(getModels()).resolves.toBe(recovered);
      expectProviderReads('chutes-byok', 'chutes-byok');
    }
  );

  test.each(failures)(
    'retains last-good on warm $name and refreshes after the backoff',
    async ({ failure }) => {
      mockLimit.mockResolvedValueOnce([{ models: [model('last-good')] }]);
      const lastGood = await getModels();
      expect(lastGood.map(entry => entry.id)).toEqual(['last-good']);

      now += ttl - 1;
      await expect(getModels()).resolves.toBe(lastGood);
      expectProviderReads('chutes-byok');

      now += 1;
      failNextRead(failure);
      await expect(getModels()).resolves.toBe(lastGood);
      expectProviderReads('chutes-byok', 'chutes-byok');

      now += failureBackoffMs - 1;
      await expect(getModels()).resolves.toBe(lastGood);
      expectProviderReads('chutes-byok', 'chutes-byok');

      now += 1;

      mockLimit.mockResolvedValueOnce([{ models: [model('recovered')] }]);
      const recovered = await getModels();
      expect(recovered.map(entry => entry.id)).toEqual(['recovered']);
      expect(recovered).not.toBe(lastGood);
      expectProviderReads('chutes-byok', 'chutes-byok', 'chutes-byok');

      now += ttl - 1;
      await expect(getModels()).resolves.toBe(recovered);
      expectProviderReads('chutes-byok', 'chutes-byok', 'chutes-byok');
      now += 1;
      mockLimit.mockResolvedValueOnce([{ models: [model('refreshed')] }]);
      expect((await getModels()).map(entry => entry.id)).toEqual(['refreshed']);
      expectProviderReads('chutes-byok', 'chutes-byok', 'chutes-byok', 'chutes-byok');
    }
  );

  test('clears inFlight when a refresh rejects so later reads retry', async () => {
    mockLimit.mockRejectedValueOnce(new Error('replica unavailable'));
    mockWarnExceptInTest.mockImplementationOnce(() => {
      throw new Error('warn failed');
    });

    await expect(getModels()).rejects.toThrow('warn failed');
    expect(mockWarnExceptInTest).toHaveBeenCalledTimes(1);

    mockLimit.mockResolvedValueOnce([{ models: [model('recovered')] }]);
    await expect(getModels()).resolves.toStrictEqual([model('recovered')]);
    expectProviderReads('chutes-byok', 'chutes-byok');
  });

  test('derives a stale failure fallback from its own generation snapshot', async () => {
    mockLimit.mockResolvedValueOnce([{ models: [model('old')] }]);
    await expect(getModels()).resolves.toStrictEqual([model('old')]);

    now += ttl;
    let rejectStale: (error: unknown) => void = () => {};
    const staleRead = new Promise<{ models: unknown }[]>((_, reject) => {
      rejectStale = reject;
    });
    mockLimit.mockImplementationOnce(() => staleRead);
    const stale = getModels();

    invalidateDirectByokModelLists();
    mockLimit.mockResolvedValueOnce([{ models: [model('new')] }]);
    await expect(getModels()).resolves.toStrictEqual([model('new')]);

    rejectStale(new Error('stale read failed'));
    await expect(stale).resolves.toStrictEqual([model('old')]);
    await expect(getModels()).resolves.toStrictEqual([model('new')]);
    expectProviderReads('chutes-byok', 'chutes-byok', 'chutes-byok');
  });

  test('isolates provider predicates, cached models, expiry and stale fallback', async () => {
    const getSynthetic = cachedDirectByokModelList('synthetic');
    mockLimit.mockResolvedValueOnce([{ models: [model('shared', { name: 'Chutes model' })] }]);
    const chutes = await getModels();
    expect(chutes.map(entry => entry.name)).toEqual(['Chutes model']);

    now += 100;
    mockLimit.mockResolvedValueOnce([{ models: [model('shared', { name: 'Synthetic model' })] }]);
    const synthetic = await getSynthetic();
    expect(synthetic.map(entry => entry.name)).toEqual(['Synthetic model']);
    await expect(getModels()).resolves.toBe(chutes);
    expectProviderReads('chutes-byok', 'synthetic');

    now += ttl - 100;
    mockLimit.mockRejectedValueOnce(new Error('chutes read failed'));
    await expect(getModels()).resolves.toBe(chutes);
    await expect(getSynthetic()).resolves.toBe(synthetic);
    expectProviderReads('chutes-byok', 'synthetic', 'chutes-byok');

    now += failureBackoffMs - 1;
    mockLimit.mockResolvedValueOnce([{ models: [model('shared', { name: 'Synthetic model' })] }]);
    const syntheticRefreshed = await getSynthetic();
    expect(syntheticRefreshed.map(entry => entry.name)).toEqual(['Synthetic model']);
    await expect(getModels()).resolves.toBe(chutes);
    expectProviderReads('chutes-byok', 'synthetic', 'chutes-byok', 'synthetic');

    now += 1;

    mockLimit.mockResolvedValueOnce([{ models: [model('recovered')] }]);
    expect((await getModels()).map(entry => entry.id)).toEqual(['recovered']);
    await expect(getSynthetic()).resolves.toBe(syntheticRefreshed);
    expectProviderReads('chutes-byok', 'synthetic', 'chutes-byok', 'synthetic', 'chutes-byok');
  });
});

describe('preloadDirectByokModelLists', () => {
  function getters(...providerIds: Array<'chutes-byok' | 'synthetic'>) {
    return providerIds.map(providerId => ({ models: cachedDirectByokModelList(providerId) }));
  }

  function batchWhereQuery(callIndex = -1) {
    const index = callIndex < 0 ? mockWhere.mock.calls.length - 1 : callIndex;
    const call = mockWhere.mock.calls[index];
    if (!call) throw new Error('expected a where call');
    return new PgDialect().sqlToQuery(call[0]);
  }

  test('loads every cold provider with a single replica query and serves them from cache', async () => {
    const providers = getters('chutes-byok', 'synthetic');
    batchRows = [
      { provider_id: 'chutes-byok', models: [model('chutes-model')] },
      { provider_id: 'synthetic', models: [model('synthetic-model')] },
    ];

    await preloadDirectByokModelLists(providers);

    expect(mockReplicaSelect).toHaveBeenCalledTimes(1);
    expect(mockLimit).not.toHaveBeenCalled();
    expect(batchWhereQuery()).toMatchObject({
      sql: '"direct_byok_model_lists"."provider_id" in ($1, $2)',
      params: ['chutes-byok', 'synthetic'],
    });

    await expect(providers[0].models()).resolves.toStrictEqual([model('chutes-model')]);
    await expect(providers[1].models()).resolves.toStrictEqual([model('synthetic-model')]);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(1);

    await preloadDirectByokModelLists(providers);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(1);
  });

  test('queries only the uncached providers during a partial cache hit', async () => {
    mockLimit.mockResolvedValueOnce([{ models: [model('chutes-model')] }]);
    await expect(getModels()).resolves.toStrictEqual([model('chutes-model')]);
    const readsBefore = mockReplicaSelect.mock.calls.length;
    batchRows = [{ provider_id: 'synthetic', models: [model('synthetic-model')] }];

    await preloadDirectByokModelLists([{ models: getModels }, ...getters('synthetic')]);

    expect(mockReplicaSelect).toHaveBeenCalledTimes(readsBefore + 1);
    expect(batchWhereQuery()).toMatchObject({
      sql: '"direct_byok_model_lists"."provider_id" in ($1)',
      params: ['synthetic'],
    });
    await expect(getModels()).resolves.toStrictEqual([model('chutes-model')]);
  });

  test('shares one in-flight batch with concurrent preloads and getter calls', async () => {
    const providers = getters('chutes-byok', 'synthetic');
    batchRows = [
      { provider_id: 'chutes-byok', models: [model('chutes-model')] },
      { provider_id: 'synthetic', models: [model('synthetic-model')] },
    ];

    await Promise.all([
      preloadDirectByokModelLists(providers),
      preloadDirectByokModelLists(providers),
      providers[1].models(),
    ]);

    expect(mockReplicaSelect).toHaveBeenCalledTimes(1);
    await expect(providers[0].models()).resolves.toStrictEqual([model('chutes-model')]);
    await expect(providers[1].models()).resolves.toStrictEqual([model('synthetic-model')]);
  });

  test('isolates malformed JSONB to its provider and backs off only that provider', async () => {
    const providers = getters('chutes-byok', 'synthetic');
    batchRows = [
      { provider_id: 'chutes-byok', models: [model('chutes-model')] },
      { provider_id: 'synthetic', models: [{ id: 'invalid' }] },
    ];

    await preloadDirectByokModelLists(providers);

    await expect(providers[0].models()).resolves.toStrictEqual([model('chutes-model')]);
    await expect(providers[1].models()).resolves.toStrictEqual([]);

    now += failureBackoffMs;
    batchRows = [{ provider_id: 'synthetic', models: [model('recovered')] }];
    await preloadDirectByokModelLists(providers);

    expect(mockReplicaSelect).toHaveBeenCalledTimes(2);
    expect(batchWhereQuery()).toMatchObject({
      sql: '"direct_byok_model_lists"."provider_id" in ($1)',
      params: ['synthetic'],
    });
    await expect(providers[0].models()).resolves.toStrictEqual([model('chutes-model')]);
    await expect(providers[1].models()).resolves.toStrictEqual([model('recovered')]);
  });

  test('backs off a failed batch and retries after the failure window', async () => {
    const providers = getters('chutes-byok', 'synthetic');
    mockWhere.mockImplementationOnce(() =>
      Object.assign(Promise.reject(new Error('replica unavailable')), { limit: mockLimit })
    );

    await preloadDirectByokModelLists(providers);
    await expect(providers[0].models()).resolves.toStrictEqual([]);
    await expect(providers[1].models()).resolves.toStrictEqual([]);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(1);

    await preloadDirectByokModelLists(providers);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(1);

    now += failureBackoffMs;
    batchRows = [
      { provider_id: 'chutes-byok', models: [model('chutes-model')] },
      { provider_id: 'synthetic', models: [model('synthetic-model')] },
    ];
    await preloadDirectByokModelLists(providers);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(2);
    await expect(providers[0].models()).resolves.toStrictEqual([model('chutes-model')]);
    await expect(providers[1].models()).resolves.toStrictEqual([model('synthetic-model')]);
  });

  test('invalidates cached lists explicitly', async () => {
    const providers = getters('chutes-byok', 'synthetic');
    batchRows = [
      { provider_id: 'chutes-byok', models: [model('old')] },
      { provider_id: 'synthetic', models: [model('old')] },
    ];
    await preloadDirectByokModelLists(providers);

    invalidateDirectByokModelLists();
    batchRows = [
      { provider_id: 'chutes-byok', models: [model('new')] },
      { provider_id: 'synthetic', models: [model('new')] },
    ];
    await preloadDirectByokModelLists(providers);

    expect(mockReplicaSelect).toHaveBeenCalledTimes(2);
    await expect(providers[0].models()).resolves.toStrictEqual([model('new')]);
    await expect(providers[1].models()).resolves.toStrictEqual([model('new')]);
  });

  test('backs off a cold provider whose batch row has null JSONB', async () => {
    const providers = getters('chutes-byok');
    batchRows = [{ provider_id: 'chutes-byok', models: null }];

    await preloadDirectByokModelLists(providers);
    await expect(providers[0].models()).resolves.toStrictEqual([]);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(1);

    now += failureBackoffMs - 1;
    await preloadDirectByokModelLists(providers);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(1);

    now += 1;
    batchRows = [{ provider_id: 'chutes-byok', models: [model('recovered')] }];
    await preloadDirectByokModelLists(providers);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(2);
    await expect(providers[0].models()).resolves.toStrictEqual([model('recovered')]);
  });

  test('keeps last-known-good models when a warm batch row has null JSONB', async () => {
    const providers = getters('chutes-byok');
    batchRows = [{ provider_id: 'chutes-byok', models: [model('cached')] }];
    await preloadDirectByokModelLists(providers);
    await expect(providers[0].models()).resolves.toStrictEqual([model('cached')]);

    now += ttl;
    batchRows = [{ provider_id: 'chutes-byok', models: null }];
    await preloadDirectByokModelLists(providers);
    await expect(providers[0].models()).resolves.toStrictEqual([model('cached')]);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(2);

    now += failureBackoffMs;
    batchRows = [{ provider_id: 'chutes-byok', models: [model('recovered')] }];
    await preloadDirectByokModelLists(providers);
    expect(mockReplicaSelect).toHaveBeenCalledTimes(3);
    await expect(providers[0].models()).resolves.toStrictEqual([model('recovered')]);
  });
});
