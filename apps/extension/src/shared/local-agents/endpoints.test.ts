/* eslint-disable max-lines -- Endpoint cache, pruning, and invalidation race contracts share one storage fixture. */
import { describe, expect, it } from 'vitest';
import {
  LOCAL_AGENT_ENDPOINTS_STORAGE_KEY,
  LOCAL_AGENT_ENDPOINT_CACHE_MAX_ENDPOINTS,
  LOCAL_AGENT_ENDPOINT_CACHE_TTL_MS,
  LOCAL_AGENT_ENDPOINT_REFRESH_MS,
  LOCAL_AGENT_ENDPOINT_STALE_MS,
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

const createStorage = (): LocalAgentStorageArea & { items: Map<string, unknown> } => {
  const items = new Map<string, unknown>();

  return {
    getItem: async (key: string) => {
      // Yield so two reads can interleave without the write queue.
      await Promise.resolve();

      return items.get(key) ?? null;
    },
    items,
    removeItem: (key: string) => {
      items.delete(key);
    },
    setItem: async (key: string, value: unknown) => {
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

  it('reuses the cached endpoints snapshot across ticks within the cache lifetime', async () => {
    const storage = createStorage();
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }],
    });
    let reads = 0;
    const baseGetItem = storage.getItem.bind(storage);
    storage.getItem = key => {
      reads += 1;

      return baseGetItem(key);
    };

    const first = await pruneLocalAgentEndpoints(storage, {
      isConnected: () => false,
      now: 1000,
    });

    expect(reads).toBe(1);
    await expect(
      pruneLocalAgentEndpoints(storage, {
        isConnected: () => false,
        now: 1000 + LOCAL_AGENT_ENDPOINT_CACHE_TTL_MS - 1,
      })
    ).resolves.toStrictEqual(first);
    expect(reads).toBe(1);

    await pruneLocalAgentEndpoints(storage, {
      isConnected: () => false,
      now: 1000 + LOCAL_AGENT_ENDPOINT_CACHE_TTL_MS,
    });
    expect(reads).toBe(2);
  });

  it('refreshes and removes endpoints from the cached snapshot on schedule', async () => {
    const storage = createStorage();
    const connectedStamp = LOCAL_AGENT_ENDPOINT_STALE_MS - LOCAL_AGENT_ENDPOINT_REFRESH_MS;
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [
        { hubId: HUB_A, key: KEY, lastConnectedAt: 0, ws: WS_A },
        { hubId: HUB_B, key: KEY, lastConnectedAt: connectedStamp, ws: WS_B },
      ],
    });
    let reads = 0;
    const baseGetItem = storage.getItem.bind(storage);
    storage.getItem = key => {
      reads += 1;

      return baseGetItem(key);
    };
    const isConnected = (hubId: string) => hubId === HUB_B;

    await pruneLocalAgentEndpoints(storage, {
      isConnected,
      now: LOCAL_AGENT_ENDPOINT_STALE_MS - 1000,
    });
    expect(reads).toBe(1);

    const deadlineNow = LOCAL_AGENT_ENDPOINT_STALE_MS + 1;
    const kept = await pruneLocalAgentEndpoints(storage, { isConnected, now: deadlineNow });

    expect(reads).toBe(1);
    expect(kept).toStrictEqual([
      { hubId: HUB_B, key: KEY, lastConnectedAt: deadlineNow, ws: WS_B },
    ]);
    expect(storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toStrictEqual({
      endpoints: kept,
    });
  });

  it('keeps the cached snapshot consistent with successful local writes', async () => {
    const storage = createStorage();
    let reads = 0;
    const baseGetItem = storage.getItem.bind(storage);
    storage.getItem = key => {
      reads += 1;

      return baseGetItem(key);
    };

    await saveLocalAgentEndpoint(storage, { hubId: HUB_A, key: KEY, ws: WS_A }, 1000);
    reads = 0;
    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1000 })
    ).resolves.toStrictEqual([{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }]);
    expect(reads).toBe(0);

    await touchLocalAgentEndpoint(storage, HUB_A, 1500);
    reads = 0;
    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1500 })
    ).resolves.toStrictEqual([{ hubId: HUB_A, key: KEY, lastConnectedAt: 1500, ws: WS_A }]);
    expect(reads).toBe(0);
  });

  it('invalidates the cached snapshot when a write fails', async () => {
    const storage = createStorage();
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }],
    });
    let reads = 0;
    const baseGetItem = storage.getItem.bind(storage);
    storage.getItem = key => {
      reads += 1;

      return baseGetItem(key);
    };
    await pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1000 });
    expect(reads).toBe(1);

    const baseSetItem = storage.setItem.bind(storage);
    storage.setItem = () => Promise.reject(new Error('write failed'));
    await expect(touchLocalAgentEndpoint(storage, HUB_A, 2000)).rejects.toThrow('write failed');
    storage.setItem = baseSetItem;

    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_B, key: KEY, lastConnectedAt: 1000, ws: WS_B }],
    });
    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1000 })
    ).resolves.toStrictEqual([{ hubId: HUB_B, key: KEY, lastConnectedAt: 1000, ws: WS_B }]);
    expect(reads).toBe(3);
  });

  it('reloads after explicit invalidation and never exposes mutable cached objects', async () => {
    const storage = createStorage();
    let reads = 0;
    const baseGetItem = storage.getItem.bind(storage);
    storage.getItem = key => {
      reads += 1;

      return baseGetItem(key);
    };
    const saved = await saveLocalAgentEndpoint(storage, { hubId: HUB_A, key: KEY, ws: WS_A }, 1000);

    expect(reads).toBe(1);
    for (const endpoint of saved) {
      endpoint.lastConnectedAt = 5;
    }
    saved.push({ hubId: HUB_B, key: KEY, lastConnectedAt: 5, ws: WS_B });

    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1000 })
    ).resolves.toStrictEqual([{ hubId: HUB_A, key: KEY, lastConnectedAt: 1000, ws: WS_A }]);
    expect(reads).toBe(1);

    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_B, key: KEY, lastConnectedAt: 1000, ws: WS_B }],
    });
    invalidateLocalAgentEndpointCache(storage);
    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1000 })
    ).resolves.toStrictEqual([{ hubId: HUB_B, key: KEY, lastConnectedAt: 1000, ws: WS_B }]);
    expect(reads).toBe(2);
  });

  it('does not cache or write back a snapshot that raced an invalidation', async () => {
    const storage = createStorage();
    const now = LOCAL_AGENT_ENDPOINT_STALE_MS + 1000;
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_A, key: KEY, lastConnectedAt: 0, ws: WS_A }],
    });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reads = 0;
    let gate = release.promise;
    const baseGetItem = storage.getItem.bind(storage);
    storage.getItem = async key => {
      reads += 1;
      const value = await baseGetItem(key);
      const pendingGate = gate;

      started.resolve();
      gate = Promise.resolve();
      await pendingGate;

      return value;
    };

    const pending = pruneLocalAgentEndpoints(storage, {
      isConnected: () => false,
      now,
    });
    await started.promise;
    invalidateLocalAgentEndpointCache(storage);
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_B, key: KEY, lastConnectedAt: now, ws: WS_B }],
    });
    release.resolve();

    await expect(pending).resolves.toStrictEqual([
      { hubId: HUB_B, key: KEY, lastConnectedAt: now, ws: WS_B },
    ]);
    expect(storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toStrictEqual({
      endpoints: [{ hubId: HUB_B, key: KEY, lastConnectedAt: now, ws: WS_B }],
    });
    await expect(
      pruneLocalAgentEndpoints(storage, { isConnected: () => false, now })
    ).resolves.toStrictEqual([{ hubId: HUB_B, key: KEY, lastConnectedAt: now, ws: WS_B }]);
    expect(reads).toBe(2);
  });

  it('does not cache a snapshot with more endpoints than the bound', async () => {
    const storage = createStorage();
    const endpoints = Array.from(
      { length: LOCAL_AGENT_ENDPOINT_CACHE_MAX_ENDPOINTS + 1 },
      (_endpoint, index) => ({
        hubId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        key: KEY,
        lastConnectedAt: 1000,
        ws: WS_A,
      })
    );
    storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, { endpoints });
    let reads = 0;
    const baseGetItem = storage.getItem.bind(storage);
    storage.getItem = key => {
      reads += 1;

      return baseGetItem(key);
    };

    await pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1000 });
    await pruneLocalAgentEndpoints(storage, { isConnected: () => false, now: 1000 });

    expect(reads).toBe(2);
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
