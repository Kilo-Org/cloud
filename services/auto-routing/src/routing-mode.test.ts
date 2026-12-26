import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AUTO_ROUTING_MODE, type AutoRoutingMode } from '@kilocode/auto-routing-contracts';
import { doCapability, type DoCapabilityEnv } from './do-capability';
import {
  AUTO_ROUTING_MODE_CACHE_MAX_ENTRIES,
  AUTO_ROUTING_MODE_CACHE_TTL_MS,
  AutoRoutingModeConfigDO,
  ageAutoRoutingModeCacheForTest,
  clearAutoRoutingModeCacheForTest,
  getAutoRoutingMode,
  readConfiguredAutoRoutingMode,
  resolveAutoRoutingMode,
  getConfiguredAutoRoutingMode,
  setAutoRoutingMode,
  type AutoRoutingModeEnv,
} from './routing-mode';

function createModeDO(
  initial: Record<string, unknown>,
  env: DoCapabilityEnv = {},
  id = 'object-1'
) {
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
    deleteAll: vi.fn(async () => {
      entries.clear();
    }),
  };
  const modeDO = new AutoRoutingModeConfigDO(
    { storage, id } as unknown as DurableObjectState,
    env as Env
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

  it('marks an unconfigured object once and returns null without further writes', async () => {
    const { modeDO, storage, entries } = createModeDO({});
    await expect(modeDO.getMode()).resolves.toBeNull();
    expect(storage.put).toHaveBeenCalledExactlyOnceWith('persisted', true);
    expect(storage.delete).not.toHaveBeenCalled();

    await expect(modeDO.getMode()).resolves.toBeNull();
    expect(storage.put).toHaveBeenCalledOnce();
    expect(storage.delete).not.toHaveBeenCalled();
    expect(entries.get('persisted')).toBe(true);
  });

  it('returns the same configured mode for repeated reads without writing', async () => {
    const { modeDO, storage } = createModeDO({ mode: 'cost_per_accuracy' });
    await expect(modeDO.getMode()).resolves.toBe('cost_per_accuracy');
    await expect(modeDO.getMode()).resolves.toBe('cost_per_accuracy');
    expect(storage.put).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
  });

  it('clears the mode while persisting the object marker', async () => {
    const { modeDO, storage, entries } = createModeDO({ mode: 'best_accuracy' });

    await modeDO.setMode(null);

    expect(storage.delete).toHaveBeenCalledWith('mode');
    expect(storage.put).toHaveBeenCalledExactlyOnceWith('persisted', true);
    expect(storage.deleteAll).not.toHaveBeenCalled();
    expect(entries.size).toBe(1);
    expect(entries.get('persisted')).toBe(true);

    storage.put.mockClear();
    await expect(modeDO.getMode()).resolves.toBeNull();
    expect(storage.put).not.toHaveBeenCalled();
  });

  it('treats invalid saved modes as unconfigured', async () => {
    const { modeDO } = createModeDO({ mode: 'fastest' });
    await expect(modeDO.getMode()).resolves.toBeNull();
  });
});

describe('AutoRoutingModeConfigDO caller proof', () => {
  afterEach(() => vi.restoreAllMocks());

  const keyed = { AUTO_ROUTING_DO_CAPABILITY_SECRET: 'synthetic-do-capability-key-current-01' };
  const owner = { ownerType: 'user' as const, ownerId: 'user-1' };

  function capturingEnv(objects: Record<string, AutoRoutingModeConfigDO>, env: DoCapabilityEnv) {
    return {
      ...env,
      AUTO_ROUTING_MODE_CONFIG: {
        idFromName: (name: string) => name,
        get: (id: string) => objects[id],
      },
    } as unknown as AutoRoutingModeEnv;
  }

  it('admits its own callers and refuses calls with no proof before touching storage', async () => {
    const { modeDO, storage, entries } = createModeDO(
      { mode: 'best_accuracy' },
      keyed,
      'user:user-1'
    );
    const env = capturingEnv({ 'user:user-1': modeDO }, keyed);

    await setAutoRoutingMode(env, owner, 'cost_per_accuracy');
    await expect(readConfiguredAutoRoutingMode(env, owner)).resolves.toBe('cost_per_accuracy');

    storage.put.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(modeDO.setMode('best_accuracy')).rejects.toThrow('capability refused');
    await expect(modeDO.setMode(null, 'A'.repeat(43))).rejects.toThrow('capability refused');
    await expect(modeDO.getMode()).rejects.toThrow('capability refused');
    expect(storage.put).not.toHaveBeenCalled();
    expect(entries.get('mode')).toBe('cost_per_accuracy');
  });

  it('binds a proof to its method, object and time, and verifies the previous key', async () => {
    const { modeDO } = createModeDO({}, keyed, 'object-1');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const id = (name: string) => name as unknown as DurableObjectId;
    const mint = (method: string, object: string, env: DoCapabilityEnv = keyed) =>
      doCapability(env, 'AutoRoutingModeConfigDO', method, id(object));

    const [read] = await mint('getMode', 'object-1');
    await expect(modeDO.getMode(read)).resolves.toBeNull();
    await expect(modeDO.setMode('best_accuracy', read)).rejects.toThrow('capability refused');
    const [other] = await mint('getMode', 'object-2');
    await expect(modeDO.getMode(other)).rejects.toThrow('capability refused');

    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 90_000);
    await expect(modeDO.getMode(read)).rejects.toThrow('capability refused');
    now.mockRestore();

    const { modeDO: rotated } = createModeDO(
      {},
      {
        AUTO_ROUTING_DO_CAPABILITY_SECRET: 'synthetic-do-capability-key-rotated-02',
        AUTO_ROUTING_DO_CAPABILITY_SECRET_PREVIOUS: keyed.AUTO_ROUTING_DO_CAPABILITY_SECRET,
      },
      'object-1'
    );
    await expect(rotated.getMode(read)).resolves.toBeNull();
  });

  it('refuses every call when the configured key is unusable', async () => {
    const short = { AUTO_ROUTING_DO_CAPABILITY_SECRET: 'short' };
    const { modeDO } = createModeDO({ mode: 'best_accuracy' }, short, 'object-1');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(modeDO.getMode('A'.repeat(43))).rejects.toThrow('unusable');
    await expect(modeDO.getMode()).rejects.toThrow('capability refused');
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
    expect(getMode).toHaveBeenCalledWith('org:org-1');
    expect(getMode).toHaveBeenCalledWith('user:user-1');
  });

  it('starts organization and personal mode reads concurrently on a cold cache', async () => {
    const orgRead = Promise.withResolvers<AutoRoutingMode | null>();
    const userRead = Promise.withResolvers<AutoRoutingMode | null>();
    const started: string[] = [];
    const env = {
      AUTO_ROUTING_MODE_CONFIG: {
        idFromName: (name: string) => name,
        get: (key: string) => ({
          getMode: () => {
            started.push(key);
            return key.startsWith('org:') ? orgRead.promise : userRead.promise;
          },
          setMode: vi.fn(),
        }),
      },
    } as unknown as AutoRoutingModeEnv;
    const flush = async () => {
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
    };

    const pending = resolveAutoRoutingMode(env, { userId: 'user-1', organizationId: 'org-1' });
    await flush();
    expect(started).toEqual(['org:org-1', 'user:user-1']);

    // The personal read resolves first; organization still takes precedence.
    userRead.resolve('cost_per_accuracy');
    await flush();
    orgRead.resolve('best_accuracy');
    await expect(pending).resolves.toEqual({ mode: 'best_accuracy', source: 'org' });
  });

  it('reads both modes on an organization cache miss and keeps organization precedence', async () => {
    const { env, getMode } = modeEnv({
      'user:user-1': 'cost_per_accuracy',
      'org:org-1': 'best_accuracy',
    });
    await expect(
      resolveAutoRoutingMode(env, { userId: 'user-1', organizationId: 'org-1' })
    ).resolves.toEqual({ mode: 'best_accuracy', source: 'org' });
    expect(getMode.mock.calls.map(([key]) => key)).toEqual(['org:org-1', 'user:user-1']);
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

  it('skips personal lookups when an unexpired cached organization mode wins', async () => {
    const { env, getMode } = modeEnv({
      'user:user-1': 'cost_per_accuracy',
      'user:user-2': 'cost_per_accuracy',
      'org:org-1': 'best_accuracy',
    });
    await expect(
      resolveAutoRoutingMode(env, { userId: 'user-1', organizationId: 'org-1' })
    ).resolves.toEqual({ mode: 'best_accuracy', source: 'org' });
    getMode.mockClear();

    await expect(
      resolveAutoRoutingMode(env, { userId: 'user-2', organizationId: 'org-1' })
    ).resolves.toEqual({ mode: 'best_accuracy', source: 'org' });
    expect(getMode).not.toHaveBeenCalled();

    ageAutoRoutingModeCacheForTest(AUTO_ROUTING_MODE_CACHE_TTL_MS);
    await resolveAutoRoutingMode(env, { userId: 'user-2', organizationId: 'org-1' });
    expect(getMode.mock.calls.map(([key]) => key)).toEqual(['org:org-1', 'user:user-2']);
  });

  it('resolves personal mode from an unexpired cached null organization mode', async () => {
    const { env, getMode } = modeEnv({
      'user:user-1': 'best_accuracy',
      'org:org-1': null,
    });
    await expect(
      resolveAutoRoutingMode(env, { userId: 'user-1', organizationId: 'org-1' })
    ).resolves.toEqual({ mode: 'best_accuracy', source: 'user' });
    getMode.mockClear();

    await expect(
      resolveAutoRoutingMode(env, { userId: 'user-1', organizationId: 'org-1' })
    ).resolves.toEqual({ mode: 'best_accuracy', source: 'user' });
    expect(getMode).not.toHaveBeenCalled();
  });
});

describe('platform routing mode cache', () => {
  beforeEach(() => clearAutoRoutingModeCacheForTest());

  const owner = { ownerType: 'user' as const, ownerId: 'user-1' };
  const ownerKey = 'user:user-1';

  function cacheEnv(modes: Record<string, AutoRoutingMode | null>) {
    const getMode = vi.fn(async (key: string) => modes[key] ?? null);
    const setMode = vi.fn(async (key: string, mode: AutoRoutingMode | null) => {
      modes[key] = mode;
    });
    const env = {
      AUTO_ROUTING_MODE_CONFIG: {
        idFromName: (name: string) => name,
        get: (key: string) => ({
          getMode: () => getMode(key),
          setMode: (mode: AutoRoutingMode | null) => setMode(key, mode),
        }),
      },
    } as unknown as AutoRoutingModeEnv;
    return { env, modes, getMode, setMode };
  }

  it('settings reads the object directly on every call', async () => {
    const { env, getMode } = cacheEnv({ [ownerKey]: 'best_accuracy' });

    await expect(readConfiguredAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');
    await expect(readConfiguredAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');

    expect(getMode).toHaveBeenCalledTimes(2);
  });

  it('caches a /decide read for the short TTL and re-reads after it', async () => {
    const { env, getMode } = cacheEnv({ [ownerKey]: 'best_accuracy' });

    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');
    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');
    expect(getMode).toHaveBeenCalledTimes(1);

    ageAutoRoutingModeCacheForTest(AUTO_ROUTING_MODE_CACHE_TTL_MS);
    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');
    expect(getMode).toHaveBeenCalledTimes(2);
  });

  it('a save makes the next /decide read the object again', async () => {
    const { env, getMode } = cacheEnv({});

    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBeNull();
    expect(getMode).toHaveBeenCalledTimes(1);

    await setAutoRoutingMode(env, owner, 'best_accuracy');
    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBe('best_accuracy');
    expect(getMode).toHaveBeenCalledTimes(2);
  });

  it('does not store a read that started before a save', async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { env, modes, getMode } = cacheEnv({});
    let calls = 0;
    getMode.mockImplementation(async (key: string) => {
      calls += 1;
      if (calls === 1) {
        started.resolve();
        await gate.promise;
        return 'best_accuracy';
      }
      return modes[key] ?? null;
    });

    const pending = getConfiguredAutoRoutingMode(env, owner);
    await started.promise;
    await setAutoRoutingMode(env, owner, 'cost_per_accuracy');
    gate.resolve();

    // The in-flight request keeps the value it read, but the save's value must win next time.
    await expect(pending).resolves.toBe('best_accuracy');
    await expect(getConfiguredAutoRoutingMode(env, owner)).resolves.toBe('cost_per_accuracy');
    expect(calls).toBe(2);
  });

  it('caps the isolate cache and evicts the oldest owner', async () => {
    const { env, getMode } = cacheEnv({});
    for (let index = 0; index <= AUTO_ROUTING_MODE_CACHE_MAX_ENTRIES; index += 1) {
      await getConfiguredAutoRoutingMode(env, { ownerType: 'user', ownerId: `user-${index}` });
    }
    const inserted = getMode.mock.calls.length;
    expect(inserted).toBe(AUTO_ROUTING_MODE_CACHE_MAX_ENTRIES + 1);

    // The first owner was evicted, so it reads the object again.
    await getConfiguredAutoRoutingMode(env, { ownerType: 'user', ownerId: 'user-0' });
    expect(getMode).toHaveBeenCalledTimes(inserted + 1);

    // The newest owner is still cached.
    await getConfiguredAutoRoutingMode(env, {
      ownerType: 'user',
      ownerId: `user-${AUTO_ROUTING_MODE_CACHE_MAX_ENTRIES}`,
    });
    expect(getMode).toHaveBeenCalledTimes(inserted + 1);
  });
});
