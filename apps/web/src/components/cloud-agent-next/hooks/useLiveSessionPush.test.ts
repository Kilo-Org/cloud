import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { subscribeSandboxStatus } from '../sandbox-status-push';
import type { useLiveSessionPush as UseLiveSessionPush } from './useLiveSessionPush';

type Listener = (event: { event: string; data?: unknown }) => void;

const personalSandboxSnapshot = {
  status: 'sleeping',
  provider: 'Cloudflare',
  observedAt: 1,
  detailCode: 'sandbox_stopped',
  inactivityTimeoutMs: 300_000,
  estimatedSleepAt: null,
};

const readPersonalSandboxStatus = jest.fn(
  async (_input: { cloudAgentSessionId: string }, _options?: { signal?: AbortSignal }) =>
    personalSandboxSnapshot
);
const readOrganizationSandboxStatus = jest.fn(
  async (
    _input: { cloudAgentSessionId: string; organizationId: string },
    _options?: { signal?: AbortSignal }
  ) => personalSandboxSnapshot
);
const readSandboxStatus = readPersonalSandboxStatus;
const emitter: { system?: Listener; connection?: (connected: boolean) => void } = {};
const manager = { refreshBackgroundActivity: jest.fn() };

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    cloudAgentNext: { getWakeup: { queryKey: () => ['wakeup', 'personal'] } },
    organizations: { cloudAgentNext: { getWakeup: { queryKey: () => ['wakeup', 'org'] } } },
  }),
  useRawTRPCClient: () => ({
    cloudAgentNext: {
      getSandboxStatus: { query: readPersonalSandboxStatus },
    },
    organizations: {
      cloudAgentNext: {
        getSandboxStatus: { query: readOrganizationSandboxStatus },
      },
    },
  }),
}));

jest.mock('../CloudAgentProvider', () => ({
  useManager: () => manager,
  useUserWebConnection: () => ({
    onSystemEvent: (listener: Listener) => {
      emitter.system = listener;
      return () => undefined;
    },
    onConnectionChange: (listener: (connected: boolean) => void) => {
      emitter.connection = listener;
      return () => undefined;
    },
  }),
}));

let useLiveSessionPush: typeof UseLiveSessionPush;

beforeAll(async () => {
  ({ useLiveSessionPush } = await import('./useLiveSessionPush'));
});

type LinkedomParseHtml = (html: string) => {
  document: Document;
  window: typeof globalThis & { Event: typeof Event };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'navigator',
    'self',
  ]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globals, name));
  }
  const replacements = {
    React,
    window,
    document,
    self: window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    Object.defineProperty(globals, name, { value, configurable: true, writable: true });
  }
  Object.defineProperty(globals, 'navigator', {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    window,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

describe('useLiveSessionPush', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;

  function Harness() {
    useLiveSessionPush({
      cloudAgentSessionId: null,
      sandboxSessionId: 'workspace_workspace-only',
      sandboxScopeId: 'worktree_shared',
      organizationId: undefined,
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

  function OrganizationHarness() {
    useLiveSessionPush({
      cloudAgentSessionId: 'workspace_page',
      sandboxSessionId: 'workspace_page',
      sandboxScopeId: 'worktree_shared',
      organizationId: 'org-1',
    });
    return null;
  }

  function renderOrganization() {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(OrganizationHarness)
        )
      )
    );
  }

  async function settle() {
    for (let index = 0; index < 6; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  beforeEach(() => {
    jest.clearAllMocks();
    emitter.system = undefined;
    emitter.connection = undefined;
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  it('reads the workspace sandbox once and applies pushed frames by worktree', async () => {
    const snapshots: unknown[] = [];
    const off = subscribeSandboxStatus({
      scopeId: 'worktree_shared',
      onSnapshot: snapshot => snapshots.push(snapshot),
      onDisconnected: () => undefined,
    });

    render();
    await settle();

    expect(readSandboxStatus).toHaveBeenCalledTimes(1);
    expect(readSandboxStatus.mock.calls[0]?.[0]).toEqual({
      cloudAgentSessionId: 'workspace_workspace-only',
    });
    expect(snapshots.at(-1)).toMatchObject({ status: 'sleeping', observedAt: 1 });

    await act(async () => {
      emitter.system?.({
        event: 'cloud.sandbox.status',
        data: {
          v: 1,
          cloudAgentSessionId: 'workspace_sibling',
          worktreeId: 'worktree_shared',
          organizationId: null,
          sandbox: {
            status: 'active',
            provider: 'Cloudflare',
            observedAt: 2,
            detailCode: 'sandbox_ready',
            inactivityTimeoutMs: 300_000,
            estimatedSleepAt: null,
          },
        },
      });
    });

    expect(snapshots.at(-1)).toMatchObject({ status: 'active', observedAt: 2 });
    off();
  });

  it('replaces a delayed mount wakeup read with the pushed cancellation', async () => {
    type WakeupRead = { resolve: (value: unknown) => void; reject: (error: Error) => void };
    const wakeupReads: WakeupRead[] = [];
    function WakeupHarness() {
      useLiveSessionPush({
        cloudAgentSessionId: 'workspace_chat',
        sandboxSessionId: 'workspace_chat',
        sandboxScopeId: 'worktree_shared',
        organizationId: undefined,
      });
      useQuery({
        queryKey: ['wakeup', 'personal'],
        queryFn: ({ signal }: { signal?: AbortSignal }) =>
          new Promise<unknown>((resolve, reject) => {
            wakeupReads.push({ resolve, reject });
            signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            );
          }),
      });
      return null;
    }
    act(() =>
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(WakeupHarness))
      )
    );
    await settle();
    expect(wakeupReads).toHaveLength(1);

    await act(async () => {
      emitter.system?.({
        event: 'cloud.wakeup.updated',
        data: {
          v: 1,
          cloudAgentSessionId: 'workspace_chat',
          organizationId: null,
        },
      });
    });
    await settle();
    expect(wakeupReads.length).toBeGreaterThanOrEqual(2);

    wakeupReads.at(-1)?.resolve(null);
    await settle();

    expect(queryClient.getQueryData(['wakeup', 'personal'])).toBeNull();
  });

  it('converges again on window focus and on a user-socket reconnect', async () => {
    render();
    await settle();
    expect(readSandboxStatus).toHaveBeenCalledTimes(1);

    await act(async () => {
      const FocusEvent = dom.window.Event as unknown as new (type: string) => Event;
      dom.window.dispatchEvent(new FocusEvent('focus'));
    });
    await settle();
    expect(readSandboxStatus).toHaveBeenCalledTimes(2);

    await act(async () => {
      emitter.connection?.(false);
      emitter.connection?.(true);
    });
    await settle();
    expect(readSandboxStatus).toHaveBeenCalledTimes(3);
  });

  it('reads the authorized organization status when a sibling worktree frame arrives', async () => {
    const snapshots: unknown[] = [];
    const off = subscribeSandboxStatus({
      scopeId: 'worktree_shared',
      onSnapshot: snapshot => snapshots.push(snapshot),
      onDisconnected: () => undefined,
    });
    renderOrganization();
    await settle();
    expect(readOrganizationSandboxStatus).toHaveBeenCalledTimes(1);
    expect(readOrganizationSandboxStatus.mock.calls[0]?.[0]).toEqual({
      cloudAgentSessionId: 'workspace_page',
      organizationId: 'org-1',
    });

    readOrganizationSandboxStatus.mockResolvedValueOnce({
      status: 'active',
      provider: 'Cloudflare',
      observedAt: 2,
      detailCode: 'sandbox_ready',
      inactivityTimeoutMs: 300_000,
      estimatedSleepAt: null,
    });
    await act(async () => {
      emitter.system?.({
        event: 'cloud.sandbox.status',
        data: {
          v: 1,
          cloudAgentSessionId: 'workspace_sibling',
          worktreeId: 'worktree_shared',
          organizationId: 'org-1',
        },
      });
    });
    await settle();

    expect(readOrganizationSandboxStatus).toHaveBeenCalledTimes(2);
    expect(readOrganizationSandboxStatus.mock.calls[1]?.[0]).toEqual({
      cloudAgentSessionId: 'workspace_page',
      organizationId: 'org-1',
    });
    expect(readSandboxStatus).not.toHaveBeenCalled();
    expect(snapshots.at(-1)).toMatchObject({ status: 'active', observedAt: 2 });
    off();
  });

  it('publishes nothing and never reads personally when the organization read is refused', async () => {
    const snapshots: unknown[] = [];
    const off = subscribeSandboxStatus({
      scopeId: 'worktree_shared',
      onSnapshot: snapshot => snapshots.push(snapshot),
      onDisconnected: () => undefined,
    });
    renderOrganization();
    await settle();
    const settledSnapshots = snapshots.length;

    readOrganizationSandboxStatus.mockRejectedValueOnce(new Error('FORBIDDEN'));
    await act(async () => {
      emitter.system?.({
        event: 'cloud.sandbox.status',
        data: {
          v: 1,
          cloudAgentSessionId: 'workspace_page',
          worktreeId: 'worktree_shared',
          organizationId: 'org-1',
        },
      });
    });
    await settle();

    expect(readOrganizationSandboxStatus).toHaveBeenCalledTimes(2);
    expect(readSandboxStatus).not.toHaveBeenCalled();
    expect(snapshots.length).toBe(settledSnapshots);
    off();
  });

  it('flushes a trigger coalesced after a completed read', async () => {
    renderOrganization();
    await settle();
    expect(readOrganizationSandboxStatus).toHaveBeenCalledTimes(1);

    const frame = () =>
      emitter.system?.({
        event: 'cloud.sandbox.status',
        data: {
          v: 1,
          cloudAgentSessionId: 'workspace_page',
          worktreeId: 'worktree_shared',
          organizationId: 'org-1',
        },
      });

    // The first frame reads immediately; the second arrives inside the window
    // after that read completed, so no in-flight read can consume the pending
    // flag. The trailing timer must flush it.
    await act(async () => frame());
    await settle();
    expect(readOrganizationSandboxStatus).toHaveBeenCalledTimes(2);

    await act(async () => frame());
    await settle();
    expect(readOrganizationSandboxStatus).toHaveBeenCalledTimes(2);

    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
    });
    await settle();
    expect(readOrganizationSandboxStatus).toHaveBeenCalledTimes(3);
  });

  it('cancels a delayed wakeup read before refetching it on a socket reconnect', async () => {
    type WakeupRead = { resolve: (value: unknown) => void; reject: (error: Error) => void };
    const wakeupReads: WakeupRead[] = [];
    const aborted: boolean[] = [];
    function ReconnectHarness() {
      useLiveSessionPush({
        cloudAgentSessionId: 'workspace_chat',
        sandboxSessionId: 'workspace_chat',
        sandboxScopeId: 'worktree_shared',
        organizationId: undefined,
      });
      useQuery({
        queryKey: ['wakeup', 'personal'],
        queryFn: ({ signal }: { signal?: AbortSignal }) =>
          new Promise<unknown>((resolve, reject) => {
            wakeupReads.push({ resolve, reject });
            signal?.addEventListener('abort', () => {
              aborted.push(true);
              reject(new DOMException('aborted', 'AbortError'));
            });
          }),
      });
      return null;
    }
    act(() =>
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(ReconnectHarness))
      )
    );
    await settle();
    expect(wakeupReads).toHaveLength(1);

    await act(async () => {
      emitter.connection?.(false);
      emitter.connection?.(true);
    });
    await settle();

    expect(aborted).toContain(true);
    expect(wakeupReads.length).toBeGreaterThanOrEqual(2);
    wakeupReads.at(-1)?.resolve(null);
    await settle();
  });
});
