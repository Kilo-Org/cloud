/* eslint-disable eslint/id-length, import/max-dependencies, import/no-nodejs-modules, max-expects, max-lines, promise/prefer-await-to-callbacks, vitest/no-conditional-in-test, typescript-eslint/consistent-type-definitions -- one integration harness asserts each protocol step of the flow, and its fetch fake names the wire field `v` */
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { base64UrlEncode, computeHubMac, decodePairingKey } from './encoding';
import { LOCAL_AGENT_ENDPOINT_STALE_MS, LOCAL_AGENT_ENDPOINTS_STORAGE_KEY } from './endpoints';
import type { LoopbackSocketConnect, LoopbackSocketHandlers } from './loopback-transport';
import type { NativeMessagingPort } from './native-transport';
import {
  LOCAL_AGENT_CONTROLLERS_STORAGE_KEY,
  loadLocalAgentControllers,
  localAgentControllersSchema,
} from './registry';
import { loadPairingNotice, savePairingNotice } from './pairing-notice';
import { LOCAL_AGENT_SETTINGS_STORAGE_KEY } from './settings';
import type {
  LocalAgentStorageArea,
  LocalAgentStorageKey,
  LocalAgentStorageWatch,
} from './storage';
import { LOCAL_AGENT_STATUS_STORAGE_KEY, loadLocalAgentStatus } from './status';
import { LocalAgentRpcError, LOCAL_AGENT_ERROR_CODES } from './jsonrpc';
import { readLocalAgentsHostApis, startLocalAgentsHost } from './host';
import type { LocalAgentRuntimeApi, LocalAgentTabsApi, LocalAgentWebNavigationApi } from './host';
import { LOCAL_AGENTS_COMMAND_MESSAGE } from './commands';

const HUB_ID = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const WS = 'ws://127.0.0.1:47917/__kilo_browser';
const EXTENSION_ID = 'kilo-test-extension-id';
// Firefox reports its per-profile extension host in `origin`/`url`; it is not `runtime.id`.
const FIREFOX_HOST = '3b4e7f92-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const CHROME_EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const CHROME_EXTENSION_PAGE = `${CHROME_EXTENSION_ORIGIN}/sidepanel.html`;
const FIREFOX_EXTENSION_ORIGIN = `moz-extension://${FIREFOX_HOST}`;
const FIREFOX_EXTENSION_PAGE = `${FIREFOX_EXTENSION_ORIGIN}/sidepanel.html`;
const CONTROLLER_ID = '11111111-2222-4333-8444-555555555555';
const NEW_KEY = 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8';
const TOKEN = 'EBESExQVFhcYGRobHB0eHw';
const NEW_TOKEN = 'MDEyMzQ1Njc4OWFiY2RlZg';
const NEW_WS = 'ws://127.0.0.1:48100/__kilo_browser';
const PAIRING_URL = `http://127.0.0.1:47917/__kilo_browser_pair#v=1&hub=${HUB_ID}&t=${TOKEN}&ws=${encodeURIComponent(WS)}`;
const REPAIRING_URL = `http://127.0.0.1:48100/__kilo_browser_pair#v=1&hub=${HUB_ID}&t=${NEW_TOKEN}&ws=${encodeURIComponent(NEW_WS)}`;
/* A hub started later on the same port: a new id, the same socket URL. */
const NEXT_HUB_ID = '7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const NEXT_TOKEN = 'QUJDREVGR0hJSktMTU5PUA';
const NEXT_HUB_PAIRING_URL = `http://127.0.0.1:47917/__kilo_browser_pair#v=1&hub=${NEXT_HUB_ID}&t=${NEXT_TOKEN}&ws=${encodeURIComponent(WS)}`;
const OTHER_CONTROLLER_ID = '22222222-3333-4444-8555-666666666666';
const PANEL_SENDER = {
  id: EXTENSION_ID,
  origin: CHROME_EXTENSION_ORIGIN,
  url: CHROME_EXTENSION_PAGE,
};

const recordSchema = z.record(z.string(), z.unknown());
const stringRecordSchema = z.record(z.string(), z.string());
const sessionResultSchema = z.object({ sessionHandle: z.string() });

const sessionHandleOf = (response: Record<string, unknown> | undefined) => {
  const parsed = sessionResultSchema.safeParse(response?.['result']);

  return parsed.success ? parsed.data.sessionHandle : undefined;
};

type FakeSocket = {
  closed: number;
  handlers: LoopbackSocketHandlers;
  sent: string[];
  url: string;
};

type MemoryStorage = LocalAgentStorageArea & {
  items: Map<string, unknown>;
  notify(key: string): void;
  watch: LocalAgentStorageWatch;
};

const createMemoryStorage = (): MemoryStorage => {
  const items = new Map<string, unknown>();
  const watchers = new Map<string, Set<() => void>>();
  const watch: LocalAgentStorageWatch = (key, callback) => {
    const set = watchers.get(key) ?? new Set<() => void>();
    set.add(callback);
    watchers.set(key, set);

    return () => {
      set.delete(callback);
    };
  };

  return {
    getItem: (key: string) => items.get(key) ?? null,
    items,
    notify: (key: string) => {
      for (const callback of watchers.get(key) ?? []) {
        callback();
      }
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
    setItem: (key: string, value: unknown) => {
      items.set(key, value);
    },
    watch,
  };
};

const framesOf = (sent: string[]) => sent.map(text => recordSchema.parse(JSON.parse(text)));

const sentWithType = (sent: string[], type: string) =>
  framesOf(sent).find(frame => frame['type'] === type);

const messageOf = (frame: Record<string, unknown> | undefined) => {
  const parsed = recordSchema.safeParse(frame?.['message']);

  return parsed.success ? parsed.data : undefined;
};

const rpcWith = (sent: string[], key: 'id' | 'method', value: string | number) =>
  framesOf(sent).find(frame => frame['type'] === 'rpc' && messageOf(frame)?.[key] === value);

const nonce = (fill: number) => base64UrlEncode(new Uint8Array(16).fill(fill));

const createHarness = (options: { admitTabUpdates?: boolean; webNavigation?: boolean } = {}) => {
  const storage = createMemoryStorage();
  const sockets: FakeSocket[] = [];
  const listeners: {
    alarm?: (alarm: { name: string }) => void;
    command?: (command: string) => void;
    message?: (
      message: unknown,
      sender: unknown,
      sendResponse: (response: { ok: boolean }) => void
    ) => boolean | undefined;
    navigationTargetCreated?: (details: {
      tabId?: number;
      sourceTabId?: number;
      sourceFrameId?: number;
    }) => void;
    permissionsAdded?: (added: { permissions?: string[] }) => void;
    permissionsRemoved?: (removed: { permissions?: string[] }) => void;
    tabCreated?: (tab: {
      id?: number;
      openerTabId?: number;
      pendingUrl?: string;
      url?: string;
      windowId?: number;
    }) => void;
    tabRemoved?: (tabId: number) => void;
    tabUpdated?: (
      tabId: number,
      changeInfo: { url?: string },
      tab: { openerTabId?: number; url?: string; windowId?: number }
    ) => void;
  } = {};
  const removeTab = vi.fn((): Promise<void> => Promise.resolve());
  const pairingResults = new Map<string, { key: string; ws: string } | { status: number }>([
    [TOKEN, { key: KEY, ws: WS }],
    [NEW_TOKEN, { key: NEW_KEY, ws: NEW_WS }],
    [NEXT_TOKEN, { key: NEW_KEY, ws: WS }],
  ]);
  const clock = { now: 1000 };
  const createSocket: LoopbackSocketConnect = (url, handlers) => {
    const socket: FakeSocket = { closed: 0, handlers, sent: [], url };
    sockets.push(socket);

    return {
      close: () => {
        socket.closed += 1;
      },
      sendText: (text: string) => {
        socket.sent.push(text);
      },
    };
  };

  const alarms = {
    clear: vi.fn((): Promise<boolean> => Promise.resolve(true)),
    create: vi.fn(),
    onAlarm: {
      addListener: (listener: (alarm: { name: string }) => void) => {
        listeners.alarm = listener;
      },
    },
  };
  const commands = {
    onCommand: {
      addListener: (listener: (command: string) => void) => {
        listeners.command = listener;
      },
    },
  };
  const runtime = {
    id: EXTENSION_ID,
    onMessage: {
      addListener: (
        listener: (
          message: unknown,
          sender: unknown,
          sendResponse: (response: { ok: boolean }) => void
        ) => boolean | undefined
      ) => {
        listeners.message = listener;
      },
    },
  };
  const windows = {
    get: vi.fn((_windowId: number): Promise<{ type?: string } | undefined> =>
      Promise.resolve({ type: 'normal' })
    ),
  };
  const webNavigation = {
    onCreatedNavigationTarget: {
      addListener: (
        listener: (details: {
          tabId?: number;
          sourceTabId?: number;
          sourceFrameId?: number;
        }) => void
      ) => {
        listeners.navigationTargetCreated = listener;
      },
      removeListener: (
        listener: (details: {
          tabId?: number;
          sourceTabId?: number;
          sourceFrameId?: number;
        }) => void
      ) => {
        if (listeners.navigationTargetCreated === listener) {
          delete listeners.navigationTargetCreated;
        }
      },
    },
  };
  const permissions = {
    onAdded: {
      addListener: (listener: (added: { permissions?: string[] }) => void) => {
        listeners.permissionsAdded = listener;
      },
    },
    onRemoved: {
      addListener: (listener: (removed: { permissions?: string[] }) => void) => {
        listeners.permissionsRemoved = listener;
      },
    },
  };
  /* What each tab shows now: the last committed navigation, unless a test moves the tab on. */
  const tabUrls = new Map<number, string>();
  const seenTabs = new Set<number>();
  const tabs = {
    get: (tabId: number) => {
      const url = tabUrls.get(tabId);

      return Promise.resolve(url === undefined ? {} : { url });
    },
    onCreated: {
      addListener: (
        listener: (tab: {
          id?: number;
          openerTabId?: number;
          pendingUrl?: string;
          url?: string;
          windowId?: number;
        }) => void
      ) => {
        listeners.tabCreated = listener;
      },
    },
    onRemoved: {
      addListener: (listener: (tabId: number) => void) => {
        listeners.tabRemoved = (tabId: number) => {
          tabUrls.delete(tabId);
          seenTabs.delete(tabId);
          listener(tabId);
        };
      },
    },
    onUpdated: {
      addListener: (
        listener: (
          tabId: number,
          changeInfo: { url?: string },
          tab: { openerTabId?: number; url?: string; windowId?: number }
        ) => void
      ) => {
        listeners.tabUpdated = (tabId, changeInfo, tab) => {
          if (changeInfo.url !== undefined) {
            tabUrls.set(tabId, changeInfo.url);
          }

          if (options.admitTabUpdates !== false && !seenTabs.has(tabId)) {
            seenTabs.add(tabId);
            listeners.tabCreated?.({ id: tabId, url: 'about:blank' });
          }

          listener(tabId, changeInfo, tab);
        };
      },
    },
    remove: removeTab,
  };
  const bridge = {
    adopt: vi.fn(() => Promise.resolve({})),
    callTool: vi.fn(() => Promise.resolve({ content: [] })),
    closeSession: vi.fn(() => Promise.resolve()),
    endSessions: vi.fn(() => Promise.resolve()),
    listTools: vi.fn(() => Promise.resolve({ contractSha: 'a'.repeat(64), tools: [] })),
    openSession: vi.fn(() => Promise.resolve()),
    shareActiveTab: vi.fn(() => Promise.resolve({ tabId: 5 })),
  };
  const hostOptions = {
    availability: {
      hasDebugger: false,
      hasScripting: true,
      hasTabGroups: false,
      hasWebRequest: false,
    },
    bridge,
    createSocket,
    fetch: (_url: string, init: { body: string }) => {
      const token = z.object({ t: z.string() }).parse(JSON.parse(init.body)).t;
      const result = pairingResults.get(token);

      if (result === undefined) {
        return Promise.resolve({ json: () => Promise.resolve({}), status: 404 });
      }

      if ('status' in result) {
        return Promise.resolve({ json: () => Promise.resolve({}), status: result.status });
      }

      return Promise.resolve({
        json: () => Promise.resolve({ key: result.key, v: 1, ws: result.ws }),
        status: 200,
      });
    },
    now: () => clock.now,
    permissions,
    storage,
    timers: {
      clearTimeout: (_handle: number) => {
        /* The harness never lets a retry timer fire. */
      },
      setTimeout: () => 0,
    },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/140.0.0.0 Safari/537.36',
    watch: storage.watch,
    ...(options.webNavigation === false ? {} : { webNavigation }),
    windows,
  };

  return {
    alarms,
    bridge,
    clock,
    commands,
    hostOptions,
    listeners,
    pairingResults,
    permissions,
    removeTab,
    runtime,
    sockets,
    storage,
    tabs,
    webNavigation,
    windows,
  };
};

const startHost = (harness: ReturnType<typeof createHarness>) =>
  startLocalAgentsHost({
    ...harness.hostOptions,
    alarms: harness.alarms,
    commands: harness.commands,
    runtime: harness.runtime,
    tabs: harness.tabs,
  });

const seedEnabledWithEndpoint = (storage: MemoryStorage) => {
  storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
  storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
    endpoints: [{ hubId: HUB_ID, key: KEY, ws: WS }],
  });
};

const blockRegistryWrite = (
  storage: MemoryStorage,
  matches: (state: z.infer<typeof localAgentControllersSchema>) => boolean = () => true
) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const baseStorage: LocalAgentStorageArea = { ...storage };
  const baseSetItem = (key: LocalAgentStorageKey, value: unknown) =>
    baseStorage.setItem(key, value);
  let blocked = false;

  storage.setItem = async (key, value) => {
    if (!blocked && key === LOCAL_AGENT_CONTROLLERS_STORAGE_KEY) {
      const parsed = localAgentControllersSchema.safeParse(value);

      if (parsed.success && matches(parsed.data)) {
        blocked = true;
        started.resolve();
        await release.promise;
      }
    }

    return baseSetItem(key, value);
  };

  return { release, started };
};

const connectSocketIfNeeded = async (harness: ReturnType<typeof createHarness>) => {
  await vi.waitFor(() => {
    expect(harness.sockets).toHaveLength(1);
  });

  const [socket] = harness.sockets;

  if (socket === undefined) {
    throw new Error('expected a loopback socket');
  }

  return socket;
};

/** Runs the SPEC handshake and waits for `ext.hello`. */
const completeHandshake = async (socket: FakeSocket, key = KEY): Promise<void> => {
  socket.handlers.onOpen();
  const nonceH = nonce(0x11);
  socket.handlers.onText(JSON.stringify({ nonceH, type: 'challenge' }));

  await vi.waitFor(() => {
    expect(socket.sent).toHaveLength(1);
  });

  const auth = stringRecordSchema.parse(JSON.parse(socket.sent[0] ?? '{}'));
  const keyBytes = decodePairingKey(key);

  if (keyBytes === null) {
    throw new Error('test key must decode');
  }

  const hubMac = await computeHubMac(keyBytes, auth['nonceE'] ?? '', nonceH);
  socket.handlers.onText(JSON.stringify({ mac: hubMac, type: 'auth_ok' }));
  socket.handlers.onText(
    JSON.stringify({ hubVersion: '1.2.3', mode: 'loopback', protocol: [1], type: 'hub.hello' })
  );

  await vi.waitFor(() => {
    expect(sentWithType(socket.sent, 'ext.hello')).toBeDefined();
  });
};

const openSession = async (
  socket: FakeSocket,
  input: { cliVersion: string; cwd: string; title: string }
) => {
  socket.handlers.onText(
    JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
  );
  socket.handlers.onText(
    JSON.stringify({
      controllerId: CONTROLLER_ID,
      message: {
        id: 1,
        jsonrpc: '2.0',
        method: 'session.open',
        params: { ...input, sessionId: 'session-1' },
      },
      type: 'rpc',
    })
  );

  await vi.waitFor(() => {
    expect(rpcWith(socket.sent, 'id', 1)).toBeDefined();
  });

  return messageOf(rpcWith(socket.sent, 'id', 1));
};

const sendSnapshotCall = (socket: FakeSocket, id: number, sessionHandle: string | undefined) => {
  socket.handlers.onText(
    JSON.stringify({
      controllerId: CONTROLLER_ID,
      message: {
        id,
        jsonrpc: '2.0',
        method: 'tools.call',
        params: { arguments: {}, authorized: [], name: 'browser_snapshot', sessionHandle },
      },
      type: 'rpc',
    })
  );
};

const flushTasks = () => delay(0);

describe('local agents host over a loopback endpoint', () => {
  it('pairs, handshakes, announces ext.hello, opens a session, and revokes on switch off', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);

    const hello = sentWithType(socket.sent, 'ext.hello');
    expect(hello?.['protocol']).toStrictEqual([1]);
    expect(hello?.['browser']).toStrictEqual({ name: 'Chrome', version: '140.0.0.0' });
    expect(hello?.['capabilities']).toStrictEqual({
      console: true,
      dialogs: true,
      fileUpload: true,
      keepalive: true,
      network: false,
      tabGroups: false,
      trustedInput: false,
    });

    const response = await openSession(socket, {
      cliVersion: '1.4.0',
      cwd: '/Users/igor/Projects/kilo',
      title: 'Fix the tests',
    });
    const sessionHandle = sessionHandleOf(response);

    expect(sessionHandle).toBeTypeOf('string');
    await expect(loadLocalAgentControllers(harness.storage)).resolves.toStrictEqual([
      {
        connectedAt: 1000,
        controllerId: CONTROLLER_ID,
        hubId: HUB_ID,
        sessions: [
          {
            cliVersion: '1.4.0',
            cwd: '/Users/igor/Projects/kilo',
            openedAt: 1000,
            sessionHandle,
            sessionId: 'session-1',
            title: 'Fix the tests',
          },
        ],
        transport: 'loopback',
      },
    ]);
    await vi.waitFor(async () => {
      const status = await loadLocalAgentStatus(harness.storage);
      expect(
        status.some(
          endpoint => endpoint.transport === 'loopback' && endpoint.state.kind === 'connected'
        )
      ).toBe(true);
    });

    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
    harness.storage.notify(LOCAL_AGENT_SETTINGS_STORAGE_KEY);

    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'method', 'session.revoked')).toBeDefined();
    });

    expect(messageOf(rpcWith(socket.sent, 'method', 'session.revoked'))?.['params']).toStrictEqual({
      reason: 'switch_off',
      sessionHandle,
    });
    expect(harness.bridge.openSession).toHaveBeenCalledWith({
      controllerId: CONTROLLER_ID,
      sessionHandle,
      title: 'Fix the tests',
    });
    expect(harness.bridge.endSessions).toHaveBeenCalledWith([
      { controllerId: CONTROLLER_ID, sessionHandle },
    ]);
    expect(socket.closed).toBeGreaterThan(0);
    await expect(loadLocalAgentControllers(harness.storage)).resolves.toStrictEqual([]);
    await expect(loadLocalAgentStatus(harness.storage)).resolves.toStrictEqual([]);
    expect(harness.alarms.clear).toHaveBeenCalledWith('kilo-local-agents-watchdog');
    host.stop();
  });

  it('ends and remembers the sessions of a controller that disconnected', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);
    await completeHandshake(socket);
    const sessionHandle = sessionHandleOf(
      await openSession(socket, { cliVersion: '1', cwd: '/tmp', title: 'Work' })
    );

    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.disconnected' })
    );

    await vi.waitFor(() => {
      expect(harness.bridge.endSessions).toHaveBeenCalledWith([
        { controllerId: CONTROLLER_ID, sessionHandle },
      ]);
    });
    await expect(loadLocalAgentControllers(harness.storage)).resolves.toStrictEqual([]);
    const stored = localAgentControllersSchema.parse(
      harness.storage.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)
    );
    expect(stored.endedSessions).toStrictEqual([
      expect.objectContaining({ sessionHandle, title: 'Work' }),
    ]);
    host.stop();
  });

  it('does not call endSessions when stopping with no active sessions', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);
    await completeHandshake(socket);

    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );
    await vi.waitFor(async () => {
      await expect(loadLocalAgentControllers(harness.storage)).resolves.toHaveLength(1);
    });

    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
    harness.storage.notify(LOCAL_AGENT_SETTINGS_STORAGE_KEY);

    await vi.waitFor(async () => {
      await expect(loadLocalAgentControllers(harness.storage)).resolves.toStrictEqual([]);
    });
    await flushTasks();
    expect(harness.bridge.endSessions).not.toHaveBeenCalled();
    host.stop();
  });

  it('does not write endpoint status again for repeated offline reconnect attempts', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    let statusWrites = 0;
    const baseStorage = { ...harness.storage };
    harness.storage.setItem = (key, value) => {
      if (key === LOCAL_AGENT_STATUS_STORAGE_KEY) {
        statusWrites += 1;
      }

      return baseStorage.setItem(key, value);
    };
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    socket.handlers.onError();
    await vi.waitFor(async () => {
      const status = await loadLocalAgentStatus(harness.storage);

      expect(status.some(endpoint => endpoint.transport === 'loopback')).toBe(true);
    });
    await flushTasks();
    const baseline = statusWrites;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const previousSockets = harness.sockets.length;

      harness.clock.now += 60_000;
      harness.listeners.alarm?.({ name: 'kilo-local-agents-watchdog' });
      // eslint-disable-next-line no-await-in-loop -- each attempt waits for its own socket before failing it.
      await vi.waitFor(() => {
        expect(harness.sockets).toHaveLength(previousSockets + 1);
      });
      harness.sockets.at(-1)?.handlers.onError();
      // eslint-disable-next-line no-await-in-loop -- each attempt's failure settles before the next retry.
      await flushTasks();
    }

    expect(statusWrites).toBe(baseline);
    host.stop();
  });

  it('does not rewrite unchanged endpoint status for RPC requests or watchdog ticks', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    let statusWrites = 0;
    let endpointReads = 0;
    const baseStorage = { ...harness.storage };
    harness.storage.setItem = (key, value) => {
      if (key === LOCAL_AGENT_STATUS_STORAGE_KEY) {
        statusWrites += 1;
      }

      return baseStorage.setItem(key, value);
    };
    harness.storage.getItem = key => {
      if (key === LOCAL_AGENT_ENDPOINTS_STORAGE_KEY) {
        endpointReads += 1;
      }

      return baseStorage.getItem(key);
    };
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    const sessionHandle = sessionHandleOf(
      await openSession(socket, { cliVersion: '1', cwd: '/tmp', title: 'Work' })
    );
    expect(sessionHandle).toBeTypeOf('string');

    await vi.waitFor(async () => {
      const status = await loadLocalAgentStatus(harness.storage);
      expect(
        status.some(
          endpoint => endpoint.transport === 'loopback' && endpoint.state.kind === 'connected'
        )
      ).toBe(true);
    });
    await flushTasks();
    const baseline = statusWrites;
    const stringify = vi.spyOn(JSON, 'stringify');
    const statusSerializations = () =>
      stringify.mock.calls.filter(([value]) => Array.isArray(value)).length;

    try {
      sendSnapshotCall(socket, 2, sessionHandle);
      await vi.waitFor(() => {
        expect(rpcWith(socket.sent, 'id', 2)).toBeDefined();
      });
      expect(messageOf(rpcWith(socket.sent, 'id', 2))?.['error']).toBeUndefined();
      await flushTasks();
      expect(statusWrites).toBe(baseline);
      expect(statusSerializations()).toBe(0);
    } finally {
      stringify.mockRestore();
    }

    const readsBefore = endpointReads;
    harness.clock.now = 1000;
    harness.listeners.alarm?.({ name: 'kilo-local-agents-watchdog' });
    await vi.waitFor(() => {
      expect(endpointReads).toBeGreaterThan(readsBefore);
    });
    await flushTasks();
    expect(statusWrites).toBe(baseline);
    host.stop();
  });

  it('serves steady-state session RPCs without rereading the controller registry', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    let controllerReads = 0;
    const baseStorage = { ...harness.storage };
    harness.storage.getItem = key => {
      if (key === LOCAL_AGENT_CONTROLLERS_STORAGE_KEY) {
        controllerReads += 1;
      }

      return baseStorage.getItem(key);
    };
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    const sessionHandle = sessionHandleOf(
      await openSession(socket, { cliVersion: '1', cwd: '/tmp', title: 'Work' })
    );

    await vi.waitFor(async () => {
      await expect(loadLocalAgentControllers(harness.storage)).resolves.toHaveLength(1);
    });
    await flushTasks();
    controllerReads = 0;

    socket.handlers.onText(
      JSON.stringify({
        controllerId: CONTROLLER_ID,
        message: { id: 3, jsonrpc: '2.0', method: 'tools.list', params: {} },
        type: 'rpc',
      })
    );
    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 3)).toBeDefined();
    });
    await flushTasks();
    expect(controllerReads).toBe(0);

    sendSnapshotCall(socket, 4, sessionHandle);
    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 4)).toBeDefined();
    });
    await flushTasks();
    expect(controllerReads).toBe(0);
    host.stop();
  });

  it('coalesces a concurrent controller burst into one registry registration', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    let controllerReads = 0;
    let tick = 0;
    const baseStorage = { ...harness.storage };
    harness.storage.getItem = key => {
      if (key === LOCAL_AGENT_CONTROLLERS_STORAGE_KEY) {
        controllerReads += 1;
      }

      return baseStorage.getItem(key);
    };
    // Each "now()" call moves past the cache TTL, so coalescing keeps a burst to one load.
    const host = startLocalAgentsHost({
      ...harness.hostOptions,
      alarms: harness.alarms,
      commands: harness.commands,
      now: () => {
        tick += 60_000;

        return tick;
      },
      runtime: harness.runtime,
      tabs: harness.tabs,
    });
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);
    await completeHandshake(socket);

    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );

    for (let id = 2; id <= 5; id += 1) {
      socket.handlers.onText(
        JSON.stringify({
          controllerId: CONTROLLER_ID,
          message: { id, jsonrpc: '2.0', method: 'tools.list', params: {} },
          type: 'rpc',
        })
      );
    }

    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 5)).toBeDefined();
    });
    await flushTasks();
    expect(controllerReads).toBe(1);
    host.stop();
  });

  it('pairs from the watched tab, stores the endpoint, and closes the tab', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(42, { url: PAIRING_URL }, { url: PAIRING_URL });

    await vi.waitFor(() => {
      expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toStrictEqual({
        endpoints: [{ hubId: HUB_ID, key: KEY, lastConnectedAt: 1000, ws: WS }],
      });
    });
    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(1);
    });
    expect(harness.removeTab).toHaveBeenCalledWith(42);
    expect(harness.sockets[0]?.url).toBe(WS);
    host.stop();
  });

  it('ignores pairing tabs while the switch is off', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(43, { url: PAIRING_URL }, { url: PAIRING_URL });

    // A disabled switch never reaches the pairing handler, so nothing async starts.
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    expect(harness.sockets).toHaveLength(0);
    expect(harness.removeTab).not.toHaveBeenCalled();
    host.stop();
  });

  it('stops every agent from a panel command and answers the panel', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    const response = await openSession(socket, { cliVersion: '1', cwd: '/tmp', title: 't' });
    const sessionHandle = sessionHandleOf(response);

    await vi.waitFor(async () => {
      await expect(loadLocalAgentControllers(harness.storage)).resolves.toHaveLength(1);
    });

    const sendResponse = vi.fn();
    const returned = harness.listeners.message?.(
      { kind: 'stop_all', type: LOCAL_AGENTS_COMMAND_MESSAGE },
      PANEL_SENDER,
      sendResponse
    );

    expect(returned).toBe(true);

    await vi.waitFor(() => {
      expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    });

    expect(messageOf(rpcWith(socket.sent, 'method', 'session.revoked'))?.['params']).toStrictEqual({
      reason: 'user_stop',
      sessionHandle,
    });

    // A CLI that raced the revoke gets the stop reason, not `unknown session handle`.
    socket.handlers.onText(
      JSON.stringify({
        controllerId: CONTROLLER_ID,
        message: {
          id: 2,
          jsonrpc: '2.0',
          method: 'tools.call',
          params: { arguments: {}, authorized: [], name: 'browser_snapshot', sessionHandle },
        },
        type: 'rpc',
      })
    );

    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 2)).toBeDefined();
    });
    expect(messageOf(rpcWith(socket.sent, 'id', 2))?.['error']).toStrictEqual({
      code: -32_004,
      message: 'The user stopped this agent session.',
    });
    expect(harness.bridge.callTool).not.toHaveBeenCalled();
    // Stop all ends the runtime session too: group grey, leases released.
    expect(harness.bridge.endSessions).toHaveBeenCalledWith([
      { controllerId: CONTROLLER_ID, sessionHandle },
    ]);
    // The raced call re-registers the controller, but its stopped session is gone.
    const [controller] = await loadLocalAgentControllers(harness.storage);
    expect(controller?.sessions).toStrictEqual([]);
    host.stop();
  });

  it('keeps a session and a Stop all through a service-worker restart', async () => {
    const first = createHarness();
    seedEnabledWithEndpoint(first.storage);
    const before = startHost(first);
    await before.ready;
    const socket = await connectSocketIfNeeded(first);

    await completeHandshake(socket);
    const kept = sessionHandleOf(
      await openSession(socket, { cliVersion: '1', cwd: '/tmp', title: 'kept' })
    );

    // The worker dies without a word: no state change runs, only storage.session survives.
    const second = createHarness();

    for (const [key, value] of first.storage.items) {
      second.storage.items.set(key, value);
    }

    const after = startHost(second);
    await after.ready;
    const resocket = await connectSocketIfNeeded(second);

    await completeHandshake(resocket);
    resocket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );

    // The same CLI's next call reaches the browser under the handle it already has.
    sendSnapshotCall(resocket, 2, kept);
    await vi.waitFor(() => {
      expect(rpcWith(resocket.sent, 'id', 2)).toBeDefined();
    });
    expect(messageOf(rpcWith(resocket.sent, 'id', 2))?.['error']).toBeUndefined();
    expect(second.bridge.callTool).toHaveBeenCalledWith(
      CONTROLLER_ID,
      expect.objectContaining({ sessionHandle: kept })
    );

    // A Stop all before the next restart is still a stop after it.
    second.listeners.command?.('stop-all-local-agents');
    await vi.waitFor(() => {
      expect(rpcWith(resocket.sent, 'method', 'session.revoked')).toBeDefined();
    });

    const third = createHarness();

    for (const [key, value] of second.storage.items) {
      third.storage.items.set(key, value);
    }

    const last = startHost(third);
    await last.ready;
    const lastSocket = await connectSocketIfNeeded(third);

    await completeHandshake(lastSocket);
    sendSnapshotCall(lastSocket, 3, kept);
    await vi.waitFor(() => {
      expect(rpcWith(lastSocket.sent, 'id', 3)).toBeDefined();
    });
    expect(messageOf(rpcWith(lastSocket.sent, 'id', 3))?.['error']).toStrictEqual({
      code: -32_004,
      message: 'The user stopped this agent session.',
    });
    expect(third.bridge.callTool).not.toHaveBeenCalled();
    before.stop();
    after.stop();
    last.stop();
  });

  it('forwards the structured error data the CLI reads', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    harness.bridge.listTools.mockRejectedValueOnce(
      new LocalAgentRpcError(LOCAL_AGENT_ERROR_CODES.needsPermission, 'Permission needed.', {
        items: [{ class: 'read', origin: 'https://app.example.com' }],
        stepToken: 'step-1',
      })
    );
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    socket.handlers.onText(
      JSON.stringify({
        controllerId: CONTROLLER_ID,
        message: { id: 7, jsonrpc: '2.0', method: 'tools.list', params: {} },
        type: 'rpc',
      })
    );

    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 7)).toBeDefined();
    });
    // Without `data`, the CLI cannot ask for the origins or retry with the token.
    expect(messageOf(rpcWith(socket.sent, 'id', 7))?.['error']).toStrictEqual({
      code: -32_010,
      data: {
        items: [{ class: 'read', origin: 'https://app.example.com' }],
        stepToken: 'step-1',
      },
      message: 'Permission needed.',
    });
    host.stop();
  });

  it('answers an unexpected failure of a tool call with what failed, in words the model can act on', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    // The call must reach the bridge, so the session it names is the one this controller opened.
    const opened = z
      .object({ result: z.object({ sessionHandle: z.string() }) })
      .parse(await openSession(socket, { cliVersion: '1', cwd: '/tmp', title: 'Work' }));
    const { sessionHandle } = opened.result;

    harness.bridge.callTool.mockRejectedValueOnce(new Error('No tab with id: 42.'));
    socket.handlers.onText(
      JSON.stringify({
        controllerId: CONTROLLER_ID,
        message: {
          id: 8,
          jsonrpc: '2.0',
          method: 'tools.call',
          params: { arguments: {}, name: 'browser_snapshot', sessionHandle },
        },
        type: 'rpc',
      })
    );

    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 8)).toBeDefined();
    });
    expect(messageOf(rpcWith(socket.sent, 'id', 8))?.['error']).toStrictEqual({
      code: -32_603,
      message:
        'The browser could not finish the call: No tab with id: 42. Part of it may have run; take a new page snapshot before retrying.',
    });
    host.stop();
  });

  it('does not send the model after a snapshot when the failed method ran no page step', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    // `tools.list` reads the contract in memory: no page step ran, and a snapshot could not help.
    harness.bridge.listTools.mockRejectedValueOnce(new Error('No tab with id: 42.'));
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    socket.handlers.onText(
      JSON.stringify({
        controllerId: CONTROLLER_ID,
        message: { id: 9, jsonrpc: '2.0', method: 'tools.list', params: {} },
        type: 'rpc',
      })
    );

    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 9)).toBeDefined();
    });
    const answered = messageOf(rpcWith(socket.sent, 'id', 9))?.['error'];

    expect(answered).toStrictEqual({
      code: -32_603,
      message:
        'The browser could not finish the call: No tab with id: 42. Nothing on the page changed; retrying the call is safe.',
    });
    // The advice a tool call needs must not leak into a method that never touched the page.
    expect(JSON.stringify(answered)).not.toContain('snapshot');
    host.stop();
  });

  it('refuses panel commands from a content-script sender', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
    const host = startHost(harness);
    await host.ready;

    const sendResponse = vi.fn();
    const returned = harness.listeners.message?.(
      { kind: 'stop_all', type: LOCAL_AGENTS_COMMAND_MESSAGE },
      { id: EXTENSION_ID, url: 'https://evil.example' },
      sendResponse
    );

    expect(returned).toBeUndefined();
    expect(sendResponse).not.toHaveBeenCalled();

    const originSendResponse = vi.fn();
    const originReturned = harness.listeners.message?.(
      { kind: 'stop_all', type: LOCAL_AGENTS_COMMAND_MESSAGE },
      { id: EXTENSION_ID, origin: 'https://evil.example' },
      originSendResponse
    );

    expect(originReturned).toBeUndefined();
    expect(originSendResponse).not.toHaveBeenCalled();
    host.stop();
  });

  it('accepts panel commands from Chrome and Firefox extension-page senders identified by origin, url, or both', async () => {
    const senders = [
      { id: EXTENSION_ID, origin: CHROME_EXTENSION_ORIGIN },
      { id: EXTENSION_ID, url: CHROME_EXTENSION_PAGE },
      PANEL_SENDER,
      { id: EXTENSION_ID, origin: FIREFOX_EXTENSION_ORIGIN },
      { id: EXTENSION_ID, url: FIREFOX_EXTENSION_PAGE },
      {
        id: EXTENSION_ID,
        origin: FIREFOX_EXTENSION_ORIGIN,
        url: FIREFOX_EXTENSION_PAGE,
      },
    ];

    await Promise.all(
      senders.map(async sender => {
        const harness = createHarness();
        harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
        const host = startHost(harness);
        await host.ready;

        const sendResponse = vi.fn();
        const returned = harness.listeners.message?.(
          { kind: 'stop_all', type: LOCAL_AGENTS_COMMAND_MESSAGE },
          sender,
          sendResponse
        );

        expect(returned).toBe(true);
        await vi.waitFor(() => {
          expect(sendResponse).toHaveBeenCalledWith({ ok: true });
        });
        host.stop();
      })
    );
  });

  it('reports the native host as missing until a CLI installs it', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    await vi.waitFor(async () => {
      const status = await loadLocalAgentStatus(harness.storage);
      expect(status.find(endpoint => endpoint.transport === 'native')?.state).toStrictEqual({
        kind: 'host_missing',
        reason: 'permission_denied',
      });
    });
    host.stop();
  });

  it('keeps the missing-host status stable across asynchronous native retry attempts', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    let statusWrites = 0;
    const baseStorage = { ...harness.storage };
    harness.storage.setItem = (key, value) => {
      if (key === LOCAL_AGENT_STATUS_STORAGE_KEY) {
        statusWrites += 1;
      }

      return baseStorage.setItem(key, value);
    };
    const scheduled = new Map<number, { callback: () => void; delayMs: number }>();
    let nextTimer = 0;
    const timers = {
      clearTimeout: (handle: number) => {
        scheduled.delete(handle);
      },
      setTimeout: (callback: () => void, delayMs: number) => {
        nextTimer += 1;
        scheduled.set(nextTimer, { callback, delayMs });
        return nextTimer;
      },
    };
    const portDrops: (() => void)[] = [];
    const runtime: LocalAgentRuntimeApi = {
      ...harness.runtime,
      connectNative: () => {
        const disconnectListeners: (() => void)[] = [];
        const port: NativeMessagingPort = {
          disconnect: vi.fn(),
          onDisconnect: {
            addListener: listener => {
              disconnectListeners.push(listener);
            },
          },
          onMessage: { addListener: vi.fn() },
          postMessage: vi.fn(),
        };

        portDrops.push(() => {
          runtime.lastError = { message: 'Specified native messaging host not found.' };

          for (const listener of disconnectListeners) {
            listener();
          }

          delete runtime.lastError;
        });

        return port;
      },
    };
    const host = startLocalAgentsHost({
      ...harness.hostOptions,
      alarms: harness.alarms,
      commands: harness.commands,
      runtime,
      tabs: harness.tabs,
      timers,
    });

    await host.ready;
    await vi.waitFor(() => {
      expect(portDrops).toHaveLength(1);
    });
    portDrops[0]?.();
    await vi.waitFor(async () => {
      const status = await loadLocalAgentStatus(harness.storage);

      expect(status.find(endpoint => endpoint.transport === 'native')?.state).toStrictEqual({
        kind: 'host_missing',
        reason: 'not_installed',
      });
    });
    await flushTasks();
    const baseline = statusWrites;
    const retry = [...scheduled.values()].find(timer => timer.delayMs === 30_000);

    expect(retry).toBeDefined();
    retry?.callback();
    await vi.waitFor(() => {
      expect(portDrops).toHaveLength(2);
    });
    portDrops[1]?.();
    await flushTasks();

    expect(statusWrites).toBe(baseline);
    const status = await loadLocalAgentStatus(harness.storage);

    expect(status.find(endpoint => endpoint.transport === 'native')?.state).toStrictEqual({
      kind: 'host_missing',
      reason: 'not_installed',
    });
    host.stop();
  });

  it('writes nothing to the controller registry until a controller connects', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const host = startHost(harness);
    await host.ready;

    await connectSocketIfNeeded(harness);

    expect(harness.storage.items.get(LOCAL_AGENT_CONTROLLERS_STORAGE_KEY)).toBeUndefined();
    host.stop();
  });

  it('dials an endpoint stored by an earlier version and stamps it once it connects', async () => {
    const harness = createHarness();
    // The shape every endpoint had before the reachability stamp: no `lastConnectedAt`.
    seedEnabledWithEndpoint(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    expect(socket.url).toBe(WS);
    await completeHandshake(socket);

    await vi.waitFor(() => {
      expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toStrictEqual({
        endpoints: [{ hubId: HUB_ID, key: KEY, lastConnectedAt: 1000, ws: WS }],
      });
    });
    host.stop();
  });
});

describe('pairing admission', () => {
  it('buffers a pairing navigation until the first settings read answers', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const settingsRead = Promise.withResolvers<void>();
    harness.storage.getItem = async (key: LocalAgentStorageKey) => {
      if (key === LOCAL_AGENT_SETTINGS_STORAGE_KEY) {
        await settingsRead.promise;
      }

      return harness.storage.items.get(key) ?? null;
    };
    const host = startHost(harness);

    harness.listeners.tabUpdated?.(44, { url: PAIRING_URL }, { url: PAIRING_URL });
    expect(harness.sockets).toHaveLength(0);

    settingsRead.resolve();
    await host.ready;

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(1);
    });
    expect(harness.removeTab).toHaveBeenCalledWith(44);
    host.stop();
  });

  it('rejects a pairing navigation opened by a page', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(45, { url: PAIRING_URL }, { openerTabId: 7, url: PAIRING_URL });

    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    expect(harness.sockets).toHaveLength(0);
    host.stop();
  });

  it('pairs one fragment once, even when the navigation repeats', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(46, { url: PAIRING_URL }, { url: PAIRING_URL });
    harness.listeners.tabUpdated?.(47, { url: PAIRING_URL }, { url: PAIRING_URL });

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(1);
    });
    expect(harness.removeTab).toHaveBeenCalledWith(46);
    host.stop();
  });

  it('does not consume a fragment seen while the switch is off', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(50, { url: PAIRING_URL }, { url: PAIRING_URL });
    expect(harness.removeTab).not.toHaveBeenCalled();

    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.storage.notify(LOCAL_AGENT_SETTINGS_STORAGE_KEY);
    await vi.waitFor(() => {
      expect(harness.alarms.create).toHaveBeenCalledWith('kilo-local-agents-watchdog', {
        periodInMinutes: 0.5,
      });
    });

    harness.listeners.tabUpdated?.(51, { url: PAIRING_URL }, { url: PAIRING_URL });
    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(1);
    });
    expect(harness.removeTab).toHaveBeenCalledWith(51);
    host.stop();
  });

  it('consumes the fragment only after the handshake succeeds', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(52, { url: PAIRING_URL }, { url: PAIRING_URL });
    const socket = await connectSocketIfNeeded(harness);
    await completeHandshake(socket);

    harness.listeners.tabUpdated?.(53, { url: PAIRING_URL }, { url: PAIRING_URL });

    expect(harness.removeTab).toHaveBeenCalledWith(52);
    expect(harness.removeTab).not.toHaveBeenCalledWith(53);
    expect(harness.sockets).toHaveLength(1);
    host.stop();
  });

  it('keeps the fragment reusable when its handshake fails', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(54, { url: PAIRING_URL }, { url: PAIRING_URL });
    const socket = await connectSocketIfNeeded(harness);
    socket.handlers.onError();

    await vi.waitFor(() => {
      expect(socket.closed).toBeGreaterThan(0);
    });

    harness.listeners.tabUpdated?.(55, { url: PAIRING_URL }, { url: PAIRING_URL });

    await vi.waitFor(() => {
      expect(harness.removeTab).toHaveBeenCalledWith(55);
    });
    expect(harness.sockets).toHaveLength(1);
    host.stop();
  });

  it('shows the unreachable hint when a redeemed endpoint cannot connect', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(56, { url: PAIRING_URL }, { url: PAIRING_URL });
    const socket = await connectSocketIfNeeded(harness);
    socket.handlers.onError();

    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBe('unreachable');
    });
    host.stop();
  });

  it('clears the unreachable hint once the redeemed endpoint connects on a retry', async () => {
    const harness = createHarness();
    let clock = 1000;
    harness.hostOptions.now = () => clock;
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(57, { url: PAIRING_URL }, { url: PAIRING_URL });
    const socket = await connectSocketIfNeeded(harness);
    socket.handlers.onError();
    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBe('unreachable');
    });

    clock += 60_000;
    harness.listeners.alarm?.({ name: 'kilo-local-agents-watchdog' });
    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(2);
    });
    const [, retry] = harness.sockets;

    if (retry === undefined) {
      throw new Error('expected the retry socket');
    }

    await completeHandshake(retry);

    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBeNull();
    });
    host.stop();
  });

  it('keeps buffered pairings when the first apply fails', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const settingsRead = Promise.withResolvers<void>();
    let endpointReads = 0;
    harness.storage.getItem = async (key: LocalAgentStorageKey) => {
      if (key === LOCAL_AGENT_SETTINGS_STORAGE_KEY) {
        await settingsRead.promise;
      }

      if (key === LOCAL_AGENT_ENDPOINTS_STORAGE_KEY) {
        endpointReads += 1;

        if (endpointReads === 1) {
          throw new Error('endpoint read failed');
        }
      }

      return harness.storage.items.get(key) ?? null;
    };
    const host = startHost(harness);

    harness.listeners.tabUpdated?.(70, { url: PAIRING_URL }, { url: PAIRING_URL });
    settingsRead.resolve();
    await host.ready;

    expect(harness.removeTab).not.toHaveBeenCalled();

    harness.storage.notify(LOCAL_AGENT_SETTINGS_STORAGE_KEY);

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(1);
    });
    expect(harness.removeTab).toHaveBeenCalledWith(70);
    host.stop();
  });

  it('consumes a fragment only through the connection that proved its key', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(60, { url: PAIRING_URL }, { url: PAIRING_URL });
    await connectSocketIfNeeded(harness);

    harness.listeners.tabUpdated?.(61, { url: REPAIRING_URL }, { url: REPAIRING_URL });
    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(2);
    });

    const [, secondSocket] = harness.sockets;

    if (secondSocket === undefined) {
      throw new Error('expected the re-pairing socket');
    }

    await completeHandshake(secondSocket, NEW_KEY);

    // The re-paired fragment is spent...
    harness.listeners.tabUpdated?.(62, { url: REPAIRING_URL }, { url: REPAIRING_URL });
    expect(harness.removeTab).not.toHaveBeenCalledWith(62);

    // ...but the first fragment was never proven by the second connection.
    harness.listeners.tabUpdated?.(63, { url: PAIRING_URL }, { url: PAIRING_URL });
    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(3);
    });
    expect(harness.sockets[2]?.url).toBe(WS);
    expect(harness.removeTab).toHaveBeenCalledWith(63);
    host.stop();
  });

  it('shows the install-host hint when the CLI refuses this browser', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.pairingResults.set(TOKEN, { status: 403 });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(80, { url: PAIRING_URL }, { url: PAIRING_URL });

    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBe('not_allowed');
    });
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    expect(harness.sockets).toHaveLength(0);
    host.stop();
  });

  it('reports an expired pairing link instead of dialing', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.pairingResults.set(TOKEN, { status: 404 });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(81, { url: PAIRING_URL }, { url: PAIRING_URL });

    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBe('expired');
    });
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    expect(harness.sockets).toHaveLength(0);
    host.stop();
  });

  it('refuses a redeemed socket that is not loopback', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.pairingResults.set(TOKEN, { key: KEY, ws: 'ws://hub.kilo.ai/__kilo_browser' });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(82, { url: PAIRING_URL }, { url: PAIRING_URL });

    await vi.waitFor(() => {
      expect(harness.removeTab).toHaveBeenCalledWith(82);
    });
    await expect(loadPairingNotice(harness.storage)).resolves.toBeNull();
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    expect(harness.sockets).toHaveLength(0);
    host.stop();
  });

  it('shows a retry hint when the CLI cannot be reached', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.pairingResults.set(TOKEN, { status: 503 });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(83, { url: PAIRING_URL }, { url: PAIRING_URL });

    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBe('unreachable');
    });
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    expect(harness.sockets).toHaveLength(0);
    host.stop();
  });

  it('shows an update hint when the CLI sends an invalid response', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.pairingResults.set(TOKEN, { key: 'short', ws: WS });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(84, { url: PAIRING_URL }, { url: PAIRING_URL });

    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBe('invalid');
    });
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    expect(harness.sockets).toHaveLength(0);
    host.stop();
  });

  it('replaces the key and URL when the same hub pairs again, dropping its old rows', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const firstSocket = await connectSocketIfNeeded(harness);

    await completeHandshake(firstSocket);
    await openSession(firstSocket, { cliVersion: '1', cwd: '/tmp', title: 'old session' });
    await vi.waitFor(async () => {
      await expect(loadLocalAgentControllers(harness.storage)).resolves.toHaveLength(1);
    });

    harness.listeners.tabUpdated?.(48, { url: REPAIRING_URL }, { url: REPAIRING_URL });

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(2);
    });

    expect(firstSocket.closed).toBeGreaterThan(0);
    expect(harness.sockets[1]?.url).toBe(NEW_WS);
    await expect(loadLocalAgentControllers(harness.storage)).resolves.toStrictEqual([]);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toStrictEqual({
      endpoints: [{ hubId: HUB_ID, key: NEW_KEY, lastConnectedAt: 1000, ws: NEW_WS }],
    });
    host.stop();
  });

  it('does not resurrect a connection when the switch turns off while endpoints load', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const endpointsRead = Promise.withResolvers<void>();
    harness.storage.getItem = async (key: LocalAgentStorageKey) => {
      if (key === LOCAL_AGENT_ENDPOINTS_STORAGE_KEY) {
        await endpointsRead.promise;
      }

      return harness.storage.items.get(key) ?? null;
    };
    const host = startHost(harness);

    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
    harness.storage.notify(LOCAL_AGENT_SETTINGS_STORAGE_KEY);
    endpointsRead.resolve();
    await host.ready;

    expect(harness.sockets).toHaveLength(0);
    await expect(loadLocalAgentStatus(harness.storage)).resolves.toStrictEqual([]);
    host.stop();
  });
});

const SESSION_OPEN = { cliVersion: '1', cwd: '/tmp', sessionId: 'session-2', title: 'next' };

/** A `session.open` from one CLI on the hub, as the hub forwards it. */
const openFrom = (socket: FakeSocket, controllerId: string, id: number) => {
  socket.handlers.onText(
    JSON.stringify({
      controllerId,
      message: { id, jsonrpc: '2.0', method: 'session.open', params: SESSION_OPEN },
      type: 'rpc',
    })
  );
};

describe('disconnecting one CLI', () => {
  it('refuses the disconnected controller even after it announces its own disconnect', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    const sessionHandle = sessionHandleOf(
      await openSession(socket, { cliVersion: '1', cwd: '/tmp', title: 't' })
    );
    const sendResponse = vi.fn();

    harness.listeners.message?.(
      { controllerId: CONTROLLER_ID, kind: 'disconnect', type: LOCAL_AGENTS_COMMAND_MESSAGE },
      PANEL_SENDER,
      sendResponse
    );

    await vi.waitFor(() => {
      expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    });
    expect(messageOf(rpcWith(socket.sent, 'method', 'session.revoked'))?.['params']).toStrictEqual({
      reason: 'disconnect',
      sessionHandle,
    });

    // A call that raced the click is told the user stopped it, not that the session was lost.
    sendSnapshotCall(socket, 2, sessionHandle);
    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 2)).toBeDefined();
    });
    expect(messageOf(rpcWith(socket.sent, 'id', 2))?.['error']).toStrictEqual({
      code: -32_004,
      message: 'The user stopped this agent session.',
    });
    expect(harness.bridge.callTool).not.toHaveBeenCalled();

    // The refused side announces a disconnect, then the same CLI again, and its next conversation asks for a session.
    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.disconnected' })
    );
    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );
    openFrom(socket, CONTROLLER_ID, 3);

    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 3)).toBeDefined();
    });
    expect(messageOf(rpcWith(socket.sent, 'id', 3))?.['error']).toStrictEqual({
      code: -32_004,
      message: 'The user disconnected this agent.',
    });
    expect(harness.bridge.openSession.mock.calls).toStrictEqual([
      [{ controllerId: CONTROLLER_ID, sessionHandle, title: 't' }],
    ]);
    await expect(loadLocalAgentControllers(harness.storage)).resolves.toStrictEqual([]);

    // Another CLI on the same hub keeps working.
    openFrom(socket, OTHER_CONTROLLER_ID, 4);

    await vi.waitFor(() => {
      expect(sessionHandleOf(messageOf(rpcWith(socket.sent, 'id', 4)))).toBeTypeOf('string');
    });
    host.stop();
  });

  it.each([
    ['stop_all', 'user_stop'],
    ['disconnect', 'disconnect'],
  ] as const)(
    'still tells the CLI when %s cannot end the sessions, and answers that it failed',
    async (kind, reason) => {
      const harness = createHarness();
      seedEnabledWithEndpoint(harness.storage);
      harness.bridge.endSessions.mockRejectedValueOnce(new Error('the runtime is gone'));
      const host = startHost(harness);
      await host.ready;
      const socket = await connectSocketIfNeeded(harness);

      await completeHandshake(socket);
      const sessionHandle = sessionHandleOf(
        await openSession(socket, { cliVersion: '1', cwd: '/tmp', title: 't' })
      );
      const sendResponse = vi.fn();

      harness.listeners.message?.(
        kind === 'stop_all'
          ? { kind, type: LOCAL_AGENTS_COMMAND_MESSAGE }
          : { controllerId: CONTROLLER_ID, kind, type: LOCAL_AGENTS_COMMAND_MESSAGE },
        PANEL_SENDER,
        sendResponse
      );

      await vi.waitFor(() => {
        expect(sendResponse).toHaveBeenCalledWith({ ok: false });
      });
      expect(
        messageOf(rpcWith(socket.sent, 'method', 'session.revoked'))?.['params']
      ).toStrictEqual({ reason, sessionHandle });
      host.stop();
    }
  );
});

describe('controller registration races', () => {
  it('keeps a controller another connection took over when the first connection drops', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [
        { hubId: HUB_ID, key: KEY, ws: WS },
        { hubId: NEXT_HUB_ID, key: NEW_KEY, ws: NEW_WS },
      ],
    });
    const host = startHost(harness);
    await host.ready;

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(2);
    });
    const [first, second] = harness.sockets;

    if (first === undefined || second === undefined) {
      throw new Error('expected two loopback sockets');
    }

    await completeHandshake(first, KEY);
    await completeHandshake(second, NEW_KEY);
    openFrom(second, CONTROLLER_ID, 1);
    await vi.waitFor(() => {
      expect(rpcWith(second.sent, 'id', 1)).toBeDefined();
    });
    const sessionHandle = sessionHandleOf(messageOf(rpcWith(second.sent, 'id', 1)));

    const blocked = blockRegistryWrite(harness.storage, state =>
      state.controllers.some(controller => controller.controllerId === OTHER_CONTROLLER_ID)
    );
    second.handlers.onText(
      JSON.stringify({ controllerId: OTHER_CONTROLLER_ID, type: 'controller.connected' })
    );
    await blocked.started.promise;

    first.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );
    await flushTasks();
    first.handlers.onClose();
    await flushTasks();

    blocked.release.resolve();
    await flushTasks();
    await flushTasks();

    expect(harness.bridge.endSessions).not.toHaveBeenCalled();
    const controllers = await loadLocalAgentControllers(harness.storage);
    expect(controllers).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({
          controllerId: CONTROLLER_ID,
          sessions: [expect.objectContaining({ sessionHandle })],
        }),
      ])
    );
    host.stop();
  });

  it('does not leave another connection mapped to a controller removed by controller.disconnected', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [
        { hubId: HUB_ID, key: KEY, ws: WS },
        { hubId: NEXT_HUB_ID, key: NEW_KEY, ws: NEW_WS },
      ],
    });
    const host = startHost(harness);
    await host.ready;

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(2);
    });
    const [first, second] = harness.sockets;

    if (first === undefined || second === undefined) {
      throw new Error('expected two loopback sockets');
    }

    await completeHandshake(first, KEY);
    await completeHandshake(second, NEW_KEY);

    const blocked = blockRegistryWrite(harness.storage);
    second.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );
    await blocked.started.promise;

    first.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.disconnected' })
    );
    await flushTasks();

    blocked.release.resolve();
    await flushTasks();
    await flushTasks();

    openFrom(second, CONTROLLER_ID, 2);
    await vi.waitFor(() => {
      expect(rpcWith(second.sent, 'id', 2)).toBeDefined();
    });
    expect(sessionHandleOf(messageOf(rpcWith(second.sent, 'id', 2)))).toBeTypeOf('string');
    host.stop();
  });

  it('lets an in-flight registration on another connection keep the controller when the owner drops', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [
        { hubId: HUB_ID, key: KEY, ws: WS },
        { hubId: NEXT_HUB_ID, key: NEW_KEY, ws: NEW_WS },
      ],
    });
    const host = startHost(harness);
    await host.ready;

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(2);
    });
    const [first, second] = harness.sockets;

    if (first === undefined || second === undefined) {
      throw new Error('expected two loopback sockets');
    }

    await completeHandshake(first, KEY);
    await completeHandshake(second, NEW_KEY);
    const sessionHandle = sessionHandleOf(
      await openSession(first, { cliVersion: '1', cwd: '/tmp', title: 't' })
    );

    // Hold the registry write so the second connection's takeover is still pending when the owner drops.
    const blocked = blockRegistryWrite(harness.storage, state =>
      state.controllers.some(controller => controller.controllerId === OTHER_CONTROLLER_ID)
    );
    second.handlers.onText(
      JSON.stringify({ controllerId: OTHER_CONTROLLER_ID, type: 'controller.connected' })
    );
    await blocked.started.promise;
    second.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );
    await flushTasks();
    first.handlers.onClose();
    await flushTasks();
    blocked.release.resolve();
    await flushTasks();
    await flushTasks();

    expect(harness.bridge.endSessions).not.toHaveBeenCalled();
    const controllers = await loadLocalAgentControllers(harness.storage);
    expect(controllers).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({
          controllerId: CONTROLLER_ID,
          sessions: [expect.objectContaining({ sessionHandle })],
        }),
      ])
    );
    openFrom(second, CONTROLLER_ID, 2);
    await vi.waitFor(() => {
      expect(rpcWith(second.sent, 'id', 2)).toBeDefined();
    });
    expect(sessionHandleOf(messageOf(rpcWith(second.sent, 'id', 2)))).toBeTypeOf('string');
    host.stop();
  });

  it('does not persist a controller whose registration is in flight when the host stops', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const blocked = blockRegistryWrite(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );
    await blocked.started.promise;

    host.stop();
    blocked.release.resolve();
    await flushTasks();
    await flushTasks();

    await expect(loadLocalAgentControllers(harness.storage)).resolves.toStrictEqual([]);
  });

  it('does not resurrect a controller mapping when registration races controller.disconnected', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const blocked = blockRegistryWrite(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );
    await blocked.started.promise;
    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.disconnected' })
    );
    await flushTasks();

    blocked.release.resolve();
    await flushTasks();
    await flushTasks();

    await expect(loadLocalAgentControllers(harness.storage)).resolves.toStrictEqual([]);
    openFrom(socket, CONTROLLER_ID, 2);
    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 2)).toBeDefined();
    });
    expect(sessionHandleOf(messageOf(rpcWith(socket.sent, 'id', 2)))).toBeTypeOf('string');
    host.stop();
  });

  it('revokes a controller when registration races an explicit disconnect', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const blocked = blockRegistryWrite(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );
    await blocked.started.promise;

    const sendResponse = vi.fn();

    harness.listeners.message?.(
      { controllerId: CONTROLLER_ID, kind: 'disconnect', type: LOCAL_AGENTS_COMMAND_MESSAGE },
      PANEL_SENDER,
      sendResponse
    );
    await flushTasks();
    blocked.release.resolve();
    await vi.waitFor(() => {
      expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    });
    await flushTasks();

    await expect(loadLocalAgentControllers(harness.storage)).resolves.toStrictEqual([]);
    openFrom(socket, CONTROLLER_ID, 2);
    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 2)).toBeDefined();
    });
    expect(messageOf(rpcWith(socket.sent, 'id', 2))?.['error']).toStrictEqual({
      code: -32_004,
      message: 'The user disconnected this agent.',
    });
    host.stop();
  });

  it('clears controllers when registration races Stop all', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const blocked = blockRegistryWrite(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );
    await blocked.started.promise;

    const sendResponse = vi.fn();

    harness.listeners.message?.(
      { kind: 'stop_all', type: LOCAL_AGENTS_COMMAND_MESSAGE },
      PANEL_SENDER,
      sendResponse
    );
    await flushTasks();
    blocked.release.resolve();
    await vi.waitFor(() => {
      expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    });
    await flushTasks();

    await expect(loadLocalAgentControllers(harness.storage)).resolves.toStrictEqual([]);
    openFrom(socket, CONTROLLER_ID, 2);
    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 2)).toBeDefined();
    });
    expect(sessionHandleOf(messageOf(rpcWith(socket.sent, 'id', 2)))).toBeTypeOf('string');
    host.stop();
  });

  it('coalesces a revoked controller burst into one registry load', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    let tick = 0;
    const host = startLocalAgentsHost({
      ...harness.hostOptions,
      alarms: harness.alarms,
      commands: harness.commands,
      now: () => {
        tick += 60_000;

        return tick;
      },
      runtime: harness.runtime,
      tabs: harness.tabs,
    });
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);
    const sessionHandle = sessionHandleOf(
      await openSession(socket, { cliVersion: '1', cwd: '/tmp', title: 't' })
    );
    const sendResponse = vi.fn();

    harness.listeners.message?.(
      { controllerId: CONTROLLER_ID, kind: 'disconnect', type: LOCAL_AGENTS_COMMAND_MESSAGE },
      PANEL_SENDER,
      sendResponse
    );
    await vi.waitFor(() => {
      expect(sendResponse).toHaveBeenCalledWith({ ok: true });
    });
    await flushTasks();
    expect(sessionHandle).toBeTypeOf('string');

    let controllerReads = 0;
    let holdNextRead = true;
    const loadStarted = Promise.withResolvers<void>();
    const loadGate = Promise.withResolvers<void>();
    const baseStorage = { ...harness.storage };

    harness.storage.getItem = async key => {
      if (key === LOCAL_AGENT_CONTROLLERS_STORAGE_KEY) {
        controllerReads += 1;

        if (holdNextRead) {
          holdNextRead = false;
          loadStarted.resolve();
          await loadGate.promise;
        }
      }

      return baseStorage.getItem(key);
    };

    socket.handlers.onText(
      JSON.stringify({ controllerId: CONTROLLER_ID, type: 'controller.connected' })
    );

    for (let id = 2; id <= 5; id += 1) {
      socket.handlers.onText(
        JSON.stringify({
          controllerId: CONTROLLER_ID,
          message: { id, jsonrpc: '2.0', method: 'tools.list', params: {} },
          type: 'rpc',
        })
      );
    }

    await loadStarted.promise;
    await flushTasks();
    loadGate.resolve();
    await flushTasks();
    await flushTasks();
    await vi.waitFor(() => {
      expect(rpcWith(socket.sent, 'id', 5)).toBeDefined();
    });
    expect(controllerReads).toBe(1);
    host.stop();
  });
});

describe('paired CLI state', () => {
  const loopbackStatus = async (harness: ReturnType<typeof createHarness>) => {
    const status = await loadLocalAgentStatus(harness.storage);

    return status.find(endpoint => endpoint.transport === 'loopback');
  };

  it('reports where each paired CLI listens and when it was last reachable', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [{ hubId: HUB_ID, key: KEY, lastConnectedAt: 0, ws: WS }],
    });
    harness.clock.now = 5000;
    const host = startHost(harness);
    await host.ready;
    const socket = await connectSocketIfNeeded(harness);

    await completeHandshake(socket);

    await vi.waitFor(async () => {
      await expect(loopbackStatus(harness)).resolves.toStrictEqual({
        address: '127.0.0.1:47917',
        endpointId: HUB_ID,
        hubId: HUB_ID,
        lastConnectedAt: 5000,
        state: { attempt: 1, kind: 'connected' },
        transport: 'loopback',
      });
    });

    // The hub exits: the drop is the last moment it was reachable.
    harness.clock.now = 9000;
    socket.handlers.onClose();

    await vi.waitFor(async () => {
      await expect(loopbackStatus(harness)).resolves.toMatchObject({
        lastConnectedAt: 9000,
        state: { kind: 'backoff' },
      });
    });
    await vi.waitFor(() => {
      expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toStrictEqual({
        endpoints: [{ hubId: HUB_ID, key: KEY, lastConnectedAt: 9000, ws: WS }],
      });
    });
    host.stop();
  });

  it('removes a paired CLI that stayed unreachable for a day and keeps a connected one', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.storage.items.set(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY, {
      endpoints: [
        { hubId: HUB_ID, key: KEY, lastConnectedAt: 0, ws: WS },
        { hubId: NEXT_HUB_ID, key: NEW_KEY, lastConnectedAt: 0, ws: NEW_WS },
      ],
    });
    const host = startHost(harness);
    await host.ready;

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(2);
    });
    const [gone, live] = harness.sockets;

    if (gone === undefined || live === undefined) {
      throw new Error('expected two loopback sockets');
    }

    gone.handlers.onError();
    await completeHandshake(live, NEW_KEY);

    // A day later the watchdog finds the first hub still unreachable; the second has stayed connected all along.
    harness.clock.now = LOCAL_AGENT_ENDPOINT_STALE_MS + 5000;
    harness.listeners.alarm?.({ name: 'kilo-local-agents-watchdog' });

    await vi.waitFor(() => {
      expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toStrictEqual({
        endpoints: [
          {
            hubId: NEXT_HUB_ID,
            key: NEW_KEY,
            lastConnectedAt: LOCAL_AGENT_ENDPOINT_STALE_MS + 5000,
            ws: NEW_WS,
          },
        ],
      });
    });
    await vi.waitFor(async () => {
      const status = await loadLocalAgentStatus(harness.storage);

      expect(
        status.flatMap(endpoint => (endpoint.transport === 'loopback' ? [endpoint.hubId] : []))
      ).toStrictEqual([NEXT_HUB_ID]);
    });
    expect(live.closed).toBe(0);
    host.stop();
  });

  it('replaces a paired CLI when a newer one pairs on the same port', async () => {
    const harness = createHarness();
    seedEnabledWithEndpoint(harness.storage);
    const host = startHost(harness);
    await host.ready;
    const firstSocket = await connectSocketIfNeeded(harness);

    harness.listeners.tabUpdated?.(
      70,
      { url: NEXT_HUB_PAIRING_URL },
      { url: NEXT_HUB_PAIRING_URL }
    );

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(2);
    });
    expect(firstSocket.closed).toBeGreaterThan(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toStrictEqual({
      endpoints: [{ hubId: NEXT_HUB_ID, key: NEW_KEY, lastConnectedAt: 1000, ws: WS }],
    });
    await vi.waitFor(async () => {
      await expect(loopbackStatus(harness)).resolves.toMatchObject({ hubId: NEXT_HUB_ID });
    });
    host.stop();
  });
});

describe('broken pairing links', () => {
  const BROKEN_URL = PAIRING_URL.replace(HUB_ID, 'not-a-uuid');

  it('closes a pairing link it cannot read and says the link is invalid', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(90, { url: BROKEN_URL }, { url: BROKEN_URL });

    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBe('invalid');
    });
    expect(harness.removeTab).toHaveBeenCalledWith(90);
    expect(harness.sockets).toHaveLength(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    host.stop();
  });

  it('leaves the tab alone when it moved on while the settings read was pending', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const settingsRead = Promise.withResolvers<void>();
    harness.storage.getItem = async (key: LocalAgentStorageKey) => {
      if (key === LOCAL_AGENT_SETTINGS_STORAGE_KEY) {
        await settingsRead.promise;
      }

      return harness.storage.items.get(key) ?? null;
    };
    const host = startHost(harness);

    harness.listeners.tabUpdated?.(95, { url: BROKEN_URL }, { url: BROKEN_URL });
    // The broken page redirects before the extension knows the switch is on.
    harness.listeners.tabUpdated?.(95, { url: 'https://example.com/' }, {});
    settingsRead.resolve();
    await host.ready;

    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBe('invalid');
    });
    expect(harness.removeTab).not.toHaveBeenCalled();
    host.stop();
  });

  it('leaves a link a page opened, and every link while the switch is off', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(91, { url: BROKEN_URL }, { openerTabId: 1, url: BROKEN_URL });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
    harness.storage.notify(LOCAL_AGENT_SETTINGS_STORAGE_KEY);
    await vi.waitFor(() => {
      expect(harness.alarms.clear).toHaveBeenCalledWith('kilo-local-agents-watchdog');
    });
    harness.listeners.tabUpdated?.(92, { url: BROKEN_URL }, { url: BROKEN_URL });

    // Turning the switch back on takes longer than the refusal above, so a later link proves it already ran.
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    harness.storage.notify(LOCAL_AGENT_SETTINGS_STORAGE_KEY);
    await vi.waitFor(() => {
      expect(harness.alarms.create).toHaveBeenCalledTimes(2);
    });
    harness.listeners.tabUpdated?.(93, { url: BROKEN_URL }, { url: BROKEN_URL });

    await vi.waitFor(() => {
      expect(harness.removeTab).toHaveBeenCalledWith(93);
    });
    expect(harness.removeTab.mock.calls).toStrictEqual([[93]]);
    host.stop();
  });
});

describe('extension global resolution', () => {
  it('resolves each host API namespace from browser first, then chrome', () => {
    const browserTabs: LocalAgentTabsApi = {
      get: vi.fn(),
      onUpdated: { addListener: vi.fn() },
      remove: vi.fn(),
    };
    const chromeTabs: LocalAgentTabsApi = {
      get: vi.fn(),
      onUpdated: { addListener: vi.fn() },
      remove: vi.fn(),
    };
    const chromeRuntime = { getManifest: () => ({ version: '1.0.7' }) };
    const chromePermissions = { onAdded: { addListener: vi.fn() } };
    const chromeWebNavigation: LocalAgentWebNavigationApi = {
      onCreatedNavigationTarget: { addListener: vi.fn() },
    };
    const chromeScope: {
      debugger: Record<string, never>;
      permissions: typeof chromePermissions;
      runtime: typeof chromeRuntime;
      tabs: LocalAgentTabsApi;
      webNavigation?: LocalAgentWebNavigationApi;
    } = { debugger: {}, permissions: chromePermissions, runtime: chromeRuntime, tabs: chromeTabs };

    vi.stubGlobal('browser', { tabs: browserTabs });
    vi.stubGlobal('chrome', chromeScope);

    try {
      const apis = readLocalAgentsHostApis();

      expect(apis.tabs).toBe(browserTabs);
      expect(apis.runtime).toBe(chromeRuntime);
      expect(apis.permissions).toBe(chromePermissions);
      expect(apis.availability.hasDebugger).toBe(true);
      expect(apis.webNavigation).toBeUndefined();
      expect(apis.resolveWebNavigation?.()).toBeUndefined();

      chromeScope.webNavigation = chromeWebNavigation;
      expect(apis.resolveWebNavigation?.()).toBe(chromeWebNavigation);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('tab update filtering', () => {
  it('constructs no URL for tab updates that cannot be pairing navigations', async () => {
    const enabledHarness = createHarness();
    enabledHarness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const enabledHost = startHost(enabledHarness);
    await enabledHost.ready;

    const disabledHarness = createHarness();
    disabledHarness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: false });
    const disabledHost = startHost(disabledHarness);
    await disabledHost.ready;

    const stoppedHarness = createHarness();
    stoppedHarness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const stoppedHost = startHost(stoppedHarness);
    await stoppedHost.ready;
    stoppedHost.stop();

    const OriginalURL = globalThis.URL;
    let constructed = 0;

    const TrackingURL = function TrackingURL(input: string | URL, base?: string | URL) {
      constructed += 1;
      return new OriginalURL(input, base);
    };

    vi.stubGlobal('URL', TrackingURL);

    try {
      const brokenUrl = PAIRING_URL.replace(HUB_ID, 'not-a-uuid');

      enabledHarness.listeners.tabUpdated?.(101, {}, {});
      enabledHarness.listeners.tabUpdated?.(102, { url: '' }, {});
      enabledHarness.listeners.tabUpdated?.(103, { url: 'https://example.com/' }, {});
      enabledHarness.listeners.tabUpdated?.(
        104,
        { url: 'http://127.0.0.1:47917/__kilo_browser_pair' },
        {}
      );
      enabledHarness.listeners.tabUpdated?.(105, { url: 'https://example.com/#v=1' }, {});
      enabledHarness.listeners.tabUpdated?.(
        106,
        { url: PAIRING_URL },
        { openerTabId: 1, url: PAIRING_URL }
      );
      disabledHarness.listeners.tabUpdated?.(107, { url: PAIRING_URL }, { url: PAIRING_URL });
      disabledHarness.listeners.tabUpdated?.(108, { url: brokenUrl }, { url: brokenUrl });
      stoppedHarness.listeners.tabUpdated?.(109, { url: PAIRING_URL }, { url: PAIRING_URL });

      expect(constructed).toBe(0);

      // A genuine pairing candidate still parses and invokes the broken-pairing path when invalid.
      enabledHarness.listeners.tabUpdated?.(110, { url: brokenUrl }, { url: brokenUrl });
      expect(constructed).toBeGreaterThan(0);
      await vi.waitFor(async () => {
        await expect(loadPairingNotice(enabledHarness.storage)).resolves.toBe('invalid');
      });
    } finally {
      vi.unstubAllGlobals();
      enabledHost.stop();
      disabledHost.stop();
    }
  });

  it('pairs a navigation whose host separator the URL parser treats as a slash', async () => {
    const harness = createHarness();
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    const backslashUrl = PAIRING_URL.replace(
      '/__kilo_browser_pair',
      String.raw`\__kilo_browser_pair`
    );
    harness.listeners.tabUpdated?.(112, { url: backslashUrl }, { url: backslashUrl });

    await vi.waitFor(() => {
      expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toStrictEqual({
        endpoints: [{ hubId: HUB_ID, key: KEY, lastConnectedAt: 1000, ws: WS }],
      });
    });
    expect(harness.removeTab).toHaveBeenCalledWith(112);
    host.stop();
  });
});

describe('fresh-tab pairing admission', () => {
  const BROKEN_URL = PAIRING_URL.replace(HUB_ID, 'not-a-uuid');

  it('rejects a pre-existing tab navigating itself to a pairing link', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(120, { url: PAIRING_URL }, { url: PAIRING_URL });
    await flushTasks();

    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    host.stop();
  });

  it('rejects a fresh tab after it loads a non-pairing page', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabCreated?.({ id: 121, url: 'about:blank' });
    harness.listeners.tabUpdated?.(121, { url: 'https://example.com/' }, {});
    harness.listeners.tabUpdated?.(121, { url: PAIRING_URL }, { url: PAIRING_URL });
    await flushTasks();

    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    host.stop();
  });

  it('rejects a tab created with an opener even after the opener closes', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabCreated?.({ id: 122, openerTabId: 7, url: 'about:blank' });
    harness.listeners.tabUpdated?.(122, { url: PAIRING_URL }, { url: PAIRING_URL });
    await flushTasks();

    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    host.stop();
  });

  it('rejects a tab created with a non-pairing initial url or pendingUrl', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabCreated?.({ id: 123, pendingUrl: 'https://example.com/', url: '' });
    harness.listeners.tabUpdated?.(123, { url: PAIRING_URL }, { url: PAIRING_URL });
    harness.listeners.tabCreated?.({ id: 124, url: 'https://example.com/' });
    harness.listeners.tabUpdated?.(124, { url: PAIRING_URL }, { url: PAIRING_URL });
    await flushTasks();

    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    host.stop();
  });

  it('ignores broken pairing links opened in tabs that were not freshly created', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabUpdated?.(125, { url: BROKEN_URL }, { url: BROKEN_URL });
    await flushTasks();

    expect(harness.removeTab).not.toHaveBeenCalled();
    await expect(loadPairingNotice(harness.storage)).resolves.toBeNull();
    host.stop();
  });

  it('ignores page-opened tabs created at a pairing link without an opener', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.navigationTargetCreated?.({
      sourceFrameId: 0,
      sourceTabId: 9,
      tabId: 135,
    });
    harness.listeners.tabCreated?.({ id: 135, pendingUrl: PAIRING_URL, url: '', windowId: 13 });
    harness.listeners.tabUpdated?.(135, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 13 });

    harness.listeners.tabCreated?.({ id: 136, url: PAIRING_URL, windowId: 13 });
    harness.listeners.navigationTargetCreated?.({
      sourceFrameId: 0,
      sourceTabId: 9,
      tabId: 136,
    });
    harness.listeners.tabUpdated?.(136, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 13 });

    harness.listeners.tabCreated?.({ id: 137, pendingUrl: BROKEN_URL, url: '', windowId: 14 });
    harness.listeners.navigationTargetCreated?.({
      sourceFrameId: 0,
      sourceTabId: 9,
      tabId: 137,
    });
    harness.listeners.tabUpdated?.(137, { url: BROKEN_URL }, { url: BROKEN_URL, windowId: 14 });
    await flushTasks();

    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    await expect(loadPairingNotice(harness.storage)).resolves.toBeNull();
    host.stop();
  });

  it('ignores a page-opened blank tab that navigates to a pairing link', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabCreated?.({ id: 139, url: 'about:blank', windowId: 13 });
    harness.listeners.navigationTargetCreated?.({
      sourceFrameId: 0,
      sourceTabId: 8,
      tabId: 139,
    });
    harness.listeners.tabUpdated?.(
      139,
      { url: 'about:blank' },
      { url: 'about:blank', windowId: 13 }
    );
    harness.listeners.tabUpdated?.(139, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 13 });

    harness.listeners.tabCreated?.({ id: 140, url: PAIRING_URL, windowId: 14 });
    harness.listeners.navigationTargetCreated?.({
      sourceFrameId: 0,
      sourceTabId: 8,
      tabId: 140,
    });
    harness.listeners.tabUpdated?.(140, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 14 });
    await flushTasks();

    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    await expect(loadPairingNotice(harness.storage)).resolves.toBeNull();
    host.stop();
  });

  it('admits pairing only for freshly created normal-window tabs in Chrome and Firefox', async () => {
    const chrome = createHarness({ admitTabUpdates: false });
    chrome.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const chromeHost = startHost(chrome);
    await chromeHost.ready;

    chrome.listeners.tabCreated?.({ id: 126, pendingUrl: PAIRING_URL, url: '', windowId: 3 });
    chrome.listeners.tabUpdated?.(126, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 3 });

    const firefox = createHarness({ admitTabUpdates: false });
    firefox.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const firefoxHost = startHost(firefox);
    await firefoxHost.ready;

    firefox.listeners.tabCreated?.({ id: 127, url: PAIRING_URL, windowId: 4 });
    firefox.listeners.tabUpdated?.(127, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 4 });

    await vi.waitFor(() => {
      expect(chrome.sockets).toHaveLength(1);
      expect(firefox.sockets).toHaveLength(1);
    });
    expect(chrome.removeTab).toHaveBeenCalledWith(126);
    expect(firefox.removeTab).toHaveBeenCalledWith(127);
    chromeHost.stop();
    firefoxHost.stop();
  });

  it('admits a browser-created blank tab that navigates to the pairing link', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabCreated?.({ id: 141, url: 'about:blank', windowId: 16 });
    harness.listeners.tabUpdated?.(
      141,
      { url: 'about:blank' },
      { url: 'about:blank', windowId: 16 }
    );
    harness.listeners.tabUpdated?.(141, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 16 });

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(1);
    });
    expect(harness.removeTab).toHaveBeenCalledWith(141);
    host.stop();
  });

  it('does not admit pairing while navigation targets cannot be observed and offers the permission', async () => {
    const direct = createHarness({ admitTabUpdates: false, webNavigation: false });
    direct.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const directHost = startHost(direct);
    await directHost.ready;

    direct.listeners.tabCreated?.({ id: 142, pendingUrl: PAIRING_URL, url: '', windowId: 17 });
    direct.listeners.tabUpdated?.(142, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 17 });
    direct.listeners.tabCreated?.({ id: 144, url: PAIRING_URL, windowId: 19 });
    direct.listeners.tabUpdated?.(144, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 19 });

    const blank = createHarness({ admitTabUpdates: false, webNavigation: false });
    blank.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const blankHost = startHost(blank);
    await blankHost.ready;

    blank.listeners.tabCreated?.({ id: 143, url: 'about:blank', windowId: 18 });
    blank.listeners.tabUpdated?.(143, { url: 'about:blank' }, { url: 'about:blank', windowId: 18 });
    blank.listeners.tabUpdated?.(143, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 18 });

    await vi.waitFor(async () => {
      await expect(loadPairingNotice(direct.storage)).resolves.toBe('permission_required');
      await expect(loadPairingNotice(blank.storage)).resolves.toBe('permission_required');
    });
    expect(blank.removeTab).not.toHaveBeenCalled();
    expect(direct.removeTab).not.toHaveBeenCalled();
    expect(direct.sockets).toHaveLength(0);
    expect(blank.sockets).toHaveLength(0);
    expect(direct.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    expect(blank.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    directHost.stop();
    blankHost.stop();
  });

  it('observes page-opened tabs once navigation observation is granted after startup', async () => {
    const harness = createHarness({ admitTabUpdates: false, webNavigation: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    let available = false;
    const host = startLocalAgentsHost({
      ...harness.hostOptions,
      alarms: harness.alarms,
      commands: harness.commands,
      resolveWebNavigation: () => (available ? harness.webNavigation : undefined),
      runtime: harness.runtime,
      tabs: harness.tabs,
    });
    await host.ready;

    harness.listeners.tabCreated?.({ id: 145, pendingUrl: PAIRING_URL, url: '', windowId: 19 });
    harness.listeners.tabUpdated?.(145, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 19 });
    await flushTasks();
    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);

    available = true;
    harness.listeners.permissionsAdded?.({ permissions: ['webNavigation'] });

    harness.listeners.navigationTargetCreated?.({
      sourceFrameId: 0,
      sourceTabId: 9,
      tabId: 146,
    });
    harness.listeners.tabCreated?.({ id: 146, pendingUrl: PAIRING_URL, url: '', windowId: 20 });
    harness.listeners.tabUpdated?.(146, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 20 });

    harness.listeners.tabCreated?.({ id: 147, pendingUrl: PAIRING_URL, url: '', windowId: 21 });
    harness.listeners.tabUpdated?.(147, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 21 });

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(1);
    });
    expect(harness.removeTab).not.toHaveBeenCalledWith(146);
    expect(harness.removeTab).toHaveBeenCalledWith(147);
    host.stop();
  });

  it('stops tracking fresh tabs when navigation observation is revoked and restores it on grant', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    let available = true;
    const host = startLocalAgentsHost({
      ...harness.hostOptions,
      alarms: harness.alarms,
      commands: harness.commands,
      resolveWebNavigation: () => (available ? harness.webNavigation : undefined),
      runtime: harness.runtime,
      tabs: harness.tabs,
    });
    await host.ready;

    available = false;
    harness.listeners.permissionsRemoved?.({ permissions: ['webNavigation'] });
    expect(harness.listeners.navigationTargetCreated).toBeUndefined();

    harness.listeners.tabCreated?.({ id: 160, pendingUrl: PAIRING_URL, url: '', windowId: 30 });
    harness.listeners.tabUpdated?.(160, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 30 });
    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBe('permission_required');
    });
    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);

    available = true;
    harness.listeners.permissionsAdded?.({ permissions: ['webNavigation'] });
    expect(harness.listeners.navigationTargetCreated).toBeDefined();

    harness.listeners.navigationTargetCreated?.({
      sourceFrameId: 0,
      sourceTabId: 9,
      tabId: 161,
    });
    harness.listeners.tabCreated?.({ id: 161, pendingUrl: PAIRING_URL, url: '', windowId: 31 });
    harness.listeners.tabUpdated?.(161, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 31 });

    harness.listeners.tabCreated?.({ id: 162, pendingUrl: PAIRING_URL, url: '', windowId: 32 });
    harness.listeners.tabUpdated?.(162, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 32 });

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(1);
    });
    expect(harness.removeTab).not.toHaveBeenCalledWith(161);
    expect(harness.removeTab).toHaveBeenCalledWith(162);
    host.stop();
  });

  it('refuses a pairing tab created before navigation observation was granted', async () => {
    const harness = createHarness({ admitTabUpdates: false, webNavigation: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    let available = false;
    const host = startLocalAgentsHost({
      ...harness.hostOptions,
      alarms: harness.alarms,
      commands: harness.commands,
      resolveWebNavigation: () => (available ? harness.webNavigation : undefined),
      runtime: harness.runtime,
      tabs: harness.tabs,
    });
    await host.ready;

    await savePairingNotice(harness.storage, 'expired');
    harness.listeners.tabCreated?.({ id: 148, url: 'about:blank', windowId: 22 });
    available = true;
    harness.listeners.permissionsAdded?.({ permissions: ['webNavigation'] });
    harness.listeners.tabUpdated?.(148, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 22 });

    await flushTasks();
    await expect(loadPairingNotice(harness.storage)).resolves.toBe('expired');
    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    host.stop();
  });

  it('retries navigation observation on a later tab when startup registration is refused', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    let allowRegistration = false;
    const webNavigation: LocalAgentWebNavigationApi = {
      onCreatedNavigationTarget: {
        addListener: listener => {
          if (!allowRegistration) {
            throw new Error('registration refused');
          }

          harness.webNavigation.onCreatedNavigationTarget.addListener(listener);
        },
        removeListener: harness.webNavigation.onCreatedNavigationTarget.removeListener,
      },
    };
    const host = startLocalAgentsHost({
      ...harness.hostOptions,
      alarms: harness.alarms,
      commands: harness.commands,
      runtime: harness.runtime,
      tabs: harness.tabs,
      webNavigation,
    });
    await host.ready;
    expect(harness.listeners.navigationTargetCreated).toBeUndefined();

    allowRegistration = true;
    harness.listeners.tabCreated?.({ id: 170, url: 'about:blank', windowId: 40 });
    expect(harness.listeners.navigationTargetCreated).toBeDefined();

    // The tab that triggered the retry predates observation, so it is still refused.
    harness.listeners.tabUpdated?.(170, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 40 });
    await flushTasks();
    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);

    harness.listeners.tabCreated?.({ id: 171, pendingUrl: PAIRING_URL, url: '', windowId: 41 });
    harness.listeners.tabUpdated?.(171, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 41 });

    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(1);
    });
    expect(harness.removeTab).toHaveBeenCalledWith(171);
    host.stop();
  });

  it('refuses pairing in popup windows and when the window lookup fails', async () => {
    const popup = createHarness({ admitTabUpdates: false });
    popup.windows.get.mockResolvedValue({ type: 'popup' });
    popup.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const popupHost = startHost(popup);
    await popupHost.ready;

    popup.listeners.tabCreated?.({ id: 128, url: 'about:blank', windowId: 9 });
    popup.listeners.tabUpdated?.(128, { url: PAIRING_URL }, { url: PAIRING_URL });

    const failed = createHarness({ admitTabUpdates: false });
    failed.windows.get.mockRejectedValue(new Error('window gone'));
    failed.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const failedHost = startHost(failed);
    await failedHost.ready;

    failed.listeners.tabCreated?.({ id: 129, url: 'about:blank', windowId: 10 });
    failed.listeners.tabUpdated?.(129, { url: PAIRING_URL }, { url: PAIRING_URL, windowId: 10 });
    await flushTasks();

    for (const harness of [popup, failed]) {
      expect(harness.removeTab).not.toHaveBeenCalled();
      expect(harness.sockets).toHaveLength(0);
      expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    }
    popupHost.stop();
    failedHost.stop();
  });

  it('refuses broken pairing notices in popup windows and when the window lookup fails', async () => {
    const popup = createHarness({ admitTabUpdates: false });
    popup.windows.get.mockResolvedValue({ type: 'popup' });
    popup.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const popupHost = startHost(popup);
    await popupHost.ready;

    popup.listeners.tabCreated?.({ id: 130, url: 'about:blank', windowId: 11 });
    popup.listeners.tabUpdated?.(130, { url: BROKEN_URL }, { url: BROKEN_URL, windowId: 11 });

    const failed = createHarness({ admitTabUpdates: false });
    failed.windows.get.mockRejectedValue(new Error('window gone'));
    failed.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const failedHost = startHost(failed);
    await failedHost.ready;

    failed.listeners.tabCreated?.({ id: 131, url: 'about:blank', windowId: 12 });
    failed.listeners.tabUpdated?.(131, { url: BROKEN_URL }, { url: BROKEN_URL, windowId: 12 });
    await flushTasks();

    for (const harness of [popup, failed]) {
      expect(harness.removeTab).not.toHaveBeenCalled();
    }
    await expect(loadPairingNotice(popup.storage)).resolves.toBeNull();
    await expect(loadPairingNotice(failed.storage)).resolves.toBeNull();
    popupHost.stop();
    failedHost.stop();
  });

  it('shows the invalid notice for a broken link in a fresh normal window', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    harness.listeners.tabCreated?.({ id: 138, url: 'about:blank', windowId: 15 });
    harness.listeners.tabUpdated?.(138, { url: BROKEN_URL }, { url: BROKEN_URL, windowId: 15 });

    await vi.waitFor(async () => {
      await expect(loadPairingNotice(harness.storage)).resolves.toBe('invalid');
    });
    expect(harness.windows.get).toHaveBeenCalledWith(15);
    expect(harness.removeTab).toHaveBeenCalledWith(138);
    expect(harness.sockets).toHaveLength(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    host.stop();
  });

  it('forgets fresh tabs when they are removed or the host stops', async () => {
    const removed = createHarness({ admitTabUpdates: false });
    removed.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const removedHost = startHost(removed);
    await removedHost.ready;

    removed.listeners.tabCreated?.({ id: 132, url: 'about:blank' });
    removed.listeners.tabRemoved?.(132);
    removed.listeners.tabUpdated?.(132, { url: PAIRING_URL }, { url: PAIRING_URL });

    const stopped = createHarness({ admitTabUpdates: false });
    stopped.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const stoppedHost = startHost(stopped);
    await stoppedHost.ready;

    stopped.listeners.tabCreated?.({ id: 133, url: 'about:blank' });
    stoppedHost.stop();
    stopped.listeners.tabUpdated?.(133, { url: PAIRING_URL }, { url: PAIRING_URL });
    await flushTasks();

    for (const harness of [removed, stopped]) {
      expect(harness.removeTab).not.toHaveBeenCalled();
      expect(harness.sockets).toHaveLength(0);
      expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    }
    removedHost.stop();
  });

  it('fails closed when tabs.onCreated is unavailable', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const tabs: LocalAgentTabsApi = {
      get: harness.tabs.get,
      onUpdated: harness.tabs.onUpdated,
      remove: harness.tabs.remove,
    };
    const host = startLocalAgentsHost({
      ...harness.hostOptions,
      alarms: harness.alarms,
      commands: harness.commands,
      runtime: harness.runtime,
      tabs,
    });
    await host.ready;

    harness.listeners.tabUpdated?.(134, { url: PAIRING_URL }, { url: PAIRING_URL });
    await flushTasks();

    expect(harness.removeTab).not.toHaveBeenCalled();
    expect(harness.sockets).toHaveLength(0);
    expect(harness.storage.items.get(LOCAL_AGENT_ENDPOINTS_STORAGE_KEY)).toBeUndefined();
    host.stop();
  });

  it('bounds the fresh-tab table by evicting the oldest tab', async () => {
    const harness = createHarness({ admitTabUpdates: false });
    harness.storage.items.set(LOCAL_AGENT_SETTINGS_STORAGE_KEY, { enabled: true });
    const host = startHost(harness);
    await host.ready;

    for (let id = 1; id <= 300; id += 1) {
      harness.listeners.tabCreated?.({ id, url: 'about:blank' });
    }

    harness.listeners.tabUpdated?.(1, { url: PAIRING_URL }, { url: PAIRING_URL });
    await flushTasks();
    expect(harness.removeTab).not.toHaveBeenCalled();

    harness.listeners.tabUpdated?.(300, { url: PAIRING_URL }, { url: PAIRING_URL });
    await vi.waitFor(() => {
      expect(harness.sockets).toHaveLength(1);
    });
    expect(harness.removeTab).toHaveBeenCalledWith(300);
    host.stop();
  });
});
