import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as SandboxStatusPush from './sandbox-status-push';
import type * as WebSocketManager from '@/lib/cloud-agent-next/websocket-manager';
import type { useCloudAgentTerminal as UseCloudAgentTerminal } from './useCloudAgentTerminal';
import {
  SANDBOX_STATUS_DETAIL_MESSAGES,
  type SandboxStatusSnapshot,
} from '@/routers/cloud-agent-next-schemas';

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/constants'),
  CLOUD_AGENT_NEXT_WS_URL: 'wss://worker.test',
}));
jest.mock('./sandbox-status-push', () => ({
  subscribeSandboxStatus: jest.fn(() => () => undefined),
}));
jest.mock('@/lib/cloud-agent-next/websocket-manager', () => ({
  createWebSocketManager: jest.fn(),
}));
jest.mock('@/lib/trpc/utils', () => {
  const mutationOptions = (key: string) => ({ meta: { key } });
  const cloudAgentNext = {
    createTerminal: { mutationOptions: () => mutationOptions('createTerminal') },
    refreshTerminalTicket: { mutationOptions: () => mutationOptions('refreshTerminalTicket') },
    resizeTerminal: { mutationOptions: () => mutationOptions('resizeTerminal') },
    closeTerminal: { mutationOptions: () => mutationOptions('closeTerminal') },
    reportTerminalClientFailure: {
      mutationOptions: () => mutationOptions('reportTerminalClientFailure'),
    },
  };
  return { useTRPC: () => ({ cloudAgentNext, organizations: { cloudAgentNext } }) };
});
jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual<Record<string, unknown>>('@tanstack/react-query');
  const mutations = new Map<string, (input: unknown) => unknown>();
  const run = (key: string, input: unknown) => {
    const handler = mutations.get(key);
    if (!handler) throw new Error(`Unexpected mutation: ${key}`);
    return handler(input);
  };
  return {
    ...actual,
    __mutations: mutations,
    useMutation: (options: { meta?: { key?: string } }) => {
      const key = options.meta?.key ?? 'unknown';
      return {
        mutate: (input: unknown) => run(key, input),
        mutateAsync: (input: unknown) => Promise.resolve(run(key, input)),
      };
    },
  };
});
jest.mock('ghostty-web', () => ({
  Ghostty: { mock: true },
  Terminal: class {
    options = { disableStdin: false };
    loadAddon() {}
    open() {}
    onResize() {}
    onData() {}
    write() {}
    resize() {}
    dispose() {}
  },
  FitAddon: class {
    fit() {}
    proposeDimensions() {
      return { cols: 80, rows: 24 };
    }
  },
}));
jest.mock('./ghostty-wasm', () => ({ loadGhostty: jest.fn(async () => ({})) }));

const { __mutations: mutations } = jest.requireMock<{
  __mutations: Map<string, (input: unknown) => unknown>;
}>('@tanstack/react-query');
const { subscribeSandboxStatus } =
  jest.requireMock<typeof SandboxStatusPush>('./sandbox-status-push');
const mockSubscribeSandboxStatus = jest.mocked(subscribeSandboxStatus);
const { createWebSocketManager } = jest.requireMock<typeof WebSocketManager>(
  '@/lib/cloud-agent-next/websocket-manager'
);

let useCloudAgentTerminal: typeof UseCloudAgentTerminal;

beforeAll(async () => {
  ({ useCloudAgentTerminal } = await import('./useCloudAgentTerminal'));
});

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const replacements = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    previous.set(name, globals[name]);
    globals[name] = value;
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

describe('useCloudAgentTerminal sandbox observation', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  let latest: ReturnType<typeof UseCloudAgentTerminal> | undefined;
  const connect = jest.fn();
  const disconnect = jest.fn();
  const createManager = jest.mocked(createWebSocketManager);

  function Harness() {
    latest = useCloudAgentTerminal({
      cloudAgentSessionId: 'workspace_test',
      enabled: true,
      active: false,
    });
    return createElement('div', { ref: latest.terminalRef });
  }

  function render() {
    act(() =>
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Harness))
      )
    );
  }

  async function settle() {
    for (let index = 0; index < 8; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  const awakeSnapshot: SandboxStatusSnapshot = {
    status: 'active',
    provider: 'Cloudflare',
    observedAt: 1,
    detailCode: 'sandbox_ready',
    inactivityTimeoutMs: 300_000,
    estimatedSleepAt: 300_001,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mutations.clear();
    mutations.set('createTerminal', jest.fn());
    mutations.set('refreshTerminalTicket', jest.fn());
    mutations.set('resizeTerminal', jest.fn());
    mutations.set('closeTerminal', jest.fn());
    mutations.set('reportTerminalClientFailure', jest.fn());
    mockSubscribeSandboxStatus.mockClear();
    createManager.mockReset();
    connect.mockReset();
    disconnect.mockReset();
    createManager.mockImplementation(() => {
      return {
        connect,
        disconnect,
        getState: () => ({ status: 'disconnected' }),
      };
    });
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  function statusListener() {
    const latestCall = mockSubscribeSandboxStatus.mock.calls.at(-1)?.[0];
    if (!latestCall) throw new Error('sandbox status subscription missing');
    return latestCall;
  }

  it('creates one terminal when an awake snapshot arrives during a manual reconnect', async () => {
    const createTerminal = jest.fn<() => Promise<{ ptyId: string; wsUrl: string }>>();
    const pendingCreate = Promise.withResolvers<{ ptyId: string; wsUrl: string }>();
    createTerminal
      .mockRejectedValueOnce(new Error(SANDBOX_STATUS_DETAIL_MESSAGES.sandbox_stopped))
      .mockReturnValueOnce(pendingCreate.promise);
    mutations.set('createTerminal', createTerminal);

    render();
    await settle();
    expect(createTerminal).toHaveBeenCalledTimes(1);
    expect(mockSubscribeSandboxStatus).toHaveBeenCalled();

    act(() => latest?.reconnect());
    await settle();
    expect(createTerminal).toHaveBeenCalledTimes(2);

    await act(async () => {
      statusListener().onSnapshot(
        { ...awakeSnapshot },
        { receivedAt: Date.now(), replayed: false }
      );
    });
    await settle();

    expect(createTerminal).toHaveBeenCalledTimes(2);
  });
});
