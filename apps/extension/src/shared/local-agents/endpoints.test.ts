/* eslint-disable max-lines -- One suite covers endpoint persistence, caching, and invalidation transitions together. */
/* eslint-disable vitest/max-expects -- Read-count checks interleave with prune calls, so each transition needs its own assertion. */
import { describe, expect, it } from 'vitest';
import {
  LOCAL_AGENT_ENDPOINTS_STORAGE_KEY,
  LOCAL_AGENT_ENDPOINT_REFRESH_MS,
  LOCAL_AGENT_ENDPOINT_STALE_MS,
  MAX_CACHED_ENDPOINTS,
  invalidateLocalAgentEndpointCache,
  loadLocalAgentEndpoints,
  pruneLocalAgentEndpoints,
  saveLocalAgentEndpoint,
  storedEndpointSchema,
  touchLocalAgentEndpoint,
} from './endpoints';
import { localAgentStoredEndpointSchema } from './pairing';
import type { LocalAgentStorageArea } from './storage';

const HUB_A = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const HUB_B = '11111111-2222-4333-8444-555555555555';
const HUB_C = '99999999-8888-4777-8666-555555555555';
const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const WS_A = 'ws://127.0.0.1:47917/__kilo_browser';
const WS_B = 'ws://127.0.0.1:48000/__kilo_browser';
const WS_C = 'ws://127.0.0.1:48001/__kilo_browser';
const DAY_LATER = LOCAL_AGENT_ENDPOINT_STALE_MS + 5000;

interface StorageHooks {
  beforeGet?: (key: string) => Promise<void> | void;
  beforeSet?: (key: string, value: unknown) => Promise<void> | void;
}

interface TestStorage extends LocalAgentStorageArea {
  items: Map<string, unknown>;
  hooks: StorageHooks;
  reads: () => number;
}

const createStorage = (hooks: StorageHooks = {}): TestStorage => {
  const items = new Map<string, unknown>();
  let reads = 0;

  return {
    getItem: async (key: string) => {
      if (key === LOCAL_AGENT_ENDPOINTS_STORAGE_KEY) {
        reads += 1;
      }

      await hooks.beforeGet?.(key);
      // Yield so two reads can interleave without the write queue.
      await Promise.resolve();

      return items.get(key) ?? null;
    },
    hooks,
    items,
    reads: () => reads,
    removeItem: (key: string) => {
      items.delete(key);
    },
    setItem: async (key: string, value: unknown) => {
      await hooks.beforeSet?.(key, value);
      await Promise.resolve();
      items.set(key, value);
    },
  };
};

describe('endpoint storage', () => {
  it('keeps both endpoints when two pairings save in the same tick', async () => {
    const storage = createStorage();

    await Promise.all([
      saveLocalAgentEndpoint(storage, { hubId: HUB_A, key: KEY, ws: WS_A }, 10),
      saveLocalAgentEndpoint(storage, { hubId: HUB_B, key: KEY, ws: WS_B }, 20),
    ]);

    await expect(loadLocalAgentEndpoints(storage)).resolves.toStrictEqual([
      { hubId: HUB_A, key: KEY, lastConnectedAt: 10, ws: WS_A },
      { hubId: HUB_B, key: KEY, lastConnectedAt: 20, ws: WS_B },
    ]);
  });

  it('reads an endpoint stored before the stamp existed and starts its clock', async () => {
    const storage = createStorage();
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, ws: WS_A }],
    });

    await expect(loadLocalAgentEndpoints(storage)).resolves.toStrictEqual([
      { hubId: HUB_A, key: KEY, ws: WS_A },
    ]);
    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 5000 })
    ).resolves.toStrictEqual([{ hubId: HUB_A, key: KEY, lastConnectedAt: 5000, ws: WS_A }]);
    expect(storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toStrictEqual({
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 5000, ws: WS_A }],
    });
  });

  it('replaces the key and URL when the same hub pairs again', async () => {
    const storage = createStorage();
    const newKey = 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8';

    await saveLocalAgentEndpoint(storage, { hubId: HUB_A, key: KEY, ws: WS_A }, 10);
    await saveLocalAgentEndpoint(storage, { hubId: HUB_A, key: newKey, ws: WS_B }, 20);

    await expect(loadLocalAgentEndpoints(storage)).resolves.toStrictEqual([
      { hubId: HUB_A, key: newKey, lastConnectedAt: 20, ws: WS_B },
    ]);
  });

  it('drops the endpoint of a hub that a newer pairing replaced on the same socket URL', async () => {
    const storage = createStorage();

    await saveLocalAgentEndpoint(storage, { hubId: HUB_A, key: KEY, ws: WS_A }, 10);
    await saveLocalAgentEndpoint(storage, { hubId: HUB_C, key: KEY, ws: WS_C }, 15);
    await saveLocalAgentEndpoint(storage, { hubId: HUB_B, key: KEY, ws: WS_A }, 20);

    await expect(loadLocalAgentEndpoints(storage)).resolves.toStrictEqual([
      { hubId: HUB_C, key: KEY, lastConnectedAt: 15, ws: WS_C },
      { hubId: HUB_B, key: KEY, lastConnectedAt: 20, ws: WS_A },
    ]);
  });

  it('refuses to store a non-loopback endpoint', async () => {
    const storage = createStorage();

    await saveLocalAgentEndpoint(
      storage,
      { hubId: HUB_A, key: KEY, ws: 'ws://hub.kilo.ai/__kilo_browser' },
      10
    );

    expect(storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
  });

  it('removes an endpoint not connected now after a day without a connection', async () => {
    const storage = createStorage();
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [
        { hubId: HUB_A, key: KEY, lastConnectedAt: 0, ws: WS_A },
        // Stored before the stamp existed: its clock starts now.
        { hubId: HUB_B, key: KEY, ws: WS_B },
        // Just as old, but connected right now: its stamp is refreshed instead.
        { hubId: HUB_C, key: KEY, lastConnectedAt: 0, ws: WS_C },
      ],
    });

    const kept = await pruneLocalAgentEndpoints(storage, {
      isConnected: hubId => hubId === HUB_C,
      now: DAY_LATER,
    });

    const expected = [
      { hubId: HUB_B, key: KEY, lastConnectedAt: DAY_LATER, ws: WS_B },
      { hubId: HUB_C, key: KEY, lastConnectedAt: DAY_LATER, ws: WS_C },
    ];

    expect(kept).toStrictEqual(expected);
    await expect(loadLocalAgentEndpoints(storage)).resolves.toStrictEqual(expected);
  });

  it('keeps an endpoint reachable within the day, and refreshes a connected one only hourly', async () => {
    const storage = createStorage();
    await saveLocalAgentEndpoint(storage, { hubId: HUB_A, key: KEY, ws: WS_A }, 10);
    await saveLocalAgentEndpoint(storage, { hubId: HUB_B, key: KEY, ws: WS_B }, 10);

    await expect(
      pruneLocalAgentEndpoints(storage, {
        isConnected: hubId => hubId === HUB_B,
        now: LOCAL_AGENT_ENDPOINT_REFRESH_MS,
      })
    ).resolves.toStrictEqual([
      { hubId: HUB_A, key: KEY, lastConnectedAt: 10, ws: WS_A },
      { hubId: HUB_B, key: KEY, lastConnectedAt: 10, ws: WS_B },
    ]);
    await expect(
      pruneLocalAgentEndpoints(storage, {
        isConnected: hubId => hubId === HUB_B,
        now: LOCAL_AGENT_ENDPOINT_STALE_MS + 10,
      })
    ).resolves.toStrictEqual([
      { hubId: HUB_A, key: KEY, lastConnectedAt: 10, ws: WS_A },
      { hubId: HUB_B, key: KEY, lastConnectedAt: LOCAL_AGENT_ENDPOINT_STALE_MS + 10, ws: WS_B },
    ]);
  });

  it('records when a hub was reachable without bringing back a removed endpoint', async () => {
    const storage = createStorage();
    await saveLocalAgentEndpoint(storage, { hubId: HUB_A, key: KEY, ws: WS_A }, 10);

    await touchLocalAgentEndpoint(storage, HUB_A, 99);
    await touchLocalAgentEndpoint(storage, HUB_B, 99);

    await expect(loadLocalAgentEndpoints(storage)).resolves.toStrictEqual([
      { hubId: HUB_A, key: KEY, lastConnectedAt: 99, ws: WS_A },
    ]);
  });

  it('reuses a pruned snapshot within the refresh window and rereads after the threshold', async () => {
    const storage = createStorage();
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }],
    });

    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1000 })
    ).resolves.toStrictEqual([{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }]);
    expect(storage.reads()).toBe(1);

    await expect(
      pruneLocalAgentEndpoints(storage, {
        isConnected: () => true,
        now: 1000 + LOCAL_AGENT_ENDPOINT_REFRESH_MS - 1,
      })
    ).resolves.toStrictEqual([{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }]);
    expect(storage.reads()).toBe(1);

    const refreshedAt = 1000 + LOCAL_AGENT_ENDPOINT_REFRESH_MS + 1;

    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: refreshedAt })
    ).resolves.toStrictEqual([{ hubId: HUB_A, key: KEY, lastConnectedAt: refreshedAt, ws: WS_A }]);
    expect(storage.reads()).toBe(2);
  });

  it('does not cache a snapshot derived before an invalidation during the read', async () => {
    const readStarted = Promise.withResolvers<void>();
    const readGate = Promise.withResolvers<void>();
    const storage = createStorage({
      beforeGet: () => {
        readStarted.resolve();

        return readGate.promise;
      },
    });
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }],
    });

    const first = pruneLocalAgentEndpoints(storage, {
      isConnected: () => true,
      now: 1000,
    });
    await readStarted.promise;
    invalidateLocalAgentEndpointCache(storage);
    readGate.resolve();
    await first;
    expect(storage.reads()).toBe(1);

    await pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1001 });
    expect(storage.reads()).toBe(2);
  });

  it('does not cache a snapshot derived before an invalidation during the write', async () => {
    const writeStarted = Promise.withResolvers<void>();
    const writeGate = Promise.withResolvers<void>();
    const storage = createStorage({
      beforeSet: () => {
        writeStarted.resolve();

        return writeGate.promise;
      },
    });
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 0, ws: WS_A }],
    });

    const first = pruneLocalAgentEndpoints(storage, {
      isConnected: () => true,
      now: LOCAL_AGENT_ENDPOINT_REFRESH_MS + 1,
    });
    await writeStarted.promise;
    invalidateLocalAgentEndpointCache(storage);
    writeGate.resolve();
    await first;
    expect(storage.reads()).toBe(1);

    await pruneLocalAgentEndpoints(storage, {
      isConnected: () => true,
      now: LOCAL_AGENT_ENDPOINT_REFRESH_MS + 2,
    });
    expect(storage.reads()).toBe(2);
  });

  it('rereads when the clock moves backwards or an endpoint connection state changes', async () => {
    const storage = createStorage();
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }],
    });

    await pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1000 });
    expect(storage.reads()).toBe(1);

    await pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1500 });
    expect(storage.reads()).toBe(2);

    await pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1600 });
    expect(storage.reads()).toBe(2);

    await pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1400 });
    expect(storage.reads()).toBe(3);
  });

  it('rereads a disconnected snapshot after the daily stale window', async () => {
    const storage = createStorage();
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 0, ws: WS_A }],
    });

    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1000 })
    ).resolves.toStrictEqual([{ hubId: HUB_A, key: KEY, lastConnectedAt: 0, ws: WS_A }]);
    expect(storage.reads()).toBe(1);

    await expect(
      pruneLocalAgentEndpoints(storage, {
        isConnected: () => false,
        now: LOCAL_AGENT_ENDPOINT_STALE_MS - 1,
      })
    ).resolves.toStrictEqual([{ hubId: HUB_A, key: KEY, lastConnectedAt: 0, ws: WS_A }]);
    expect(storage.reads()).toBe(1);

    await expect(
      pruneLocalAgentEndpoints(storage, {
        isConnected: () => false,
        now: LOCAL_AGENT_ENDPOINT_STALE_MS + 1,
      })
    ).resolves.toStrictEqual([]);
    expect(storage.reads()).toBe(2);
  });

  it('returns copies from the cached snapshot so callers cannot corrupt it', async () => {
    const storage = createStorage();
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }],
    });

    const first = await pruneLocalAgentEndpoints(storage, {
      isConnected: () => true,
      now: 1000,
    });

    first[0]!.lastConnectedAt = 5;
    first[0]!.ws = WS_B;

    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1001 })
    ).resolves.toStrictEqual([{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }]);
  });

  it('does not cache oversized endpoint lists', async () => {
    const hubId = (index: number) =>
      `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
    const endpoints = Array.from({ length: MAX_CACHED_ENDPOINTS + 1 }, (_entry, index) => ({
      hubId: hubId(index),
      key: KEY,
      lastConnectedAt: 1000,
      ws: WS_A,
    }));
    const storage = createStorage();
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, { endpoints });

    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1000 })
    ).resolves.toHaveLength(MAX_CACHED_ENDPOINTS + 1);
    expect(storage.reads()).toBe(1);

    await pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1001 });
    expect(storage.reads()).toBe(2);
  });

  it('invalidates the snapshot cache on writes, including failed writes', async () => {
    const hooks: StorageHooks = {};
    const storage = createStorage(hooks);
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }],
    });

    await pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1000 });
    await pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1001 });
    expect(storage.reads()).toBe(1);

    await saveLocalAgentEndpoint(storage, { hubId: HUB_B, key: KEY, ws: WS_B }, 1000);
    expect(storage.reads()).toBe(2);
    await pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1002 });
    expect(storage.reads()).toBe(3);

    await touchLocalAgentEndpoint(storage, HUB_B, 1005);
    expect(storage.reads()).toBe(4);
    await pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1003 });
    expect(storage.reads()).toBe(5);

    hooks.beforeSet = () => {
      throw new Error('write failed');
    };
    await expect(touchLocalAgentEndpoint(storage, HUB_B, 1010)).rejects.toThrow('write failed');
    expect(storage.reads()).toBe(6);
    await pruneLocalAgentEndpoints(storage, { isConnected: () => true, now: 1004 });
    expect(storage.reads()).toBe(7);

    await expect(
      pruneLocalAgentEndpoints(storage, {
        isConnected: () => true,
        now: 1000 + LOCAL_AGENT_ENDPOINT_REFRESH_MS + 1,
      })
    ).rejects.toThrow('write failed');
    expect(storage.reads()).toBe(8);

    delete hooks.beforeSet;
    await pruneLocalAgentEndpoints(storage, {
      isConnected: () => true,
      now: 1000 + LOCAL_AGENT_ENDPOINT_REFRESH_MS + 1,
    });
    expect(storage.reads()).toBe(9);
  });

  it('derives the stored schema from the canonical endpoint schema', () => {
    expect(storedEndpointSchema.shape.hubId).toBe(localAgentStoredEndpointSchema.shape.hubId);
    expect(storedEndpointSchema.shape.key).toBe(localAgentStoredEndpointSchema.shape.key);
    expect(storedEndpointSchema.shape.ws).toBe(localAgentStoredEndpointSchema.shape.ws);
  });

  it('validates persisted endpoints with the canonical schema and strips unknown fields', () => {
    expect(
      storedEndpointSchema.parse({
        extra: 'dropped',
        hubId: HUB_A,
        key: KEY,
        ws: WS_A,
      })
    ).toStrictEqual({ hubId: HUB_A, key: KEY, ws: WS_A });
    expect(
      storedEndpointSchema.parse({ hubId: HUB_A, key: KEY, lastConnectedAt: 10, ws: WS_A })
    ).toStrictEqual({ hubId: HUB_A, key: KEY, lastConnectedAt: 10, ws: WS_A });
  });

  it('rejects persisted endpoints that fail the canonical schema', () => {
    expect(storedEndpointSchema.safeParse({ hubId: 'nope', key: KEY, ws: WS_A }).success).toBe(
      false
    );
    expect(storedEndpointSchema.safeParse({ hubId: HUB_A, key: '', ws: WS_A }).success).toBe(false);
    expect(storedEndpointSchema.safeParse({ hubId: HUB_A, key: KEY, ws: '' }).success).toBe(false);
    expect(
      storedEndpointSchema.safeParse({ hubId: HUB_A, key: KEY, lastConnectedAt: 'now', ws: WS_A })
        .success
    ).toBe(false);
  });

  it('strips unknown keys on load and rejects a payload with malformed entries', async () => {
    const valid = createStorage();
    valid.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ extra: 'dropped', hubId: HUB_A, key: KEY, ws: WS_A }],
    });

    await expect(loadLocalAgentEndpoints(valid)).resolves.toStrictEqual([
      { hubId: HUB_A, key: KEY, ws: WS_A },
    ]);

    for (const malformed of [
      { hubId: 'nope', key: KEY, ws: WS_B },
      { hubId: HUB_B, key: '', ws: WS_B },
      { hubId: HUB_B, key: KEY, lastConnectedAt: 'now', ws: WS_B },
    ]) {
      const storage = createStorage();
      storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, { endpoints: [malformed] });

      // eslint-disable-next-line no-await-in-loop -- each payload is checked on its own storage
      await expect(loadLocalAgentEndpoints(storage)).resolves.toStrictEqual([]);
    }
  });
});
