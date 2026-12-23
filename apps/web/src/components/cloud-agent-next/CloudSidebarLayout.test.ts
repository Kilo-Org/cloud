import React, { act, createElement, type ReactNode } from 'react';
import { PassThrough } from 'node:stream';
import { createRoot, type Root } from 'react-dom/client';
import { renderToPipeableStream } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { startOfDay, subDays } from 'date-fns';
import { skipToken } from '@tanstack/react-query';
import type * as ReactQuery from '@tanstack/react-query';
import type * as Jotai from 'jotai';
import { BrowserSessionModeContext, type BrowserSessionMode } from '@/lib/auth/browser-sign-out';
import { Tabs } from '@/components/ui/tabs';
import {
  CloudSidebarLayout,
  useWorktreeChatCreation,
  useWorktreeChatTabs,
} from './CloudSidebarLayout';
import { CloudAgentWorkspaceTabs } from './CloudAgentWorkspaceTabs';
import { CHAT_TAB_ID } from './workspace-tabs';
import { getWorkspaceControlSession } from './worktree-chat-tabs';
import { workspaceChatToStoredSession } from './hooks/sidebar-workspace-model';
import {
  workspaceChatFixture,
  workspaceSummaryFixture,
} from './hooks/workspace-summary-test-fixtures';
import type * as WorkspaceChats from './hooks/useWorkspaceChats';
import type { WorkspaceSummary } from './hooks/useWorkspaceSummaries';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryOptionsRecord = { path: string; input: unknown };

const mockQueryOptionsRecords: QueryOptionsRecord[] = [];
const mockRecentRepositoriesInputs: unknown[] = [];
const mockUseQueryCalls: {
  __testKind?: string;
  enabled?: boolean;
  input?: unknown;
  queryKey?: readonly unknown[];
}[] = [];
let mockBrowserStatus: { status: 'authenticated' | 'unauthenticated'; family: 'uts' | null } | null;
let mockLegacyStatus: 'loading' | 'authenticated';
let mockRelayEnabled: boolean;
const mockRosterRefetch = jest.fn(async (_options?: { cancelRefetch?: boolean }) => ({
  data: undefined,
}));
const mockOnSystemEvent = jest.fn(
  (_listener: (event: { event: string; data?: unknown }) => void) => () => undefined
);
const mockOnConnectionChange = jest.fn(
  (_listener: (connected: boolean) => void) => () => undefined
);
const mockRelay = {
  onSystemEvent: mockOnSystemEvent,
  onConnectionChange: mockOnConnectionChange,
};
const mockRouterPush = jest.fn();
const mockRouterReplace = jest.fn();
let mockWorkspace: WorkspaceSummary | undefined;
let mockOpenChats: ReturnType<typeof workspaceChatFixture>[];
let mockCurrentTabStateRefreshing: boolean;
const mockRequestClosedHistory = jest.fn();
const mockCreateLocalSession = jest.fn(() => 'local-session-1');
const mockSetPlatformFilter = jest.fn();
const mockSetProjectFilter = jest.fn();
const mockRefreshWorkspaceFolders = jest.fn(async () => {});
const mockSettleLocalSessions = jest.fn();
const mockOpenChatTab = jest.fn();
const mockCloseChatTab = jest.fn();
const mockReplaceChatTab = jest.fn();
const mockForgetWorktreeTabs = jest.fn();
let mockSearchParams: URLSearchParams;
let mockClosedSessionIds: string[];
let mockWorkspaceChats: { sessionId: string; worktreeId: string }[];
const mockReadChatTabs = jest.fn<void, [ReturnType<typeof useWorktreeChatTabs>]>();
type SidebarSelection = {
  isInSheet?: boolean;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  onOpenSession: (sessionId: string) => void;
};
const mockReadSidebarSelection = jest.fn<void, [SidebarSelection]>();
const mockInvalidateQueries = jest.fn(async () => undefined);

const mockQueryClient = {
  invalidateQueries: mockInvalidateQueries,
  cancelQueries: jest.fn(async () => undefined),
  getQueryData: jest.fn(),
  setQueryData: jest.fn(),
  fetchQuery: jest.fn(async () => undefined),
};

const mockManager = {
  atoms: {
    activity: { __testAtom: 'activity' },
    isStreaming: { __testAtom: 'isStreaming' },
    activeQuestion: { __testAtom: 'activeQuestion' },
    activePermission: { __testAtom: 'activePermission' },
    cloudStatus: { __testAtom: 'cloudStatus' },
    pendingMessages: { __testAtom: 'pendingMessages' },
    agentStatus: { __testAtom: 'agentStatus' },
    activeSessionType: { __testAtom: 'activeSessionType' },
    fetchedSessionData: { __testAtom: 'fetchedSessionData' },
    sessionConfig: { __testAtom: 'sessionConfig' },
  },
};

function mockCreateTrpc(path: string[] = []): unknown {
  return new Proxy(function () {}, {
    get(_target, property) {
      if (typeof property !== 'string' || property === 'then') return undefined;
      const nextPath = [...path, property];
      const procedurePath = nextPath.join('.');
      if (property === 'queryOptions') {
        return (input?: unknown, options?: Record<string, unknown>) => {
          mockQueryOptionsRecords.push({ path: path.join('.'), input });
          if (path.join('.') === 'cliSessionsV2.recentRepositories') {
            mockRecentRepositoriesInputs.push(input);
          }
          return {
            ...options,
            __testKind: path.join('.'),
            queryKey: [path, { input, type: 'query' }],
            queryFn: input === skipToken ? skipToken : jest.fn(),
            input,
          };
        };
      }
      if (property === 'mutationOptions') {
        return () => ({ __testKind: path.join('.') });
      }
      if (property === 'queryKey') {
        return (input?: unknown) => [...path, input];
      }
      if (property === 'queryFilter') {
        return (input?: unknown) => ({ queryKey: [...path, input] });
      }
      if (property === 'pathFilter') {
        return () => ({ queryKey: [...path] });
      }
      if (property === 'infiniteQueryOptions') {
        return () => ({ __testKind: procedurePath, queryKey: [...path] });
      }
      if (property === 'infiniteQueryFilter') {
        return (input?: unknown) => ({ queryKey: [...path, input] });
      }
      return mockCreateTrpc(nextPath);
    },
  });
}

const mockTrpc = mockCreateTrpc();

jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual<typeof ReactQuery>('@tanstack/react-query');
  return {
    ...actual,
    useQueryClient: () => mockQueryClient,
    useQuery: (options: (typeof mockUseQueryCalls)[number]) => {
      mockUseQueryCalls.push(options);
      return {
        data: undefined,
        isLoading: false,
        isPending: false,
        isError: false,
        isFetching: false,
        error: null,
        refetch:
          options.__testKind === 'activeSessions.list'
            ? mockRosterRefetch
            : jest.fn(async () => ({ data: undefined })),
      };
    },
    useMutation: () => ({
      mutate: jest.fn(),
      mutateAsync: jest.fn(async () => undefined),
      isPending: false,
      isError: false,
      error: null,
    }),
    useInfiniteQuery: () => ({ data: undefined, isLoading: false, fetchNextPage: jest.fn() }),
  };
});

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
  useRawTRPCClient: () => ({}),
}));

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockRouterPush,
    replace: mockRouterReplace,
    prefetch: jest.fn(),
  }),
  usePathname: () => '/cloud',
  useSearchParams: () => mockSearchParams,
}));

jest.mock('jotai', () => ({
  ...jest.requireActual<typeof Jotai>('jotai'),
  useAtomValue: () => undefined,
  useSetAtom: () => jest.fn(),
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() },
}));

jest.mock('./ChatSidebar', () => ({
  ChatSidebar: (props: SidebarSelection) => {
    mockReadSidebarSelection(props);
    return null;
  },
}));

jest.mock('./settings/CloudAgentSettingsButton', () => ({
  CloudAgentSettingsButton: () => null,
}));

jest.mock('./CloudAgentProvider', () => ({
  useManager: () => mockManager,
  useUserWebConnection: () => (mockRelayEnabled ? mockRelay : null),
}));

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserStatus: () => mockBrowserStatus?.status ?? mockLegacyStatus,
  useUtsBrowserStatus: () => mockBrowserStatus,
}));

jest.mock('./local-sessions/LocalSessionsProvider', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    LocalSessionsProvider: ({ children }: { children?: ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    useLocalSessions: () => ({
      localSessions: [],
      createLocalSession: mockCreateLocalSession,
      retryLocalSession: jest.fn(() => undefined),
      discardLocalSession: jest.fn(),
      settleLocalSessions: mockSettleLocalSessions,
    }),
  };
});

jest.mock('./hooks/useSidebarSessions', () => ({
  useSidebarSessions: () => ({
    sessions: [],
    cachedSessions: mockWorkspaceChats,
    worktreeDetails: {},
    loadingWorktreeIds: [],
    workspaceRows: mockWorkspace ? [mockWorkspace] : [],
    workspaceOrder: [],
    isLoading: false,
    refetchSessions: jest.fn(),
    renameSessionLocally: jest.fn(),
  }),
  dbSessionToStoredSession: (session: unknown) => session,
  deriveForegroundSessionStatus: () => null,
  groupSidebarWorkspaces: () => [],
  mergeWorktreeChatSessions: () => [],
}));

jest.mock('./hooks/useWorkspaceSummaries', () => ({
  useWorkspaceSummaryLookup: () => ({ workspaces: mockWorkspace ? [mockWorkspace] : [] }),
}));

jest.mock('./hooks/useWorkspaceChats', () => ({
  ...jest.requireActual<typeof WorkspaceChats>('./hooks/useWorkspaceChats'),
  mergeWorkspaceChats: (...args: Parameters<typeof WorkspaceChats.mergeWorkspaceChats>) =>
    mockWorkspace
      ? jest
          .requireActual<typeof WorkspaceChats>('./hooks/useWorkspaceChats')
          .mergeWorkspaceChats(...args)
      : mockWorkspaceChats,
  useWorkspaceChats: () => {
    const workspace = mockWorkspace;
    return {
      serverChats: workspace
        ? mockOpenChats.map(chat => workspaceChatToStoredSession(workspace, chat))
        : [],
      openChats: mockOpenChats,
      closedChats: [],
      isCurrentTabStateRefreshing: mockCurrentTabStateRefreshing,
      requestClosedHistory: mockRequestClosedHistory,
    };
  },
}));

jest.mock('./hooks/useSidebarPreferences', () => ({
  useSidebarPreferences: () => ({
    platformFilter: [],
    setPlatformFilter: mockSetPlatformFilter,
    projectFilter: [],
    setProjectFilter: mockSetProjectFilter,
  }),
}));

jest.mock('./hooks/useClosedWorktreeChatTabs', () => ({
  useClosedWorktreeChatTabs: () => ({
    closedSessionIds: mockClosedSessionIds,
    sessionOrderByWorktree: {},
    openChatTab: mockOpenChatTab,
    closeChatTab: mockCloseChatTab,
    replaceChatTab: mockReplaceChatTab,
    forgetWorktreeTabs: mockForgetWorktreeTabs,
    isReady: true,
  }),
}));

jest.mock('./hooks/useWorkspaceFolders', () => ({
  useWorkspaceFolders: () => ({
    folders: [],
    isLoading: false,
    error: null,
    refresh: mockRefreshWorkspaceFolders,
  }),
}));

jest.mock('./hooks/useSessionDeletion', () => ({
  useSessionDeletion: () => ({
    deleteSession: jest.fn(async () => undefined),
    deletingSessionIds: new Set<string>(),
    deletingWorktreeIds: new Set<string>(),
    isDeleting: false,
  }),
}));

jest.mock('@/hooks/useResizableSidebar', () => ({
  useResizableSidebar: () => ({
    width: 320,
    startDrag: jest.fn(),
    resizeTo: jest.fn(),
  }),
}));

jest.mock('@/components/SetPageActions', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    SetPageActions: ({ children }: { children?: ReactNode }) =>
      react.createElement(react.Fragment, null, children),
  };
});

jest.mock('@/components/ui/sheet', () => {
  const react = jest.requireActual<typeof React>('react');
  const passthrough = ({ children }: { children?: ReactNode }) =>
    react.createElement(react.Fragment, null, children);
  return {
    Sheet: passthrough,
    SheetContent: passthrough,
    SheetHeader: passthrough,
    SheetTitle: passthrough,
  };
});

jest.mock('@/components/ui/alert-dialog', () => {
  const react = jest.requireActual<typeof React>('react');
  const passthrough = ({ children }: { children?: ReactNode }) =>
    react.createElement(react.Fragment, null, children);
  return {
    AlertDialog: passthrough,
    AlertDialogAction: passthrough,
    AlertDialogCancel: passthrough,
    AlertDialogContent: passthrough,
    AlertDialogDescription: passthrough,
    AlertDialogFooter: passthrough,
    AlertDialogHeader: passthrough,
    AlertDialogTitle: passthrough,
  };
});

const currentUserId = 'user-1';
const organizationId = '3f1c7a58-6a5d-4b0f-9c1e-5e9f0b2a7d41';

function readRecentRepositoriesQueryKey(): readonly unknown[] {
  const call = mockUseQueryCalls.find(
    entry => entry.__testKind === 'cliSessionsV2.recentRepositories'
  );
  if (!call?.queryKey) throw new Error('Missing recentRepositories query key');
  return call.queryKey;
}

function readRecentRepositoriesInput(): { organizationId: unknown; updatedSince: unknown } {
  expect(mockRecentRepositoriesInputs).toHaveLength(1);
  const input = mockRecentRepositoriesInputs[0];
  if (typeof input !== 'object' || input === null) {
    throw new Error(`recentRepositories input is not an object: ${String(input)}`);
  }
  if (!('organizationId' in input) || !('updatedSince' in input)) {
    throw new Error(
      `recentRepositories input is missing organizationId/updatedSince: ${JSON.stringify(input)}`
    );
  }
  return { organizationId: input.organizationId, updatedSince: input.updatedSince };
}

type MountedLayout = {
  root: Root;
  render: () => Promise<void>;
  cleanup: () => void;
};

function ChatTabsProbe() {
  mockReadChatTabs(useWorktreeChatTabs());
  return createElement('div', { 'data-testid': 'children' }, 'content');
}

async function mountLayout(
  props: {
    currentUserId: string;
    organizationId?: string;
    children?: ReactNode;
  },
  browserMode: BrowserSessionMode = 'nextauth'
): Promise<MountedLayout> {
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    ResizeObserver: globalThis.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(window.HTMLElement.prototype, { scrollIntoView: () => undefined });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: new URL('http://localhost/cloud'),
  });
  const container = window.document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  const root = createRoot(container);
  const render = () =>
    act(async () => {
      root.render(
        createElement(
          BrowserSessionModeContext.Provider,
          { value: browserMode },
          createElement(CloudSidebarLayout, {
            ...props,
            children: props.children ?? createElement(ChatTabsProbe),
          })
        )
      );
    });
  await render();
  return {
    root,
    render,
    cleanup() {
      act(() => root.unmount());
      Object.assign(globalThis, previous);
    },
  };
}

beforeEach(() => {
  mockQueryOptionsRecords.length = 0;
  mockRecentRepositoriesInputs.length = 0;
  mockUseQueryCalls.length = 0;
  mockBrowserStatus = null;
  mockLegacyStatus = 'loading';
  mockRelayEnabled = false;
  mockSearchParams = new URLSearchParams();
  mockClosedSessionIds = [];
  mockWorkspaceChats = [];
  mockWorkspace = undefined;
  mockOpenChats = [];
  mockCurrentTabStateRefreshing = false;
  jest.clearAllMocks();
});

afterEach(() => {
  mockQueryOptionsRecords.length = 0;
  mockRecentRepositoriesInputs.length = 0;
});

it('navigates to a stale open fallback without reopening it when both remote closes arrive', async () => {
  const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
  const active = 'ses_active';
  const stale = 'ses_stale';
  mockWorkspaceChats = [
    { sessionId: active, worktreeId },
    { sessionId: stale, worktreeId },
  ];
  mockSearchParams.set('sessionId', active);
  const mounted = await mountLayout({ currentUserId });
  try {
    mockOpenChatTab.mockClear();
    mockClosedSessionIds = [active];
    mockCurrentTabStateRefreshing = true;
    await mounted.render();
    expect(mockRouterReplace).not.toHaveBeenCalled();

    mockCurrentTabStateRefreshing = false;
    await mounted.render();

    expect(mockRouterReplace).toHaveBeenCalledWith(`/cloud/chat?sessionId=${stale}`);
    expect(mockOpenChatTab).not.toHaveBeenCalled();

    mockClosedSessionIds = [active, stale];
    mockSearchParams.set('sessionId', stale);
    await mounted.render();

    expect(mockRouterReplace).toHaveBeenLastCalledWith(`/cloud/chat?worktreeId=${worktreeId}`);
    expect(mockOpenChatTab).not.toHaveBeenCalled();
  } finally {
    mounted.cleanup();
  }
});

it('reopens a closed chat only when the explicit reopen action is used', async () => {
  const closed = 'ses_closed';
  mockClosedSessionIds = [closed];
  const mounted = await mountLayout({ currentUserId });
  try {
    const tabs = mockReadChatTabs.mock.lastCall?.[0];
    if (!tabs) throw new Error('Missing chat tab actions');
    await act(async () => tabs.reopenSession(closed));

    expect(mockOpenChatTab.mock.calls).toEqual([[closed]]);
    expect(mockRouterPush).toHaveBeenCalledWith(`/cloud/chat?sessionId=${closed}`);
  } finally {
    mounted.cleanup();
  }
});

it('keeps the explicitly reopened address while its previously closed tab state refreshes', async () => {
  const worktreeId = 'worktree_12345678-1234-4234-9234-123456789abc';
  const reopened = 'ses_overflow';
  const fallback = 'ses_first';
  mockWorkspaceChats = [
    { sessionId: fallback, worktreeId },
    { sessionId: reopened, worktreeId },
  ];
  mockClosedSessionIds = [reopened];
  mockSearchParams.set('sessionId', fallback);
  const mounted = await mountLayout({ currentUserId });
  try {
    const tabs = mockReadChatTabs.mock.lastCall?.[0];
    if (!tabs) throw new Error('Missing chat tab actions');
    await act(async () => tabs.reopenSession(reopened));
    expect(mockRouterPush).toHaveBeenCalledWith(`/cloud/chat?sessionId=${reopened}`);
    mockSearchParams.set('sessionId', reopened);
    mockCurrentTabStateRefreshing = true;
    await mounted.render();
    expect(mockRouterReplace).not.toHaveBeenCalled();

    mockCurrentTabStateRefreshing = false;
    mockClosedSessionIds = [];
    await mounted.render();
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(mockReadChatTabs.mock.lastCall?.[0].openWorktreeChats).toContainEqual(
      expect.objectContaining({ sessionId: reopened })
    );
  } finally {
    mounted.cleanup();
  }
});

it.each([false, true])('reopens a closed search result in a sheet: %s', async isInSheet => {
  const closed = 'ses_closed';
  mockClosedSessionIds = [closed];
  const mounted = await mountLayout({ currentUserId });
  const sidebar = () => {
    const entry = mockReadSidebarSelection.mock.calls.findLast(
      ([props]) => Boolean(props.isInSheet) === isInSheet
    );
    if (!entry) throw new Error('Missing sidebar selection');
    return entry[0];
  };
  try {
    await act(async () => sidebar().onSearchChange('closed'));
    expect(sidebar().searchQuery).toBe('closed');
    await act(async () => sidebar().onOpenSession(closed));
    mockSearchParams.set('sessionId', closed);
    await mounted.render();

    expect(mockOpenChatTab.mock.calls).toEqual([[closed]]);
    expect(mockRouterPush).toHaveBeenCalledWith(`/cloud/chat?sessionId=${closed}`);
  } finally {
    mounted.cleanup();
  }
});

function WorkspaceHeaderProbe() {
  const tabs = useWorktreeChatTabs();
  const { createWorktreeChat } = useWorktreeChatCreation();
  const controlSession = getWorkspaceControlSession(
    tabs.selectedWorktreeId,
    tabs.workspaceControlChats,
    tabs.deletingSessionIds
  );
  const source = tabs.workspaceControlChats.find(chat => !chat.localSync);
  return createElement(
    Tabs,
    { value: tabs.currentSessionId ? `chat:${tabs.currentSessionId}` : CHAT_TAB_ID },
    createElement(CloudAgentWorkspaceTabs, {
      activeTabId: CHAT_TAB_ID,
      chatSessions: tabs.worktreeChats,
      currentSessionId: tabs.currentSessionId,
      worktreeId: tabs.selectedWorktreeId,
      openChatSessionIds: tabs.openWorktreeChats.map(chat => chat.sessionId),
      closedChatSessionIds: tabs.closedWorktreeChats.map(chat => chat.sessionId),
      requestClosedHistory: tabs.requestClosedHistory,
      onSelectChat: tabs.reopenSession,
      onCloseChat: tabs.closeSession,
      onCreateChat: () => source && createWorktreeChat(source.sessionId),
      canCreateChat: Boolean(source),
      terminals: [{ id: 'pty', title: 'Terminal 1', cloudAgentSessionId: 'agent_test' }],
      files: [],
      onCloseFile: () => undefined,
      terminalStatuses: {},
      canCreateTerminal: controlSession !== null,
      onSelectTab: () => undefined,
      onCreateTerminal: () => undefined,
      onCloseTerminal: () => undefined,
    }),
    createElement(
      'output',
      { 'data-testid': 'preview-source' },
      controlSession?.cloudAgentSessionId
    )
  );
}

function workspaceButton(label: string) {
  const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!button) throw new Error(`Workspace button missing: ${label}`);
  return button;
}

it.each([false, true])(
  'closes a directly linked overflow tab with all pages loaded: %s',
  async allPages => {
    const chats = Array.from({ length: 76 }, (_, index) =>
      workspaceChatFixture({ sessionId: `ses_chat_${index + 1}`, title: `Chat ${index + 1}` })
    );
    const active = chats[75];
    mockWorkspace = workspaceSummaryFixture({ latestSessionId: active.sessionId });
    mockSearchParams = new URLSearchParams({ sessionId: active.sessionId });
    mockOpenChats = allPages ? chats : [...chats.slice(0, 50), active];
    const mounted = await mountLayout({
      currentUserId,
      children: createElement(WorkspaceHeaderProbe),
    });
    try {
      expect(document.querySelector('button[aria-label="Close Chat 50"]')).toBeNull();
      await act(async () => workspaceButton('Close Chat 76').click());
      expect(mockCloseChatTab).toHaveBeenCalledWith(active.sessionId);
      expect(mockRouterReplace).toHaveBeenCalledWith('/cloud/chat?sessionId=ses_chat_49');
      expect(mockRouterPush).not.toHaveBeenCalled();
    } finally {
      mounted.cleanup();
    }
  }
);

it('keeps the existing terminal, preview source and new chat after closing the last tab without history', async () => {
  mockWorkspace = workspaceSummaryFixture({ cloudAgentSessionId: 'agent_test' });
  mockOpenChats = [workspaceChatFixture({ cloudAgentSessionId: 'agent_test' })];
  mockSearchParams = new URLSearchParams({ sessionId: 'ses_root' });
  const mounted = await mountLayout({
    currentUserId,
    children: createElement(WorkspaceHeaderProbe),
  });
  try {
    await act(async () => workspaceButton('Close Chat').click());
    const worktreeRoute = `/cloud/chat?worktreeId=${mockWorkspace.worktreeId}`;
    expect(mockRouterReplace).toHaveBeenCalledWith(worktreeRoute);
    mockSearchParams = new URL(worktreeRoute, 'http://localhost').searchParams;
    mockWorkspace = {
      ...mockWorkspace,
      latestOpenSessionId: null,
      openChatCount: 0,
      closedChatCount: 1,
    };
    mockOpenChats = [];
    await mounted.render();

    expect(document.querySelector('button[aria-label="Close Chat"]')).toBeNull();
    expect(workspaceButton('Close Terminal 1')).toBeTruthy();
    expect(document.querySelector('[data-testid="preview-source"]')?.textContent).toBe(
      'agent_test'
    );
    expect(workspaceButton('New chat').hasAttribute('disabled')).toBe(false);
    await act(async () => workspaceButton('New chat').click());
    expect(mockCreateLocalSession).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreeId: mockWorkspace.worktreeId,
        request: { kind: 'worktree-chat', sourceKiloSessionId: 'ses_root' },
      })
    );
    expect(mockRequestClosedHistory).not.toHaveBeenCalled();
  } finally {
    mounted.cleanup();
  }
});

describe('CloudSidebarLayout recentRepositories query input', () => {
  it('asks for personal repositories only in the personal view', async () => {
    const expectedUpdatedSince = startOfDay(subDays(new Date(), 30)).toISOString();
    const mounted = await mountLayout({ currentUserId });
    try {
      const input = readRecentRepositoriesInput();
      expect(input.updatedSince).toBe(expectedUpdatedSince);
      expect(input.organizationId).toBeNull();
    } finally {
      mounted.cleanup();
    }
  });

  it('passes the organization id through in the organization view', async () => {
    const expectedUpdatedSince = startOfDay(subDays(new Date(), 30)).toISOString();
    const mounted = await mountLayout({ currentUserId, organizationId });
    try {
      const input = readRecentRepositoriesInput();
      expect(input.updatedSince).toBe(expectedUpdatedSince);
      expect(input.organizationId).toBe(organizationId);
    } finally {
      mounted.cleanup();
    }
  });

  it('scopes the recentRepositories cache key by the signed-in user without sending userId', async () => {
    const mounted = await mountLayout({ currentUserId });
    try {
      const queryKey = readRecentRepositoriesQueryKey();
      expect(queryKey[1]).toEqual(expect.objectContaining({ userId: currentUserId }));
      const options = queryKey[1] as { input: Record<string, unknown> };
      expect(options.input).not.toHaveProperty('userId');
      expect(options.input.organizationId).toBeNull();
    } finally {
      mounted.cleanup();
    }
  });

  it('changes the recentRepositories cache key when the signed-in user changes in the same scope', async () => {
    const otherUserId = 'synthetic-user-b';
    const first = await mountLayout({ currentUserId });
    try {
      const queryKey = readRecentRepositoriesQueryKey();
      expect(queryKey[1]).toEqual(expect.objectContaining({ userId: currentUserId }));
    } finally {
      first.cleanup();
    }
    mockQueryOptionsRecords.length = 0;
    mockRecentRepositoriesInputs.length = 0;
    mockUseQueryCalls.length = 0;
    const second = await mountLayout({ currentUserId: otherUserId });
    try {
      const queryKey = readRecentRepositoriesQueryKey();
      expect(queryKey[1]).toEqual(expect.objectContaining({ userId: otherUserId }));
      expect((queryKey[1] as { input: Record<string, unknown> }).input).not.toHaveProperty(
        'userId'
      );
    } finally {
      second.cleanup();
    }
  });
});

it.each([
  ['unauthenticated', 'uts', { status: 'unauthenticated', family: null }],
  ['unresolved', 'unresolved', null],
] as const)(
  'does not start an account-wide roster from an organization view (%s)',
  async (_name, mode, status) => {
    mockBrowserStatus = status;
    const mounted = await mountLayout({ currentUserId, organizationId }, mode);
    try {
      const rosterRequests = mockUseQueryCalls.filter(
        call => call.__testKind === 'activeSessions.list'
      );
      expect(rosterRequests).toContainEqual(
        expect.objectContaining({ enabled: false, input: skipToken })
      );
      expect(rosterRequests).not.toContainEqual(expect.objectContaining({ enabled: true }));
    } finally {
      mounted.cleanup();
    }
  }
);

it('queries the exact organization roster for confirmed UTS', async () => {
  mockBrowserStatus = { status: 'authenticated', family: 'uts' };
  const mounted = await mountLayout({ currentUserId, organizationId }, 'uts');
  try {
    const rosterRequests = mockUseQueryCalls.filter(
      call => call.__testKind === 'activeSessions.list'
    );
    expect(rosterRequests).toContainEqual(
      expect.objectContaining({ enabled: true, input: { organizationId } })
    );
    expect(rosterRequests).not.toContainEqual(expect.objectContaining({ input: undefined }));
  } finally {
    mounted.cleanup();
  }
});

it('queries and refreshes only the exact organization roster for confirmed legacy auth', async () => {
  mockLegacyStatus = 'authenticated';
  mockRelayEnabled = true;
  mockOnSystemEvent.mockClear();
  mockRosterRefetch.mockClear();
  const mounted = await mountLayout({ currentUserId, organizationId });
  try {
    const rosterRequests = mockUseQueryCalls.filter(
      call => call.__testKind === 'activeSessions.list'
    );
    expect(rosterRequests).toContainEqual(
      expect.objectContaining({ enabled: true, input: { organizationId } })
    );
    expect(rosterRequests).not.toContainEqual(expect.objectContaining({ input: undefined }));
    // The roster keeps the exact organization query; every relay event
    // reconciles it with its own read, as at base.
    if (mockOnSystemEvent.mock.calls.length === 0)
      throw new Error('Legacy roster did not subscribe to relay events');
    const rosterListener = mockOnSystemEvent.mock.calls[0][0];
    await act(async () => {
      rosterListener({ event: 'sessions.list', data: { sessions: [] } });
    });
    expect(mockRosterRefetch).toHaveBeenCalledWith({ cancelRefetch: false });
    mockRosterRefetch.mockClear();
    await act(async () => {
      rosterListener({
        event: 'sessions.heartbeat',
        data: { connectionId: 'conn-1', sessions: [] },
      });
    });
    expect(mockRosterRefetch).toHaveBeenCalledWith({ cancelRefetch: false });
  } finally {
    mounted.cleanup();
  }
});

it('does not queue openChatTab when arriving directly at a standalone session', async () => {
  mockSearchParams.set('sessionId', 'ses_standalone');
  const mounted = await mountLayout({ currentUserId });
  try {
    expect(mockOpenChatTab).not.toHaveBeenCalled();
  } finally {
    mounted.cleanup();
  }
});

it('streams child route content while a custom sidebar boundary is pending', async () => {
  function PendingSidebar(): ReactNode {
    throw new Promise<never>(() => undefined);
  }
  const html = await new Promise<string>((resolve, reject) => {
    const destination = new PassThrough();
    let output = '';
    let settled = false;
    destination.on('data', chunk => {
      output += chunk.toString();
    });
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      abort();
      reject(new Error('Child route shell did not flush while the sidebar was pending'));
    }, 1_000);
    const { pipe, abort } = renderToPipeableStream(
      createElement(CloudSidebarLayout, {
        currentUserId,
        sidebar: createElement(PendingSidebar),
        children: createElement('main', null, 'child route content'),
      }),
      {
        onShellReady() {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          pipe(destination);
          setImmediate(() => {
            abort();
            resolve(output);
          });
        },
        onShellError(error) {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(error);
        },
        onError() {},
      }
    );
  });

  expect(html).toContain('child route content');
  expect(html).toContain('w-80');
  expect(html).not.toContain('pending sidebar');
});
