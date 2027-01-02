/* eslint-disable max-lines, require-await, typescript/require-await, typescript-eslint/consistent-type-definitions -- the fake bridge is a table of vi.fn spies, whose async shape matches the real bridge */
import { describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import type {
  LocalAgentBrowserBridge,
  LocalAgentBrowserSessionOpen,
  LocalAgentBrowserSessionRef,
} from './browser-bridge';
import { createLocalAgentDispatcher } from './dispatcher';
import type { JsonRpcParams } from './jsonrpc';
import {
  LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
  createLocalAgentControllerRegistry,
  createRegistryTabGroupPersistence,
} from './registry';
import type { LocalAgentControllerRegistry } from './registry';
import type { LocalAgentStorageArea } from './storage';

const CONTROLLER = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const OTHER_CONTROLLER = '11111111-2222-4333-8444-555555555555';

const createMemoryStorage = (): LocalAgentStorageArea => {
  const items = new Map<string, unknown>();

  return {
    getItem: (key: string) => items.get(key) ?? null,
    removeItem: (key: string) => {
      items.delete(key);
    },
    setItem: (key: string, value: unknown) => {
      items.set(key, value);
    },
  };
};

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

const sessionInput = {
  cliVersion: '1.4.0',
  cwd: '/tmp/kilo',
  sessionId: 'session-1',
  title: 'Work',
};

type FakeBridge = {
  readonly adopt: Mock;
  readonly bridge: LocalAgentBrowserBridge;
  readonly callTool: Mock;
  readonly closeSession: Mock;
  readonly endSessions: Mock;
  readonly listTools: Mock;
  readonly openSession: Mock;
  readonly shareActiveTab: Mock;
};

const createFakeBridge = (): FakeBridge => {
  const adopt = vi.fn(async (_input: LocalAgentBrowserSessionRef) => ({}));
  const callTool = vi.fn(async (_controllerId: string, _params: JsonRpcParams) => ({
    content: [{ text: 'ok', type: 'text' }],
  }));
  const closeSession = vi.fn(async (_input: LocalAgentBrowserSessionRef) => {});
  const endSessions = vi.fn(async (_inputs: readonly LocalAgentBrowserSessionRef[]) => {});
  const listTools = vi.fn(async () => ({ contractSha: 'a'.repeat(64), tools: [] }));
  const openSession = vi.fn(async (_input: LocalAgentBrowserSessionOpen) => {});
  const shareActiveTab = vi.fn(async (_input: LocalAgentBrowserSessionRef) => ({ tabId: 5 }));
  const bridge: LocalAgentBrowserBridge = {
    adopt,
    callTool,
    closeSession,
    endSessions,
    listTools,
    openSession,
    shareActiveTab,
  };

  return {
    adopt,
    bridge,
    callTool,
    closeSession,
    endSessions,
    listTools,
    openSession,
    shareActiveTab,
  };
};

const createHarness = async () => {
  const registry: LocalAgentControllerRegistry = createLocalAgentControllerRegistry({
    createHandle: () => crypto.randomUUID(),
    now: () => 1000,
    storage: createMemoryStorage(),
  });
  const fake = createFakeBridge();
  const dispatcher = createLocalAgentDispatcher({ bridge: fake.bridge, registry });

  await registry.registerController({ controllerId: CONTROLLER, transport: 'loopback' });
  await registry.registerController({ controllerId: OTHER_CONTROLLER, transport: 'loopback' });

  return { dispatcher, fake, registry };
};

const openSession = async (
  dispatcher: ReturnType<typeof createLocalAgentDispatcher>,
  controllerId = CONTROLLER
) => {
  const result = await dispatcher.handle(controllerId, 'session.open', sessionInput);

  return String(result['sessionHandle']);
};

const openSessions = async (registry: LocalAgentControllerRegistry) => {
  const controllers = await registry.listControllers();

  return controllers.flatMap(controller => controller.sessions);
};

describe('local agent dispatcher', () => {
  it('hands the registry handle to the runtime session', async () => {
    const { dispatcher, fake } = await createHarness();
    const sessionHandle = await openSession(dispatcher);

    expect(sessionHandle).toMatch(/^[\da-f-]{36}$/u);
    expect(fake.openSession).toHaveBeenCalledWith({
      controllerId: CONTROLLER,
      sessionHandle,
      title: 'Work',
    });
  });

  it('rolls the session back when the browser cannot take one', async () => {
    const { dispatcher, fake, registry } = await createHarness();
    fake.openSession.mockRejectedValueOnce(new Error('no runtime'));

    await expect(dispatcher.handle(CONTROLLER, 'session.open', sessionInput)).rejects.toThrow(
      'no runtime'
    );
    await expect(openSessions(registry)).resolves.toStrictEqual([]);
    // A failed open leaves no phantom adoptable ended session behind.
    await expect(registry.readTabGroupSessions()).resolves.toStrictEqual([]);
  });

  it('rolls back a failed open after the controller was removed while it was pending', async () => {
    const { dispatcher, fake, registry } = await createHarness();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    fake.openSession.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      throw new Error('open failed');
    });

    const pending = dispatcher.handle(CONTROLLER, 'session.open', sessionInput);
    await started.promise;
    const pendingSessions = await openSessions(registry);
    const sessionHandle = String(pendingSessions[0]?.sessionHandle);
    expect(sessionHandle).toMatch(/^[\da-f-]{36}$/u);

    await registry.removeController(CONTROLLER);
    await expect(registry.readTabGroupSessions()).resolves.toStrictEqual([
      expect.objectContaining({ ended: true, sessionHandle }),
    ]);

    finish.resolve();
    await expect(pending).rejects.toThrow('open failed');

    // The pending open's stale browser snapshot must not recreate the discarded handle.
    await createRegistryTabGroupPersistence(registry).write([
      {
        ended: true,
        endedAt: 5,
        groupId: 3,
        sessionHandle,
        tabs: [9],
        title: 'Work',
      },
    ]);
    await expect(registry.readTabGroupSessions()).resolves.toStrictEqual([]);
    await expect(registry.lookupSession(sessionHandle)).resolves.toStrictEqual({
      kind: 'missing',
    });
  });

  it('routes a call only for the controller that opened the session', async () => {
    const { dispatcher, fake } = await createHarness();
    const sessionHandle = await openSession(dispatcher);

    await expect(
      dispatcher.handle(OTHER_CONTROLLER, 'tools.call', {
        arguments: {},
        authorized: [],
        name: 'browser_snapshot',
        sessionHandle,
      })
    ).rejects.toMatchObject({
      code: -32_006,
      message: 'This agent session is no longer open in the browser.',
    });
    expect(fake.callTool).not.toHaveBeenCalled();

    await expect(
      dispatcher.handle(CONTROLLER, 'tools.call', {
        arguments: {},
        authorized: [],
        name: 'browser_snapshot',
        sessionHandle,
      })
    ).resolves.toMatchObject({ content: [{ text: 'ok' }] });
    expect(fake.callTool).toHaveBeenCalledWith(CONTROLLER, {
      arguments: {},
      authorized: [],
      name: 'browser_snapshot',
      sessionHandle,
    });
  });

  it('closes the session in the registry and the runtime', async () => {
    const { dispatcher, fake, registry } = await createHarness();
    const sessionHandle = await openSession(dispatcher);

    await expect(
      dispatcher.handle(CONTROLLER, 'session.close', { sessionHandle })
    ).resolves.toStrictEqual({});
    expect(fake.closeSession).toHaveBeenCalledWith({ controllerId: CONTROLLER, sessionHandle });
    await expect(openSessions(registry)).resolves.toStrictEqual([]);
    await expect(registry.readTabGroupSessions()).resolves.toStrictEqual([
      expect.objectContaining({ ended: true, sessionHandle }),
    ]);

    await expect(
      dispatcher.handle(CONTROLLER, 'session.close', { sessionHandle })
    ).rejects.toMatchObject({ code: -32_006 });
  });

  it('keeps the session row when the runtime cannot close it', async () => {
    const { dispatcher, fake, registry } = await createHarness();
    const sessionHandle = await openSession(dispatcher);

    fake.closeSession.mockRejectedValueOnce(new Error('runtime down'));

    await expect(dispatcher.handle(CONTROLLER, 'session.close', { sessionHandle })).rejects.toThrow(
      'runtime down'
    );
    // The row is the only handle Stop all and disconnect have: it must survive a failed close.
    await expect(openSessions(registry)).resolves.toHaveLength(1);

    await expect(
      dispatcher.handle(CONTROLLER, 'session.close', { sessionHandle })
    ).resolves.toStrictEqual({});
    await expect(openSessions(registry)).resolves.toStrictEqual([]);
  });

  it('answers user_stopped before session_lost when the user ended the session', async () => {
    const { dispatcher, fake, registry } = await createHarness();
    const sessionHandle = await openSession(dispatcher);

    await registry.takeAllSessions();

    await expect(
      dispatcher.handle(CONTROLLER, 'tools.call', {
        arguments: {},
        authorized: [],
        name: 'browser_snapshot',
        sessionHandle,
      })
    ).rejects.toMatchObject({
      code: -32_004,
      message: 'The user stopped this agent session.',
    });
    await expect(
      dispatcher.handle(CONTROLLER, 'session.close', { sessionHandle })
    ).rejects.toMatchObject({ code: -32_004 });
    expect(fake.callTool).not.toHaveBeenCalled();
    expect(fake.closeSession).not.toHaveBeenCalled();
  });

  it('reports session_lost when a normal close races an in-flight tool call', async () => {
    const { dispatcher, fake, registry } = await createHarness();
    const sessionHandle = await openSession(dispatcher);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();

    fake.callTool.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;

      return { content: [{ text: 'stale', type: 'text' }] };
    });

    const pending = dispatcher.handle(CONTROLLER, 'tools.call', {
      arguments: {},
      authorized: [],
      name: 'browser_snapshot',
      sessionHandle,
    });

    await started.promise;
    await registry.closeSession(CONTROLLER, sessionHandle);
    finish.resolve();

    await expect(pending).rejects.toMatchObject({ code: -32_006 });
  });

  it('reports user_stopped when Stop all races an in-flight tool call', async () => {
    const { dispatcher, fake, registry } = await createHarness();
    const sessionHandle = await openSession(dispatcher);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();

    fake.callTool.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;

      return { content: [{ text: 'stale', type: 'text' }] };
    });

    const pending = dispatcher.handle(CONTROLLER, 'tools.call', {
      arguments: {},
      authorized: [],
      name: 'browser_snapshot',
      sessionHandle,
    });

    await started.promise;
    await registry.takeAllSessions();
    finish.resolve();

    await expect(pending).rejects.toMatchObject({
      code: -32_004,
      message: 'The user stopped this agent session.',
    });
  });

  it('converts a bridge failure to user_stopped when the registry now reports the handle stopped', async () => {
    const { dispatcher, fake, registry } = await createHarness();
    const sessionHandle = await openSession(dispatcher);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();

    fake.callTool.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      throw new Error('bridge failed');
    });

    const pending = dispatcher.handle(CONTROLLER, 'tools.call', {
      arguments: {},
      authorized: [],
      name: 'browser_snapshot',
      sessionHandle,
    });

    await started.promise;
    await registry.revokeController(CONTROLLER);
    finish.resolve();

    await expect(pending).rejects.toMatchObject({ code: -32_004 });
  });

  it('keeps a bridge failure when a normal close races the call', async () => {
    const { dispatcher, fake, registry } = await createHarness();
    const sessionHandle = await openSession(dispatcher);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();

    fake.callTool.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      throw new Error('bridge failed');
    });

    const pending = dispatcher.handle(CONTROLLER, 'tools.call', {
      arguments: {},
      authorized: [],
      name: 'browser_snapshot',
      sessionHandle,
    });

    await started.promise;
    await registry.closeSession(CONTROLLER, sessionHandle);
    finish.resolve();

    await expect(pending).rejects.toThrow('bridge failed');
  });

  it('routes adopt and share to the bridge for an owned session', async () => {
    const { dispatcher, fake } = await createHarness();
    const sessionHandle = await openSession(dispatcher);

    await expect(
      dispatcher.handle(CONTROLLER, 'session.shareActiveTab', { sessionHandle })
    ).resolves.toStrictEqual({ tabId: 5 });
    await expect(
      dispatcher.handle(CONTROLLER, 'session.adopt', { sessionHandle })
    ).resolves.toStrictEqual({});
    expect(fake.shareActiveTab).toHaveBeenCalledWith({ controllerId: CONTROLLER, sessionHandle });
    expect(fake.adopt).toHaveBeenCalledWith({ controllerId: CONTROLLER, sessionHandle });
  });

  it('refuses an unknown method and the upload transport it does not serve', async () => {
    const { dispatcher } = await createHarness();

    await expect(dispatcher.handle(CONTROLLER, 'session.nope', {})).rejects.toMatchObject({
      code: -32_601,
    });
    await expect(
      dispatcher.handle(CONTROLLER, 'upload.begin', {
        mimeType: 'text/plain',
        name: 'a.txt',
        size: 1,
        uploadId: 'u1',
      })
    ).rejects.toMatchObject({ code: -32_005 });
  });

  it('rejects malformed parameters before any work', async () => {
    const { dispatcher, fake } = await createHarness();

    await expect(
      dispatcher.handle(CONTROLLER, 'session.open', { title: 'Work' })
    ).rejects.toMatchObject({ code: -32_602 });
    await expect(dispatcher.handle(CONTROLLER, 'tools.list', {})).resolves.toMatchObject({
      contractSha: 'a'.repeat(64),
    });
    expect(fake.listTools).toHaveBeenCalledWith();
  });

  it('validates a session request without rereading a warm registry', async () => {
    const counted = countRegistryReads(createMemoryStorage());
    const registry = createLocalAgentControllerRegistry({
      createHandle: () => crypto.randomUUID(),
      now: () => 1000,
      storage: counted.storage,
    });
    const fake = createFakeBridge();
    const dispatcher = createLocalAgentDispatcher({ bridge: fake.bridge, registry });

    await registry.registerController({ controllerId: CONTROLLER, transport: 'loopback' });
    const result = await dispatcher.handle(CONTROLLER, 'session.open', sessionInput);
    const sessionHandle = String(result['sessionHandle']);

    const before = counted.reads();
    await dispatcher.handle(CONTROLLER, 'tools.call', {
      arguments: {},
      authorized: [],
      name: 'browser_snapshot',
      sessionHandle,
    });
    expect(counted.reads() - before).toBe(0);
  });
});
