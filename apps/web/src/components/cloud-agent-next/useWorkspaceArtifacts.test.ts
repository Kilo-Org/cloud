import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';
import type { useWorkspaceArtifacts as UseWorkspaceArtifacts } from './useWorkspaceArtifacts';
import { getLatestSandboxStatus, publishSandboxStatusPush } from './sandbox-status-push';

type SandboxStatusQuery = (input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
const mockPersonalGetSandboxStatus = jest.fn<SandboxStatusQuery>();
const mockOrganizationGetSandboxStatus = jest.fn<SandboxStatusQuery>();

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, refetch: () => Promise.resolve() }),
  useQueryClient: () => ({
    getQueryData: () => undefined,
    invalidateQueries: () => Promise.resolve(),
  }),
}));

jest.mock('jotai', () => ({
  useAtomValue: () => undefined,
}));

jest.mock('./CloudAgentProvider', () => ({
  useManager: () => ({ atoms: { workspaceArtifactsRefresh: null } }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useRawTRPCClient: () => ({
    cloudAgentNext: { getSandboxStatus: { query: mockPersonalGetSandboxStatus } },
    organizations: {
      cloudAgentNext: { getSandboxStatus: { query: mockOrganizationGetSandboxStatus } },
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

describe('useWorkspaceArtifacts.refreshSandboxStatus', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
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
    act(() => root.render(createElement(Probe, props)));
  }

  beforeEach(() => {
    jest.clearAllMocks();
    latestRefresh = null;
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    dom.cleanup();
  });

  it('validates the read and publishes it under both the worktree and session keys', async () => {
    const session = uniqueId('workspace_publish');
    const worktree = uniqueId('worktree_publish');
    mockPersonalGetSandboxStatus.mockResolvedValue(active);

    render({ cloudAgentSessionId: session, sandboxScopeId: worktree });

    await act(async () => {
      await latestRefresh?.();
    });

    expect(getLatestSandboxStatus(worktree)).toEqual(active);
    expect(getLatestSandboxStatus(session)).toEqual(active);
  });

  it('does not publish a payload that fails the shared schema', async () => {
    const session = uniqueId('workspace_invalid');
    mockPersonalGetSandboxStatus.mockResolvedValue({ status: 'not-a-status' });

    render({ cloudAgentSessionId: session });

    await act(async () => {
      await latestRefresh?.();
    });

    expect(getLatestSandboxStatus(session)).toBeNull();
  });

  it('does not overwrite a newer pushed observation with an older read', async () => {
    const session = uniqueId('workspace_monotonic');
    const worktree = uniqueId('worktree_monotonic');
    const newer = { ...sleeping, observedAt: 500 };
    publishSandboxStatusPush({ scopeId: worktree, sessionId: session, snapshot: newer });
    mockPersonalGetSandboxStatus.mockResolvedValue(active);

    render({ cloudAgentSessionId: session, sandboxScopeId: worktree });

    await act(async () => {
      await latestRefresh?.();
    });

    expect(getLatestSandboxStatus(worktree)).toEqual(newer);
    expect(getLatestSandboxStatus(session)).toEqual(newer);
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
    const firstSignal = (
      mockPersonalGetSandboxStatus.mock.calls[0]?.[1] as { signal?: AbortSignal }
    )?.signal;
    const secondRefresh = latestRefresh!();
    const secondSignal = (
      mockPersonalGetSandboxStatus.mock.calls[1]?.[1] as { signal?: AbortSignal }
    )?.signal;

    expect(firstSignal?.aborted).toBe(true);
    expect(secondSignal?.aborted).toBe(false);

    await act(async () => {
      second.resolve(active);
      await secondRefresh;
    });
    await act(async () => {
      first.resolve({ ...sleeping, observedAt: 999 });
      await firstRefresh;
    });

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
    const signal = (mockPersonalGetSandboxStatus.mock.calls[0]?.[1] as { signal?: AbortSignal })
      ?.signal;

    render({ cloudAgentSessionId: newSession });

    expect(signal?.aborted).toBe(true);

    await act(async () => {
      pending.resolve(active);
      await staleRefresh;
    });

    expect(getLatestSandboxStatus(oldSession)).toBeNull();
    expect(getLatestSandboxStatus(oldWorktree)).toBeNull();
    expect(getLatestSandboxStatus(newSession)).toBeNull();
  });

  it('aborts an in-flight refresh on unmount and never publishes', async () => {
    const session = uniqueId('workspace_unmount');
    const pending = deferred<SandboxStatusSnapshot>();
    mockPersonalGetSandboxStatus.mockImplementationOnce(() => pending.promise);

    render({ cloudAgentSessionId: session });

    const refresh = latestRefresh!();
    const signal = (mockPersonalGetSandboxStatus.mock.calls[0]?.[1] as { signal?: AbortSignal })
      ?.signal;

    act(() => root.unmount());
    expect(signal?.aborted).toBe(true);

    await act(async () => {
      pending.resolve(active);
      await refresh;
    });

    expect(getLatestSandboxStatus(session)).toBeNull();
    // Re-create a root so afterEach unmount is a no-op.
    root = createRoot(dom.container);
  });

  it('uses the organization-scoped read when an organization is given', async () => {
    const session = uniqueId('workspace_org');
    const worktree = uniqueId('worktree_org');
    mockOrganizationGetSandboxStatus.mockResolvedValue(active);

    render({ cloudAgentSessionId: session, sandboxScopeId: worktree, organizationId: 'org_1' });

    await act(async () => {
      await latestRefresh?.();
    });

    expect(mockOrganizationGetSandboxStatus).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org_1', cloudAgentSessionId: session }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(mockPersonalGetSandboxStatus).not.toHaveBeenCalled();
    expect(getLatestSandboxStatus(worktree)).toEqual(active);
  });
});
