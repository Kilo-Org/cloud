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
import type { useWorkspaceArtifacts as UseWorkspaceArtifacts } from './useWorkspaceArtifacts';
import type { SandboxStatusSnapshot } from '@/routers/cloud-agent-next-schemas';
import { getLatestSandboxStatus, publishSandboxStatusPush } from './sandbox-status-push';
import { getWorkspaceArtifactsQueryKey } from './workspace-artifacts';

type StatusQuery = (input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
type WorkspaceListQuery = (input: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>;
const mockPersonalGetSandboxStatus = jest.fn<StatusQuery>();
const mockOrganizationGetSandboxStatus = jest.fn<StatusQuery>();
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

function uniqueId(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

describe('useWorkspaceArtifacts', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  let latestResult: ReturnType<typeof useWorkspaceArtifacts> | null;

  function Probe({
    cloudAgentSessionId,
    organizationId,
    enabled = false,
  }: {
    cloudAgentSessionId: string;
    organizationId?: string;
    enabled?: boolean;
  }) {
    latestResult = useWorkspaceArtifacts({
      userId: 'user_1',
      cloudAgentSessionId,
      organizationId,
      enabled,
    });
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

  beforeEach(() => {
    jest.resetAllMocks();
    mockRefreshSignal = null;
    latestResult = null;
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

  it('only manages artifact listing and never issues or publishes sandbox status reads', async () => {
    const session = uniqueId('workspace_no_status');
    mockPersonalGetSandboxStatus.mockResolvedValue(active);

    render({ cloudAgentSessionId: session, enabled: true });
    await settle();

    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(1);
    expect(mockPersonalGetSandboxStatus).not.toHaveBeenCalled();
    expect(mockOrganizationGetSandboxStatus).not.toHaveBeenCalled();
    expect(getLatestSandboxStatus(session)).toBeNull();
    expect('refreshSandboxStatus' in latestResult!).toBe(false);

    focusManager.setFocused(false);
    focusManager.setFocused(true);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(1);
    expect(mockPersonalGetSandboxStatus).not.toHaveBeenCalled();
  });

  it('does not overwrite pushed sandbox status when listing artifacts', async () => {
    const session = uniqueId('workspace_push_untouched');
    publishSandboxStatusPush({ scopeId: session, sessionId: session, snapshot: active });

    render({ cloudAgentSessionId: session, enabled: true });
    await settle();

    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(1);
    expect(mockPersonalGetSandboxStatus).not.toHaveBeenCalled();
    expect(getLatestSandboxStatus(session)).toEqual(active);
  });

  it('reuses fresh artifact list data across toggles, remounts, focus, and reconnect', async () => {
    const session = uniqueId('workspace_fresh');
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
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
    expect(mockPersonalGetSandboxStatus).not.toHaveBeenCalled();
    nowSpy.mockRestore();
  });

  it('invalidates the list on newer revisions and reconnect but not stale pushes', async () => {
    const session = uniqueId('workspace_push');
    mockRefreshSignal = { cloudSessionId: session, revision: 1, connectionVersion: 1 };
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
    expect(mockPersonalGetSandboxStatus).not.toHaveBeenCalled();
  });

  it('invalidates a cached list already superseded by a refresh signal on mount', async () => {
    const session = uniqueId('workspace_mount_signal');
    const queryKey = getWorkspaceArtifactsQueryKey({
      userId: 'user_1',
      cloudAgentSessionId: session,
    });
    queryClient.setQueryData(queryKey, { entries: [], revision: 1 });
    mockRefreshSignal = { cloudSessionId: session, revision: 2, connectionVersion: 1 };
    mockPersonalListWorkspaceArtifacts.mockResolvedValue({ entries: [], revision: 2 });

    render({ cloudAgentSessionId: session, enabled: true });
    await settle();
    expect(mockPersonalListWorkspaceArtifacts).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData<{ revision: number }>(queryKey)?.revision).toBe(2);
  });

  it('uses the organization-scoped list read and never requests sandbox status', async () => {
    const session = uniqueId('workspace_org');
    mockOrganizationListWorkspaceArtifacts.mockResolvedValue({ entries: [], revision: 1 });

    render({ cloudAgentSessionId: session, organizationId: 'org_1', enabled: true });
    await settle();

    expect(mockOrganizationListWorkspaceArtifacts).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org_1', cloudAgentSessionId: session }),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(mockPersonalListWorkspaceArtifacts).not.toHaveBeenCalled();
    expect(mockOrganizationGetSandboxStatus).not.toHaveBeenCalled();
    expect(mockPersonalGetSandboxStatus).not.toHaveBeenCalled();
  });
});
