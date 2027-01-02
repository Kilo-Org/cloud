import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  clearModelCapabilitiesCache,
  getModelCapabilities,
  invalidateModelCapabilitiesCache,
} from './model-capabilities';
import { clearRoutingTableCache } from './routing-table';
import type * as RoutingTableModule from './routing-table';
import type * as DbModule from '@kilocode/db';
import type { RoutingTable } from '@kilocode/auto-routing-contracts';

const getWorkerDb = vi.hoisted(() => vi.fn());
const dbSelect = vi.hoisted(() => vi.fn());
const dbFrom = vi.hoisted(() => vi.fn());
const dbWhere = vi.hoisted(() => vi.fn());
const mockGetRoutingTable = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/db', async importOriginal => {
  const actual = await importOriginal<typeof DbModule>();
  return { ...actual, getWorkerDb };
});

vi.mock('./routing-table', async importOriginal => {
  const actual = await importOriginal<typeof RoutingTableModule>();
  return { ...actual, getRoutingTable: mockGetRoutingTable };
});

const SAMPLE_ROUTING_TABLE: RoutingTable = {
  version: 'bench-1',
  generatedAt: '2026-06-12T00:00:00.000Z',
  minAccuracy: 0.7,
  switchCostFactor: 3,
  bestAccuracySwitchThreshold: 0.05,
  source: 'benchmark',
  routes: {
    'implementation/code_generation': [
      { model: 'a/chat', accuracy: 0.9, avgCostUsd: 0.001, meetsThreshold: true },
      { model: 'b/chat', accuracy: 0.85, avgCostUsd: 0.002, meetsThreshold: true },
    ],
  },
};

const EMPTY_ROUTING_TABLE: RoutingTable = { ...SAMPLE_ROUTING_TABLE, routes: {} };

const SLOT_COUNT = 2_048;

function slotKeyFor(modelId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < modelId.length; i++) {
    hash ^= modelId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `model_capabilities_v3_slot_${(hash >>> 0) % SLOT_COUNT}`;
}

function seedSlot(
  store: Map<string, string>,
  metadata: Map<string, unknown>,
  modelId: string,
  row: Record<string, unknown>,
  writtenAt?: number
): void {
  const key = slotKeyFor(modelId);
  store.set(key, JSON.stringify({ modelId, row }));
  if (writtenAt !== undefined) metadata.set(key, { writtenAt });
}

function queriedModelIds(condition: unknown): string[] {
  const dialect = new PgDialect();
  return dialect.sqlToQuery(condition as never).params.map(String);
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

// Stateful KV double supporting the single-key and bulk overloads used by
// the read-through cache and the slot layout.
function makeKv(initial?: Record<string, string>): {
  kv: KVNamespace;
  store: Map<string, string>;
  metadata: Map<string, unknown>;
  put: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
} {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  const metadata = new Map<string, unknown>();
  const put = vi.fn(async (key: string, value: string, options?: KVNamespacePutOptions) => {
    store.set(key, value);
    metadata.set(key, options?.metadata ?? null);
  });
  const remove = vi.fn(async (key: string) => {
    store.delete(key);
    metadata.delete(key);
  });
  const getWithMetadata = vi.fn(async (key: string | string[]) => {
    if (Array.isArray(key)) {
      const out = new Map<string, { value: string | null; metadata: unknown }>();
      for (const k of key) {
        out.set(k, { value: store.get(k) ?? null, metadata: metadata.get(k) ?? null });
      }
      return out;
    }
    return { value: store.get(key) ?? null, metadata: metadata.get(key) ?? null };
  });
  const kv = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    getWithMetadata,
    put,
    delete: remove,
  } as unknown as KVNamespace;
  return { kv, store, metadata, put, remove };
}

function makeEnv(kv: KVNamespace): Env {
  return {
    AUTO_ROUTING_CONFIG: kv,
    HYPERDRIVE: { connectionString: 'postgres://worker' } as Hyperdrive,
    BENCHMARK_SERVICE: {
      fetch: vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          table: SAMPLE_ROUTING_TABLE,
          publishedAt: SAMPLE_ROUTING_TABLE.generatedAt,
        }),
      })),
    } as unknown as Fetcher,
    INTERNAL_API_SECRET_PROD: { get: async () => 'secret' } as unknown as SecretsStoreSecret,
  } as unknown as Env;
}

function dbRow(
  openrouterId: string,
  inputModalities: string[],
  contextLength: number | null,
  isActive: boolean | null = true
): {
  openrouterId: string;
  inputModalities: string[];
  contextLength: number | null;
  isActive: boolean | null;
} {
  return { openrouterId, inputModalities, contextLength, isActive };
}

afterEach(() => {
  clearModelCapabilitiesCache();
  clearRoutingTableCache();
  vi.useRealTimers();
});

beforeEach(() => {
  getWorkerDb.mockReset();
  getWorkerDb.mockReturnValue({ select: dbSelect });
  dbSelect.mockReset();
  dbSelect.mockReturnValue({ from: dbFrom });
  dbFrom.mockReset();
  dbFrom.mockReturnValue({ where: dbWhere });
  dbWhere.mockReset();
  dbWhere.mockImplementation(() => Promise.resolve([]));
  mockGetRoutingTable.mockReset();
  mockGetRoutingTable.mockResolvedValue(SAMPLE_ROUTING_TABLE);
});

describe('getModelCapabilities', () => {
  it.each([undefined, 'efficient', 'frontier'] as const)(
    'loads capabilities from the selected router table on a cold cache (%s)',
    async requestedRouter => {
      const router = requestedRouter ?? 'efficient';
      const model = `${router}/image-model`;
      const table: RoutingTable = {
        ...SAMPLE_ROUTING_TABLE,
        routes: {
          'implementation/code_generation': [
            { model, accuracy: 1, avgCostUsd: 0.01, meetsThreshold: true },
          ],
        },
      };
      mockGetRoutingTable.mockImplementation(async (_env, selectedRouter) =>
        selectedRouter === router ? table : null
      );
      dbWhere.mockResolvedValue([dbRow(model, ['image', 'file'], 32768)]);
      const { kv } = makeKv();
      const env = makeEnv(kv);
      const result = await getModelCapabilities(env, { router: requestedRouter });
      expect(result.get(model)?.inputModalities).toEqual(new Set(['image', 'file']));
      expect(mockGetRoutingTable).toHaveBeenCalledTimes(1);
      expect(
        mockGetRoutingTable.mock.calls.every(
          ([calledEnv, selectedRouter]) => calledEnv === env && selectedRouter === router
        )
      ).toBe(true);
      expect(dbWhere).toHaveBeenCalledTimes(1);
    }
  );

  it('fills frontier-only capabilities when the shared isolate cache was warmed by efficient', async () => {
    const frontierTable: RoutingTable = {
      ...SAMPLE_ROUTING_TABLE,
      routes: {
        'implementation/code_generation': [
          { model: 'frontier/image-model', accuracy: 1, avgCostUsd: 0.01, meetsThreshold: true },
        ],
      },
    };
    mockGetRoutingTable.mockImplementation(async (_env, router) =>
      router === 'frontier' ? frontierTable : SAMPLE_ROUTING_TABLE
    );
    dbWhere.mockImplementation(async (condition: unknown) => {
      const ids = queriedModelIds(condition);
      if (ids.includes('a/chat')) {
        return [dbRow('a/chat', ['image'], 8192), dbRow('b/chat', ['text'], 16384)];
      }
      return [dbRow('frontier/image-model', ['image', 'file'], 32768)];
    });
    const { kv } = makeKv();
    const env = makeEnv(kv);
    await getModelCapabilities(env);
    const result = await getModelCapabilities(env, { router: 'frontier' });
    expect(result.get('frontier/image-model')?.inputModalities.has('image')).toBe(true);
    expect(result.get('frontier/image-model')?.inputModalities.has('file')).toBe(true);
    expect(mockGetRoutingTable).toHaveBeenLastCalledWith(env, 'frontier', undefined);
    expect(dbWhere).toHaveBeenCalledTimes(2);
  });

  it('reuses a provided routing table without calling getRoutingTable', async () => {
    dbWhere.mockResolvedValue([dbRow('a/chat', ['image'], 8192)]);
    const { kv } = makeKv();
    const env = makeEnv(kv);

    const fromValue = await getModelCapabilities(env, { routingTable: SAMPLE_ROUTING_TABLE });
    expect(fromValue.get('a/chat')?.inputModalities.has('image')).toBe(true);
    expect(mockGetRoutingTable).not.toHaveBeenCalled();

    clearModelCapabilitiesCache();
    const fromPromise = await getModelCapabilities(env, {
      routingTable: Promise.resolve(SAMPLE_ROUTING_TABLE),
    });
    expect(fromPromise.get('a/chat')?.inputModalities.has('image')).toBe(true);
    expect(mockGetRoutingTable).not.toHaveBeenCalled();

    clearModelCapabilitiesCache();
    const fromNull = await getModelCapabilities(env, { routingTable: null });
    expect(fromNull.size).toBe(0);
    expect(mockGetRoutingTable).not.toHaveBeenCalled();
  });

  it('skips re-scanning routes for an already-verified routing table on warm hits', async () => {
    const { kv, store, metadata } = makeKv();
    for (const id of ['a/chat', 'b/chat']) {
      seedSlot(store, metadata, id, {
        inputModalities: ['text'],
        contextLength: 8192,
        isActive: true,
      });
    }
    const env = makeEnv(kv);
    let routeReads = 0;
    const routes = SAMPLE_ROUTING_TABLE.routes;
    const table = { ...SAMPLE_ROUTING_TABLE } as RoutingTable;
    Object.defineProperty(table, 'routes', {
      enumerable: true,
      get() {
        routeReads += 1;
        return routes;
      },
    });

    const first = await getModelCapabilities(env, { routingTable: table });
    expect(first.size).toBe(2);
    expect(routeReads).toBe(1);

    const second = await getModelCapabilities(env, { routingTable: table });
    expect(second).toBe(first);
    expect(routeReads).toBe(1);
    expect(kv.getWithMetadata).toHaveBeenCalledTimes(1);
  });

  it('folds image_url to image in the capability set', async () => {
    dbWhere.mockResolvedValue([dbRow('a/chat', ['image_url'], 8192)]);
    const { kv } = makeKv();
    const result = await getModelCapabilities(makeEnv(kv));
    expect(result.get('a/chat')?.inputModalities.has('image')).toBe(true);
    expect(result.get('a/chat')?.inputModalities.has('image_url')).toBe(false);
    expect(result.get('a/chat')?.contextLength).toBe(8192);
  });

  it('folds confirmed real input modalities to their canonical forms', async () => {
    dbWhere.mockResolvedValue([dbRow('doc/chat', ['image_url', 'file'], 32768)]);
    const { kv } = makeKv();
    const result = await getModelCapabilities(makeEnv(kv), {
      routingTable: {
        ...SAMPLE_ROUTING_TABLE,
        routes: {
          'implementation/code_generation': [
            { model: 'doc/chat', accuracy: 1, avgCostUsd: 0.001, meetsThreshold: true },
          ],
        },
      },
    });
    const set = result.get('doc/chat')?.inputModalities;
    expect(set?.has('image')).toBe(true);
    expect(set?.has('file')).toBe(true);
    expect(set?.has('image_url')).toBe(false);
  });

  it('treats null input_modalities as an empty modality set, not a failure', async () => {
    dbWhere.mockResolvedValue([dbRow('a/chat', null as unknown as string[], 4096)]);
    const { kv } = makeKv();
    const result = await getModelCapabilities(makeEnv(kv));
    expect(result.get('a/chat')?.inputModalities.size).toBe(0);
    expect(result.get('a/chat')?.contextLength).toBe(4096);
  });

  it('caches results in KV slots and avoids a second DB read on subsequent calls', async () => {
    dbWhere.mockResolvedValue([dbRow('a/chat', ['image'], 8192), dbRow('b/chat', ['text'], 16384)]);
    const { kv } = makeKv();
    const env = makeEnv(kv);
    const first = await getModelCapabilities(env);
    const second = await getModelCapabilities(env);
    expect(first.get('a/chat')?.inputModalities.has('image')).toBe(true);
    expect(second.get('a/chat')?.inputModalities.has('image')).toBe(true);
    expect(dbWhere).toHaveBeenCalledTimes(1);
  });

  it('reads only the slots needed by the routing table without touching the legacy union', async () => {
    const { kv, store, metadata } = makeKv();
    store.set(
      'model_capabilities_v2',
      JSON.stringify({
        'a/chat': { inputModalities: ['text'], contextLength: 1, isActive: true },
        'unrelated/model': { inputModalities: ['text'], contextLength: 2, isActive: true },
      })
    );
    seedSlot(store, metadata, 'a/chat', {
      inputModalities: ['image'],
      contextLength: 8192,
      isActive: true,
    });
    seedSlot(store, metadata, 'b/chat', {
      inputModalities: ['text'],
      contextLength: 16384,
      isActive: true,
    });
    const env = makeEnv(kv);
    const result = await getModelCapabilities(env);
    expect(result.get('a/chat')?.inputModalities.has('image')).toBe(true);
    expect(result.get('b/chat')?.contextLength).toBe(16384);
    expect(dbWhere).not.toHaveBeenCalled();
    // Only the two slot keys and their invalidation markers were read in one
    // bulk call; legacy was not read because no requested slot was missing.
    const getWithMetadata = kv.getWithMetadata as ReturnType<typeof vi.fn>;
    expect(getWithMetadata).toHaveBeenCalledTimes(1);
    const [keys] = getWithMetadata.mock.calls[0] as [string[]];
    expect([...keys].sort()).toEqual(
      [
        slotKeyFor('a/chat'),
        slotKeyFor('b/chat'),
        'model_capabilities_v3_invalidated_a/chat',
        'model_capabilities_v3_invalidated_b/chat',
      ].sort()
    );
  });

  it('writes one KV slot per queried row on a true miss with the configured TTL', async () => {
    dbWhere.mockResolvedValue([dbRow('a/chat', ['image'], 8192)]);
    const { kv, put } = makeKv();
    await getModelCapabilities(makeEnv(kv));
    expect(put).toHaveBeenCalledWith(slotKeyFor('a/chat'), expect.stringContaining('"a/chat"'), {
      expirationTtl: 3600,
      metadata: { writtenAt: expect.any(Number) },
    });
  });

  it('propagates the lookup error and does NOT write to KV when the DB throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { kv, put } = makeKv();
    dbWhere.mockRejectedValue(new Error('db down'));
    try {
      await expect(getModelCapabilities(makeEnv(kv))).rejects.toThrow('db down');
      expect(put).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects promptly when the underlying load exceeds the sub-budget (named timing test)', async () => {
    vi.useFakeTimers();
    try {
      dbWhere.mockImplementation(() => new Promise(() => {}) as unknown as Promise<unknown>);
      const { kv } = makeKv();
      const resultP = getModelCapabilities(makeEnv(kv));
      const rejection = expect(resultP).rejects.toThrow('capability lookup budget exceeded');
      await vi.advanceTimersByTimeAsync(600);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('attaches a no-op swallow to the slow promise so no unhandled rejection escapes', async () => {
    vi.useFakeTimers();
    const captured: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      captured.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectDb: (err: unknown) => void = () => {};
      dbWhere.mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectDb = reject;
          }) as unknown as Promise<unknown>
      );
      const { kv } = makeKv();
      const resultP = getModelCapabilities(makeEnv(kv));
      const rejection = expect(resultP).rejects.toThrow('capability lookup budget exceeded');
      await vi.advanceTimersByTimeAsync(600);
      await rejection;

      rejectDb(new Error('db failed after budget fired'));
      await Promise.resolve();
      await Promise.resolve();
      expect(captured).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });

  it('rejects promptly when the routing table fetch exceeds the sub-budget', async () => {
    vi.useFakeTimers();
    try {
      mockGetRoutingTable.mockImplementation(
        () => new Promise(() => {}) as Promise<RoutingTable | null>
      );
      const { kv } = makeKv();
      const resultP = getModelCapabilities(makeEnv(kv));
      const rejection = expect(resultP).rejects.toThrow('capability lookup budget exceeded');
      await vi.advanceTimersByTimeAsync(600);
      await rejection;
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not leak an unhandled rejection when the routing table fetch rejects after the budget', async () => {
    vi.useFakeTimers();
    const captured: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      captured.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectRoutingTable: (err: unknown) => void = () => {};
      mockGetRoutingTable.mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectRoutingTable = reject;
          }) as Promise<RoutingTable | null>
      );
      const { kv } = makeKv();
      const resultP = getModelCapabilities(makeEnv(kv));
      const rejection = expect(resultP).rejects.toThrow('capability lookup budget exceeded');
      await vi.advanceTimersByTimeAsync(600);
      await rejection;

      rejectRoutingTable(new Error('routing table failed after budget fired'));
      await Promise.resolve();
      await Promise.resolve();
      expect(captured).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });

  it('overlaps two distinct slot fills, clears isolate memory, and serves both from KV without another DB query', async () => {
    const fills = new Map<
      string,
      {
        promise: Promise<Array<ReturnType<typeof dbRow>>>;
        resolve: (value: Array<ReturnType<typeof dbRow>>) => void;
        reject: (error: unknown) => void;
      }
    >();
    fills.set('pool/a', deferred());
    fills.set('pool/b', deferred());
    dbWhere.mockImplementation((condition: unknown) => {
      const ids = queriedModelIds(condition);
      const pending = fills.get(ids[0] ?? '');
      if (!pending) throw new Error(`unexpected ids ${ids.join(',')}`);
      return pending.promise;
    });
    const { kv } = makeKv();
    const env = makeEnv(kv);

    const callA = getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    const callB = getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/b'],
    });
    await flushMicrotasks();
    expect(dbWhere).toHaveBeenCalledTimes(2);

    fills.get('pool/a')!.resolve([dbRow('pool/a', ['image'], 111)]);
    fills.get('pool/b')!.resolve([dbRow('pool/b', ['text'], 222)]);
    const [resultA, resultB] = await Promise.all([callA, callB]);
    expect(resultA.get('pool/a')?.contextLength).toBe(111);
    expect(resultB.get('pool/b')?.contextLength).toBe(222);

    // Simulate a fresh isolate: drop all in-memory state, keep KV.
    clearModelCapabilitiesCache();
    const afterA = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    const afterB = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/b'],
    });
    expect(afterA.get('pool/a')?.contextLength).toBe(111);
    expect(afterB.get('pool/b')?.contextLength).toBe(222);
    expect(dbWhere).toHaveBeenCalledTimes(2);
  });

  it('treats a slot collision as a miss and never returns the other model capabilities', async () => {
    let collisionId = '';
    const baseKey = slotKeyFor('collide/0');
    for (let i = 1; i < 100_000; i++) {
      const candidate = `collide/${i}`;
      if (slotKeyFor(candidate) === baseKey) {
        collisionId = candidate;
        break;
      }
    }
    expect(collisionId).not.toBe('');

    dbWhere.mockImplementation(async (condition: unknown) => {
      const ids = queriedModelIds(condition);
      return ids.map(id => dbRow(id, [id === 'collide/0' ? 'image' : 'file'], id.length));
    });
    const { kv } = makeKv();
    const env = makeEnv(kv);

    // Resolve 'collide/0' into its slot.
    const first = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['collide/0'],
    });
    expect(first.get('collide/0')?.contextLength).toBe('collide/0'.length);

    // A colliding id misses that slot, queries the DB, and returns its own data.
    const second = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: [collisionId],
    });
    expect(second.get(collisionId)?.contextLength).toBe(collisionId.length);
    expect(second.get(collisionId)?.inputModalities.has('image')).toBe(false);
    expect(second.get(collisionId)?.inputModalities.has('file')).toBe(true);

    // The collision overwrote the slot; the original id misses again after
    // the in-memory cache is cleared and is re-resolved from the DB.
    clearModelCapabilitiesCache();
    const third = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['collide/0'],
    });
    expect(third.get('collide/0')?.contextLength).toBe('collide/0'.length);
    expect(dbWhere).toHaveBeenCalledTimes(3);
  });

  it('falls back to the read-only legacy union for missing slots and migrates with the original expiry', async () => {
    vi.useFakeTimers();
    try {
      const writtenAt = new Date('2026-08-12T00:00:00.000Z').getTime();
      vi.setSystemTime(writtenAt);
      const { kv, store, metadata, put } = makeKv();
      store.set(
        'model_capabilities_v2',
        JSON.stringify({
          'legacy/vision': { inputModalities: ['image'], contextLength: 65536, isActive: true },
          'unselected/corrupt': { not: 'a row' },
        })
      );
      metadata.set('model_capabilities_v2', { writtenAt });
      const env = makeEnv(kv);
      dbWhere.mockRejectedValue(new Error('legacy row should avoid DB'));

      vi.setSystemTime(writtenAt + 1_800_000);
      const result = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['legacy/vision'],
      });
      expect(result.get('legacy/vision')?.contextLength).toBe(65536);
      expect(dbWhere).not.toHaveBeenCalled();

      const legacyPuts = put.mock.calls.filter(call => call[0] === 'model_capabilities_v2');
      expect(legacyPuts).toEqual([]);
      const slotPut = put.mock.calls.find(call => call[0] === slotKeyFor('legacy/vision'));
      expect(slotPut?.[2]).toEqual({
        expirationTtl: 1800,
        metadata: { writtenAt },
      });

      // Once migrated, clearing isolate memory serves it from the slot even
      // after the legacy key has expired/disappeared.
      clearModelCapabilitiesCache();
      store.delete('model_capabilities_v2');
      const fromSlot = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['legacy/vision'],
      });
      expect(fromSlot.get('legacy/vision')?.contextLength).toBe(65536);
      expect(dbWhere).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not write a slot migration when the legacy row is about to expire', async () => {
    vi.useFakeTimers();
    try {
      const writtenAt = new Date('2026-08-12T00:00:00.000Z').getTime();
      vi.setSystemTime(writtenAt);
      const { kv, store, metadata, put } = makeKv();
      store.set(
        'model_capabilities_v2',
        JSON.stringify({
          'legacy/vision': { inputModalities: ['image'], contextLength: 65536, isActive: true },
        })
      );
      metadata.set('model_capabilities_v2', { writtenAt });
      const env = makeEnv(kv);

      vi.setSystemTime(writtenAt + 3_590_000);
      const result = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['legacy/vision'],
      });
      expect(result.get('legacy/vision')?.contextLength).toBe(65536);
      expect(put).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches legacy absence across slot misses for the in-memory TTL', async () => {
    const { kv } = makeKv();
    const env = makeEnv(kv);
    dbWhere.mockImplementation(async (condition: unknown) =>
      queriedModelIds(condition).map(id => dbRow(id, ['text'], 123))
    );
    const legacyReads = () =>
      (kv.getWithMetadata as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([key]) => key === 'model_capabilities_v2'
      ).length;

    const first = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    expect(first.get('pool/a')?.contextLength).toBe(123);
    expect(legacyReads()).toBe(1);

    const second = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/b'],
    });
    expect(second.get('pool/b')?.contextLength).toBe(123);
    expect(legacyReads()).toBe(1);
    expect(dbWhere).toHaveBeenCalledTimes(2);
  });

  it('caches parsed legacy rows across slot misses for the in-memory TTL', async () => {
    const { kv, store, metadata } = makeKv();
    store.set(
      'model_capabilities_v2',
      JSON.stringify({
        'legacy/a': { inputModalities: ['image'], contextLength: 111, isActive: true },
        'legacy/b': { inputModalities: ['text'], contextLength: 222, isActive: true },
      })
    );
    metadata.set('model_capabilities_v2', { writtenAt: Date.now() });
    const env = makeEnv(kv);
    dbWhere.mockRejectedValue(new Error('legacy rows should avoid DB'));
    const legacyReads = () =>
      (kv.getWithMetadata as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([key]) => key === 'model_capabilities_v2'
      ).length;

    const first = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['legacy/a'],
    });
    expect(first.get('legacy/a')?.contextLength).toBe(111);
    expect(legacyReads()).toBe(1);

    const second = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['legacy/b'],
    });
    expect(second.get('legacy/b')?.contextLength).toBe(222);
    expect(legacyReads()).toBe(1);
  });

  it('expires local rows without dropping fresh entries', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-08-12T00:00:00.000Z').getTime();
      vi.setSystemTime(start);
      const { kv, store, metadata } = makeKv();
      seedSlot(store, metadata, 'pool/a', {
        inputModalities: ['text'],
        contextLength: 111,
        isActive: true,
      });
      dbWhere.mockResolvedValue([dbRow('pool/b', ['text'], 222)]);
      const env = makeEnv(kv);

      const first = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['pool/a'],
      });
      expect(first.get('pool/a')?.contextLength).toBe(111);

      vi.setSystemTime(start + 30_000);
      const second = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['pool/b'],
      });
      expect(second.get('pool/b')?.contextLength).toBe(222);
      expect(dbWhere).toHaveBeenCalledTimes(1);

      vi.setSystemTime(start + 61_000);
      const third = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['pool/a', 'pool/b'],
      });
      expect(third.get('pool/a')?.contextLength).toBe(111);
      expect(third.get('pool/b')?.contextLength).toBe(222);
      expect(dbWhere).toHaveBeenCalledTimes(1);
      const getWithMetadata = kv.getWithMetadata as ReturnType<typeof vi.fn>;
      const keys = (getWithMetadata.mock.calls.at(-1)?.[0] ?? []) as string[];
      expect(keys.slice().sort()).toEqual(
        [slotKeyFor('pool/a'), 'model_capabilities_v3_invalidated_pool/a'].sort()
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not parse or rewrite the legacy union on ordinary reads once it is gone', async () => {
    const { kv, store, put } = makeKv();
    const env = makeEnv(kv);
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      // The requested slot is missing, the legacy key is absent, and the DB
      // resolves the id into a fresh slot.
      store.delete('model_capabilities_v2');
      dbWhere.mockResolvedValue([dbRow('fresh/model', ['text'], 1234)]);
      const result = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['fresh/model'],
      });
      expect(result.get('fresh/model')?.contextLength).toBe(1234);
      expect(parseSpy).not.toHaveBeenCalled();
      expect(put.mock.calls.every(call => call[0] !== 'model_capabilities_v2')).toBe(true);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('queries an id absent from model_stats once, then serves the slot tombstone', async () => {
    dbWhere.mockResolvedValue([]);
    const { kv, store, metadata } = makeKv();
    seedSlot(store, metadata, 'a/chat', {
      inputModalities: ['text'],
      contextLength: 8192,
      isActive: true,
    });
    const env = makeEnv(kv);

    const first = await getModelCapabilities(env, { additionalModelIds: ['byok/private-model'] });
    expect(first.has('byok/private-model')).toBe(false);
    expect(dbWhere).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get(slotKeyFor('byok/private-model')) as string)).toEqual({
      modelId: 'byok/private-model',
      row: { inputModalities: [], contextLength: null, isActive: null, absent: true },
    });

    clearModelCapabilitiesCache();
    const second = await getModelCapabilities(env, { additionalModelIds: ['byok/private-model'] });
    expect(second.has('byok/private-model')).toBe(false);
    expect(dbWhere).toHaveBeenCalledTimes(1);
  });

  it.each(['constructor', '__proto__'])(
    'resolves and caches a pool id named %s',
    async (poolId: string) => {
      dbWhere.mockResolvedValue([]);
      const { kv } = makeKv();
      const env = makeEnv(kv);

      const first = await getModelCapabilities(env, { additionalModelIds: [poolId] });
      expect(first.has(poolId)).toBe(false);
      expect(dbWhere).toHaveBeenCalledTimes(1);

      clearModelCapabilitiesCache();
      const second = await getModelCapabilities(env, { additionalModelIds: [poolId] });
      expect(second.has(poolId)).toBe(false);
      expect(dbWhere).toHaveBeenCalledTimes(1);
    }
  );

  it('writes a pool id slot so other isolates read it from KV', async () => {
    dbWhere.mockResolvedValue([dbRow('pool/vision', ['image'], 65536)]);
    const { kv, store, metadata } = makeKv();
    for (const id of ['a/chat', 'b/chat']) {
      seedSlot(store, metadata, id, {
        inputModalities: ['text'],
        contextLength: 8192,
        isActive: true,
      });
    }
    const env = makeEnv(kv);

    const first = await getModelCapabilities(env, { additionalModelIds: ['pool/vision'] });
    expect(first.get('pool/vision')?.inputModalities.has('image')).toBe(true);

    clearModelCapabilitiesCache();
    const second = await getModelCapabilities(env, { additionalModelIds: ['pool/vision'] });
    expect(second.get('pool/vision')?.contextLength).toBe(65536);
    expect(second.get('a/chat')?.contextLength).toBe(8192);
    expect(dbWhere).toHaveBeenCalledTimes(1);
  });

  it('hands slot writes to waitUntil when the caller supplies an execution context', async () => {
    dbWhere.mockResolvedValue([dbRow('pool/vision', ['image'], 65536)]);
    const { kv, put } = makeKv();
    const env = makeEnv(kv);
    const pending: Promise<unknown>[] = [];

    await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/vision'],
      waitUntil: promise => pending.push(promise),
    });

    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(put).toHaveBeenCalledWith(
      slotKeyFor('pool/vision'),
      expect.stringContaining('"pool/vision"'),
      { expirationTtl: 3600, metadata: { writtenAt: expect.any(Number) } }
    );
  });

  it('treats a tombstoned slot as unknown capability data, not as an empty capability set', async () => {
    const { kv, store, metadata } = makeKv();
    seedSlot(store, metadata, 'byok/private-model', {
      inputModalities: [],
      contextLength: null,
      isActive: null,
      absent: true,
    });
    const env = makeEnv(kv);
    const result = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['byok/private-model'],
    });
    expect(result.has('byok/private-model')).toBe(false);
    expect(dbWhere).not.toHaveBeenCalled();
  });

  it('does not synthesize capabilities for direct BYOK models', async () => {
    dbWhere.mockResolvedValue([]);
    const { kv } = makeKv();
    const result = await getModelCapabilities(makeEnv(kv), {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['byteplus-coding/bytedance-seed-code'],
    });
    expect(result.has('byteplus-coding/bytedance-seed-code')).toBe(false);
  });

  it('distinguishes an unavailable routing table from a genuinely empty one', async () => {
    const { kv, put } = makeKv();
    const env = makeEnv(kv);
    dbWhere.mockResolvedValue([]);

    // (a) Routing table is unavailable: do not publish any capability slots.
    mockGetRoutingTable.mockResolvedValue(null);
    const first = await getModelCapabilities(env, { additionalModelIds: ['byok/private-model'] });
    expect(first.size).toBe(0);
    expect(put.mock.calls.filter(call => String(call[0]).startsWith('model_capabilities'))).toEqual(
      []
    );

    clearModelCapabilitiesCache();
    const second = await getModelCapabilities(env, { additionalModelIds: ['byok/private-model'] });
    expect(second.size).toBe(0);
    expect(put.mock.calls.filter(call => String(call[0]).startsWith('model_capabilities'))).toEqual(
      []
    );

    // (b) Routing table resolves to zero candidates: real data, so the
    // requested BYOK tombstone slot is written.
    put.mockClear();
    clearModelCapabilitiesCache();
    clearRoutingTableCache();
    mockGetRoutingTable.mockResolvedValue(EMPTY_ROUTING_TABLE);
    const third = await getModelCapabilities(env, { additionalModelIds: ['byok/private-model'] });
    expect(third.size).toBe(0);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]?.[0]).toBe(slotKeyFor('byok/private-model'));
  });

  it('returns an empty map when the routing table is missing entirely', async () => {
    mockGetRoutingTable.mockResolvedValue(null);
    const { kv } = makeKv();
    dbWhere.mockReset();
    const result = await getModelCapabilities(makeEnv(kv));
    expect(result.size).toBe(0);
  });

  it('selects isActive from model_stats and normalizes absent KV isActive to null', async () => {
    dbWhere.mockResolvedValue([
      dbRow('a/chat', ['text'], 8192, true),
      dbRow('b/chat', ['text'], 4096, false),
    ]);
    const { kv } = makeKv();
    const result = await getModelCapabilities(makeEnv(kv));
    expect(result.get('a/chat')?.isActive).toBe(true);
    expect(result.get('b/chat')?.isActive).toBe(false);

    clearModelCapabilitiesCache();
    const second = makeKv();
    seedSlot(second.store, second.metadata, 'a/chat', {
      inputModalities: ['text'],
      contextLength: 8192,
    });
    seedSlot(second.store, second.metadata, 'b/chat', {
      inputModalities: ['text'],
      contextLength: 4096,
      isActive: null,
    });
    const fromKv = await getModelCapabilities(makeEnv(second.kv));
    expect(fromKv.get('a/chat')?.isActive).toBeNull();
    expect(fromKv.get('b/chat')?.isActive).toBeNull();
  });

  it('reuses the pre-materialized map and frozen rows on warm-cache hits', async () => {
    const { kv, store, metadata } = makeKv();
    seedSlot(store, metadata, 'a/chat', {
      inputModalities: ['image_url'],
      contextLength: 8192,
      isActive: true,
    });
    seedSlot(store, metadata, 'b/chat', {
      inputModalities: ['text'],
      contextLength: 16384,
      isActive: false,
    });
    seedSlot(store, metadata, 'constructor', {
      inputModalities: [],
      contextLength: null,
      isActive: null,
      absent: true,
    });
    const env = makeEnv(kv);

    const first = await getModelCapabilities(env);
    const firstRow = first.get('a/chat');
    const firstModalities = firstRow?.inputModalities;
    expect(firstRow).toBeDefined();
    expect(first.has('byok/private-model')).toBe(false);
    expect(first.has('constructor')).toBe(false);
    expect(Object.isFrozen(firstRow)).toBe(true);
    expect(Object.isFrozen(firstModalities)).toBe(true);

    const second = await getModelCapabilities(env, {
      additionalModelIds: ['a/chat', 'constructor'],
    });
    expect(second).toBe(first);
    expect(second.get('a/chat')).toBe(firstRow);
    expect(second.get('a/chat')?.inputModalities).toBe(firstModalities);
    expect(dbWhere).not.toHaveBeenCalled();
    // a/chat and b/chat came from the first bulk read; constructor needed a
    // second slot read because it was not part of the routing table.
    expect(kv.getWithMetadata).toHaveBeenCalledTimes(2);
  });

  it('shallow-copies a partial miss without mutating the cached map or row references', async () => {
    const { kv, store, metadata } = makeKv();
    for (const id of ['a/chat', 'b/chat']) {
      seedSlot(store, metadata, id, {
        inputModalities: ['text'],
        contextLength: 8192,
        isActive: true,
      });
    }
    dbWhere.mockResolvedValue([dbRow('pool/vision', ['image'], 65536)]);
    const env = makeEnv(kv);

    const warm = await getModelCapabilities(env);
    const warmRow = warm.get('a/chat');
    const result = await getModelCapabilities(env, { additionalModelIds: ['pool/vision'] });
    expect(result).not.toBe(warm);
    expect(result.get('a/chat')).toBe(warmRow);
    expect(result.get('pool/vision')?.inputModalities.has('image')).toBe(true);
    expect(Object.isFrozen(result.get('pool/vision'))).toBe(true);
    expect(warm.size).toBe(2);
    expect(warm.has('pool/vision')).toBe(false);
  });

  it('returns the cached map directly when a miss resolves to no rows and still writes the tombstone', async () => {
    dbWhere.mockResolvedValue([]);
    const { kv, store, metadata } = makeKv();
    for (const id of ['a/chat', 'b/chat']) {
      seedSlot(store, metadata, id, {
        inputModalities: ['text'],
        contextLength: 8192,
        isActive: true,
      });
    }
    const env = makeEnv(kv);

    const warm = await getModelCapabilities(env);
    const result = await getModelCapabilities(env, { additionalModelIds: ['byok/private-model'] });
    expect(result).toBe(warm);
    expect(result.has('byok/private-model')).toBe(false);
    expect(dbWhere).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get(slotKeyFor('byok/private-model')) as string)).toMatchObject({
      modelId: 'byok/private-model',
      row: { absent: true },
    });

    const next = await getModelCapabilities(env, { additionalModelIds: ['byok/private-model'] });
    expect(next.has('byok/private-model')).toBe(false);
    expect(dbWhere).toHaveBeenCalledTimes(1);
  });

  it('serves a partially filled cache from memory without another KV read, parse, or DB query', async () => {
    dbWhere.mockResolvedValue([dbRow('pool/vision', ['image'], 65536, true)]);
    const { kv, store, metadata } = makeKv();
    for (const id of ['a/chat', 'b/chat']) {
      seedSlot(store, metadata, id, {
        inputModalities: ['text'],
        contextLength: 8192,
        isActive: true,
      });
    }
    const env = makeEnv(kv);

    const warm = await getModelCapabilities(env);
    const readsAfterWarm = (kv.getWithMetadata as ReturnType<typeof vi.fn>).mock.calls.length;

    const poolIds = ['pool/vision', 'pool/missing', 'constructor', '__proto__'];
    const filled = await getModelCapabilities(env, { additionalModelIds: poolIds });
    expect(filled.get('pool/vision')?.contextLength).toBe(65536);
    expect(filled.has('pool/missing')).toBe(false);
    expect(dbWhere).toHaveBeenCalledTimes(1);
    const readsAfterFill = (kv.getWithMetadata as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(readsAfterFill).toBeGreaterThan(readsAfterWarm);

    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const reused = await getModelCapabilities(env, { additionalModelIds: poolIds });
      expect(reused.get('pool/vision')?.contextLength).toBe(65536);
      expect(reused.get('pool/vision')).toBe(filled.get('pool/vision'));
      expect(reused.has('pool/missing')).toBe(false);
      expect(reused.has('constructor')).toBe(false);
      expect(reused.has('__proto__')).toBe(false);
      expect(dbWhere).toHaveBeenCalledTimes(1);
      expect((kv.getWithMetadata as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
        readsAfterFill
      );
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }

    expect(warm.size).toBe(2);
    expect(warm.has('pool/vision')).toBe(false);
  });

  it('does not update the in-memory cache when a slot write fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { kv, put, store, metadata } = makeKv();
    for (const id of ['a/chat']) {
      seedSlot(store, metadata, id, {
        inputModalities: ['text'],
        contextLength: 8192,
        isActive: true,
      });
    }
    put.mockRejectedValueOnce(new Error('kv down'));
    dbWhere.mockResolvedValue([dbRow('pool/vision', ['image'], 65536, true)]);
    const env = makeEnv(kv);

    try {
      const first = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['pool/vision'],
      });
      expect(first.get('pool/vision')?.contextLength).toBe(65536);
      expect(dbWhere).toHaveBeenCalledTimes(1);

      const second = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['pool/vision'],
      });
      expect(second.get('pool/vision')?.contextLength).toBe(65536);
      expect(dbWhere).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('reads corrupt slot and legacy rows as misses and recovers from the DB', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { kv, store, metadata } = makeKv();
    store.set(slotKeyFor('a/chat'), '{not json');
    seedSlot(store, metadata, 'b/chat', { inputModalities: 'not-an-array' });
    store.set(
      'model_capabilities_v2',
      JSON.stringify({
        'legacy/model': { inputModalities: ['image'], contextLength: 4096, isActive: true },
      })
    );
    dbWhere.mockImplementation(async (condition: unknown) => {
      const ids = queriedModelIds(condition);
      return ids.map(id => dbRow(id, ['text'], 100));
    });
    const env = makeEnv(kv);

    const result = await getModelCapabilities(env, {
      additionalModelIds: ['legacy/model'],
    });
    expect(result.get('a/chat')?.contextLength).toBe(100);
    expect(result.get('b/chat')?.contextLength).toBe(100);
    expect(result.get('legacy/model')?.contextLength).toBe(4096);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('clears local state and affected slots on explicit invalidation, and cannot repopulate from legacy', async () => {
    const { kv, store, metadata, remove } = makeKv();
    seedSlot(store, metadata, 'pool/a', {
      inputModalities: ['text'],
      contextLength: 1,
      isActive: true,
    });
    seedSlot(store, metadata, 'pool/other', {
      inputModalities: ['text'],
      contextLength: 2,
      isActive: true,
    });
    store.set(
      'model_capabilities_v2',
      JSON.stringify({
        'pool/a': { inputModalities: ['text'], contextLength: 999, isActive: true },
      })
    );
    const env = makeEnv(kv);
    await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });

    await invalidateModelCapabilitiesCache(env, ['pool/a']);
    expect(remove).toHaveBeenCalledWith(slotKeyFor('pool/a'));
    expect(remove).toHaveBeenCalledWith('model_capabilities_v2');
    expect(remove).not.toHaveBeenCalledWith(slotKeyFor('pool/other'));
    expect(store.has(slotKeyFor('pool/a'))).toBe(false);
    expect(store.has(slotKeyFor('pool/other'))).toBe(true);

    // Even if a rolling old writer recreates the legacy blob, this isolate
    // ignores the invalidated id's old row and reads fresh data from the DB.
    store.set(
      'model_capabilities_v2',
      JSON.stringify({
        'pool/a': { inputModalities: ['text'], contextLength: 999, isActive: true },
      })
    );
    dbWhere.mockResolvedValue([dbRow('pool/a', ['image'], 333)]);
    const fresh = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    expect(fresh.get('pool/a')?.contextLength).toBe(333);
    expect(fresh.get('pool/a')?.inputModalities.has('image')).toBe(true);
    expect(dbWhere).toHaveBeenCalledTimes(1);
  });

  it('does not let an in-flight fill resurrect a slot after invalidation', async () => {
    const fill = deferred<ReturnType<typeof dbRow>[]>();
    dbWhere.mockImplementation(() => fill.promise);
    const putGate = deferred<void>();
    const { kv, put, store, metadata } = makeKv();
    put.mockImplementationOnce(
      async (key: string, value: string, options?: KVNamespacePutOptions) => {
        await putGate.promise;
        store.set(key, value);
        metadata.set(key, options?.metadata ?? null);
      }
    );
    const env = makeEnv(kv);

    const pending = getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    await flushMicrotasks();
    expect(dbWhere).toHaveBeenCalledTimes(1);
    fill.resolve([dbRow('pool/a', ['image'], 444)]);
    await flushMicrotasks();
    expect(put).toHaveBeenCalledTimes(1);

    const invalidation = invalidateModelCapabilitiesCache(env, ['pool/a']);
    await flushMicrotasks();
    putGate.resolve();
    const result = await pending;
    expect(result.get('pool/a')?.contextLength).toBe(444);
    await invalidation;
    expect(store.has(slotKeyFor('pool/a'))).toBe(false);

    // The pre-invalidation fetch was not written to the in-memory cache, so
    // the next lookup asks the DB again.
    dbWhere.mockResolvedValue([dbRow('pool/a', ['image'], 555)]);
    const next = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    expect(next.get('pool/a')?.contextLength).toBe(555);
    expect(dbWhere).toHaveBeenCalledTimes(2);
  });

  it('ignores a stale slot written before invalidation while invalidation deletes it', async () => {
    const staleWrittenAt = Date.now() - 10_000;
    const deleteGate = deferred<void>();
    const { kv, store, metadata, remove } = makeKv();
    seedSlot(
      store,
      metadata,
      'pool/a',
      { inputModalities: ['text'], contextLength: 111, isActive: true },
      staleWrittenAt
    );
    remove.mockImplementationOnce(async (key: string) => {
      await deleteGate.promise;
      store.delete(key);
      metadata.delete(key);
    });
    dbWhere.mockResolvedValue([dbRow('pool/a', ['image'], 555)]);
    const env = makeEnv(kv);

    const invalidation = invalidateModelCapabilitiesCache(env, ['pool/a']);
    await flushMicrotasks();
    expect(remove).toHaveBeenCalledWith(slotKeyFor('pool/a'));

    const fresh = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    expect(fresh.get('pool/a')?.contextLength).toBe(555);
    expect(fresh.get('pool/a')?.inputModalities.has('image')).toBe(true);
    expect(dbWhere).toHaveBeenCalledTimes(1);

    deleteGate.resolve();
    await invalidation;
    const next = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    expect(next.get('pool/a')?.contextLength).toBe(555);
    expect(dbWhere).toHaveBeenCalledTimes(1);
  });

  it('ignores a slot written in the same millisecond as invalidation', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-08-12T00:00:00.000Z').getTime();
      vi.setSystemTime(start);
      const deleteGate = deferred<void>();
      const { kv, store, metadata, remove } = makeKv();
      seedSlot(
        store,
        metadata,
        'pool/a',
        { inputModalities: ['text'], contextLength: 111, isActive: true },
        start
      );
      remove.mockImplementationOnce(async (key: string) => {
        await deleteGate.promise;
        store.delete(key);
        metadata.delete(key);
      });
      dbWhere.mockResolvedValue([dbRow('pool/a', ['image'], 555)]);
      const env = makeEnv(kv);

      const invalidation = invalidateModelCapabilitiesCache(env, ['pool/a']);
      await flushMicrotasks();

      const fresh = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['pool/a'],
      });
      expect(fresh.get('pool/a')?.contextLength).toBe(555);
      expect(fresh.get('pool/a')?.inputModalities.has('image')).toBe(true);
      expect(dbWhere).toHaveBeenCalledTimes(1);

      deleteGate.resolve();
      await invalidation;
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects slots without numeric writtenAt metadata after invalidation', async () => {
    const { kv, store, metadata } = makeKv();
    const env = makeEnv(kv);
    await invalidateModelCapabilitiesCache(env, ['pool/a', 'pool/b']);

    seedSlot(store, metadata, 'pool/a', {
      inputModalities: ['text'],
      contextLength: 111,
      isActive: true,
    });
    seedSlot(store, metadata, 'pool/b', {
      inputModalities: ['text'],
      contextLength: 222,
      isActive: true,
    });
    metadata.set(slotKeyFor('pool/b'), { writtenAt: 'not-a-number' });
    dbWhere.mockResolvedValue([dbRow('pool/a', ['image'], 555), dbRow('pool/b', ['image'], 666)]);

    const fresh = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a', 'pool/b'],
    });
    expect(fresh.get('pool/a')?.contextLength).toBe(555);
    expect(fresh.get('pool/b')?.contextLength).toBe(666);
    expect(dbWhere).toHaveBeenCalledTimes(1);
  });

  it('expires invalidated id tracking after the retention window', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-08-12T00:00:00.000Z').getTime();
      vi.setSystemTime(start);
      const { kv, store } = makeKv();
      const env = makeEnv(kv);
      await invalidateModelCapabilitiesCache(env, ['pool/a']);

      store.set(
        'model_capabilities_v2',
        JSON.stringify({
          'pool/a': { inputModalities: ['text'], contextLength: 999, isActive: true },
        })
      );
      dbWhere.mockRejectedValue(new Error('legacy row should be served after retention expires'));
      vi.setSystemTime(start + 2 * 60 * 60 * 1_000 + 1);

      const result = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['pool/a'],
      });
      expect(result.get('pool/a')?.contextLength).toBe(999);
      expect(dbWhere).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps earlier invalidated ids when another id is invalidated', async () => {
    const { kv, store } = makeKv();
    const env = makeEnv(kv);
    await invalidateModelCapabilitiesCache(env, ['pool/a']);
    await invalidateModelCapabilitiesCache(env, ['pool/b']);

    store.set(
      'model_capabilities_v2',
      JSON.stringify({
        'pool/a': { inputModalities: ['text'], contextLength: 999, isActive: true },
      })
    );
    dbWhere.mockResolvedValue([dbRow('pool/a', ['image'], 333)]);
    const fresh = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    expect(fresh.get('pool/a')?.contextLength).toBe(333);
    expect(dbWhere).toHaveBeenCalledTimes(1);
  });

  it('bounds the wait for an in-flight slot write during invalidation', async () => {
    vi.useFakeTimers();
    try {
      const putGate = deferred<void>();
      const { kv, remove } = makeKv();
      const basePut = kv.put as ReturnType<typeof vi.fn>;
      basePut.mockImplementationOnce(async () => {
        await putGate.promise;
      });
      dbWhere.mockResolvedValue([dbRow('pool/a', ['image'], 444)]);
      const env = makeEnv(kv);

      const fill = getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['pool/a'],
      });
      const fillFailure = expect(fill).rejects.toThrow('capability lookup budget exceeded');
      await flushMicrotasks();
      expect(basePut).toHaveBeenCalledTimes(1);

      const invalidation = invalidateModelCapabilitiesCache(env, ['pool/a']);
      await flushMicrotasks();
      expect(remove).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      await invalidation;
      await fillFailure;
      expect(remove).toHaveBeenCalledWith(slotKeyFor('pool/a'));

      putGate.resolve();
      await flushMicrotasks();
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips a stale slot put when a newer fetch for the same id has started', async () => {
    const olderDb = deferred<Array<ReturnType<typeof dbRow>>>();
    const newerDb = deferred<Array<ReturnType<typeof dbRow>>>();
    let dbCall = 0;
    dbWhere.mockImplementation(() => (dbCall++ === 0 ? olderDb.promise : newerDb.promise));
    const { kv, store, put } = makeKv();
    const env = makeEnv(kv);

    const older = getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    await flushMicrotasks();
    expect(dbWhere).toHaveBeenCalledTimes(1);

    const newer = getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    await flushMicrotasks();
    expect(dbWhere).toHaveBeenCalledTimes(2);

    // The newer request resolves and publishes first.
    newerDb.resolve([dbRow('pool/a', ['image'], 222)]);
    const newerResult = await newer;
    expect(newerResult.get('pool/a')?.contextLength).toBe(222);
    expect(put).toHaveBeenCalledTimes(1);

    // The older request resolves later; its slower fill must not overwrite
    // the newer slot in KV even though it still answers its own caller.
    olderDb.resolve([dbRow('pool/a', ['text'], 111)]);
    const olderResult = await older;
    expect(olderResult.get('pool/a')?.contextLength).toBe(111);
    expect(put).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get(slotKeyFor('pool/a')) as string).row.contextLength).toBe(222);

    clearModelCapabilitiesCache();
    const fromKv = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    expect(fromKv.get('pool/a')?.contextLength).toBe(222);
    expect(dbWhere).toHaveBeenCalledTimes(2);
  });

  it('bases slot writtenAt on fetch start time when the DB query resolves later', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-08-12T00:00:00.000Z').getTime();
      vi.setSystemTime(start);
      const fill = deferred<Array<ReturnType<typeof dbRow>>>();
      dbWhere.mockImplementation(() => fill.promise);
      const { kv, put } = makeKv();
      const env = makeEnv(kv);

      const pending = getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['pool/a'],
      });
      await flushMicrotasks();
      vi.setSystemTime(start + 500);
      fill.resolve([dbRow('pool/a', ['image'], 555)]);
      await pending;

      expect(put).toHaveBeenCalledWith(slotKeyFor('pool/a'), expect.any(String), {
        expirationTtl: 3600,
        metadata: { writtenAt: start },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a pre-invalidation slot recreated after another isolate invalidated', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-08-12T00:00:00.000Z').getTime();
      vi.setSystemTime(start);
      const { kv, store, metadata } = makeKv();
      const env = makeEnv(kv);

      await invalidateModelCapabilitiesCache(env, ['pool/a']);
      // Simulate a fresh isolate with no local invalidation tracking.
      clearModelCapabilitiesCache();
      seedSlot(
        store,
        metadata,
        'pool/a',
        { inputModalities: ['text'], contextLength: 111, isActive: true },
        start - 500
      );
      dbWhere.mockResolvedValue([dbRow('pool/a', ['image'], 555)]);

      const fresh = await getModelCapabilities(env, {
        routingTable: EMPTY_ROUTING_TABLE,
        additionalModelIds: ['pool/a'],
      });
      expect(fresh.get('pool/a')?.contextLength).toBe(555);
      expect(fresh.get('pool/a')?.inputModalities.has('image')).toBe(true);
      expect(dbWhere).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prefers this request fresh row over an older concurrent fill that lands first', async () => {
    const dbDeferred = [
      deferred<Array<ReturnType<typeof dbRow>>>(),
      deferred<Array<ReturnType<typeof dbRow>>>(),
    ];
    let dbCall = 0;
    dbWhere.mockImplementation(() => dbDeferred[dbCall++].promise);
    const putGates = [deferred<void>(), deferred<void>()];
    let putCall = 0;
    const { kv, store, metadata } = makeKv();
    const basePut = kv.put as ReturnType<typeof vi.fn>;
    basePut.mockImplementation(
      async (key: string, value: string, options?: KVNamespacePutOptions) => {
        const index = putCall++;
        await putGates[index].promise;
        store.set(key, value);
        metadata.set(key, options?.metadata ?? null);
      }
    );
    const env = makeEnv(kv);

    const older = getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    await flushMicrotasks();
    expect(dbWhere).toHaveBeenCalledTimes(1);
    dbDeferred[0].resolve([dbRow('pool/a', ['text'], 111)]);
    await flushMicrotasks();
    expect(basePut).toHaveBeenCalledTimes(1);

    const newer = getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    await flushMicrotasks();
    expect(dbWhere).toHaveBeenCalledTimes(2);
    dbDeferred[1].resolve([dbRow('pool/a', ['image'], 222)]);
    await flushMicrotasks();
    expect(basePut).toHaveBeenCalledTimes(2);

    putGates[0].resolve();
    await flushMicrotasks();
    expect(JSON.parse(store.get(slotKeyFor('pool/a')) as string).row.contextLength).toBe(111);

    putGates[1].resolve();
    const [olderResult, newerResult] = await Promise.all([older, newer]);
    expect(olderResult.get('pool/a')?.contextLength).toBe(111);
    expect(newerResult.get('pool/a')?.contextLength).toBe(222);
    expect(newerResult.get('pool/a')?.inputModalities.has('image')).toBe(true);

    const next = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    expect(next.get('pool/a')?.contextLength).toBe(222);
    expect(dbWhere).toHaveBeenCalledTimes(2);
  });

  it('lets a fresh tombstone hide a stale local row', async () => {
    const dbDeferred = [
      deferred<Array<ReturnType<typeof dbRow>>>(),
      deferred<Array<ReturnType<typeof dbRow>>>(),
    ];
    let dbCall = 0;
    dbWhere.mockImplementation(() => dbDeferred[dbCall++].promise);
    const olderPutGate = deferred<void>();
    let putCall = 0;
    const { kv, store, metadata } = makeKv();
    const basePut = kv.put as ReturnType<typeof vi.fn>;
    basePut.mockImplementation(
      async (key: string, value: string, options?: KVNamespacePutOptions) => {
        const index = putCall++;
        if (index === 0) await olderPutGate.promise;
        store.set(key, value);
        metadata.set(key, options?.metadata ?? null);
      }
    );
    const env = makeEnv(kv);

    const older = getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    await flushMicrotasks();
    dbDeferred[0].resolve([dbRow('pool/a', ['text'], 111)]);
    await flushMicrotasks();
    expect(basePut).toHaveBeenCalledTimes(1);

    const until: Promise<unknown>[] = [];
    const newer = getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
      waitUntil: promise => until.push(promise),
    });
    await flushMicrotasks();
    expect(dbWhere).toHaveBeenCalledTimes(2);

    olderPutGate.resolve();
    await older;

    dbDeferred[1].resolve([]);
    const newerResult = await newer;
    expect(newerResult.has('pool/a')).toBe(false);
    await Promise.all(until);

    const next = await getModelCapabilities(env, {
      routingTable: EMPTY_ROUTING_TABLE,
      additionalModelIds: ['pool/a'],
    });
    expect(next.has('pool/a')).toBe(false);
    expect(dbWhere).toHaveBeenCalledTimes(2);
  });

  it('rebuilds the materialized map after clearModelCapabilitiesCache', async () => {
    const { kv, store, metadata } = makeKv();
    for (const id of ['a/chat', 'b/chat']) {
      seedSlot(store, metadata, id, {
        inputModalities: ['text'],
        contextLength: 8192,
        isActive: true,
      });
    }
    const env = makeEnv(kv);

    const first = await getModelCapabilities(env);
    clearModelCapabilitiesCache();
    const second = await getModelCapabilities(env);
    expect(second).not.toBe(first);
    expect(second.get('a/chat')).not.toBe(first.get('a/chat'));
    expect(second.get('a/chat')?.contextLength).toBe(8192);
    expect(kv.getWithMetadata).toHaveBeenCalledTimes(2);
  });

  it('hands capability cache-miss writes to waitUntil and resolves before the put settles', async () => {
    let resolvePut!: () => void;
    const putPromise = new Promise<void>(resolve => {
      resolvePut = resolve;
    });
    const put = vi.fn(() => putPromise);
    const { kv } = makeKv();
    kv.put = put as unknown as KVNamespace['put'];
    const env = makeEnv(kv);
    const until: Promise<unknown>[] = [];

    let settled = false;
    const pending = getModelCapabilities(env, {
      waitUntil: promise => until.push(promise),
    });
    void pending.then(() => {
      settled = true;
    });

    for (let i = 0; i < 100; i++) await Promise.resolve();
    expect(settled).toBe(true);
    expect(until).toHaveLength(1);
    expect(put).toHaveBeenCalledWith(
      expect.stringMatching(/^model_capabilities_v3_slot_\d+$/),
      expect.any(String),
      expect.objectContaining({
        expirationTtl: 3600,
        metadata: { writtenAt: expect.any(Number) },
      })
    );

    resolvePut();
    await until[0];
  });
});
