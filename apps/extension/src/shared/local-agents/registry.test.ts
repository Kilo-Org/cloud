/* eslint-disable max-lines -- one registry record serves connections, Disconnect refusals and stopped handles, and each case reads its own storage */
import { describe, expect, it } from 'vitest';
import { LOCAL_AGENT_ERROR_CODES } from './jsonrpc';
import {
  LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
  createLocalAgentControllerRegistry,
  loadLocalAgentConnectedAgents,
  loadLocalAgentControllers,
} from './registry';
import type { LocalAgentStorageArea, LocalAgentStorageKey } from './storage';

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
    await expect(loadLocalAgentConnectedAgents(storage)).resolves.toStrictEqual([
      {
        cliVersion: '1.2.3',
        controllerId: CONTROLLER_ID,
        cwd: '/Users/igor/Projects/kilo',
        sessionHandle: opened.sessionHandle,
        sessionId: 'session-1',
        title: 'Fix the tests',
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
    await expect(registry.listConnectedAgents()).resolves.toStrictEqual([]);
    await expect(registry.listControllers()).resolves.toHaveLength(1);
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

    await expect(registry.sessionOwner(first.sessionHandle)).resolves.toBe(CONTROLLER_ID);
    await expect(registry.sessionOwner(second.sessionHandle)).resolves.toBe(SECOND_CONTROLLER_ID);
    await expect(
      registry.sessionOwner('99999999-8888-4777-8666-555555555555')
    ).resolves.toBeUndefined();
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
    await expect(loadLocalAgentConnectedAgents(storage)).resolves.toStrictEqual([]);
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
    await expect(registry.listConnectedAgents()).resolves.toHaveLength(3);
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

    await expect(restarted.wasStopped(stopped.sessionHandle)).resolves.toBe(true);
    await expect(restarted.wasStopped(dropped.sessionHandle)).resolves.toBe(false);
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

    await expect(registry.wasStopped(String(handles[0]))).resolves.toBe(false);
    await expect(registry.wasStopped(String(handles.at(-1)))).resolves.toBe(true);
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

    await expect(createRegistry(storage).registry.wasStopped(opened.sessionHandle)).resolves.toBe(
      true
    );
  });

  it('answers "not stopped" when storage cannot be read', async () => {
    const storage = createMemoryStorage();
    const { registry } = createRegistry({
      ...storage,
      getItem: () => Promise.reject(new Error('storage unavailable')),
    });

    await expect(registry.wasStopped(crypto.randomUUID())).resolves.toBe(false);
  });

  it('keeps refusing a disconnected controller through Stop all until its CLI connection ends', async () => {
    const { registry } = createRegistry();

    await registry.revokeController(CONTROLLER_ID);
    await registry.takeAllSessions();

    await expect(
      registry.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' })
    ).resolves.toBe(false);

    // Its CLI socket closed; the hub never reuses the id, so the refusal is no longer needed.
    await registry.removeController(CONTROLLER_ID);

    await expect(
      registry.registerController({ controllerId: CONTROLLER_ID, transport: 'loopback' })
    ).resolves.toBe(true);
  });

  it('serves repeated lookups from a warm mirror without re-reading storage', async () => {
    const base = createMemoryStorage();
    let reads = 0;
    const storage = {
      ...base,
      getItem: (key: LocalAgentStorageKey) => {
        reads += 1;
        return base.getItem(key);
      },
    };
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    const readsAfterWarmup = reads;

    for (let round = 0; round < 10; round += 1) {
      // eslint-disable-next-line no-await-in-loop -- deterministic structural work-count probe
      await expect(registry.wasStopped(opened.sessionHandle)).resolves.toBe(false);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(registry.sessionOwner(opened.sessionHandle)).resolves.toBe(CONTROLLER_ID);
    }

    const listed = await registry.listControllers();
    listed[0]?.sessions.splice(0);

    await expect(registry.listControllers()).resolves.toHaveLength(1);
    await expect(registry.listConnectedAgents()).resolves.toHaveLength(1);
    await expect(registry.sessionOwner(opened.sessionHandle)).resolves.toBe(CONTROLLER_ID);
    expect(reads).toBe(readsAfterWarmup);
  });

  it('re-reads storage after explicit invalidation and TTL expiry', async () => {
    const base = createMemoryStorage();
    let reads = 0;
    let clock = 1000;
    const storage = {
      ...base,
      getItem: (key: LocalAgentStorageKey) => {
        reads += 1;
        return base.getItem(key);
      },
    };
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => clock,
      storage,
    });

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    await expect(registry.wasStopped(opened.sessionHandle)).resolves.toBe(false);
    const warmReads = reads;

    await registry.invalidate();
    await expect(registry.wasStopped(opened.sessionHandle)).resolves.toBe(false);
    expect(reads).toBe(warmReads + 1);

    clock += 30_000;
    await expect(registry.wasStopped(opened.sessionHandle)).resolves.toBe(false);
    expect(reads).toBe(warmReads + 2);
  });

  it('coalesces concurrent cold reads onto a single storage read', async () => {
    const base = createMemoryStorage();
    const warm = createRegistry(base).registry;
    await warm.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await warm.openSession(CONTROLLER_ID, SESSION);

    let reads = 0;
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage: {
        ...base,
        getItem: (key: LocalAgentStorageKey) => {
          reads += 1;
          return base.getItem(key);
        },
      },
    });

    await Promise.all(Array.from({ length: 5 }, () => registry.wasStopped(opened.sessionHandle)));
    expect(reads).toBe(1);
  });

  it('waits for in-flight writes on invalidate and does not let them repopulate the mirror', async () => {
    const base = createMemoryStorage();
    const warm = createRegistry(base).registry;
    await warm.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    let reads = 0;
    const writeStarted = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const storage: LocalAgentStorageArea = {
      ...base,
      getItem: (key: LocalAgentStorageKey) => {
        reads += 1;
        return base.getItem(key);
      },
      setItem: async (key: LocalAgentStorageKey, value: unknown) => {
        writeStarted.resolve();
        await releaseWrite.promise;
        await base.setItem(key, value);
      },
    };
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });

    const pendingOpen = registry.openSession(CONTROLLER_ID, SESSION);
    await writeStarted.promise;

    let invalidated = false;
    const invalidation = (async () => {
      await registry.invalidate();
      invalidated = true;
    })();
    await Promise.resolve();
    expect(invalidated).toBe(false);

    releaseWrite.resolve();
    const opened = await pendingOpen;

    // The guard in writeState must keep the write from repopulating the mirror.
    // Observe the cache before invalidate's post-wait clear can mask repopulation.
    expect(invalidated).toBe(false);
    const readsBeforeLookup = reads;
    const ownerBeforeInvalidate = await registry.sessionOwner(opened.sessionHandle);
    expect({
      owner: ownerBeforeInvalidate,
      reads: reads - readsBeforeLookup,
    }).toStrictEqual({ owner: CONTROLLER_ID, reads: 1 });

    await invalidation;
    await expect(registry.sessionOwner(opened.sessionHandle)).resolves.toBe(CONTROLLER_ID);
  });

  it('invalidates the mirror when a write fails so uncommitted state is never served', async () => {
    const base = createMemoryStorage();
    const warm = createRegistry(base).registry;
    await warm.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await warm.openSession(CONTROLLER_ID, SESSION);
    let reads = 0;
    let saveItem: (key: LocalAgentStorageKey, value: unknown) => void = () => {
      throw new Error('storage unavailable');
    };
    const storage: LocalAgentStorageArea = {
      ...base,
      getItem: (key: LocalAgentStorageKey) => {
        reads += 1;
        return base.getItem(key);
      },
      setItem: (key: LocalAgentStorageKey, value: unknown) => {
        saveItem(key, value);
      },
    };
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage,
    });

    // Warm this registry's mirror through a successful read and prove a lookup is served from it.
    // The post-failure read below only happens if the failure cleared the mirror.
    await registry.listControllers();
    const readsAfterWarm = reads;
    const warmOwner = await registry.sessionOwner(opened.sessionHandle);
    expect({ owner: warmOwner, reads: reads - readsAfterWarm }).toStrictEqual({
      owner: CONTROLLER_ID,
      reads: 0,
    });

    await expect(registry.revokeController(CONTROLLER_ID)).rejects.toThrow('storage unavailable');
    const readsAfterFailure = reads;
    const ownerAfterFailure = await registry.sessionOwner(opened.sessionHandle);
    expect({ owner: ownerAfterFailure, reads: reads - readsAfterFailure }).toStrictEqual({
      owner: CONTROLLER_ID,
      reads: 1,
    });

    saveItem = (key, value) => base.setItem(key, value);
    await expect(registry.revokeController(CONTROLLER_ID)).resolves.not.toBeNull();
    await expect(registry.wasStopped(opened.sessionHandle)).resolves.toBe(true);
  });

  it('serves oversized states without retaining an unbounded mirror or truncating them', async () => {
    const base = createMemoryStorage();
    const controllers = Array.from({ length: 257 }, () => ({
      connectedAt: 1,
      controllerId: crypto.randomUUID(),
      sessions: [],
      transport: 'native' as const,
    }));
    base.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers,
      revoked: [],
      stopped: [],
    });
    let reads = 0;
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage: {
        ...base,
        getItem: (key: LocalAgentStorageKey) => {
          reads += 1;
          return base.getItem(key);
        },
      },
    });

    await expect(registry.listControllers()).resolves.toHaveLength(257);
    const readsAfterFirstList = reads;

    await expect(registry.wasStopped(crypto.randomUUID())).resolves.toBe(false);
    await expect(registry.sessionOwner(crypto.randomUUID())).resolves.toBeUndefined();
    expect(reads).toBe(readsAfterFirstList + 2);
  });

  it('keeps only the most recent refusals', async () => {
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
    ).resolves.toBe(true);
    await expect(
      registry.registerController({ controllerId: SECOND_CONTROLLER_ID, transport: 'native' })
    ).resolves.toBe(false);
  });
});
