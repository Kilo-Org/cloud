/* eslint-disable max-lines -- one registry record serves connections, Disconnect refusals and stopped handles, and each case reads its own storage */
import { describe, expect, it } from 'vitest';
import { LOCAL_AGENT_ERROR_CODES } from './jsonrpc';
import {
  LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
  createLocalAgentControllerRegistry,
  loadLocalAgentControllers,
  localAgentControllersSchema,
} from './registry';
import type { LocalAgentStorageArea } from './storage';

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

const countRegistryReads = (storage: LocalAgentStorageArea) => {
  let reads = 0;
  const counted: LocalAgentStorageArea = {
    ...storage,
    getItem: key => {
      reads += Number(key === LOCAL_AGENT_CONTROLLERS_STORAGE_KEY);

      return storage.getItem(key);
    },
  };

  return { reads: () => reads, storage: counted };
};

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
