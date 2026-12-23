import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';
import type { useWorkspaceArtifacts as UseWorkspaceArtifacts } from './useWorkspaceArtifacts';
import { getLatestSandboxStatus, publishSandboxStatusPush } from './sandbox-status-push';
import { getWorkspaceArtifactsQueryKey } from './workspace-artifacts';

type SandboxStatusQuery = (input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
type WorkspaceListQuery = (input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
const mockPersonalGetSandboxStatus = jest.fn<SandboxStatusQuery>();
const mockOrganizationGetSandboxStatus = jest.fn<SandboxStatusQuery>();
const mockPersonalListWorkspaceArtifacts = jest.fn<WorkspaceListQuery>();
const mockOrganizationListWorkspaceArtifacts = jest.fn<WorkspaceListQuery>();
let mockRefreshSignal: {
  cloudSessionId: string;
  revision?: number;
  connectionVersion?: number;
} | null = null;

jest.mock('jotai', () => ({
  useAtomValue: () => mockRefreshSignal,
}));

jest.mock('./CloudAgentProvider', () => ({
  useManager: () => ({ atoms: { workspaceArtifactsRefresh: null } }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
    cloudAgentNext: {
      getSandboxStatus: { query: mockPersonalGetSandboxStatus },
      listWorkspaceArtifacts: { query: mockPersonalListWorkspaceArtifacts },
    },
    organizations: {
      cloudAgentNext: {
        getSandboxStatus: { query: mockOrganizationGetSandboxStatus },
        listWorkspaceArtifacts: { query: mockOrganizationListWorkspaceArtifacts },
      },
    },
  }),
}));

let useWorkspaceArtifacts: typeof UseWorkspaceArtifacts;

beforeAll(async () => {
  ({ useWorkspaceArtifacts } = await import('./useWorkspaceArtifacts'));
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
  for (const name of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'self']) {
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
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

const active: SandboxStatusSnapshot = {
  status: 'active',
  provider: 'Cloudflare',
  observedAt: 100,
  detailCode: 'sandbox_ready',
  inactivityTimeoutMs: 300_000,
  estimatedSleepAt: 300_001,
};

const sleeping: SandboxStatusSnapshot = {
  ...active,
  status: 'sleeping',
  detailCode: 'sandbox_stopped',
  estimatedSleepAt: null,
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function uniqueId(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

describe('useWorkspaceArtifacts', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  let latestRefresh: (() => Promise<void>) | null;

  function Probe({
    cloudAgentSessionId,
    sandboxScopeId,
    organizationId,
    enabled = false,
  }: {
    cloudAgentSessionId: string;
    sandboxScopeId?: string | null;
    organizationId?: string;
    enabled?: boolean;
  }) {
    const { refreshSandboxStatus } = useWorkspaceArtifacts({
      userId: 'user_1',
      cloudAgentSessionId,
      sandboxScopeId,
      organizationId,
      enabled,
    });
    latestRefresh = refreshSandboxStatus;
    return null;
  }

  function render(props: Parameters<typeof Probe>[0]) {
    act(() => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Probe, props))
      );
    });
  }

  async function settle() {
    for (let index = 0; index < 6; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  async function refresh() {
    await act(async () => {
      await latestRefresh?.();
    });
    await settle();
  }

  beforeEach(() => {
    jest.resetAllMocks();
    mockRefreshSignal = null;
    latestRefresh = null;
    queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    mockPersonalListWorkspaceArtifacts.mockResolvedValue({ entries: [], revision: 0 });
    mockOrganizationListWorkspaceArtifacts.mockResolvedValue({ entries: [], revision: 0 });
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
    jest.restoreAllMocks();
  });

  it('validates the read and publishes it under both the worktree and session keys', async () => {
    const session = uniqueId('workspace_publish');
    const worktree = uniqueId('worktree_publish');
    mockPersonalGetSandboxStatus.mockResolvedValue(active);

    render({ cloudAgentSessionId: session, sandboxScopeId: worktree });
    await refresh();

    expect(getLatestSandboxStatus(worktree)).toEqual(active);
    expect(getLatestSandboxStatus(session)).toEqual(active);
  });

  it('does not publish a payload that fails the shared schema', async () => {
    const session = uniqueId('workspace_invalid');
    mockPersonalGetSandboxStatus.mockResolvedValue({ status: 'not-a-status' });

    render({ cloudAgentSessionId: session });
    await refresh();

    expect(getLatestSandboxStatus(session)).toBeNull();
  });

  it('does not overwrite a newer pushed observation with an older read', async () => {
    const session = uniqueId('workspace_monotonic');
    const worktree = uniqueId('worktree_monotonic');
    const newer = { ...sleeping, observedAt: 500 };
    publishSandboxStatusPush({ scopeId: worktree, sessionId: session, snapshot: newer });
    mockPersonalGetSandboxStatus.mockResolvedValue(active);

    render({ cloudAgentSessionId: session, sandboxScopeId: worktree });
    await refresh();

    expect(getLatestSandboxStatus(worktree)).toEqual(newer);
    expect(getLatestSandboxStatus(session)).toEqual(newer);
  });

  it('reads and publishes when enabled, and refetches on focus only once stale', async () => {
    const session = uniqueId('workspace_enabled');
    const worktree = uniqueId('worktree_enabled');
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockPersonalGetSandboxStatus.mockResolvedValue(active);

    render({ cloudAgentSessionId: session, sandboxScopeId: worktree, enabled: true });
    await settle();

    expect(mockPersonalGetSandboxStatus).toHaveBeenCalledTimes(1);
    expect(getLatestSandboxStatus(worktree)).toEqual(active);
    expect(getLatestSandboxStatus(session)).toEqual(active);

    // A fresh read ignores focus and reconnect events within the 30s window.
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await settle();
    expect(mockPersonalGetSandboxStatus).toHaveBeenCalledTimes(1);

    // Once the freshness window has passed, focus refetches.
    now += 31_000;
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await settle();
    expect(mockPersonalGetSandboxStatus).toHaveBeenCalledTimes(2);

    // Unmounting removes the focus/reconnect listeners.
    act(() => root.unmount());
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await settle();
    expect(mockPersonalGetSandboxStatus).toHaveBeenCalledTimes(2);
    root = createRoot(dom.container);

    nowSpy.mockRestore();
  });

  it('republishes equal data after the shared store evicted the snapshot', async () => {
    const session = uniqueId('workspace_republish');
    const worktree = uniqueId('worktree_republish');
    mockPersonalGetSandboxStatus.mockResolvedValue(active);

    render({ cloudAgentSessionId: session, sandboxScopeId: worktree });
    await refresh();
    expect(getLatestSandboxStatus(worktree)).toEqual(active);

    for (let index = 0; index < 40; index++) {
      publishSandboxStatusPush({
        scopeId: uniqueId(`worktree_republish_evict_${index}`),
        sessionId: uniqueId(`workspace_republish_evict_${index}`),
        snapshot: active,
      });
    }
    expect(getLatestSandboxStatus(worktree)).toBeNull();
    expect(getLatestSandboxStatus(session)).toBeNull();

    await refresh();

    expect(getLatestSandboxStatus(worktree)).toEqual(active);
    expect(getLatestSandboxStatus(session)).toEqual(active);
  });

  it('aborts an in-flight read when the worktree scope changes for the same session', async () => {
    const session = uniqueId('workspace_scope');
    const oldWorktree = uniqueId('worktree_scope_old');
    const newWorktree = uniqueId('worktree_scope_new');
    const pending = deferred<SandboxStatusSnapshot>();
    mockPersonalGetSandboxStatus.mockImplementationOnce(() => pending.promise);

    render({ cloudAgentSessionId: session, sandboxScopeId: oldWorktree });
    const staleRefresh = latestRefresh!();
    await settle();
    const signal = (mockPersonalGetSandboxStatus.mock.calls[0]?.[1] as { signal?: AbortSignal })
      ?.signal;

    render({ cloudAgentSessionId: session, sandboxScopeId: newWorktree });
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      pending.resolve(active);
      await staleRefresh;
    });
    await settle();

    expect(getLatestSandboxStatus(oldWorktree)).toBeNull();
    expect(getLatestSandboxStatus(newWorktree)).toBeNull();
    expect(getLatestSandboxStatus(session)).toBeNull();
  });

  it('aborts a previous refresh and ignores its late response', async () => {
    const session = uniqueId('workspace_abort');
    const first = deferred<SandboxStatusSnapshot>();
    const second = deferred<SandboxStatusSnapshot>();
    mockPersonalGetSandboxStatus
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    render({ cloudAgentSessionId: session });

    const firstRefresh = latestRefresh!();
    await settle();
    const firstSignal = (
      mockPersonalGetSandboxStatus.mock.calls[0]?.[1] as { signal?: AbortSignal }
    )?.signal;
    const secondRefresh = latestRefresh!();
    await settle();
    const secondSignal = (
      mockPersonalGetSandboxStatus.mock.calls[1]?.[1] as { signal?: AbortSignal }
    )?.signal;

    expect(firstSignal?.aborted).toBe(true);
    expect(secondSignal?.aborted).toBe(false);

    await act(async () => {
      second.resolve(active);
      await secondRefresh;
    });
    await settle();
    await act(async () => {
      first.resolve({ ...sleeping, observedAt: 999 });
      await firstRefresh;
    });
    await settle();

    expect(getLatestSandboxStatus(session)).toEqual(active);
  });

  it('aborts an in-flight refresh when the session changes', async () => {
    const oldSession = uniqueId('workspace_old');
    const oldWorktree = uniqueId('worktree_old');
    const newSession = uniqueId('workspace_new');
    const pending = deferred<SandboxStatusSnapshot>();
    mockPersonalGetSandboxStatus.mockImplementationOnce(() => pending.promise);

    render({ cloudAgentSessionId: oldSession, sandboxScopeId: oldWorktree });

    const staleRefresh = latestRefresh!();
    await settle();
    const signal = (mockPersonalGetSandboxStatus.mock.calls[0]?.[1] as { signal?: AbortSignal })
      ?.signal;

    render({ cloudAgentSessionId: newSession });

    expect(signal?.aborted).toBe(true);

    await act(async () => {
      pending.resolve(active);
      await staleRefresh;
    });
    await settle();

    expect(getLatestSandboxStatus(oldSession)).toBeNull();
    expect(getLatestSandboxStatus(oldWorktree)).toBeNull();
    expect(getLatestSandboxStatus(newSession)).toBeNull();
  });

  it('aborts an in-flight enabled read on unmount and never publishes', async () => {
    const session = uniqueId('workspace_unmount');
    const pending = deferred<SandboxStatusSnapshot>();
    mockPersonalGetSandboxStatus.mockImplementationOnce(() => pending.promise);

    render({ cloudAgentSessionId: session, enabled: true });
    await settle();
    const signal = (mockPersonalGetSandboxStatus.mock.calls[0]?.[1] as { signal?: AbortSignal })
      ?.signal;

    act(() => root.unmount());
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      pending.resolve(active);
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(getLatestSandboxStatus(session)).toBeNull();
    // Re-create a root so afterEach unmount is a no-op.
    root = createRoot(dom.container);
  });

  it('reuses fresh artifact list data across toggles, remounts, focus, and reconnect', async () => {
    const session = uniqueId('workspace_fresh');
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    mockPersonalGetSandboxStatus.mockResolvedValue(active);
    mockPersonalListWorkspaceArtifacts.mockResolvedValue({ entries: [], revision: 1 });

    render({ cloudAgentSessionId: session, enabled: true });
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(1);

    render({ cloudAgentSessionId: session, enabled: false });
    await settle();
    render({ cloudAgentSessionId: session, enabled: true });
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(1);

    focusManager.setFocused(false);
    focusManager.setFocused(true);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    root = createRoot(dom.container);
    render({ cloudAgentSessionId: session, enabled: true });
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(1);

    now += 31_000;
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(2);
    nowSpy.mockRestore();
  });

  it('invalidates the list on newer revisions and reconnect but not stale pushes', async () => {
    const session = uniqueId('workspace_push');
    mockRefreshSignal = { cloudSessionId: session, revision: 1, connectionVersion: 1 };
    mockPersonalGetSandboxStatus.mockResolvedValue(active);
    mockPersonalListWorkspaceArtifacts
      .mockResolvedValueOnce({ entries: [], revision: 1 })
      .mockResolvedValueOnce({ entries: [], revision: 2 })
      .mockResolvedValueOnce({ entries: [], revision: 3 });

    render({ cloudAgentSessionId: session, enabled: true });
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(1);

    mockRefreshSignal = { cloudSessionId: session, revision: 2, connectionVersion: 1 };
    render({ cloudAgentSessionId: session, enabled: true });
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(2);

    mockRefreshSignal = { cloudSessionId: session, revision: 1, connectionVersion: 1 };
    render({ cloudAgentSessionId: session, enabled: true });
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(2);

    mockRefreshSignal = { cloudSessionId: session, revision: 1, connectionVersion: 2 };
    render({ cloudAgentSessionId: session, enabled: true });
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(3);
  });

  it('invalidates a cached list already superseded by a refresh signal on mount', async () => {
    const session = uniqueId('workspace_mount_signal');
    const queryKey = getWorkspaceArtifactsQueryKey({
      userId: 'user_1',
      cloudAgentSessionId: session,
    });
    queryClient.setQueryData(queryKey, { entries: [], revision: 1 });
    mockRefreshSignal = { cloudSessionId: session, revision: 2, connectionVersion: 1 };
    mockPersonalGetSandboxStatus.mockResolvedValue(active);
    mockPersonalListWorkspaceArtifacts.mockResolvedValue({ entries: [], revision: 2 });

    render({ cloudAgentSessionId: session, enabled: true });
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData<{ revision: number }>(queryKey)?.revision).toBe(2);
  });

  it('uses the organization-scoped read when an organization is given', async () => {
    const session = uniqueId('workspace_org');
    const worktree = uniqueId('worktree_org');
    mockOrganizationGetSandboxStatus.mockResolvedValue(active);

    render({ cloudAgentSessionId: session, sandboxScopeId: worktree, organizationId: 'org_1' });
    await refresh();

    expect(mockOrganizationGetSandboxStatus).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org_1', cloudAgentSessionId: session }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(mockPersonalGetSandboxStatus).not.toHaveBeenCalled();
    expect(getLatestSandboxStatus(worktree)).toEqual(active);
  });
});
