import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_EPISODE_TTL_REFRESH_SECONDS,
  ACTIVE_EPISODE_TTL_SECONDS,
  CONSECUTIVE_BELOW_TO_RESOLVE,
  alertEpisodeKey,
  readAlertEpisodeState,
  readAlertEpisodeStates,
  shouldRefreshActiveEpisodeTtl,
  transitionAlertEpisode,
  writeAlertEpisodeState,
  type AlertEpisodeState,
} from '../src/alerting/alert-episode';
import { observePageEpisode } from '../src/alerting/page-episode';

afterEach(() => {
  vi.useRealTimers();
});

function makeKv(entries?: Record<string, string>) {
  const store = new Map(Object.entries(entries ?? {}));
  const puts: Array<{ key: string; value: string; options?: KVNamespacePutOptions }> = [];
  return {
    get: async (keyOrKeys: string | string[]) => {
      if (Array.isArray(keyOrKeys)) {
        const result = new Map<string, string | null>();
        for (const key of keyOrKeys) result.set(key, store.get(key) ?? null);
        return result;
      }
      return store.get(keyOrKeys) ?? null;
    },
    put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
      puts.push({ key, value, options });
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    store,
    puts,
  } as unknown as KVNamespace & {
    store: Map<string, string>;
    puts: Array<{ key: string; value: string; options?: KVNamespacePutOptions }>;
  };
}

function observe(
  state: AlertEpisodeState,
  observations: Array<'above' | 'below'>
): { state: AlertEpisodeState; pages: number } {
  let current = state;
  let pages = 0;
  for (const observation of observations) {
    const transition = transitionAlertEpisode(current, observation);
    current = transition.state;
    if (transition.page) pages += 1;
  }
  return { state: current, pages };
}

describe('transitionAlertEpisode', () => {
  it('opens an episode and pages on the first above observation', () => {
    const transition = transitionAlertEpisode({ active: false, consecutiveBelowCount: 0 }, 'above');
    expect(transition).toEqual({
      state: { active: true, consecutiveBelowCount: 0 },
      page: true,
      stateChanged: true,
    });
  });

  it('stays silent while the same episode holds', () => {
    const { pages } = observe({ active: true, consecutiveBelowCount: 0 }, [
      'above',
      'above',
      'above',
    ]);
    expect(pages).toBe(0);
  });

  it(`closes only after ${CONSECUTIVE_BELOW_TO_RESOLVE} consecutive below observations`, () => {
    const state: AlertEpisodeState = { active: true, consecutiveBelowCount: 0 };
    expect(observe(state, ['below', 'below']).state).toEqual({
      active: true,
      consecutiveBelowCount: 2,
    });
    expect(observe(state, ['below', 'below', 'below']).state).toEqual({
      active: false,
      consecutiveBelowCount: 0,
    });
    expect(observe(state, ['below', 'below', 'above']).state).toEqual({
      active: true,
      consecutiveBelowCount: 0,
    });
  });

  it('resets the recovery count when the condition returns', () => {
    const transition = transitionAlertEpisode({ active: true, consecutiveBelowCount: 2 }, 'above');
    expect(transition).toEqual({
      state: { active: true, consecutiveBelowCount: 0 },
      page: false,
      stateChanged: true,
    });
  });

  it('stays inactive on below observations while no episode is open', () => {
    const transition = transitionAlertEpisode({ active: false, consecutiveBelowCount: 0 }, 'below');
    expect(transition).toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      page: false,
      stateChanged: false,
    });
  });

  it('pages again after the episode closed', () => {
    const { state, pages } = observe({ active: false, consecutiveBelowCount: 0 }, [
      'above',
      'below',
      'below',
      'below',
      'above',
    ]);
    expect(pages).toBe(2);
    expect(state).toEqual({ active: true, consecutiveBelowCount: 0 });
  });
});

describe('alert episode state storage', () => {
  it('builds a queue-independent key', () => {
    expect(alertEpisodeKey('page:error_rate', 'openai', 'gpt-4', 'kilo-gateway')).toBe(
      'o11y:episode:page:error_rate:openai:gpt-4:kilo-gateway'
    );
  });

  it('escapes colons and percent signs in a versioned namespace and keeps distinct tuples distinct', () => {
    expect(alertEpisodeKey('page:error_rate', 'a:b', 'c', 'd')).toBe(
      'o11y:v2:episode:page:error_rate:a%3Ab:c:d'
    );
    expect(alertEpisodeKey('page:error_rate', 'a%3Ab', 'c', 'd')).toBe(
      'o11y:v2:episode:page:error_rate:a%253Ab:c:d'
    );
    expect(alertEpisodeKey('page:error_rate', 'a:b', 'c', 'd')).not.toBe(
      alertEpisodeKey('page:error_rate', 'a', 'b:c', 'd')
    );
  });

  it('reports a missing key as inactive and absent', async () => {
    await expect(
      readAlertEpisodeState(makeKv(), 'page:error_rate', 'openai', 'gpt-4', 'kilo-gateway')
    ).resolves.toEqual({ state: { active: false, consecutiveBelowCount: 0 }, absent: true });
  });

  it('falls back to the unambiguous legacy key when the canonical episode is missing', async () => {
    const kv = makeKv({
      'o11y:episode:page:error_rate:a%3Ab:c:d': JSON.stringify({
        active: true,
        consecutiveBelowCount: 1,
      }),
    });
    await expect(readAlertEpisodeState(kv, 'page:error_rate', 'a%3Ab', 'c', 'd')).resolves.toEqual({
      state: { active: true, consecutiveBelowCount: 1 },
      absent: false,
    });
  });

  it('ignores ambiguous legacy keys for tuples containing a colon', async () => {
    const kv = makeKv({
      'o11y:episode:page:error_rate:a:b:c:d': JSON.stringify({
        active: true,
        consecutiveBelowCount: 1,
      }),
    });
    await expect(readAlertEpisodeState(kv, 'page:error_rate', 'a:b', 'c', 'd')).resolves.toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      absent: true,
    });
    await expect(readAlertEpisodeState(kv, 'page:error_rate', 'a', 'b:c', 'd')).resolves.toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      absent: true,
    });
  });

  it('does not fall back to the legacy key when the canonical episode is corrupt', async () => {
    const kv = makeKv({
      'o11y:v2:episode:page:error_rate:a%253Ab:c:d': '{',
      'o11y:episode:page:error_rate:a%3Ab:c:d': JSON.stringify({
        active: true,
        consecutiveBelowCount: 1,
      }),
    });
    await expect(readAlertEpisodeState(kv, 'page:error_rate', 'a%3Ab', 'c', 'd')).resolves.toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      absent: true,
    });
  });

  it('prefers the canonical episode over the legacy key when both exist', async () => {
    const kv = makeKv({
      'o11y:v2:episode:page:error_rate:a%253Ab:c:d': JSON.stringify({
        active: true,
        consecutiveBelowCount: 1,
      }),
      'o11y:episode:page:error_rate:a%3Ab:c:d': JSON.stringify({
        active: false,
        consecutiveBelowCount: 0,
      }),
    });
    await expect(readAlertEpisodeState(kv, 'page:error_rate', 'a%3Ab', 'c', 'd')).resolves.toEqual({
      state: { active: true, consecutiveBelowCount: 1 },
      absent: false,
    });
  });

  it('reports an explicit closed episode as present', async () => {
    const kv = makeKv({
      'o11y:episode:page:error_rate:openai:gpt-4:kilo-gateway': JSON.stringify({
        active: false,
        consecutiveBelowCount: 0,
      }),
    });
    await expect(
      readAlertEpisodeState(kv, 'page:error_rate', 'openai', 'gpt-4', 'kilo-gateway')
    ).resolves.toEqual({ state: { active: false, consecutiveBelowCount: 0 }, absent: false });
  });

  it.each([
    ['not json', '{'],
    ['unknown shape', JSON.stringify({ active: 'yes' })],
    [
      'out-of-range recovery count',
      JSON.stringify({ active: true, consecutiveBelowCount: CONSECUTIVE_BELOW_TO_RESOLVE }),
    ],
  ])('treats %s as absent', async (_label, raw) => {
    const kv = makeKv({ 'o11y:episode:page:error_rate:openai:gpt-4:kilo-gateway': raw });
    await expect(
      readAlertEpisodeState(kv, 'page:error_rate', 'openai', 'gpt-4', 'kilo-gateway')
    ).resolves.toEqual({ state: { active: false, consecutiveBelowCount: 0 }, absent: true });
  });

  it('writes only the versioned canonical key when the dimension needs escaping', async () => {
    const kv = makeKv();
    await writeAlertEpisodeState(kv, 'page:error_rate', 'a:b', 'c', 'd', {
      active: false,
      consecutiveBelowCount: 0,
    });
    expect(kv.puts.map(entry => entry.key)).toEqual(['o11y:v2:episode:page:error_rate:a%3Ab:c:d']);
    for (const entry of kv.puts) {
      expect(entry.options).toEqual({ expirationTtl: 900 });
      expect(JSON.parse(entry.value)).toEqual({ active: false, consecutiveBelowCount: 0 });
    }
  });

  it('writes an active episode to only the canonical key with a bounded TTL when escaping is needed', async () => {
    const kv = makeKv();
    await writeAlertEpisodeState(kv, 'page:error_rate', 'a:b', 'c', 'd', {
      active: true,
      consecutiveBelowCount: 0,
    });
    expect(kv.puts).toHaveLength(1);
    for (const entry of kv.puts) {
      expect(entry.options).toEqual({ expirationTtl: ACTIVE_EPISODE_TTL_SECONDS });
      expect(JSON.parse(entry.value)).toEqual({
        active: true,
        consecutiveBelowCount: 0,
        ttlRefreshedAt: expect.any(Number) as number,
      });
    }
  });

  it('keeps colon-colliding tuples and percent-named tuples isolated', async () => {
    const kv = makeKv();
    await writeAlertEpisodeState(kv, 'page:error_rate', 'a:b', 'c', 'd', {
      active: true,
      consecutiveBelowCount: 0,
    });
    await expect(readAlertEpisodeState(kv, 'page:error_rate', 'a', 'b:c', 'd')).resolves.toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      absent: true,
    });

    await writeAlertEpisodeState(kv, 'page:error_rate', 'a%3Ab', 'c', 'd', {
      active: true,
      consecutiveBelowCount: 1,
    });
    await expect(readAlertEpisodeState(kv, 'page:error_rate', 'a:b', 'c', 'd')).resolves.toEqual({
      state: { active: true, consecutiveBelowCount: 0 },
      absent: false,
      ttlRefreshedAt: expect.any(Number) as number,
    });
    await expect(readAlertEpisodeState(kv, 'page:error_rate', 'a%3Ab', 'c', 'd')).resolves.toEqual({
      state: { active: true, consecutiveBelowCount: 1 },
      absent: false,
      ttlRefreshedAt: expect.any(Number) as number,
    });
  });

  it('expires a closed episode with the legacy page cooldown', async () => {
    const kv = makeKv();
    await writeAlertEpisodeState(kv, 'page:error_rate', 'openai', 'gpt-4', 'kilo-gateway', {
      active: false,
      consecutiveBelowCount: 0,
    });
    expect(kv.puts.at(-1)?.options).toEqual({ expirationTtl: 900 });
    expect(JSON.parse(kv.puts.at(-1)?.value ?? '')).toEqual({
      active: false,
      consecutiveBelowCount: 0,
    });
  });

  it('does not resurrect a closed migrated episode from a legacy active key after the TTL', async () => {
    const legacyKey = 'o11y:episode:page:error_rate:a%3Ab:c:d';
    const canonicalKey = 'o11y:v2:episode:page:error_rate:a%253Ab:c:d';
    const kv = makeKv({
      [legacyKey]: JSON.stringify({ active: true, consecutiveBelowCount: 0 }),
    });

    await expect(readAlertEpisodeState(kv, 'page:error_rate', 'a%3Ab', 'c', 'd')).resolves.toEqual({
      state: { active: true, consecutiveBelowCount: 0 },
      absent: false,
    });

    await writeAlertEpisodeState(kv, 'page:error_rate', 'a%3Ab', 'c', 'd', {
      active: false,
      consecutiveBelowCount: 0,
    });
    expect(kv.store.has(legacyKey)).toBe(false);

    // Simulate KV expiring the closed canonical record after the page cooldown.
    kv.store.delete(canonicalKey);
    await expect(readAlertEpisodeState(kv, 'page:error_rate', 'a%3Ab', 'c', 'd')).resolves.toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      absent: true,
    });
  });

  it('writes an active episode with a bounded TTL and refresh timestamp', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const kv = makeKv();
    await writeAlertEpisodeState(kv, 'page:error_rate', 'openai', 'gpt-4', 'kilo-gateway', {
      active: true,
      consecutiveBelowCount: 0,
    });
    expect(kv.puts.at(-1)?.options).toEqual({ expirationTtl: ACTIVE_EPISODE_TTL_SECONDS });
    expect(JSON.parse(kv.puts.at(-1)?.value ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 0,
      ttlRefreshedAt: 1_700_000_000_000,
    });
  });

  it('reads legacy active records without a refresh timestamp and refreshes them on next observation', async () => {
    const kv = makeKv({
      'o11y:episode:page:error_rate:openai:gpt-4:kilo-gateway': JSON.stringify({
        active: true,
        consecutiveBelowCount: 1,
      }),
    });
    const read = await readAlertEpisodeState(
      kv,
      'page:error_rate',
      'openai',
      'gpt-4',
      'kilo-gateway'
    );
    expect(read).toEqual({
      state: { active: true, consecutiveBelowCount: 1 },
      absent: false,
    });
    expect(read.ttlRefreshedAt).toBeUndefined();
    expect(shouldRefreshActiveEpisodeTtl(read, 1_700_000_000_000)).toBe(true);
  });

  it('only refreshes active episode TTLs once per refresh interval', () => {
    const now = 1_700_000_000_000;
    const refreshMs = ACTIVE_EPISODE_TTL_REFRESH_SECONDS * 1000;
    const active = { state: { active: true as const, consecutiveBelowCount: 0 }, absent: false };
    expect(
      shouldRefreshActiveEpisodeTtl({ ...active, ttlRefreshedAt: now - refreshMs + 1 }, now)
    ).toBe(false);
    expect(shouldRefreshActiveEpisodeTtl({ ...active, ttlRefreshedAt: now - refreshMs }, now)).toBe(
      true
    );
    expect(
      shouldRefreshActiveEpisodeTtl(
        { state: { active: false, consecutiveBelowCount: 0 }, absent: false },
        now
      )
    ).toBe(false);
  });

  it('reads unambiguous legacy keys for escaped dimensions in bulk and keys the map by canonical key', async () => {
    const calls: string[][] = [];
    const values = new Map<string, string | null>([
      [
        'o11y:episode:page:error_rate:a%3Ab:c:d',
        JSON.stringify({ active: false, consecutiveBelowCount: 0 }),
      ],
      [
        'o11y:episode:page:error_rate:x%3Ay:m:n',
        JSON.stringify({ active: true, consecutiveBelowCount: 2 }),
      ],
    ]);
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, values.get(key) ?? null]));
      },
    } as unknown as KVNamespace;

    const reads = await readAlertEpisodeStates(kv, 'page:error_rate', [
      { provider: 'a%3Ab', model: 'c', clientName: 'd' },
      { provider: 'a%3Ab', model: 'c', clientName: 'd' },
      { provider: 'x%3Ay', model: 'm', clientName: 'n' },
    ]);

    expect(calls).toEqual([
      [
        'o11y:v2:episode:page:error_rate:a%253Ab:c:d',
        'o11y:episode:page:error_rate:a%3Ab:c:d',
        'o11y:v2:episode:page:error_rate:x%253Ay:m:n',
        'o11y:episode:page:error_rate:x%3Ay:m:n',
      ],
    ]);
    expect(reads.size).toBe(2);
    expect(reads.get('o11y:v2:episode:page:error_rate:a%253Ab:c:d')).toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      absent: false,
    });
    expect(reads.get('o11y:v2:episode:page:error_rate:x%253Ay:m:n')).toEqual({
      state: { active: true, consecutiveBelowCount: 2 },
      absent: false,
    });
  });

  it('does not read ambiguous legacy keys in bulk for colon-containing tuples', async () => {
    const calls: string[][] = [];
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, null]));
      },
    } as unknown as KVNamespace;

    const reads = await readAlertEpisodeStates(kv, 'page:error_rate', [
      { provider: 'a:b', model: 'c', clientName: 'd' },
      { provider: 'a', model: 'b:c', clientName: 'd' },
    ]);

    expect(calls).toEqual([
      ['o11y:v2:episode:page:error_rate:a%3Ab:c:d', 'o11y:v2:episode:page:error_rate:a:b%3Ac:d'],
    ]);
    expect(reads.size).toBe(2);
  });

  it('keeps escaped bulk reads within the KV multi-get bound', async () => {
    const calls: string[][] = [];
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, null]));
      },
    } as unknown as KVNamespace;
    const dimensions = Array.from({ length: 60 }, (_, index) => ({
      provider: 'p%q',
      model: `m${index}`,
      clientName: 'c',
    }));

    const reads = await readAlertEpisodeStates(kv, 'page:error_rate', dimensions);

    expect(calls.map(keys => keys.length)).toEqual([100, 20]);
    expect(reads.size).toBe(60);
  });

  it('reads episodes in bounded multi-get batches while preserving absent vs closed semantics', async () => {
    const calls: string[][] = [];
    const values = new Map<string, string | null>([
      [
        'o11y:episode:page:error_rate:openai:closed:kilo-gateway',
        JSON.stringify({ active: false, consecutiveBelowCount: 0 }),
      ],
      ['o11y:episode:page:error_rate:openai:corrupt:kilo-gateway', '{'],
      [
        'o11y:episode:page:error_rate:openai:active:kilo-gateway',
        JSON.stringify({ active: true, consecutiveBelowCount: 1 }),
      ],
    ]);
    const kv = {
      get: async (keys: string[]) => {
        calls.push(keys);
        return new Map(keys.map(key => [key, values.get(key) ?? null]));
      },
    } as unknown as KVNamespace;

    const dimensions = Array.from({ length: 205 }, (_, index) => ({
      provider: 'openai',
      model:
        index === 0 ? 'closed' : index === 1 ? 'corrupt' : index === 2 ? 'active' : `m${index}`,
      clientName: 'kilo-gateway',
    }));

    const reads = await readAlertEpisodeStates(kv, 'page:error_rate', dimensions);

    expect(calls.map(keys => keys.length)).toEqual([100, 100, 5]);
    expect(reads.get('o11y:episode:page:error_rate:openai:closed:kilo-gateway')).toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      absent: false,
    });
    expect(reads.get('o11y:episode:page:error_rate:openai:corrupt:kilo-gateway')).toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      absent: true,
    });
    expect(reads.get('o11y:episode:page:error_rate:openai:active:kilo-gateway')).toEqual({
      state: { active: true, consecutiveBelowCount: 1 },
      absent: false,
    });
    expect(reads.get('o11y:episode:page:error_rate:openai:m100:kilo-gateway')).toEqual({
      state: { active: false, consecutiveBelowCount: 0 },
      absent: true,
    });
    expect(reads.size).toBe(205);
  });
});

describe('observePageEpisode', () => {
  const dimension = { provider: 'openai', model: 'gpt-4', clientName: 'kilo-gateway' };
  const episodeKey = 'o11y:episode:page:error_rate:openai:gpt-4:kilo-gateway';
  const markerKey = 'o11y:alert:page:error_rate:openai:gpt-4:kilo-gateway';

  it('notifies before writing the episode state, then records the cooldown marker', async () => {
    const events: string[] = [];
    const store = new Map<string, string>();
    const kv = {
      get: async (keyOrKeys: string | string[]) => {
        if (Array.isArray(keyOrKeys)) {
          const result = new Map<string, string | null>();
          for (const key of keyOrKeys) result.set(key, store.get(key) ?? null);
          return result;
        }
        return store.get(keyOrKeys) ?? null;
      },
      put: async (key: string, value: string) => {
        events.push(key === episodeKey ? 'episode' : 'marker');
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
    } as unknown as KVNamespace;

    await observePageEpisode(kv, 'error_rate', dimension, 'above', {
      notify: async () => {
        events.push('notify');
      },
    });

    expect(events).toEqual(['notify', 'episode', 'marker']);
    expect(JSON.parse(store.get(episodeKey) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 0,
      ttlRefreshedAt: expect.any(Number) as number,
    });
    expect(store.has(markerKey)).toBe(true);
  });

  it('seeds an absent episode from a legacy marker instead of paging or rewriting the marker', async () => {
    const markerValue = new Date().toISOString();
    const makeStore = () => {
      const store = new Map<string, string>([[markerKey, markerValue]]);
      const puts: string[] = [];
      return {
        store,
        puts,
        kv: {
          get: async (keyOrKeys: string | string[]) => {
            if (Array.isArray(keyOrKeys)) {
              const result = new Map<string, string | null>();
              for (const key of keyOrKeys) result.set(key, store.get(key) ?? null);
              return result;
            }
            return store.get(keyOrKeys) ?? null;
          },
          put: async (key: string, value: string) => {
            puts.push(key);
            store.set(key, value);
          },
          delete: async (key: string) => {
            store.delete(key);
          },
        } as unknown as KVNamespace,
      };
    };

    let pages = 0;
    const above = makeStore();
    await observePageEpisode(above.kv, 'error_rate', dimension, 'above', {
      notify: async () => {
        pages += 1;
      },
    });
    expect(pages).toBe(0);
    expect(above.puts).toEqual([episodeKey]);
    expect(JSON.parse(above.store.get(episodeKey) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 0,
      ttlRefreshedAt: expect.any(Number) as number,
    });

    const below = makeStore();
    await observePageEpisode(below.kv, 'error_rate', dimension, 'below', {
      notify: async () => {
        pages += 1;
      },
    });
    expect(pages).toBe(0);
    expect(below.puts).toEqual([episodeKey]);
    expect(JSON.parse(below.store.get(episodeKey) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 1,
      ttlRefreshedAt: expect.any(Number) as number,
    });
  });

  it('pages a closed episode again even while its cooldown marker is still live', async () => {
    const store = new Map<string, string>([
      [episodeKey, JSON.stringify({ active: false, consecutiveBelowCount: 0 })],
      [markerKey, new Date().toISOString()],
    ]);
    const kv = {
      get: async (keyOrKeys: string | string[]) => {
        if (Array.isArray(keyOrKeys)) {
          const result = new Map<string, string | null>();
          for (const key of keyOrKeys) result.set(key, store.get(key) ?? null);
          return result;
        }
        return store.get(keyOrKeys) ?? null;
      },
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
    } as unknown as KVNamespace;
    let pages = 0;

    await observePageEpisode(kv, 'error_rate', dimension, 'above', {
      notify: async () => {
        pages += 1;
      },
    });

    expect(pages).toBe(1);
    expect(JSON.parse(store.get(episodeKey) ?? '')).toEqual({
      active: true,
      consecutiveBelowCount: 0,
      ttlRefreshedAt: expect.any(Number) as number,
    });
  });

  it('does not rewrite an unchanged active episode with a fresh TTL timestamp', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const store = new Map<string, string>([
      [
        episodeKey,
        JSON.stringify({ active: true, consecutiveBelowCount: 0, ttlRefreshedAt: now - 1_000 }),
      ],
    ]);
    const puts: Array<{ value: string; options?: KVNamespacePutOptions }> = [];
    const kv = {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
        puts.push({ value, options });
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
    } as unknown as KVNamespace;

    await observePageEpisode(kv, 'error_rate', dimension, 'above', {
      notify: async () => {
        throw new Error('an ongoing episode must not page again');
      },
    });

    expect(puts).toEqual([]);
  });

  it('migrates a legacy unchanged active episode to a bounded TTL without paging', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const store = new Map<string, string>([
      [episodeKey, JSON.stringify({ active: true, consecutiveBelowCount: 0 })],
    ]);
    const puts: Array<{ value: string; options?: KVNamespacePutOptions }> = [];
    const kv = {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
        puts.push({ value, options });
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
    } as unknown as KVNamespace;

    await observePageEpisode(kv, 'error_rate', dimension, 'above', {
      notify: async () => {
        throw new Error('an ongoing episode must not page again');
      },
    });

    expect(puts).toEqual([
      {
        value: JSON.stringify({ active: true, consecutiveBelowCount: 0, ttlRefreshedAt: now }),
        options: { expirationTtl: ACTIVE_EPISODE_TTL_SECONDS },
      },
    ]);
  });

  it('refreshes an unchanged stale active episode TTL without paging or closing it', async () => {
    vi.useFakeTimers();
    const now = 1_700_000_000_000;
    vi.setSystemTime(now);
    const stale = now - ACTIVE_EPISODE_TTL_REFRESH_SECONDS * 1000;
    const store = new Map<string, string>([
      [
        episodeKey,
        JSON.stringify({ active: true, consecutiveBelowCount: 0, ttlRefreshedAt: stale }),
      ],
    ]);
    const puts: Array<{ key: string; value: string; options?: KVNamespacePutOptions }> = [];
    const kv = {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string, options?: KVNamespacePutOptions) => {
        puts.push({ key, value, options });
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
    } as unknown as KVNamespace;

    await observePageEpisode(kv, 'error_rate', dimension, 'above', {
      notify: async () => {
        throw new Error('an ongoing episode must not page again');
      },
    });

    expect(puts).toEqual([
      {
        key: episodeKey,
        value: JSON.stringify({ active: true, consecutiveBelowCount: 0, ttlRefreshedAt: now }),
        options: { expirationTtl: ACTIVE_EPISODE_TTL_SECONDS },
      },
    ]);
  });
});
