import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTO_ROUTING_MODE, type AutoRoutingMode } from '@kilocode/auto-routing-contracts';
import {
  AutoRoutingModeConfigDO,
  clearAutoRoutingModeCacheForTest,
  getAutoRoutingMode,
  readConfiguredAutoRoutingMode,
  resolveAutoRoutingMode,
  getConfiguredAutoRoutingMode,
  setAutoRoutingMode,
  type AutoRoutingModeEnv,
} from './routing-mode';

function createModeDO(initial: Record<string, unknown>) {
  const entries = new Map(Object.entries(initial));
  const storage = {
    entries,
    get: async (key: string | string[]) =>
      Array.isArray(key)
        ? new Map(key.filter(name => entries.has(name)).map(name => [name, entries.get(name)]))
        : entries.get(key),
    put: vi.fn(async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      if (typeof keyOrEntries === 'string') entries.set(keyOrEntries, value);
      else for (const [key, entry] of Object.entries(keyOrEntries)) entries.set(key, entry);
    }),
    delete: vi.fn(async (keyOrKeys: string | string[]) => {
      for (const key of typeof keyOrKeys === 'string' ? [keyOrKeys] : keyOrKeys)
        entries.delete(key);
    }),
    list: vi.fn(
      async (options?: { limit?: number }) =>
        new Map([...entries.entries()].slice(0, options?.limit ?? entries.size))
    ),
    deleteAll: vi.fn(async () => {
      entries.clear();
    }),
  };
  const modeDO = new AutoRoutingModeConfigDO(
    { storage } as unknown as DurableObjectState,
    {} as Env
  );
  return { modeDO, storage, entries };
}

describe('AutoRoutingModeConfigDO', () => {
  it.each([{ mode: 'best_accuracy' }, { mode: 'best_accuracy', pool: [{ model: 'a/chat' }] }])(
    'preserves saved owner modes independently of the pool: %j',
    async initial => {
      const { modeDO } = createModeDO(initial);
      await expect(modeDO.getMode()).resolves.toBe('best_accuracy');
      await modeDO.setMode('cost_per_accuracy');
      await expect(modeDO.getMode()).resolves.toBe('cost_per_accuracy');
      await modeDO.setMode(null);
      await expect(modeDO.getMode()).resolves.toBeNull();
    }
  );

  it.each(['conversionPending', 'poolMigratedAt'])(
    'allows mode updates and resets after %s without changing the frozen pool snapshot',
    async marker => {
      const pool = [{ model: 'a/chat' }];
      const snapshot = { mode: 'best_accuracy', pool };
      const markerValue = marker === 'conversionPending' ? snapshot : '2026-10-18T00:00:00.000Z';
      const { modeDO, storage, entries } = createModeDO({
        mode: 'best_accuracy',
        pool,
        [marker]: markerValue,
      });

      await modeDO.setMode('cost_per_accuracy');
      await expect(modeDO.getMode()).resolves.toBe('cost_per_accuracy');
      expect(entries.get(marker)).toEqual(markerValue);
      expect(entries.get('pool')).toEqual(pool);

      await modeDO.setMode(null);
      await expect(modeDO.getMode()).resolves.toBeNull();
      expect(entries.has('mode')).toBe(false);
      expect(entries.get(marker)).toEqual(markerValue);
      expect(storage.deleteAll).not.toHaveBeenCalled();
    }
  );

  it('drops every stored row when a cleared object holds nothing else', async () => {
    const { modeDO, storage, entries } = createModeDO({ mode: 'best_accuracy' });

    await modeDO.setMode(null);

    expect(storage.deleteAll).toHaveBeenCalledOnce();
    expect(entries.size).toBe(0);
  });

  it('treats invalid saved modes as unconfigured', async () => {
    const { modeDO } = createModeDO({ mode: 'fastest' });
    await expect(modeDO.getMode()).resolves.toBeNull();
  });
});

describe('platform routing mode precedence', () => {
  function modeEnv(modes: Record<string, AutoRoutingMode | null>) {
    const getMode = vi.fn(async (key: string) => modes[key] ?? null);
    const setMode = vi.fn(async (key: string, mode: AutoRoutingMode | null) => {
      modes[key] = mode;
    });
    const idFromName = vi.fn((name: string) => name);
    const env = {
      AUTO_ROUTING_MODE_CONFIG: {
        idFromName,
        get: (key: string) => ({
          getMode: () => getMode(key),
          setMode: (mode: AutoRoutingMode | null) => setMode(key, mode),
        }),
      },
    } as unknown as Pick<Env, 'AUTO_ROUTING_MODE_CONFIG'>;
    return { env, getMode, setMode, idFromName };
  }

  it.each([
    { user: null, org: null, expected: DEFAULT_AUTO_ROUTING_MODE },
    { user: 'best_accuracy', org: null, expected: 'best_accuracy' },
    { user: null, org: 'best_accuracy', expected: 'best_accuracy' },
    { user: 'best_accuracy', org: 'cost_per_accuracy', expected: 'cost_per_accuracy' },
    { user: 'cost_per_accuracy', org: 'best_accuracy', expected: 'best_accuracy' },
  ] satisfies {
    user: AutoRoutingMode | null;
    org: AutoRoutingMode | null;
    expected: AutoRoutingMode;
  }[])('resolves organization > personal > default: %j', async ({ user, org, expected }) => {
    const { env, getMode } = modeEnv({ 'user:user-1': user, 'org:org-1': org });
    await expect(
      getAutoRoutingMode(env, { userId: 'user-1', organizationId: 'org-1' })
    ).resolves.toBe(expected);
    expect(getMode).toHaveBeenCalledWith('user:user-1');
    expect(getMode).toHaveBeenCalledWith('org:org-1');
  });

  it('uses personal mode without an organization and returns configured null without defaulting', async () => {
    const { env, idFromName } = modeEnv({ 'user:user-1': 'best_accuracy' });
    await expect(getAutoRoutingMode(env, { userId: 'user-1', organizationId: null })).resolves.toBe(
      'best_accuracy'
    );
    await expect(
      getConfiguredAutoRoutingMode(env, { ownerType: 'org', ownerId: 'org-1' })
    ).resolves.toBeNull();
    expect(idFromName.mock.calls).toEqual([['user:user-1'], ['org:org-1']]);
  });

  it('restores personal inheritance when the organization mode is cleared', async () => {
    const { env } = modeEnv({
      'user:user-1': 'best_accuracy',
      'org:org-1': 'cost_per_accuracy',
    });
    const owner = { userId: 'user-1', organizationId: 'org-1' };
    await expect(getAutoRoutingMode(env, owner)).resolves.toBe('cost_per_accuracy');
    await setAutoRoutingMode(env, { ownerType: 'org', ownerId: 'org-1' }, null);
    await expect(getAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');
  });

  it('keeps the personal mode when the organization mode read fails', async () => {
    const { env, getMode } = modeEnv({ 'user:user-1': 'best_accuracy' });
    getMode.mockImplementation(async key => {
      if (key.startsWith('org:')) throw new Error('mode unavailable');
      return 'best_accuracy';
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        getAutoRoutingMode(env, { userId: 'user-1', organizationId: 'org-1' })
      ).resolves.toBe('best_accuracy');
      await expect(
        resolveAutoRoutingMode(env, { userId: 'user-1', organizationId: 'org-1' })
      ).resolves.toEqual({ mode: 'best_accuracy', source: 'user' });
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('platform routing mode cache', () => {
  beforeEach(() => clearAutoRoutingModeCacheForTest());
  afterEach(() => vi.restoreAllMocks());

  const owner = { ownerType: 'user' as const, ownerId: 'user-1' };
  const ownerKey = 'user:user-1';
  const kvKey = 'routing-mode:user:user-1';

  function cacheEnv(modes: Record<string, AutoRoutingMode | null>, withKv = true) {
    const kv = new Map<string, string>();
    const getMode = vi.fn(async (key: string) => modes[key] ?? null);
    const setMode = vi.fn(async (key: string, mode: AutoRoutingMode | null) => {
      modes[key] = mode;
    });
    const get = vi.fn(async (key: string) => kv.get(key) ?? null);
    const put = vi.fn(async (key: string, value: string) => {
      kv.set(key, value);
    });
    const remove = vi.fn(async (key: string) => {
      kv.delete(key);
    });
    const env = {
      AUTO_ROUTING_MODE_CONFIG: {
        idFromName: (name: string) => name,
        get: (key: string) => ({
          getMode: () => getMode(key),
          setMode: (mode: AutoRoutingMode | null) => setMode(key, mode),
        }),
      },
      ...(withKv ? { AUTO_ROUTING_CONFIG: { get, put, delete: remove } } : {}),
    } as unknown as AutoRoutingModeEnv;
    return { env, kv, getMode, setMode, put, remove };
  }

  it('settings reads the object and never writes the cache', async () => {
    const { env, getMode, put, kv } = cacheEnv({ [ownerKey]: 'best_accuracy' });

    await expect(readConfiguredAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');
    await expect(readConfiguredAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');

    expect(getMode).toHaveBeenCalledTimes(2);
    expect(put).not.toHaveBeenCalled();
    expect(kv.size).toBe(0);
  });

  it('a save writes the object first, then publishes the cache', async () => {
    const { env, kv, getMode, setMode, put } = cacheEnv({});

    await setAutoRoutingMode(env, owner, 'best_accuracy');
    expect(setMode).toHaveBeenCalledWith(ownerKey, 'best_accuracy');
    expect(setMode.mock.invocationCallOrder[0] ?? 0).toBeLessThan(
      put.mock.invocationCallOrder[0] ?? 0
    );
    expect(kv.get(kvKey)).toBe('best_accuracy');

    getMode.mockClear();
    getMode.mockImplementation(async () => {
      throw new Error('the cached read must not wake the object');
    });
    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');
    expect(getMode).not.toHaveBeenCalled();
  });

  it('a save publishes an unset sentinel when the mode is cleared', async () => {
    const { env, kv, getMode } = cacheEnv({ [ownerKey]: 'best_accuracy' });

    await setAutoRoutingMode(env, owner, null);
    expect(kv.get(kvKey)).toBe('__unset__');

    getMode.mockImplementation(async () => {
      throw new Error('the cached read must not wake the object');
    });
    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBeNull();
  });

  it('a failed publish removes the key so an old value cannot survive the save', async () => {
    const { env, kv, put, remove } = cacheEnv({});
    kv.set(kvKey, 'cost_per_accuracy');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    put.mockRejectedValueOnce(new Error('KV put failed'));

    await setAutoRoutingMode(env, owner, 'best_accuracy');

    expect(remove).toHaveBeenCalledWith(kvKey);
    expect(kv.has(kvKey)).toBe(false);
  });

  it('fails the save when the cache can neither be published nor cleared', async () => {
    const { env, put, remove } = cacheEnv({});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    put.mockRejectedValueOnce(new Error('KV put failed'));
    remove.mockRejectedValueOnce(new Error('KV delete failed'));

    await expect(setAutoRoutingMode(env, owner, 'best_accuracy')).rejects.toThrow('KV put failed');
  });

  it('caches an object miss in the isolate without writing KV', async () => {
    const { env, getMode, put } = cacheEnv({});

    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBeNull();
    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBeNull();

    expect(getMode).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
  });

  it('a save clears the isolate miss cache so the next hot read sees it', async () => {
    const { env, getMode } = cacheEnv({}, false);

    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBeNull();
    await setAutoRoutingMode(env, owner, 'best_accuracy');
    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');

    expect(getMode).toHaveBeenCalledTimes(2);
  });

  it('treats a corrupt cache value as a miss and reads the object', async () => {
    const { env, kv, getMode, put } = cacheEnv({ [ownerKey]: 'cost_per_accuracy' });
    kv.set(kvKey, 'fastest');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBe('cost_per_accuracy');

    expect(getMode).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
  });
});
