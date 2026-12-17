/* eslint-disable max-expects, max-lines, vitest/no-conditional-in-test -- one registry record serves connections, Disconnect refusals and stopped handles, and each case reads its own storage */
import { describe, expect, it, vi } from 'vitest';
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

const createRegistry = (storage: LocalAgentStorageArea = createMemoryStorage()) => ({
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

  it('answers stopped and owner lookups from hydrated memory without per-call storage reads', async () => {
    const base = createMemoryStorage();
    let reads = 0;
    const storage: LocalAgentStorageArea = {
      ...base,
      getItem: (key: LocalAgentStorageKey) => {
        reads += 1;

        return base.getItem(key);
      },
    };
    const { registry } = createRegistry(storage);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    const readsAfterSetup = reads;

    await expect(registry.wasStopped(opened.sessionHandle)).resolves.toBe(false);
    await expect(registry.sessionOwner(opened.sessionHandle)).resolves.toBe(CONTROLLER_ID);
    await expect(
      Promise.all(Array.from({ length: 20 }, () => registry.wasStopped(opened.sessionHandle)))
    ).resolves.toStrictEqual(Array.from({ length: 20 }, () => false));
    expect(readsAfterSetup).toBe(1);
    expect(reads).toBe(readsAfterSetup);
  });

  it('coalesces concurrent cold-start lookups onto one storage read', async () => {
    const base = createMemoryStorage();
    const handle = crypto.randomUUID();
    const stoppedHandle = crypto.randomUUID();
    base.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [
        {
          connectedAt: 1,
          controllerId: CONTROLLER_ID,
          sessions: [
            {
              cliVersion: '1',
              cwd: '/tmp',
              openedAt: 1,
              sessionHandle: handle,
              sessionId: 's',
              title: 't',
            },
          ],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [stoppedHandle],
    });
    let reads = 0;
    const storage: LocalAgentStorageArea = {
      ...base,
      getItem: (key: LocalAgentStorageKey) => {
        reads += 1;

        return base.getItem(key);
      },
    };
    const { registry } = createRegistry(storage);

    const [stopped, owner, controllers] = await Promise.all([
      registry.wasStopped(stoppedHandle),
      registry.sessionOwner(handle),
      registry.listControllers(),
    ]);

    expect(stopped).toBe(true);
    expect(owner).toBe(CONTROLLER_ID);
    expect(controllers).toHaveLength(1);
    expect(reads).toBe(1);
  });

  it('waits for an in-flight write before answering reads', async () => {
    const base = createMemoryStorage();
    const handle = crypto.randomUUID();
    base.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [
        {
          connectedAt: 1,
          controllerId: CONTROLLER_ID,
          sessions: [
            {
              cliVersion: '1',
              cwd: '/tmp',
              openedAt: 1,
              sessionHandle: handle,
              sessionId: 's',
              title: 't',
            },
          ],
          transport: 'native',
        },
      ],
      revoked: [],
      stopped: [],
    });
    const gate = Promise.withResolvers<void>();
    let writeStarted = false;
    const storage: LocalAgentStorageArea = {
      ...base,
      setItem: async (key: LocalAgentStorageKey, value: unknown) => {
        if (key === LOCAL_AGENT_CONTROLLERS_STORAGE_KEY) {
          writeStarted = true;

          await gate.promise;
        }

        return base.setItem(key, value);
      },
    };
    const { registry } = createRegistry(storage);

    const removal = registry.takeAllSessions();
    await vi.waitFor(() => {
      expect(writeStarted).toBe(true);
    });

    const stoppedLookup = registry.wasStopped(handle);
    const ownerLookup = registry.sessionOwner(handle);

    gate.resolve();
    await removal;

    await expect(stoppedLookup).resolves.toBe(true);
    await expect(ownerLookup).resolves.toBeUndefined();
  });

  it('leaves in-memory state unchanged when a registry write rejects', async () => {
    const base = createMemoryStorage();
    let failWrites = false;
    const storage: LocalAgentStorageArea = {
      ...base,
      setItem: (key: LocalAgentStorageKey, value: unknown) =>
        failWrites ? Promise.reject(new Error('write failed')) : base.setItem(key, value),
    };
    const { registry } = createRegistry(storage);

    await registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' });
    const opened = await registry.openSession(CONTROLLER_ID, SESSION);
    failWrites = true;

    await expect(registry.revokeController(CONTROLLER_ID)).rejects.toThrow('write failed');

    await expect(registry.listControllers()).resolves.toHaveLength(1);
    await expect(registry.sessionOwner(opened.sessionHandle)).resolves.toBe(CONTROLLER_ID);
    await expect(registry.wasStopped(opened.sessionHandle)).resolves.toBe(false);
    await expect(
      registry.registerController({ controllerId: CONTROLLER_ID, transport: 'native' })
    ).resolves.toBe(true);
    await expect(loadLocalAgentControllers(storage)).resolves.toHaveLength(1);
  });

  it('retries hydration after a failed initial read', async () => {
    const base = createMemoryStorage();
    const handle = crypto.randomUUID();
    base.items.set(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY, {
      controllers: [],
      revoked: [],
      stopped: [handle],
    });
    let attempts = 0;
    const storage: LocalAgentStorageArea = {
      ...base,
      getItem: (key: LocalAgentStorageKey) => {
        attempts += 1;

        return attempts === 1
          ? Promise.reject(new Error('storage unavailable'))
          : base.getItem(key);
      },
    };
    const { registry } = createRegistry(storage);

    await expect(registry.wasStopped(handle)).resolves.toBe(false);
    await expect(registry.wasStopped(handle)).resolves.toBe(true);
    expect(attempts).toBe(2);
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
