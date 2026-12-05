import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type * as SandboxStatusTicket from './sandbox-status-ticket';
import type * as WebSocketManager from '@/lib/cloud-agent-next/websocket-manager';
import type { useCloudAgentTerminal as UseCloudAgentTerminal } from './useCloudAgentTerminal';

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/constants'),
  CLOUD_AGENT_NEXT_WS_URL: 'wss://worker.test',
}));
jest.mock('./sandbox-status-ticket', () => ({
  ...jest.requireActual<Record<string, unknown>>('./sandbox-status-ticket'),
  fetchSandboxStatusTicket: jest.fn(),
}));
jest.mock('@/lib/cloud-agent-next/websocket-manager', () => ({
  createWebSocketManager: jest.fn(),
}));
jest.mock('@/lib/trpc/utils', () => {
  const mutationOptions = () => ({});
  const cloudAgentNext = {
    createTerminal: { mutationOptions },
    refreshTerminalTicket: { mutationOptions },
    resizeTerminal: { mutationOptions },
    closeTerminal: { mutationOptions },
    reportTerminalClientFailure: { mutationOptions },
    reportSandboxStatusStreamFailure: { mutationOptions },
  };
  return { useTRPC: () => ({ cloudAgentNext, organizations: { cloudAgentNext } }) };
});

const { fetchSandboxStatusTicket } = jest.requireMock<typeof SandboxStatusTicket>(
  './sandbox-status-ticket'
);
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
  const getTicket = jest.mocked(fetchSandboxStatusTicket);
  const createManager = jest.mocked(createWebSocketManager);

  function Harness() {
    latest = useCloudAgentTerminal({
      cloudAgentSessionId: 'workspace_test',
      enabled: true,
      active: false,
    });
    return null;
  }

  function render() {
    act(() =>
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Harness))
      )
    );
  }

  async function settle() {
    for (let index = 0; index < 5; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  beforeEach(() => {
    jest.clearAllMocks();
    getTicket.mockReset();
    createManager.mockReset();
    connect.mockReset();
    disconnect.mockReset();
    createManager.mockReturnValue({
      connect,
      disconnect,
      getState: () => ({ status: 'disconnected' }),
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

  it('does not retry a refused ticket in the background', async () => {
    getTicket.mockRejectedValue(
      Object.assign(new Error('Unauthorized'), { retryable: false, status: 401 })
    );
    render();
    await settle();

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1_200));
    });

    expect(getTicket).toHaveBeenCalledTimes(1);
    expect(createManager).not.toHaveBeenCalled();
  });

  it('restarts observation from Reconnect in the same pane after a refusal', async () => {
    getTicket.mockRejectedValueOnce(
      Object.assign(new Error('Unauthorized'), { retryable: false, status: 401 })
    );
    render();
    await settle();
    expect(getTicket).toHaveBeenCalledTimes(1);
    expect(createManager).not.toHaveBeenCalled();

    getTicket.mockResolvedValueOnce({ ticket: 'fresh-ticket', expiresAt: 100 });
    act(() => latest?.reconnect());
    await settle();

    expect(getTicket).toHaveBeenCalledTimes(2);
    expect(createManager).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
