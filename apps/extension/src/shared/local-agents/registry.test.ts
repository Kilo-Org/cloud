/* eslint-disable max-lines, vitest/max-expects -- one registry record serves connections, Disconnect refusals and stopped handles, and each case reads its own storage */
import { describe, expect, it, vi } from 'vitest';
import { createBrowserTabGroupController } from '../browser-tab-groups';
import { LOCAL_AGENT_ERROR_CODES } from './jsonrpc';
import {
  DEFAULT_CACHE_TTL_MS,
  LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
  LOCAL_AGENT_SESSION_TABS_STORAGE_KEY,
  MAX_CACHED_CONTROLLERS,
  MAX_CACHED_SESSIONS,
  createLocalAgentControllerRegistry,
  createRegistryTabGroupPersistence,
  loadLocalAgentControllers,
  localAgentControllersSchema,
  localAgentSessionTabsSchema,
} from './registry';
import type { LocalAgentStorageArea, LocalAgentStorageKey } from './storage';

const readEnded = (
  sessions:
    | readonly {
        readonly ended: boolean;
        readonly endedAt?: number | undefined;
        readonly sessionHandle: string;
      }[]
    | undefined
): { ended: boolean; endedAt: number; sessionHandle: string }[] =>
  (sessions ?? []).map(session => ({
    ended: session.ended,
    endedAt: session.endedAt ?? 0,
    sessionHandle: session.sessionHandle,
  }));

const CONTROLLER_ID = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const SECOND_CONTROLLER_ID = '11111111-2222-4333-8444-555555555555';
const THIRD_CONTROLLER_ID = '99999999-8888-4777-8666-555555555555';

const createMemoryStorage = (): LocalAgentStorageArea & {
  items: Map<string, unknown>;
} => {
  const items = new Map<string, unknown>();

  return {
    getItem: (key: string) => items.get(key) ?? null,
    items,
    removeItem: (key: string) => {
      items.delete(key);
    },
    setItem: (key: string, value: unknown) => {
      items.set(key, value);
    },
  };
};

const createRegistry = (storage = createMemoryStorage()) => ({
  registry: createLocalAgentControllerRegistry({
    createHandle: () => crypto.randomUUID(),
    now: () => 1000,
    storage,
  }),
  storage,
});

const createUnreadableTabsStorage = (
  backing: ReturnType<typeof createMemoryStorage>,
  writes: LocalAgentStorageKey[],
  options?: { readonly failMetadataWrites?: boolean }
): LocalAgentStorageArea => ({
  getItem: key =>
    key === LOCAL_AGENT_SESSION_TABS_STORAGE_KEY
      ? Promise.reject(new Error('tabs read failed'))
      : backing.getItem(key),
  removeItem: key => {
    writes.push(key);
    return backing.removeItem(key);
  },
  setItem: (key, value) => {
    writes.push(key);

    if (options?.failMetadataWrites === true && key === LOCAL_AGENT_CONTROLLERS_STORAGE_KEY) {
      return Promise.reject(new Error('metadata write failed'));
    }

    return backing.setItem(key, value);
  },
});

const createTemporarilyUnreadableTabsStorage = (
  backing: ReturnType<typeof createMemoryStorage>,
  isUnreadable: () => boolean
): LocalAgentStorageArea => ({
  getItem: key =>
    isUnreadable() && key === LOCAL_AGENT_SESSION_TABS_STORAGE_KEY
      ? Promise.reject(new Error('tabs read failed'))
      : backing.getItem(key),
  removeItem: key => backing.removeItem(key),
  setItem: (key, value) => backing.setItem(key, value),
});

const countRegistryStorage = (storage: LocalAgentStorageArea) => {
  let reads = 0;
  let writes = 0;
  const counted: LocalAgentStorageArea = {
    ...storage,
    getItem: key => {
      reads += Number(key === LOCAL_AGENT_CONTROLLERS_STORAGE_KEY);

      return storage.getItem(key);
    },
    setItem: (key, value) => {
      writes += Number(key === LOCAL_AGENT_CONTROLLERS_STORAGE_KEY);

      return storage.setItem(key, value);
    },
  };

  return { reads: () => reads, storage: counted, writes: () => writes };
};

const countRegistryReads = (storage: LocalAgentStorageArea) => countRegistryStorage(storage);

const SESSION = { cliVersion: '1', cwd: '/tmp', sessionId: 's', title: 't' };

describe('controller registry', () => {
  it('records a controller and its sessions for the connected-agents list', async () => {
    const { registry, storage } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' });
    const opened = await registry.openSession(CONTROLLER_ID, {
      cliVersion: '1.2.3',
      cwd: '/Users/igor/Projects/kilo',
      sessionId: 'session-1',
      title: 'Fix the tests',
    });

    expect(opened.sessionHandle).toMatch(/^[\da-f-]{36}$/u);
    await expect(loadLocalAgentControllers(storage)).resolves.toStrictEqual([
      {
        connectedAt: 1000,
        controllerId: CONTROLLER_ID,
        sessions: [
          {
            cliVersion: '1.2.3',
            cwd: '/Users/igor/Projects/kilo',
            openedAt: 1000,
            sessionHandle: opened.sessionHandle,
            sessionId: 'session-1',
            title: 'Fix the tests',
          },
        ],
        transport: 'loopback',
      },
    ]);
  });

  it('keeps the controller row after its last session closes', async () => {
    const { registry } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, {
      cliVersion: '1',
      cwd: '/tmp',
      sessionId: 's',
      title: 't',
    });

    await expect(registry.closeSession(CONTROLLER_ID, opened.sessionHandle)).resolves.toBe(true);
    const [kept] = await registry.listControllers();
    expect(kept?.sessions).toStrictEqual([]);
  });

  it('names the controller that owns a session handle', async () => {
    const { registry } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    await registry.registerController({
      controllerId: SECOND_CONTROLLER_ID,
      transport: 'loopback',
    });
    const first = await registry.openSession(CONTROLLER_ID, {
      cliVersion: '1',
      cwd: '/tmp',
      sessionId: 's',
      title: 't',
    });
    const second = await registry.openSession(SECOND_CONTROLLER_ID, {
      cliVersion: '1',
      cwd: '/tmp',
      sessionId: 's2',
      title: 't2',
    });

    await expect(registry.lookupSession(first.sessionHandle)).resolves.toStrictEqual({
      controllerId: CONTROLLER_ID,
      kind: 'owned',
    });
    await expect(registry.lookupSession(second.sessionHandle)).resolves.toStrictEqual({
      controllerId: SECOND_CONTROLLER_ID,
      kind: 'owned',
    });
    await expect(
      registry.lookupSession('99999999-8888-4777-8666-555555555555')
    ).resolves.toStrictEqual({ kind: 'missing' });
  });

  it('refuses session.open for a controller that never announced itself', async () => {
    const { registry } = createRegistry();

    await expect(
      registry.openSession(SECOND_CONTROLLER_ID, {
        cliVersion: '1',
        cwd: '/tmp',
        sessionId: 's',
        title: 't',
      })
    ).rejects.toThrow('This controller is not connected.');
  });

  it('drops a disconnected controller and its sessions', async () => {
    const { registry, storage } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    await registry.openSession(CONTROLLER_ID, {
      cliVersion: '1',
      cwd: '/tmp',
      sessionId: 's',
      title: 't',
    });

    await expect(registry.removeController(CONTROLLER_ID)).resolves.not.toBeNull();
    await expect(loadLocalAgentControllers(storage)).resolves.toStrictEqual([]);
  });

  it('reports every open session and clears the registry for Stop all', async () => {
    const { registry, storage } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    await registry.registerController({
      controllerId: SECOND_CONTROLLER_ID,
      transport: 'loopback',
    });
    await registry.registerController({ controllerId: THIRD_CONTROLLER_ID, transport: 'loopback' });

    await Promise.all(
      [CONTROLLER_ID, SECOND_CONTROLLER_ID, THIRD_CONTROLLER_ID].map(controllerId =>
        registry.openSession(controllerId, {
          cliVersion: '1',
          cwd: '/tmp',
          sessionId: controllerId,
          title: controllerId,
        })
      )
    );

    const revoked = await registry.takeAllSessions();

    expect(revoked.map(entry => entry.controllerId).toSorted()).toStrictEqual(
      [CONTROLLER_ID, SECOND_CONTROLLER_ID, THIRD_CONTROLLER_ID].toSorted()
    );
    await expect(loadLocalAgentControllers(storage)).resolves.toStrictEqual([]);
  });

  it('serialises concurrent writes so no session is lost', async () => {
    const { registry } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });

    const handles = await Promise.all(
      ['a', 'b', 'c'].map(sessionId =>
        registry.openSession(CONTROLLER_ID, {
          cliVersion: '1',
          cwd: '/tmp',
          sessionId,
          title: sessionId,
        })
      )
    );

    expect(new Set(handles.map(handle => handle.sessionHandle)).size).toBe(3);
    const [controller] = await registry.listControllers();
    expect(controller?.sessions).toHaveLength(3);
  });

  it('remembers a Stop all in storage, so a restarted worker still knows it, and nothing else', async () => {
    const { registry, storage } = createRegistry();
    const session = { cliVersion: '1', cwd: '/tmp', sessionId: 's', title: 't' };

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' });
    await registry.registerController({
      controllerId: SECOND_CONTROLLER_ID,
      transport: 'loopback',
    });
    const dropped = await registry.openSession(SECOND_CONTROLLER_ID, session);
    // A dropped connection is not the user's decision.
    await registry.removeController(SECOND_CONTROLLER_ID);
    const stopped = await registry.openSession(CONTROLLER_ID, session);
    await registry.takeAllSessions();
    // Later writes keep the memory.
    await registry.registerController({ controllerId: THIRD_CONTROLLER_ID, transport: 'loopback' });

    const restarted = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 2000,
      storage,
    });

    await expect(restarted.lookupSession(stopped.sessionHandle)).resolves.toStrictEqual({
      kind: 'stopped',
    });
    await expect(restarted.lookupSession(dropped.sessionHandle)).resolves.toStrictEqual({
      kind: 'missing',
    });
  });

  it('keeps the stopped-handle memory bounded', async () => {
    const { registry } = createRegistry();
    const handles: string[] = [];

    for (let round = 0; round < 300; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- one stop per round, in order
      await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' });
      // eslint-disable-next-line no-await-in-loop -- see above
      const opened = await registry.openSession(CONTROLLER_ID, {
        cliVersion: '1',
        cwd: '/tmp',
        sessionId: String(round),
        title: 't',
      });
      handles.push(opened.sessionHandle);
      // eslint-disable-next-line no-await-in-loop -- see above
      await registry.takeAllSessions();
    }

    await expect(registry.lookupSession(String(handles[0]))).resolves.toStrictEqual({
      kind: 'missing',
    });
    await expect(registry.lookupSession(String(handles.at(-1)))).resolves.toStrictEqual({
      kind: 'stopped',
    });
  });

  it('drops a disconnected controller and refuses it after a restart', async () => {
    const { registry, storage } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' });
    await registry.openSession(CONTROLLER_ID, SESSION);

    await expect(registry.revokeController(CONTROLLER_ID)).resolves.toMatchObject({
      sessions: [{ sessionId: 's' }],
    });

    // The hub announces the same controller again after the extension reconnects or restarts.
    const restarted = createRegistry(storage).registry;

    await expect(
      restarted.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' })
    ).resolves.toBe(false);
    await expect(restarted.openSession(CONTROLLER_ID, SESSION)).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.userStopped,
    });
    await expect(loadLocalAgentControllers(storage)).resolves.toStrictEqual([]);
  });

  it("remembers a Disconnect's sessions as stopped, also after a restart and after its CLI connection ends", async () => {
    const { registry, storage } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    await registry.revokeController(CONTROLLER_ID);
    await registry.removeController(CONTROLLER_ID);

    await expect(
      createRegistry(storage).registry.lookupSession(opened.sessionHandle)
    ).resolves.toStrictEqual({ kind: 'stopped' });
  });

  it('returns stopped before owned when a handle is in both sets', async () => {
    const { registry, storage } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    const stored = localAgentControllersSchema.parse(
      storage.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );

    storage.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      ...stored,
      stopped: [opened.sessionHandle],
    });
    registry.invalidate();

    await expect(registry.lookupSession(opened.sessionHandle)).resolves.toStrictEqual({
      kind: 'stopped',
    });
  });

  it('reads storage once per session lookup', async () => {
    const counted = countRegistryReads(createMemoryStorage());
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage: counted.storage,
    });

    await registry.lookupSession(crypto.randomUUID());
    expect(counted.reads()).toBe(1);
  });

  it('surfaces a storage failure from a session lookup', async () => {
    const storage = createMemoryStorage();
    const { registry } = createRegistry({
      ...storage,
      getItem: () => Promise.reject(new Error('storage unavailable')),
    });

    await expect(registry.lookupSession(crypto.randomUUID())).rejects.toThrow(
      'storage unavailable'
    );
  });

  it('keeps refusing a disconnected controller through Stop all and its own disconnect', async () => {
    const { registry } = createRegistry();

    await registry.revokeController(CONTROLLER_ID);
    await registry.takeAllSessions();

    await expect(
      registry.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' })
    ).resolves.toBe(false);

    // The refused side announces its own disconnect, so that announcement must not lift the refusal.
    await registry.removeController(CONTROLLER_ID);

    await expect(
      registry.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' })
    ).resolves.toBe(false);
  });

  it('coalesces concurrent cold reads into one storage read and one parse', async () => {
    const counted = countRegistryStorage(createMemoryStorage());
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage: counted.storage,
    });
    const parse = vi.spyOn(localAgentControllersSchema, 'safeParse');

    const handle = crypto.randomUUID();
    const lookups = await Promise.all([
      registry.lookupSession(handle),
      registry.lookupSession(handle),
      registry.lookupSession(handle),
    ]);

    expect(lookups).toStrictEqual([{ kind: 'missing' }, { kind: 'missing' }, { kind: 'missing' }]);
    expect(counted.reads()).toBe(1);
    // eslint-disable-next-line vitest/prefer-called-times -- a single parse per cold burst reads clearer as once
    expect(parse).toHaveBeenCalledOnce();
    parse.mockRestore();
  });

  it('serves warm reads without storage reads, parses, or queued writes', async () => {
    const counted = countRegistryStorage(createMemoryStorage());
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage: counted.storage,
    });
    const parse = vi.spyOn(localAgentControllersSchema, 'safeParse');

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    await registry.revokeController(SECOND_CONTROLLER_ID);
    const readsBefore = counted.reads();
    const writesBefore = counted.writes();
    const parsesBefore = parse.mock.calls.length;

    await expect(registry.lookupSession(opened.sessionHandle)).resolves.toStrictEqual({
      controllerId: CONTROLLER_ID,
      kind: 'owned',
    });
    await expect(registry.lookupSession(crypto.randomUUID())).resolves.toStrictEqual({
      kind: 'missing',
    });
    await expect(registry.listControllers()).resolves.toHaveLength(1);
    await expect(
      registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' })
    ).resolves.toBe(true);
    await expect(
      registry.registerController({ controllerId: SECOND_CONTROLLER_ID, transport: 'native' })
    ).resolves.toBe(false);
    await expect(registry.removeController(THIRD_CONTROLLER_ID)).resolves.toBeNull();
    await expect(registry.takeAllSessions()).resolves.not.toHaveLength(0);
    const writesAfterStop = counted.writes();
    await expect(registry.takeAllSessions()).resolves.toStrictEqual([]);

    expect(counted.writes()).toBe(writesAfterStop);
    expect(counted.reads()).toBe(readsBefore);
    expect(counted.writes()).toBe(writesBefore + 1);
    expect(parse).toHaveBeenCalledTimes(parsesBefore);
    parse.mockRestore();
  });

  it('returns copies of cached controllers so callers cannot corrupt the snapshot', async () => {
    const { registry } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    const first = await registry.listControllers();
    const [firstController] = first;

    firstController?.sessions.splice(0);
    first.length = 0;
    const second = await registry.listControllers();

    expect(second).toHaveLength(1);
    expect(second[0]?.sessions).toStrictEqual([
      expect.objectContaining({ sessionHandle: opened.sessionHandle }),
    ]);
    await expect(registry.lookupSession(opened.sessionHandle)).resolves.toStrictEqual({
      controllerId: CONTROLLER_ID,
      kind: 'owned',
    });
  });

  it('reads a warm snapshot before a synchronous invalidation without touching storage', async () => {
    const counted = countRegistryStorage(createMemoryStorage());
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage: counted.storage,
    });

    await registry.listControllers();
    const readsBefore = counted.reads();
    const lookup = registry.lookupSession(crypto.randomUUID());
    registry.invalidate();

    await expect(lookup).resolves.toStrictEqual({ kind: 'missing' });
    expect(counted.reads()).toBe(readsBefore);
  });

  it('reloads the registry after its cache TTL expires', async () => {
    let clock = 1000;
    const counted = countRegistryStorage(createMemoryStorage());
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => clock,
      storage: counted.storage,
    });

    await registry.lookupSession(crypto.randomUUID());
    await registry.lookupSession(crypto.randomUUID());
    expect(counted.reads()).toBe(1);

    clock += DEFAULT_CACHE_TTL_MS;
    await registry.lookupSession(crypto.randomUUID());
    expect(counted.reads()).toBe(2);
  });

  it('does not cache snapshots above the controller or session bounds', async () => {
    const sessions = (count: number) =>
      Array.from({ length: count }, () => ({
        cliVersion: '1',
        cwd: '/tmp',
        openedAt: 1000,
        sessionHandle: crypto.randomUUID(),
        sessionId: crypto.randomUUID(),
        title: 't',
      }));
    const tooManyControllers = Array.from({ length: MAX_CACHED_CONTROLLERS + 1 }, () => ({
      connectedAt: 1000,
      controllerId: crypto.randomUUID(),
      sessions: [],
      transport: 'native' as const,
    }));
    const oversizeStates = [
      { controllers: tooManyControllers, revoked: [], stopped: [] },
      {
        controllers: [
          {
            connectedAt: 1000,
            controllerId: CONTROLLER_ID,
            sessions: sessions(MAX_CACHED_SESSIONS + 1),
            transport: 'native' as const,
          },
        ],
        revoked: [],
        stopped: [],
      },
    ];

    for (const state of oversizeStates) {
      const seeded = createMemoryStorage();
      seeded.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, state);
      const counted = countRegistryStorage(seeded);
      const registry = createLocalAgentControllerRegistry({
        createHandle: () => crypto.randomUUID(),
        now: () => 1000,
        storage: counted.storage,
      });

      // eslint-disable-next-line no-await-in-loop -- each bound is checked on its own registry
      await registry.lookupSession(crypto.randomUUID());
      // eslint-disable-next-line no-await-in-loop -- see above
      await registry.lookupSession(crypto.randomUUID());
      expect(counted.reads()).toBe(2);
    }
  });

  it('reloads after an explicit invalidation', async () => {
    const counted = countRegistryStorage(createMemoryStorage());
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage: counted.storage,
    });

    await registry.listControllers();
    await registry.listControllers();
    expect(counted.reads()).toBe(1);

    registry.invalidate();
    await registry.listControllers();
    expect(counted.reads()).toBe(2);
  });

  it('invalidates the cache when a write fails', async () => {
    const storage = createMemoryStorage();
    const counted = countRegistryStorage(storage);
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage: counted.storage,
    });

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    await registry.listControllers();
    const readsBefore = counted.reads();
    const baseStorage: LocalAgentStorageArea = { ...counted.storage };
    const baseSetItem = (key: LocalAgentStorageKey, value: unknown) =>
      baseStorage.setItem(key, value);

    counted.storage.setItem = () => Promise.reject(new Error('write failed'));

    await expect(registry.openSession(CONTROLLER_ID, SESSION)).rejects.toThrow('write failed');
    counted.storage.setItem = baseSetItem;

    await expect(registry.listControllers()).resolves.toHaveLength(1);
    expect(counted.reads()).toBe(readsBefore + 1);
  });

  it('makes reads wait for an in-flight write so a racing lookup sees it', async () => {
    const storage = createMemoryStorage();
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    const write = Promise.withResolvers<void>();
    const baseStorage: LocalAgentStorageArea = { ...storage };
    const baseSetItem = (key: LocalAgentStorageKey, value: unknown) =>
      baseStorage.setItem(key, value);

    storage.setItem = async (key, value) => {
      await write.promise;

      return baseSetItem(key, value);
    };

    const revoked = registry.revokeController(CONTROLLER_ID);
    let lookedUp = false;
    const lookup = (async () => {
      const result = await registry.lookupSession(opened.sessionHandle);
      lookedUp = true;

      return result;
    })();

    await Promise.resolve();
    await Promise.resolve();
    expect(lookedUp).toBe(false);

    write.resolve();
    await revoked;
    await expect(lookup).resolves.toStrictEqual({ kind: 'stopped' });
  });

  it('keeps every refusal, however many the user made', async () => {
    const { registry } = createRegistry();
    const controllerIds = [
      CONTROLLER_ID,
      SECOND_CONTROLLER_ID,
      ...Array.from({ length: 63 }, () => crypto.randomUUID()),
    ];

    // The registry queue runs the revocations in call order.
    await Promise.all(controllerIds.map(controllerId => registry.revokeController(controllerId)));

    await expect(
      registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' })
    ).resolves.toBe(false);
    await expect(
      registry.registerController({ controllerId: SECOND_CONTROLLER_ID, transport: 'native' })
    ).resolves.toBe(false);
  });
});

describe('canonical tab-group session storage', () => {
  it('keeps live tab-group state and ended sessions in one disjoint record', async () => {
    const { registry, storage } = createRegistry();
    const persistence = createRegistryTabGroupPersistence(registry);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    await persistence.write([
      {
        ended: false,
        groupId: 7,
        sessionHandle: opened.sessionHandle,
        tabs: [1, 2],
        title: 'Work',
      },
    ]);

    await expect(persistence.read()).resolves.toStrictEqual([
      {
        ended: false,
        groupId: 7,
        sessionHandle: opened.sessionHandle,
        tabs: [1, 2],
        title: 'Work',
      },
    ]);

    await registry.closeSession(CONTROLLER_ID, opened.sessionHandle);

    const stored = localAgentControllersSchema.parse(
      storage.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );
    expect(stored.controllers[0]?.sessions).toStrictEqual([]);
    expect(stored.endedSessions).toStrictEqual([
      {
        endedAt: 1000,
        groupId: 7,
        sessionHandle: opened.sessionHandle,
        tabs: [],
        title: 'Work',
      },
    ]);
    expect(storage.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)).not.toHaveProperty(
      'endedSessions.0.tabs'
    );
    expect(
      localAgentSessionTabsSchema.parse(storage.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY))
    ).toStrictEqual({ [opened.sessionHandle]: [1, 2] });
    await expect(persistence.read()).resolves.toStrictEqual([
      {
        ended: true,
        endedAt: 1000,
        groupId: 7,
        sessionHandle: opened.sessionHandle,
        tabs: [1, 2],
        title: 'Work',
      },
    ]);
  });

  it('clears an ended session group id when its tab group is dissolved', async () => {
    const { registry } = createRegistry();
    const persistence = createRegistryTabGroupPersistence(registry);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    await persistence.write([
      {
        ended: false,
        groupId: 7,
        sessionHandle: opened.sessionHandle,
        tabs: [1],
        title: 'Work',
      },
    ]);
    await registry.closeSession(CONTROLLER_ID, opened.sessionHandle);
    await expect(persistence.read()).resolves.toStrictEqual([
      {
        ended: true,
        endedAt: 1000,
        groupId: 7,
        sessionHandle: opened.sessionHandle,
        tabs: [1],
        title: 'Work',
      },
    ]);

    await persistence.write([
      {
        ended: true,
        endedAt: 1000,
        sessionHandle: opened.sessionHandle,
        tabs: [],
        title: 'Work',
      },
    ]);

    await expect(persistence.read()).resolves.toStrictEqual([
      {
        ended: true,
        endedAt: 1000,
        sessionHandle: opened.sessionHandle,
        tabs: [],
        title: 'Work',
      },
    ]);
  });

  it('rolls back a discarded open without leaving an ended session', async () => {
    const { registry, storage } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    await registry.closeSession(CONTROLLER_ID, opened.sessionHandle, { discard: true });

    const stored = localAgentControllersSchema.parse(
      storage.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );
    expect(stored.controllers[0]?.sessions).toStrictEqual([]);
    expect(stored.endedSessions).toStrictEqual([]);
  });

  it('discards a failed open even after a concurrent Stop all already ended and stopped it', async () => {
    const { registry, storage } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    await registry.takeAllSessions();

    await expect(
      registry.closeSession(CONTROLLER_ID, opened.sessionHandle, { discard: true })
    ).resolves.toBe(true);

    // A stale browser write from the pending open must not recreate the handle as ended.
    await createRegistryTabGroupPersistence(registry).write([
      {
        ended: true,
        endedAt: 5,
        groupId: 7,
        sessionHandle: opened.sessionHandle,
        tabs: [1],
        title: SESSION.title,
      },
    ]);

    const restarted = createRegistry(storage).registry;
    await expect(restarted.readTabGroupSessions()).resolves.toStrictEqual([]);
    await expect(restarted.lookupSession(opened.sessionHandle)).resolves.toStrictEqual({
      kind: 'missing',
    });
  });

  it('keeps an ended session when a stale tab-group snapshot still reports it live', async () => {
    const { registry, storage } = createRegistry();
    const persistence = createRegistryTabGroupPersistence(registry);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    const preRemoval = [
      {
        ended: false,
        groupId: 7,
        sessionHandle: opened.sessionHandle,
        tabs: [1, 2],
        title: SESSION.title,
      },
    ];
    await persistence.write(preRemoval);
    await registry.removeController(CONTROLLER_ID);

    // A tab event or another session's write can still carry the snapshot taken before removal.
    await persistence.write([
      {
        ended: false,
        groupId: 8,
        sessionHandle: opened.sessionHandle,
        tabs: [9],
        title: 'Stale',
      },
    ]);

    const restarted = createRegistry(storage).registry;
    await expect(restarted.readTabGroupSessions()).resolves.toStrictEqual([
      {
        ended: true,
        endedAt: 1000,
        groupId: 7,
        sessionHandle: opened.sessionHandle,
        tabs: [1, 2],
        title: SESSION.title,
      },
    ]);
  });

  it('moves dropped and stopped sessions into ended sessions with monotonic timestamps', async () => {
    const { registry } = createRegistry();

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    await registry.registerController({
      controllerId: SECOND_CONTROLLER_ID,
      transport: 'loopback',
    });
    const first = await registry.openSession(CONTROLLER_ID, SESSION);
    const second = await registry.openSession(SECOND_CONTROLLER_ID, SESSION);

    await registry.removeController(CONTROLLER_ID);
    await registry.takeAllSessions();

    const ended = await registry.readTabGroupSessions();
    expect(ended).toHaveLength(2);
    const sessions = readEnded(ended);
    const timestamps = sessions.map(entry => entry.endedAt);
    expect(new Set(timestamps).size).toBe(2);
    expect(timestamps).toStrictEqual([...timestamps].toSorted((left, right) => left - right));
    expect(sessions.map(entry => entry.sessionHandle).toSorted()).toStrictEqual(
      [first.sessionHandle, second.sessionHandle].toSorted()
    );
    expect(sessions.every(entry => entry.ended)).toBe(true);
  });

  it('round-trips a session and its adoptable group through a worker restart', async () => {
    const { registry } = createRegistry();
    const persistence = createRegistryTabGroupPersistence(registry);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const first = await registry.openSession(CONTROLLER_ID, SESSION);
    const before = createBrowserTabGroupController({ api: {}, persistence });
    await before.restore();
    await before.openSession({
      controllerId: CONTROLLER_ID,
      sessionHandle: first.sessionHandle,
      title: 'Work',
    });
    await before.shareActiveTab({ sessionHandle: first.sessionHandle, tabId: 7 });
    await before.closeSession({ sessionHandle: first.sessionHandle });

    // The browser closed first; the live row still owns the tabs until the registry close moves it.
    await expect(registry.readTabGroupSessions()).resolves.toStrictEqual([
      expect.objectContaining({
        ended: false,
        sessionHandle: first.sessionHandle,
        tabs: [7],
      }),
    ]);
    await registry.closeSession(CONTROLLER_ID, first.sessionHandle);

    const after = createBrowserTabGroupController({ api: {}, persistence });
    await after.restore();
    expect(after.listSessions()).toStrictEqual([
      {
        ended: true,
        sessionHandle: first.sessionHandle,
        tabs: [7],
        title: 'Work',
      },
    ]);

    const next = await registry.openSession(CONTROLLER_ID, SESSION);
    await expect(after.adoptEnded({ sessionHandle: next.sessionHandle })).resolves.toStrictEqual({
      kind: 'adopted',
    });
    expect(after.tabsForSession(next.sessionHandle)).toStrictEqual([7]);
    await expect(registry.readTabGroupSessions()).resolves.toStrictEqual([
      expect.objectContaining({
        ended: false,
        sessionHandle: next.sessionHandle,
        tabs: [7],
        title: 'Work',
      }),
    ]);
  });

  it('retires an adopted handle that is still live in a controller', async () => {
    const { registry, storage } = createRegistry();
    const persistence = createRegistryTabGroupPersistence(registry);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    await registry.registerController({
      controllerId: SECOND_CONTROLLER_ID,
      transport: 'native',
    });
    const adopted = await registry.openSession(CONTROLLER_ID, SESSION);
    const live = await registry.openSession(SECOND_CONTROLLER_ID, SESSION);
    await persistence.write([
      {
        ended: false,
        groupId: 7,
        sessionHandle: adopted.sessionHandle,
        tabs: [1, 2],
        title: SESSION.title,
      },
      {
        ended: false,
        sessionHandle: live.sessionHandle,
        tabs: [],
        title: SESSION.title,
      },
    ]);

    await persistence.write(
      [
        {
          ended: false,
          groupId: 7,
          sessionHandle: live.sessionHandle,
          tabs: [1, 2],
          title: SESSION.title,
        },
      ],
      { adopted: [adopted.sessionHandle] }
    );

    await expect(registry.readTabGroupSessions()).resolves.toStrictEqual([
      {
        ended: false,
        groupId: 7,
        sessionHandle: live.sessionHandle,
        tabs: [1, 2],
        title: SESSION.title,
      },
    ]);
    await expect(registry.lookupSession(adopted.sessionHandle)).resolves.toStrictEqual({
      kind: 'missing',
    });
    await expect(createRegistry(storage).registry.readTabGroupSessions()).resolves.toStrictEqual([
      {
        ended: false,
        groupId: 7,
        sessionHandle: live.sessionHandle,
        tabs: [1, 2],
        title: SESSION.title,
      },
    ]);
  });

  it('uses the canonical ended ordering across mixed close paths and a restart', async () => {
    const { registry, storage } = createRegistry();
    const persistence = createRegistryTabGroupPersistence(registry);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    await registry.registerController({
      controllerId: SECOND_CONTROLLER_ID,
      transport: 'native',
    });
    const first = await registry.openSession(CONTROLLER_ID, SESSION);
    const second = await registry.openSession(SECOND_CONTROLLER_ID, SESSION);
    let nextGroupId = 1;
    const controller = createBrowserTabGroupController({
      api: { group: () => Promise.resolve(nextGroupId++) },
      persistence,
    });
    await controller.restore();
    await controller.openSession({
      controllerId: CONTROLLER_ID,
      sessionHandle: first.sessionHandle,
      title: 'One',
    });
    await controller.shareActiveTab({ sessionHandle: first.sessionHandle, tabId: 11 });
    await controller.openSession({
      controllerId: SECOND_CONTROLLER_ID,
      sessionHandle: second.sessionHandle,
      title: 'Two',
    });
    await controller.shareActiveTab({ sessionHandle: second.sessionHandle, tabId: 22 });

    // A registry-first close stamps second before the browser closes it.
    await registry.removeController(SECOND_CONTROLLER_ID);
    // A browser-first close of first gets an older local timestamp, then the registry stamps it newer.
    await controller.closeSession({ sessionHandle: first.sessionHandle });
    await registry.closeSession(CONTROLLER_ID, first.sessionHandle);
    // Closing the registry-first session afterwards syncs both timestamps from the canonical record.
    await controller.closeSession({ sessionHandle: second.sessionHandle });

    const snapshot = structuredClone(storage.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY));
    const cloneStorage = createMemoryStorage();
    cloneStorage.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, snapshot);
    const cloneRegistry = createRegistry(cloneStorage).registry;
    const cloneController = createBrowserTabGroupController({
      api: {},
      persistence: createRegistryTabGroupPersistence(cloneRegistry),
    });
    await cloneController.restore();
    const cloneTarget = await cloneRegistry.openSession(CONTROLLER_ID, SESSION);
    await expect(
      cloneController.adoptEnded({ sessionHandle: cloneTarget.sessionHandle })
    ).resolves.toStrictEqual({ groupId: 1, kind: 'adopted' });

    // The live worker picks the same newest group without an extra write.
    const target = await registry.openSession(CONTROLLER_ID, SESSION);
    await expect(
      controller.adoptEnded({ sessionHandle: target.sessionHandle })
    ).resolves.toStrictEqual({ groupId: 1, kind: 'adopted' });
  });

  it('keeps consecutive browser-first closes ordered after the registry stamps them', async () => {
    const { registry, storage } = createRegistry();
    const persistence = createRegistryTabGroupPersistence(registry);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const first = await registry.openSession(CONTROLLER_ID, SESSION);
    const second = await registry.openSession(CONTROLLER_ID, SESSION);
    let nextGroupId = 1;
    const controller = createBrowserTabGroupController({
      api: { group: () => Promise.resolve(nextGroupId++) },
      persistence,
    });
    await controller.restore();
    await controller.openSession({
      controllerId: CONTROLLER_ID,
      sessionHandle: first.sessionHandle,
      title: 'One',
    });
    await controller.shareActiveTab({ sessionHandle: first.sessionHandle, tabId: 11 });
    await controller.openSession({
      controllerId: CONTROLLER_ID,
      sessionHandle: second.sessionHandle,
      title: 'Two',
    });
    await controller.shareActiveTab({ sessionHandle: second.sessionHandle, tabId: 22 });

    // Both close browser-first: the registry stamps each one after its browser write.
    await controller.closeSession({ sessionHandle: first.sessionHandle });
    await registry.closeSession(CONTROLLER_ID, first.sessionHandle);
    await controller.closeSession({ sessionHandle: second.sessionHandle });
    await registry.closeSession(CONTROLLER_ID, second.sessionHandle);

    const snapshot = structuredClone(storage.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY));
    const cloneStorage = createMemoryStorage();
    cloneStorage.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, snapshot);
    const cloneRegistry = createRegistry(cloneStorage).registry;
    const cloneController = createBrowserTabGroupController({
      api: {},
      persistence: createRegistryTabGroupPersistence(cloneRegistry),
    });
    await cloneController.restore();
    const cloneTarget = await cloneRegistry.openSession(CONTROLLER_ID, SESSION);
    await expect(
      cloneController.adoptEnded({ sessionHandle: cloneTarget.sessionHandle })
    ).resolves.toStrictEqual({ groupId: 2, kind: 'adopted' });

    // The live worker agrees with a restored one without another write.
    const target = await registry.openSession(CONTROLLER_ID, SESSION);
    await expect(
      controller.adoptEnded({ sessionHandle: target.sessionHandle })
    ).resolves.toStrictEqual({ groupId: 2, kind: 'adopted' });
  });

  it('reads undefined when the canonical record is unreadable', async () => {
    const storage = createMemoryStorage();
    storage.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, { controllers: 'nope' });
    const persistence = createRegistryTabGroupPersistence(createRegistry(storage).registry);

    await expect(persistence.read()).resolves.toBeUndefined();
  });

  it('never records a live handle as both live and ended', async () => {
    const { registry } = createRegistry();
    const persistence = createRegistryTabGroupPersistence(registry);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    await persistence.write([
      {
        ended: true,
        endedAt: 5,
        sessionHandle: opened.sessionHandle,
        tabs: [3],
        title: 'Work',
      },
    ]);

    await expect(persistence.read()).resolves.toStrictEqual([
      {
        ended: false,
        sessionHandle: opened.sessionHandle,
        tabs: [3],
        title: 'Work',
      },
    ]);
  });

  it('keeps legacy controller payloads without tab-group fields valid', () => {
    const legacySession = {
      cliVersion: '1',
      cwd: '/tmp',
      openedAt: 1000,
      sessionHandle: CONTROLLER_ID,
      sessionId: 'session-1',
      title: 'Work',
    };
    const parsed = localAgentControllersSchema.parse({
      controllers: [
        {
          connectedAt: 1000,
          controllerId: CONTROLLER_ID,
          sessions: [legacySession],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [],
    });

    expect(parsed.endedSessions).toStrictEqual([]);
    expect(parsed.controllers[0]?.sessions[0]).toStrictEqual(legacySession);
  });

  it('writes only the dedicated tab key for tab-only updates and skips no-op writes', async () => {
    const backing = createMemoryStorage();
    const writes: { key: LocalAgentStorageKey; value: unknown }[] = [];
    const storage: LocalAgentStorageArea = {
      getItem: key => backing.getItem(key),
      removeItem: key => backing.removeItem(key),
      setItem: (key, value) => {
        writes.push({ key, value });
        return backing.setItem(key, value);
      },
    };
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    const persistence = createRegistryTabGroupPersistence(registry);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    writes.length = 0;

    const live = {
      ended: false,
      sessionHandle: opened.sessionHandle,
      tabs: [1, 2],
      title: SESSION.title,
    };
    await persistence.write([live]);

    expect(writes.map(write => write.key)).toStrictEqual([LOCAL_AGENT_SESSION_TABS_STORAGE_KEY]);
    expect(
      localAgentSessionTabsSchema.parse(backing.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY))
    ).toStrictEqual({ [opened.sessionHandle]: [1, 2] });
    expect(
      localAgentControllersSchema.parse(backing.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY))
        .controllers[0]?.sessions[0]?.tabs
    ).toBeUndefined();

    writes.length = 0;
    await persistence.write([live]);
    expect(writes).toStrictEqual([]);

    const updated = { ...live, groupId: 7, title: 'Work' };
    await persistence.write([updated]);
    expect(writes.map(write => write.key)).toStrictEqual([LOCAL_AGENT_CONTROLLERS_STORAGE_KEY]);
    const metadata = localAgentControllersSchema.parse(
      backing.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );
    expect(metadata.controllers[0]?.sessions[0]).toMatchObject({ groupId: 7, title: 'Work' });
    expect(metadata.controllers[0]?.sessions[0]?.tabs).toBeUndefined();
    expect(
      localAgentSessionTabsSchema.parse(backing.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY))
    ).toStrictEqual({ [opened.sessionHandle]: [1, 2] });

    writes.length = 0;
    await persistence.write([updated]);
    expect(writes).toStrictEqual([]);
  });

  it('persists legacy inline tabs before stripping them from a metadata write', async () => {
    const backing = createMemoryStorage();
    backing.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [
        {
          connectedAt: 1000,
          controllerId: CONTROLLER_ID,
          sessions: [
            {
              cliVersion: '1',
              cwd: '/tmp',
              openedAt: 1000,
              sessionHandle: CONTROLLER_ID,
              sessionId: 'session-1',
              tabs: [4, 5],
              title: 'Old',
            },
          ],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [],
    });
    const writes: LocalAgentStorageKey[] = [];
    const storage: LocalAgentStorageArea = {
      getItem: key => backing.getItem(key),
      removeItem: key => backing.removeItem(key),
      setItem: (key, value) => {
        writes.push(key);
        return backing.setItem(key, value);
      },
    };
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    const persistence = createRegistryTabGroupPersistence(registry);

    await persistence.write([
      { ended: false, sessionHandle: CONTROLLER_ID, tabs: [4, 5], title: 'Renamed' },
    ]);

    expect(writes).toStrictEqual([
      LOCAL_AGENT_SESSION_TABS_STORAGE_KEY,
      LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
    ]);
    expect(
      localAgentSessionTabsSchema.parse(backing.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY))
    ).toStrictEqual({ [CONTROLLER_ID]: [4, 5] });
    const persisted = localAgentControllersSchema.parse(
      backing.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );
    expect(persisted.controllers[0]?.sessions[0]).toMatchObject({ title: 'Renamed' });
    expect(persisted.controllers[0]?.sessions[0]?.tabs).toBeUndefined();

    const restarted = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    await expect(restarted.readTabGroupSessions()).resolves.toStrictEqual([
      { ended: false, sessionHandle: CONTROLLER_ID, tabs: [4, 5], title: 'Renamed' },
    ]);
  });

  it('strips stale inline tabs on a tab-only update of a legacy record', async () => {
    const backing = createMemoryStorage();
    backing.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [
        {
          connectedAt: 1000,
          controllerId: CONTROLLER_ID,
          sessions: [
            {
              cliVersion: '1',
              cwd: '/tmp',
              openedAt: 1000,
              sessionHandle: CONTROLLER_ID,
              sessionId: 'session-1',
              tabs: [4, 5],
              title: 'Work',
            },
          ],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [],
    });
    const writes: LocalAgentStorageKey[] = [];
    const storage: LocalAgentStorageArea = {
      getItem: key => backing.getItem(key),
      removeItem: key => backing.removeItem(key),
      setItem: (key, value) => {
        writes.push(key);
        return backing.setItem(key, value);
      },
    };
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    const persistence = createRegistryTabGroupPersistence(registry);

    await persistence.write([
      { ended: false, sessionHandle: CONTROLLER_ID, tabs: [9], title: 'Work' },
    ]);

    expect(writes).toStrictEqual([
      LOCAL_AGENT_SESSION_TABS_STORAGE_KEY,
      LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
    ]);
    expect(
      localAgentSessionTabsSchema.parse(backing.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY))
    ).toStrictEqual({ [CONTROLLER_ID]: [9] });
    expect(backing.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)).not.toHaveProperty(
      'controllers.0.sessions.0.tabs'
    );

    const restarted = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    await expect(restarted.readTabGroupSessions()).resolves.toStrictEqual([
      { ended: false, sessionHandle: CONTROLLER_ID, tabs: [9], title: 'Work' },
    ]);
  });

  it('rolls back the tab key when the metadata write fails after it', async () => {
    const storage = createMemoryStorage();
    const { registry } = createRegistry(storage);
    const persistence = createRegistryTabGroupPersistence(registry);
    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const session = await registry.openSession(CONTROLLER_ID, SESSION);
    await persistence.write([
      { ended: false, sessionHandle: session.sessionHandle, tabs: [1, 2], title: SESSION.title },
    ]);
    const baseStorage: LocalAgentStorageArea = { ...storage };
    const baseSetItem = (key: LocalAgentStorageKey, value: unknown) =>
      baseStorage.setItem(key, value);
    vi.spyOn(storage, 'setItem')
      .mockImplementation(baseSetItem)
      .mockImplementationOnce(baseSetItem)
      .mockRejectedValueOnce(new Error('metadata write failed'));

    await expect(
      persistence.write([
        { ended: false, sessionHandle: session.sessionHandle, tabs: [3, 4], title: 'Changed' },
      ])
    ).rejects.toThrow('metadata write failed');
    storage.setItem = baseSetItem;

    expect(
      localAgentSessionTabsSchema.parse(storage.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY))
    ).toStrictEqual({ [session.sessionHandle]: [1, 2] });
    const persisted = localAgentControllersSchema.parse(
      storage.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );
    expect(persisted.controllers[0]?.sessions[0]?.title).toBe(SESSION.title);
    expect(persisted.controllers[0]?.sessions[0]?.tabs).toBeUndefined();
    const restarted = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    await expect(restarted.readTabGroupSessions()).resolves.toStrictEqual([
      { ended: false, sessionHandle: session.sessionHandle, tabs: [1, 2], title: SESSION.title },
    ]);
  });

  it('preserves an unreadable dedicated tab key and inline tabs on a metadata write', async () => {
    const backing = createMemoryStorage();
    backing.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [
        {
          connectedAt: 1000,
          controllerId: CONTROLLER_ID,
          sessions: [
            {
              cliVersion: '1',
              cwd: '/tmp',
              openedAt: 1000,
              sessionHandle: CONTROLLER_ID,
              sessionId: 'session-1',
              tabs: [4, 5],
              title: 'Old',
            },
          ],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [],
    });
    const dedicatedTabs = { [CONTROLLER_ID]: [1, 2] };
    backing.items.set(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY, dedicatedTabs);
    const writes: LocalAgentStorageKey[] = [];
    const storage = createUnreadableTabsStorage(backing, writes);
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    const persistence = createRegistryTabGroupPersistence(registry);

    await persistence.write([
      { ended: false, sessionHandle: CONTROLLER_ID, tabs: [4, 5], title: 'Renamed' },
    ]);

    expect(writes).toStrictEqual([LOCAL_AGENT_CONTROLLERS_STORAGE_KEY]);
    expect(backing.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY)).toStrictEqual(dedicatedTabs);
    const persisted = localAgentControllersSchema.parse(
      backing.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );
    expect(persisted.controllers[0]?.sessions[0]).toMatchObject({
      tabs: [4, 5],
      title: 'Renamed',
    });
  });

  it('does not overwrite an unreadable dedicated tab key when a metadata write fails', async () => {
    const backing = createMemoryStorage();
    backing.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [
        {
          connectedAt: 1000,
          controllerId: CONTROLLER_ID,
          sessions: [
            {
              cliVersion: '1',
              cwd: '/tmp',
              openedAt: 1000,
              sessionHandle: CONTROLLER_ID,
              sessionId: 'session-1',
              title: 'Old',
            },
          ],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [],
    });
    const dedicatedTabs = { [CONTROLLER_ID]: [1, 2] };
    backing.items.set(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY, dedicatedTabs);
    const writes: LocalAgentStorageKey[] = [];
    const storage = createUnreadableTabsStorage(backing, writes, {
      failMetadataWrites: true,
    });
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    const persistence = createRegistryTabGroupPersistence(registry);

    await expect(
      persistence.write([
        { ended: false, sessionHandle: CONTROLLER_ID, tabs: [3, 4], title: 'Changed' },
      ])
    ).rejects.toThrow('metadata write failed');

    expect(writes).toStrictEqual([LOCAL_AGENT_CONTROLLERS_STORAGE_KEY]);
    expect(backing.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY)).toStrictEqual(dedicatedTabs);
  });

  it('keeps a tab change written while the dedicated key is unreadable after it recovers', async () => {
    const backing = createMemoryStorage();
    backing.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [
        {
          connectedAt: 1000,
          controllerId: CONTROLLER_ID,
          sessions: [
            {
              cliVersion: '1',
              cwd: '/tmp',
              openedAt: 1000,
              sessionHandle: CONTROLLER_ID,
              sessionId: 'session-1',
              title: 'Old',
            },
          ],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [],
    });
    const dedicatedTabs = { [CONTROLLER_ID]: [1, 2] };
    backing.items.set(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY, dedicatedTabs);
    let unreadable = true;
    const storage = createTemporarilyUnreadableTabsStorage(backing, () => unreadable);
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    const persistence = createRegistryTabGroupPersistence(registry);

    await persistence.write([
      { ended: false, sessionHandle: CONTROLLER_ID, tabs: [7, 8], title: 'Renamed' },
    ]);

    expect(backing.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY)).toStrictEqual(dedicatedTabs);
    const persisted = localAgentControllersSchema.parse(
      backing.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );
    expect(persisted.controllers[0]?.sessions[0]).toMatchObject({
      tabs: [7, 8],
      title: 'Renamed',
    });
    expect(persisted.inlineTabOverrides).toStrictEqual([CONTROLLER_ID]);

    unreadable = false;
    const restarted = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    await expect(restarted.readTabGroupSessions()).resolves.toStrictEqual([
      { ended: false, sessionHandle: CONTROLLER_ID, tabs: [7, 8], title: 'Renamed' },
    ]);

    await createRegistryTabGroupPersistence(restarted).write([
      { ended: false, sessionHandle: CONTROLLER_ID, tabs: [7, 8], title: 'Final' },
    ]);

    expect(
      localAgentSessionTabsSchema.parse(backing.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY))
    ).toStrictEqual({ [CONTROLLER_ID]: [7, 8] });
    expect(backing.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)).not.toHaveProperty(
      'controllers.0.sessions.0.tabs'
    );
    expect(backing.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)).not.toHaveProperty(
      'inlineTabOverrides'
    );
  });

  it('does not override the dedicated key for unchanged inline tabs written during a failure', async () => {
    const backing = createMemoryStorage();
    backing.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [
        {
          connectedAt: 1000,
          controllerId: CONTROLLER_ID,
          sessions: [
            {
              cliVersion: '1',
              cwd: '/tmp',
              openedAt: 1000,
              sessionHandle: CONTROLLER_ID,
              sessionId: 'session-1',
              tabs: [4, 5],
              title: 'Old',
            },
          ],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [],
    });
    backing.items.set(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY, { [CONTROLLER_ID]: [9] });
    let unreadable = true;
    const storage = createTemporarilyUnreadableTabsStorage(backing, () => unreadable);
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });

    await createRegistryTabGroupPersistence(registry).write([
      { ended: false, sessionHandle: CONTROLLER_ID, tabs: [4, 5], title: 'Renamed' },
    ]);

    unreadable = false;
    const restarted = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    await expect(restarted.readTabGroupSessions()).resolves.toStrictEqual([
      { ended: false, sessionHandle: CONTROLLER_ID, tabs: [9], title: 'Renamed' },
    ]);
  });

  it('preserves dedicated tabs when an unloaded session ends while the tab key is unreadable', async () => {
    const backing = createMemoryStorage();
    backing.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [
        {
          connectedAt: 1000,
          controllerId: CONTROLLER_ID,
          sessions: [
            {
              cliVersion: '1',
              cwd: '/tmp',
              openedAt: 1000,
              sessionHandle: CONTROLLER_ID,
              sessionId: 'session-1',
              title: 'Old',
            },
          ],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [],
    });
    const dedicatedTabs = { [CONTROLLER_ID]: [1, 2] };
    backing.items.set(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY, dedicatedTabs);
    let unreadable = true;
    const storage = createTemporarilyUnreadableTabsStorage(backing, () => unreadable);
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });

    await expect(registry.closeSession(CONTROLLER_ID, CONTROLLER_ID)).resolves.toBe(true);

    expect(backing.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY)).toStrictEqual(dedicatedTabs);
    const persisted = localAgentControllersSchema.parse(
      backing.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );
    expect(persisted.inlineTabOverrides).toStrictEqual([]);

    unreadable = false;
    const restarted = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });
    await expect(restarted.readTabGroupSessions()).resolves.toStrictEqual([
      { ended: true, endedAt: 1000, sessionHandle: CONTROLLER_ID, tabs: [1, 2], title: 'Old' },
    ]);

    await restarted.registerController({
      controllerId: SECOND_CONTROLLER_ID,
      transport: 'native',
    });
    expect(backing.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY)).toStrictEqual(dedicatedTabs);
  });

  it('falls back to legacy inline tabs and lets the dedicated key take precedence', async () => {
    const storage = createMemoryStorage();
    storage.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [
        {
          connectedAt: 1000,
          controllerId: CONTROLLER_ID,
          sessions: [
            {
              cliVersion: '1',
              cwd: '/tmp',
              openedAt: 1000,
              sessionHandle: CONTROLLER_ID,
              sessionId: 'session-1',
              tabs: [4, 5],
              title: 'Work',
            },
          ],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [],
    });
    const { registry } = createRegistry(storage);

    await expect(registry.readTabGroupSessions()).resolves.toStrictEqual([
      {
        ended: false,
        sessionHandle: CONTROLLER_ID,
        tabs: [4, 5],
        title: 'Work',
      },
    ]);

    storage.items.set(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY, { [CONTROLLER_ID]: [9] });
    registry.invalidate();

    await expect(registry.readTabGroupSessions()).resolves.toStrictEqual([
      {
        ended: false,
        sessionHandle: CONTROLLER_ID,
        tabs: [9],
        title: 'Work',
      },
    ]);
  });

  it('drops discarded and adopted handles from both storage keys', async () => {
    const { registry, storage } = createRegistry();
    const persistence = createRegistryTabGroupPersistence(registry);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    await registry.registerController({
      controllerId: SECOND_CONTROLLER_ID,
      transport: 'native',
    });
    const discarded = await registry.openSession(CONTROLLER_ID, SESSION);
    const adopted = await registry.openSession(CONTROLLER_ID, SESSION);
    const kept = await registry.openSession(SECOND_CONTROLLER_ID, SESSION);
    await persistence.write([
      {
        ended: false,
        sessionHandle: discarded.sessionHandle,
        tabs: [1],
        title: SESSION.title,
      },
      {
        ended: false,
        sessionHandle: adopted.sessionHandle,
        tabs: [2],
        title: SESSION.title,
      },
      {
        ended: false,
        sessionHandle: kept.sessionHandle,
        tabs: [3],
        title: SESSION.title,
      },
    ]);

    await registry.closeSession(CONTROLLER_ID, discarded.sessionHandle, { discard: true });
    await persistence.write(
      [
        {
          ended: false,
          sessionHandle: kept.sessionHandle,
          tabs: [3],
          title: SESSION.title,
        },
      ],
      { adopted: [adopted.sessionHandle] }
    );

    const tabs = localAgentSessionTabsSchema.parse(
      storage.items.get(LOCAL_AGENT_SESSION_TABS_STORAGE_KEY)
    );
    expect(tabs[discarded.sessionHandle]).toBeUndefined();
    expect(tabs[adopted.sessionHandle]).toBeUndefined();
    expect(tabs[kept.sessionHandle]).toStrictEqual([3]);
    const controllers = localAgentControllersSchema.parse(
      storage.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );
    expect(controllers.endedSessions).toStrictEqual([]);
    expect(
      controllers.controllers
        .flatMap(controller => controller.sessions)
        .map(session => session.sessionHandle)
    ).toStrictEqual([kept.sessionHandle]);
  });
});
