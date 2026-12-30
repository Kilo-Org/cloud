import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import type { CloudChatPage as CloudChatPageComponent } from './CloudChatPage';
import type { ChatHeader } from './ChatHeader';
import type { CloudAgentWorkspaceTabs } from './CloudAgentWorkspaceTabs';
import type { StoredMessage } from './types';
let mockRuntimeMessages: StoredMessage[] = [];
import type { ResumeAnchor, ResumeAttemptStep } from './resume-anchor';
import type { SessionStatusIndicator as SessionStatusIndicatorType } from '@kilocode/cloud-agent-sdk';
import type { LocalSession } from './local-sessions/local-session';
import type { ComposerFocusRequest } from './useSessionComposerFocus';
import {
  cachedResumeAnchorForTranscript,
  findAnchorElement,
} from './assistant-ui/use-cloud-thread-scroll';

Object.assign(globalThis, { React });

jest.mock('@/hooks/useEnvironmentSetupRuns', () => ({
  useEnvironmentSetupRunBySession: () => ({ data: null }),
}));

let mockSessionId: string | null = 'ses_b';
let mockAtParam: string | null = null;
let mockWorktreeId: string | null = null;
let mockChatInput: Record<string, unknown> | null = null;
let mockChatHeader: ComponentProps<typeof ChatHeader> | null = null;
let mockWorkspaceTabs: ComponentProps<typeof CloudAgentWorkspaceTabs> | null = null;
let mockAtomValues: Record<string, unknown>;
let mockLocalSession: LocalSession | null = null;
let mockComposerFocusRequest: ComposerFocusRequest | null = null;
const mockSetAtom = jest.fn();
const mockSetLocalComposer = jest.fn();
const mockUseCloudAgentEnvironment = jest.fn();
const mockRequestOlderMessages = jest.fn();
const mockPlanResumeAttempt = jest.fn((_input?: unknown): ResumeAttemptStep => 'wait');
const mockResumeAnchorForTranscript = jest.fn((..._args: unknown[]): ResumeAnchor | null => null);
const mockSendTakesOverResume = jest.fn((..._args: unknown[]) => true);
const mockResizeObserve = jest.fn();
const mockResizeDisconnect = jest.fn();
const mockResizeObservers = new Map<MockResizeObserver, ResizeObserverCallback>();
const mockManager = {
  atoms: new Proxy({}, { get: (_target, key) => key }),
  switchSession: jest.fn(),
  destroy: jest.fn(),
  send: jest.fn(async () => true),
  loadOlderMessages: jest.fn(),
  trimRetainedHistory: jest.fn(),
  setRemoteModelOverride: jest.fn(),
  setCloudAgentModelOverride: jest.fn(),
  interrupt: jest.fn(),
  answerQuestion: jest.fn(),
  rejectQuestion: jest.fn(),
  respondToPermission: jest.fn(),
  acceptSuggestion: jest.fn(),
  dismissSuggestion: jest.fn(),
};
const mockQueryClient = { invalidateQueries: jest.fn() };
const mockUploadEndpoint = { mutationOptions: () => ({}) };
const mockWorkspaceSnapshotRecovery = {
  queryOptions: (input: unknown) => ({ queryKey: [['getWorkspaceSnapshotRecovery'], input] }),
  pathFilter: () => ({ queryKey: [['getWorkspaceSnapshotRecovery']] }),
};
const mockCloudAgentNext = {
  getAttachmentUploadUrl: mockUploadEndpoint,
  getWorkspaceSnapshotRecovery: mockWorkspaceSnapshotRecovery,
};
const mockTrpc = {
  cloudAgentNext: mockCloudAgentNext,
  organizations: {
    cloudAgentNext: mockCloudAgentNext,
    effectivePolicies: {
      getPermissionPolicy: {
        queryOptions: (input: unknown) => ({ queryKey: [['permissionPolicy'], input] }),
      },
    },
  },
  cliSessionsV2: {
    worktreeParent: {
      queryOptions: (input: unknown) => ({ queryKey: [['worktreeParent'], input] }),
    },
  },
};
const mockTrpcClient = { cliSessionsV2: { worktreeParent: { query: jest.fn() } } };

class MockResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    mockResizeObservers.set(this, callback);
  }
  observe = mockResizeObserve;
  disconnect = () => {
    mockResizeDisconnect();
    mockResizeObservers.delete(this);
  };
  unobserve = jest.fn();
}

// The SDK derives the cached page's owner; the mocks own the cached rows directly.
function mockCachedTranscriptSessionId(): unknown {
  if ('cachedTranscriptSessionId' in mockAtomValues)
    return mockAtomValues.cachedTranscriptSessionId;
  if (!mockAtomValues.isRefreshingCachedTranscript) return null;
  const rows = [
    ...((mockAtomValues.staticMessages as { info: { sessionID: string } }[] | undefined) ?? []),
    ...((mockAtomValues.dynamicMessages as { info: { sessionID: string } }[] | undefined) ?? []),
  ];
  return rows[0]?.info.sessionID ?? null;
}

jest.mock('jotai', () => ({
  useAtomValue: (key: string) =>
    key === 'cachedTranscriptSessionId'
      ? mockCachedTranscriptSessionId()
      : (mockAtomValues[key] ?? null),
  useSetAtom: () => mockSetAtom,
}));
jest.mock('./chat-stream-ticket', () => ({
  useStreamTicketAuthRequired: () => false,
}));
jest.mock('next/navigation', () => ({
  usePathname: () => '/cloud/chat',
  useSearchParams: () =>
    new URLSearchParams({
      ...(mockSessionId ? { sessionId: mockSessionId } : {}),
      ...(mockAtParam ? { at: mockAtParam } : {}),
    }),
}));
jest.mock('@tanstack/react-query', () => ({
  skipToken: Symbol('skip'),
  queryOptions: (options: unknown) => options,
  useMutation: () => ({ mutateAsync: jest.fn() }),
  useQuery: () => ({ data: undefined }),
  useQueryClient: () => mockQueryClient,
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
  useRawTRPCClient: () => mockTrpcClient,
}));
jest.mock('./useSavedWorktreeChanges', () => ({
  useSavedWorktreeChanges: () => ({ saved: { data: undefined }, queryKey: [] }),
}));
jest.mock('./use-cached-transcript-page', () => ({ useCachedTranscriptPage: () => null }));
jest.mock('./local-sessions/LocalSessionsProvider', () => ({
  useLocalSession: () => mockLocalSession,
  useLocalSessions: () => ({ restored: true, setLocalComposer: mockSetLocalComposer }),
}));
jest.mock('./useChatStackInfo', () => ({ useChatStackInfo: () => null }));
jest.mock('./use-preview', () => ({
  ...jest.requireActual('./use-preview'),
  usePreviewUrlTemplate: () => null,
  useOpenPreview: () => ({ openPreview: jest.fn(), isOpening: false }),
}));
jest.mock('./CloudAgentProvider', () => ({
  useManager: () => mockManager,
  useCloudAgent: () => ({}),
  useUserWebConnection: () => null,
}));
jest.mock('./resume-anchor', () => ({
  planResumeAttempt: (...args: unknown[]) => mockPlanResumeAttempt(...args),
  resumeAnchorForTranscript: (...args: unknown[]) => mockResumeAnchorForTranscript(...args),
  sendTakesOverResume: (...args: unknown[]) => mockSendTakesOverResume(...args),
}));
jest.mock('./useWorktreeReview', () => ({ useWorktreeReview: () => ({ scope: null }) }));
jest.mock('./WorktreeReviewDialog', () => ({ WorktreeReviewDialog: () => null }));
jest.mock('./CloudSidebarLayout', () => ({
  useWorktreeChatCreation: () => ({
    createWorktreeChat: jest.fn(),
    creatingWorktreeSourceSessionId: null,
  }),
  useWorktreeChatTabs: () => ({
    selectedWorktreeId: mockWorktreeId,
    composerFocusRequest: mockComposerFocusRequest,
    worktreeChats: [],
    workspaceControlChats: [],
    openWorktreeChats: [],
    closedWorktreeChats: [],
    deletingSessionIds: [],
    openSession: jest.fn(),
    closeSession: jest.fn(),
    renameSession: jest.fn(),
    releasePendingWorktreeOwnership: jest.fn(),
  }),
}));
jest.mock('./CloudAgentWorkspaceTabs', () => ({
  CloudAgentWorkspaceTabs: (props: ComponentProps<typeof CloudAgentWorkspaceTabs>) => {
    mockWorkspaceTabs = props;
    return null;
  },
}));
jest.mock('./CloudAgentTerminalDock', () => ({ CloudAgentTerminalPane: () => null }));
jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useCombinedProfileMetadata: () => ({}),
  useProfileMetadata: () => ({}),
  useCombinedProfiles: () => ({}),
  useProfiles: () => ({}),
  useProfile: () => ({}),
}));
jest.mock('@/hooks/useCloudAgentEnvironments', () => ({
  useCloudAgentEnvironment: (...args: unknown[]) => mockUseCloudAgentEnvironment(...args),
}));
jest.mock('@/hooks/useSlashCommandSets', () => ({
  useSlashCommandSets: () => ({ availableCommands: [] }),
}));
jest.mock('@/hooks/useCelebrationSound', () => ({
  useCelebrationSound: () => ({ play: jest.fn(), soundEnabled: false, setSoundEnabled: jest.fn() }),
}));
jest.mock('@/hooks/useCliSessionPresence', () => ({ useCliSessionPresence: jest.fn() }));
jest.mock('./hooks/useSessionModels', () => ({
  useSessionModels: () => ({
    modelOptions: [],
    gatewayContextLengthByModelId: new Map(),
    remoteContextLengthByProviderAndModel: new Map(),
  }),
}));
jest.mock('./older-messages-scroll', () => ({
  OLDER_MESSAGES_NEAR_BOTTOM_PX: 100,
  useOlderMessagesPagination: () => ({
    requestOlderMessages: mockRequestOlderMessages,
    tryLoadOlderFromScroll: jest.fn(),
  }),
  shouldAnnounceOlderMessagesArrival: () => false,
}));
jest.mock('./MobileSidebarToggle', () => ({ MobileSidebarToggle: () => null }));
jest.mock('./ChatHeader', () => ({
  ChatHeader: (props: ComponentProps<typeof ChatHeader>) => {
    mockChatHeader = props;
    return null;
  },
}));
jest.mock('./WorktreeChanges', () => ({ WorktreeChangesView: () => null }));
jest.mock('./WorktreeFilePane', () => ({ WorktreeFilePane: () => null }));
jest.mock('./assistant-ui/CloudComposer', () => ({
  CloudComposer: (props: Record<string, unknown>) => {
    mockChatInput = props;
    return createElement('textarea', {
      'data-composer': true,
      ref: props.inputRef as React.Ref<HTMLTextAreaElement>,
      disabled: props.textareaDisabled as boolean,
    });
  },
}));
jest.mock('./assistant-ui/CloudChatRuntimeProvider', () => ({
  CloudChatRuntimeProvider: ({
    projection,
    children,
  }: {
    projection: { messages: StoredMessage[] };
    children: ReactNode;
  }) => {
    mockRuntimeMessages = projection.messages;
    return children;
  },
}));
jest.mock('./assistant-ui/CloudThread', () => ({
  CloudThread: () =>
    createElement(
      'section',
      { 'data-conversation': true },
      ...mockRuntimeMessages.map(message =>
        createElement(
          'div',
          { key: message.info.id, 'data-message-id': message.info.id },
          message.info.id
        )
      )
    ),
}));
jest.mock('./OlderMessagesHeader', () => ({ OlderMessagesHeader: () => null }));
jest.mock('./ChildSessionDrawer', () => ({ ChildSessionDrawer: () => null }));
jest.mock('./AgentBoardDrawer', () => ({ SessionAgentBoard: () => null }));
jest.mock('./PreparationDrawer', () => ({ PreparationDrawer: () => null }));
jest.mock('./SessionContinuationPanel', () => ({ SessionContinuationPanel: () => null }));
jest.mock('@/components/SetPageTitle', () => ({ SetPageTitle: () => null }));
jest.mock('./QuestionContext', () => ({
  QuestionContextProvider: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('./PermissionCard', () => ({
  PermissionContextProvider: ({ children }: { children: ReactNode }) => children,
  PermissionCard: () => null,
}));
jest.mock('./SuggestionCard', () => ({
  SuggestionContextProvider: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('./SessionStatusIndicator', () => ({
  SessionStatusIndicator: ({ indicator }: { indicator: SessionStatusIndicatorType }) =>
    createElement('span', { 'data-status-indicator': indicator.type }, indicator.message),
}));

function installDom() {
  const requireFromHere = createRequire(__filename);
  const loadLinkedom = (): { parseHTML: (html: string) => { window: typeof globalThis } } => {
    try {
      return requireFromHere('linkedom') as {
        parseHTML: (html: string) => { window: typeof globalThis };
      };
    } catch {
      return requireFromHere(
        '../../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
      ) as { parseHTML: (html: string) => { window: typeof globalThis } };
    }
  };
  const { window } = loadLinkedom().parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const document = window.document;
  let nextFrameId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  const scrollTops = new WeakMap<HTMLElement, number>();
  Object.defineProperties(window.HTMLElement.prototype, {
    scrollHeight: { configurable: true, get: () => 1000 },
    clientHeight: { configurable: true, get: () => 100 },
    offsetTop: {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset.messageId ? 300 : 0;
      },
    },
    scrollTop: {
      configurable: true,
      get(this: HTMLElement) {
        return scrollTops.get(this) ?? 0;
      },
      set(this: HTMLElement, value: number) {
        scrollTops.set(this, Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)));
      },
    },
  });
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Event: globalThis.Event,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    ResizeObserver: MockResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('transcript phase test root missing');
  return {
    container,
    flushFrame: () => {
      const pending = [...frames.values()];
      frames.clear();
      act(() => pending.forEach(callback => callback(0)));
    },
    resize: () => {
      act(() => {
        for (const [observer, callback] of mockResizeObservers) {
          callback([], observer);
        }
      });
    },
    cleanup: () => Object.assign(globalThis, previous),
  };
}

function anchorMessage(
  id: string,
  sessionID = 'ses_b'
): { info: Record<string, unknown>; parts: never[] } {
  return {
    info: { id, role: 'user', sessionID, parentID: sessionID, error: null },
    parts: [],
  };
}

async function collectUntilReleased(ref: WeakRef<object>): Promise<boolean> {
  const { setFlagsFromString } = await import('node:v8');
  const { runInNewContext } = await import('node:vm');
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc') as () => void;
  for (let batch = 0; batch < 4; batch += 1) {
    // Dereferencing between collections can keep the target alive for the next
    // GC pass, so collect several times before checking reachability.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      gc();
      await new Promise(resolve => setImmediate(resolve));
    }
    if (ref.deref() === undefined) return true;
  }
  return false;
}

describe('CloudChatPage route-aware transcript phase', () => {
  let CloudChatPage: typeof CloudChatPageComponent;
  let dom: ReturnType<typeof installDom>;
  let root: Root;

  beforeAll(async () => {
    ({ CloudChatPage } = await import('./CloudChatPage'));
    const { default: loadable } = await import('next/dist/shared/lib/loadable.shared-runtime');
    await loadable.preloadAll();
  });

  beforeEach(() => {
    mockSessionId = 'ses_b';
    mockAtParam = null;
    mockWorktreeId = null;
    mockChatInput = null;
    mockLocalSession = null;
    mockComposerFocusRequest = null;
    mockChatHeader = null;
    mockWorkspaceTabs = null;
    mockResizeObserve.mockClear();
    mockResizeDisconnect.mockClear();
    mockResizeObservers.clear();
    mockPlanResumeAttempt.mockReset().mockReturnValue('wait');
    mockResumeAnchorForTranscript.mockReset().mockReturnValue(null);
    mockRequestOlderMessages.mockClear();
    mockSetAtom.mockClear();
    mockSetLocalComposer.mockReset().mockImplementation((_id, composer) => {
      if (mockLocalSession) mockLocalSession = { ...mockLocalSession, composer };
    });
    mockUseCloudAgentEnvironment.mockReset().mockReturnValue({ data: undefined });
    mockAtomValues = {
      sessionId: null,
      fetchedSessionData: null,
      activity: { type: 'idle' },
      backgroundActivity: { status: 'inactive' },
      activeSessionType: 'cloud-agent',
      isReadOnly: false,
      staticMessages: [],
      dynamicMessages: [],
      pendingMessages: new Map(),
      resolvedDeliveryFailures: new Set(),
      supersededInFlightMessageIds: new Set(),
      preparationAttempts: [],
      commits: [],
      unreadableQuestions: [],
      unreadablePermissions: [],
      chatUI: { shouldAutoScroll: true },
      isLoading: true,
    };
    dom = installDom();
    root = createRoot(dom.container);
  });

  afterEach(() => {
    act(() => root.unmount());
    jest.useRealTimers();
    dom.cleanup();
  });

  function render(): void {
    act(() => root.render(createElement(CloudChatPage, { currentUserId: 'owner' })));
  }

  function skeleton(): Element | null {
    return dom.container.querySelector('[data-slot="skeleton"]');
  }

  function alert(): Element | null {
    return dom.container.querySelector('[role="alert"]');
  }

  function scrollButton(): Element | null {
    return (
      Array.from(dom.container.querySelectorAll('button')).find(button =>
        button.className.includes('bottom-4')
      ) ?? null
    );
  }

  function scrollContainer(): HTMLElement {
    const container = dom.container.querySelector<HTMLElement>('.overflow-y-auto');
    if (!container) throw new Error('transcript scroll container missing');
    return container;
  }

  it('focuses a new local chat before creation or session loading completes', () => {
    window.matchMedia = jest.fn(() => ({ matches: true }) as MediaQueryList);
    const focus = jest.spyOn(window.HTMLElement.prototype, 'focus');
    mockManager.switchSession.mockClear();
    const onHandled = jest.fn();
    mockComposerFocusRequest = { sessionId: 'ses_b', onHandled };
    mockLocalSession = {
      kiloSessionId: 'ses_b',
      operationKey: '11111111-1111-4111-8111-111111111111',
      organizationId: null,
      worktreeId: 'worktree_local',
      request: { kind: 'worktree-chat', sourceKiloSessionId: 'ses_a' },
      repository: 'example/repository',
      branch: 'main',
      composer: { mode: 'code', model: 'example/model', variant: null },
      firstMessage: null,
      createdAt: '2026-11-12T00:00:00.000Z',
      sync: { state: 'syncing' },
    };

    render();

    expect(skeleton()).toBeNull();
    expect(mockChatInput).toMatchObject({
      textareaDisabled: false,
      disabled: true,
      toolbarDisabled: false,
      sendUnavailableReason: 'Creating session…',
      mode: 'code',
    });
    expect(mockManager.switchSession).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(onHandled).toHaveBeenCalledTimes(1);

    mockLocalSession = { ...mockLocalSession, sync: { state: 'synced' } };
    render();
    expect(mockManager.switchSession).toHaveBeenCalledWith('ses_b');
    mockAtomValues.isLoading = false;
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    render();

    expect(focus).toHaveBeenCalledTimes(1);
    expect(onHandled).toHaveBeenCalledTimes(1);
    focus.mockRestore();
  });

  it('shows installed workspace modes and accepts selection changes while creation is pending', () => {
    mockLocalSession = {
      kiloSessionId: 'ses_b',
      operationKey: '11111111-1111-4111-8111-111111111111',
      organizationId: null,
      worktreeId: 'worktree_local',
      request: { kind: 'worktree-chat', sourceKiloSessionId: 'ses_a' },
      repository: 'example/repository',
      branch: 'main',
      firstMessage: null,
      createdAt: '2026-11-12T00:00:00.000Z',
      sync: { state: 'syncing' },
      composer: {
        mode: 'code',
        model: 'example/model',
        variant: null,
        runtimeAgents: [
          { slug: 'reviewer', name: 'Workspace reviewer', model: 'example/pinned' },
          { slug: 'hidden', name: 'Hidden agent', hidden: true },
        ],
      },
    };
    render();
    expect(mockChatInput).toMatchObject({
      toolbarDisabled: false,
      disabled: true,
      customModeOptions: [{ value: 'reviewer', label: 'Workspace reviewer' }],
    });
    const onModeChange = mockChatInput?.onModeChange as (mode: string) => void;
    act(() => onModeChange('reviewer'));
    render();
    expect(mockChatInput).toMatchObject({
      mode: 'reviewer',
      model: 'example/pinned',
      modelPickerDisabled: true,
    });
    expect(mockLocalSession.composer?.mode).toBe('reviewer');
  });

  it('renders the skeleton instead of a stale error while the started open is loading', () => {
    mockAtomValues.statusIndicator = { type: 'error', message: 'Stale failure' };

    render();

    expect(skeleton()).not.toBeNull();
    expect(dom.container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(2);
    const status = dom.container.querySelector('[role="status"][aria-busy="true"]');
    expect(status?.textContent).toContain('Loading session…');
    expect(alert()).toBeNull();
    expect(dom.container.querySelector('[data-conversation]')).toBeNull();
    expect(mockChatInput).toMatchObject({
      textareaDisabled: false,
      disabled: true,
      sendUnavailableReason: 'Loading session…',
    });
  });

  it.each([null, { type: 'preparing' }, { type: 'error', message: 'Preparation failed' }])(
    'shows the assigned branch only in the footer before preparation completes (%j)',
    cloudStatus => {
      mockAtomValues.fetchedSessionData = {
        kiloSessionId: 'ses_b',
        organizationId: null,
        gitBranch: 'kilo/assigned-before-preparation',
        gitUrl: 'https://github.com/Kilo-Org/cloud.git',
        isPreparingAsync: true,
      };
      mockAtomValues.cloudStatus = cloudStatus;
      mockAtomValues.isLoading = false;

      render();

      const footer = dom.container.querySelector('[data-composer]')?.nextElementSibling;
      expect(footer?.textContent).toBe('kilo/assigned-before-preparation');
      expect(mockChatHeader).toMatchObject({
        branch: undefined,
        gitUrl: 'https://github.com/Kilo-Org/cloud.git',
      });
    }
  );

  it('shows the starting environment beside the repository and branch', () => {
    mockAtomValues.fetchedSessionData = {
      kiloSessionId: 'ses_b',
      organizationId: null,
      gitBranch: 'kilo/workspace',
      environmentId: '11111111-1111-4111-8111-111111111111',
    };
    mockAtomValues.sessionConfig = { repository: 'Kilo-Org/cloud' };
    mockUseCloudAgentEnvironment.mockReturnValue({ data: { name: 'Cloud development' } });
    mockAtomValues.isLoading = false;

    render();

    const footer = dom.container.querySelector('[data-composer]')?.nextElementSibling;
    expect(footer?.textContent).toBe('Kilo-Org/cloud·kilo/workspace·Cloud development');
    expect(mockUseCloudAgentEnvironment).toHaveBeenLastCalledWith(
      '11111111-1111-4111-8111-111111111111',
      { organizationId: undefined }
    );
  });

  it('keeps the repository and branch when the environment cannot be loaded', () => {
    mockAtomValues.fetchedSessionData = {
      kiloSessionId: 'ses_b',
      organizationId: null,
      gitBranch: 'kilo/workspace',
      environmentId: '11111111-1111-4111-8111-111111111111',
    };
    mockAtomValues.sessionConfig = { repository: 'Kilo-Org/cloud' };
    mockAtomValues.isLoading = false;

    render();

    const footer = dom.container.querySelector('[data-composer]')?.nextElementSibling;
    expect(footer?.textContent).toBe('Kilo-Org/cloud·kilo/workspace');
  });

  it('does not query a previous chat environment while switching sessions', () => {
    mockAtomValues.fetchedSessionData = {
      kiloSessionId: 'ses_a',
      organizationId: null,
      environmentId: '11111111-1111-4111-8111-111111111111',
    };

    render();

    expect(mockUseCloudAgentEnvironment).toHaveBeenLastCalledWith(null, {
      organizationId: undefined,
    });
  });

  it.each([
    { isPreparingAsync: true, cloudStatus: { type: 'ready' } },
    { isPreparingAsync: false, cloudStatus: null },
    {
      isPreparingAsync: true,
      cloudStatus: { type: 'finalizing' },
      preparationAttempts: [{ status: 'completed', steps: [] }],
    },
    {
      isPreparingAsync: true,
      cloudStatus: null,
      preparationAttempts: [{ status: 'completed', steps: [] }],
    },
  ])('passes the branch to the header after preparation completes (%j)', state => {
    mockAtomValues.fetchedSessionData = {
      kiloSessionId: 'ses_b',
      organizationId: null,
      gitBranch: 'kilo/prepared-branch',
      isPreparingAsync: state.isPreparingAsync,
    };
    mockAtomValues.cloudStatus = state.cloudStatus;
    mockAtomValues.preparationAttempts = state.preparationAttempts ?? [];
    mockAtomValues.isLoading = false;

    render();

    expect(mockChatHeader?.branch).toBe('kilo/prepared-branch');
  });

  it('reserves the branch row without placeholder text when branch metadata is missing', () => {
    mockAtomValues.fetchedSessionData = {
      kiloSessionId: 'ses_b',
      organizationId: null,
      gitBranch: null,
    };
    mockAtomValues.cloudStatus = { type: 'preparing' };
    mockAtomValues.isLoading = false;

    render();

    const composer = dom.container.querySelector('[data-composer]');
    expect(composer).not.toBeNull();
    // The row holds its height so the composer does not move when metadata lands.
    expect(composer?.nextElementSibling?.className).toContain('min-h-11');
    expect(composer?.nextElementSibling?.textContent).toBe('');
  });

  it('shows cached rows before metadata without allowing submission or resuming an anchor', () => {
    jest.useFakeTimers();
    mockWorktreeId = 'worktree_b';
    mockAtParam = 'msg_1';
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isRefreshingCachedTranscript = true;
    mockAtomValues.isLoading = false;
    mockAtomValues.canSend = false;

    render();

    expect(skeleton()).toBeNull();
    expect(dom.container.querySelector('[data-conversation]')).not.toBeNull();
    expect(mockWorkspaceTabs?.currentChatLoadingLabel).toBeNull();
    act(() => {
      jest.advanceTimersByTime(999);
    });
    expect(mockWorkspaceTabs?.currentChatLoadingLabel).toBeNull();
    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(mockWorkspaceTabs?.currentChatLoadingLabel).toBe('Refreshing session…');
    expect(mockChatInput?.disabled).toBe(true);
    expect(mockPlanResumeAttempt).not.toHaveBeenCalled();

    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.isRefreshingCachedTranscript = false;
    render();

    expect(mockWorkspaceTabs?.currentChatLoadingLabel).toBeNull();
    expect(mockPlanResumeAttempt).toHaveBeenCalledTimes(1);
  });

  it('shows a fresh early page using its route owner, without waiting for metadata or a cache refresh', () => {
    mockAtomValues.staticMessages = [anchorMessage('msg_early')];
    mockAtomValues.cachedTranscriptSessionId = mockSessionId;
    mockAtomValues.isRefreshingCachedTranscript = false;
    mockAtomValues.isLoading = false;
    mockAtomValues.canSend = false;
    render();
    expect(skeleton()).toBeNull();
    expect(dom.container.querySelector('[data-message-id="msg_early"]')).not.toBeNull();
    expect(mockChatInput?.disabled).toBe(true);
  });

  it('positions cached messages at the tail before any animation frame or refresh completes', () => {
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isRefreshingCachedTranscript = true;
    mockAtomValues.isLoading = false;

    render();

    expect(dom.container.querySelector('[data-message-id="msg_1"]')).not.toBeNull();
    expect(scrollContainer().scrollTop).toBe(900);
    expect(mockResizeObserve).toHaveBeenCalledTimes(1);
  });

  it('keeps the reader position through a delayed cached transcript refresh and queued scroll work', () => {
    jest.useFakeTimers();
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isRefreshingCachedTranscript = true;
    mockAtomValues.isLoading = false;
    render();
    dom.flushFrame();
    dom.flushFrame();
    dom.flushFrame();
    dom.resize();

    const scroller = scrollContainer();
    scroller.scrollTop = 400;
    act(() => {
      scroller.dispatchEvent(new window.Event('scroll'));
    });

    act(() => {
      jest.advanceTimersByTime(1500);
    });
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.isRefreshingCachedTranscript = false;
    mockAtomValues.staticMessages = [anchorMessage('msg_1'), anchorMessage('msg_2')];
    render();
    dom.resize();
    dom.flushFrame();
    dom.flushFrame();
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(scroller.scrollTop).toBe(400);
    expect(scrollButton()).not.toBeNull();
  });

  it('cancels the outgoing transcript scroll work while opening another session', () => {
    jest.useFakeTimers();
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isRefreshingCachedTranscript = true;
    mockAtomValues.isLoading = false;
    render();
    dom.flushFrame();

    mockSessionId = 'ses_c';
    mockAtomValues.staticMessages = [];
    mockAtomValues.isRefreshingCachedTranscript = false;
    mockAtomValues.isLoading = true;
    render();
    const scroller = scrollContainer();
    scroller.scrollTop = 200;

    dom.flushFrame();
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(skeleton()).not.toBeNull();
    expect(scroller.scrollTop).toBe(200);
  });

  it('honors reader takeover immediately after a streamed transcript update', () => {
    jest.useFakeTimers();
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isLoading = false;
    render();
    dom.flushFrame();
    dom.flushFrame();
    dom.flushFrame();
    act(() => {
      jest.advanceTimersByTime(100);
    });
    dom.flushFrame();

    mockAtomValues.dynamicMessages = [anchorMessage('msg_streamed')];
    render();
    const scroller = scrollContainer();
    scroller.scrollTop = 400;
    act(() => {
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    dom.flushFrame();
    dom.flushFrame();
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(scroller.scrollTop).toBe(400);
  });

  it('does not mistake an opening layout scroll for reader takeover of the destination anchor', () => {
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isLoading = false;
    render();
    expect(scrollContainer().scrollTop).toBe(900);

    mockSessionId = 'ses_c';
    mockAtParam = 'msg_target';
    mockAtomValues.fetchedSessionData = null;
    mockAtomValues.staticMessages = [];
    mockAtomValues.isLoading = true;
    render();
    const scroller = scrollContainer();
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 100 });
    scroller.scrollTop = 0;
    act(() => {
      scroller.dispatchEvent(new window.Event('scroll'));
    });

    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
    mockResumeAnchorForTranscript.mockReturnValue({ groupIndex: 0, selectorIds: ['msg_target'] });
    mockPlanResumeAttempt.mockReturnValue('scroll');
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_c', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_target', 'ses_c')];
    mockAtomValues.isLoading = false;
    render();

    expect(mockPlanResumeAttempt).toHaveBeenCalledTimes(1);
    expect(scroller.scrollTop).toBe(300);
  });

  it('positions a rendered cached anchor before refresh without jumping again afterward', () => {
    mockAtParam = 'msg_1';
    mockResumeAnchorForTranscript.mockReturnValue({ groupIndex: 0, selectorIds: ['msg_1'] });
    mockPlanResumeAttempt.mockReturnValue('scroll');
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isRefreshingCachedTranscript = true;
    mockAtomValues.isLoading = false;
    render();

    expect(scrollContainer().scrollTop).toBe(300);
    dom.flushFrame();
    const scroller = scrollContainer();
    scroller.scrollTop = 400;
    act(() => {
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.isRefreshingCachedTranscript = false;
    render();
    dom.flushFrame();

    expect(mockPlanResumeAttempt).toHaveBeenCalledTimes(1);
    expect(scroller.scrollTop).toBe(400);
  });

  it('lets the reader cancel a missing cached anchor before the refreshed transcript arrives', () => {
    mockAtParam = 'msg_missing';
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isRefreshingCachedTranscript = true;
    mockAtomValues.isLoading = false;
    render();
    expect(mockPlanResumeAttempt).not.toHaveBeenCalled();
    expect(mockRequestOlderMessages).not.toHaveBeenCalled();

    const scroller = scrollContainer();
    scroller.scrollTop = 200;
    act(() => {
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.isRefreshingCachedTranscript = false;
    mockAtomValues.staticMessages = [anchorMessage('msg_missing'), anchorMessage('msg_1')];
    render();

    expect(mockPlanResumeAttempt).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(200);
  });

  it('does not follow a hidden transcript and positions it before the chat becomes visible', () => {
    mockWorktreeId = 'worktree_b';
    mockAtomValues.sessionId = 'agent_b';
    render();
    const tabs = mockWorkspaceTabs;
    if (!tabs) throw new Error('workspace tabs missing');
    act(() => tabs.onCreateTerminal());
    expect(mockWorkspaceTabs?.activeTabId).toMatch(/^terminal:/);
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isRefreshingCachedTranscript = true;
    mockAtomValues.isLoading = false;
    render();

    expect(scrollContainer().scrollTop).toBe(0);
    expect(mockResizeObserve).not.toHaveBeenCalled();

    act(() => tabs.onSelectTab('chat'));

    expect(scrollContainer().scrollTop).toBe(900);
  });

  it('shows the existing error alert and drops prior rows once the started open fails', () => {
    render();
    expect(skeleton()).not.toBeNull();

    act(() => {
      mockAtomValues.statusIndicator = { type: 'error', message: 'Failed to open' };
      mockAtomValues.isLoading = false;
      root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
    });

    expect(skeleton()).toBeNull();
    expect(dom.container.querySelector('[data-conversation]')).toBeNull();
    expect(alert()?.textContent).toContain('Failed to open');
  });

  it('keeps the skeleton after metadata arrives until the transcript lands', () => {
    render();
    expect(mockResizeObserve).not.toHaveBeenCalled();
    expect(skeleton()).not.toBeNull();

    act(() => {
      mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
      root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
    });

    expect(skeleton()).not.toBeNull();
    expect(dom.container.querySelector('[data-conversation]')).toBeNull();
    expect(mockResizeObserve).not.toHaveBeenCalled();

    act(() => {
      mockAtomValues.staticMessages = [anchorMessage('msg_1')];
      root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
    });

    expect(skeleton()).toBeNull();
    expect(dom.container.querySelector('[data-conversation]')).not.toBeNull();
    expect(mockResizeObserve).toHaveBeenCalledTimes(1);
  });

  it('drops the skeleton for a settled empty transcript', () => {
    render();
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.isLoading = false;
    render();

    expect(skeleton()).toBeNull();
    expect(dom.container.querySelector('[data-conversation]')).not.toBeNull();
  });

  it('surfaces a matching owner error even before any messages arrive', () => {
    render();
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.statusIndicator = { type: 'error', message: 'History unavailable' };
    render();

    expect(skeleton()).toBeNull();
    expect(alert()?.textContent).toContain('History unavailable');
  });

  it('renders the transcript and composer error alert when the owner matches an error while loading', () => {
    render();
    expect(skeleton()).not.toBeNull();

    act(() => {
      mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
      mockAtomValues.staticMessages = [anchorMessage('msg_1')];
      mockAtomValues.statusIndicator = { type: 'error', message: 'Replay disconnected' };
      mockAtomValues.isLoading = true;
      root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
    });

    expect(skeleton()).toBeNull();
    expect(dom.container.querySelector('[data-conversation]')).not.toBeNull();
    expect(alert()?.textContent).toContain('Replay disconnected');
  });

  it('attaches a readable session error above the composer with a details action', () => {
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.cloudStatus = { type: 'error', message: 'workspace_setup_failed' };
    mockAtomValues.statusIndicator = { type: 'error', message: 'workspace_setup_failed' };
    mockAtomValues.preparationAttempts = [{ id: 'attempt_1', status: 'failed', steps: [] }];
    mockAtomValues.isLoading = false;

    render();

    const notice = alert();
    expect(notice?.textContent).toContain('Workspace setup failed');
    expect(notice?.textContent).not.toContain('workspace_setup_failed');
    expect(notice?.parentElement?.nextElementSibling?.hasAttribute('data-composer')).toBe(true);
    expect(
      Array.from(notice?.querySelectorAll('button') ?? []).map(button => button.textContent)
    ).toEqual(['View details']);
  });

  it('shows the durable hosted storage limit notice from the session read', () => {
    mockAtomValues.fetchedSessionData = {
      kiloSessionId: 'ses_b',
      organizationId: null,
      hostedStorageLimit: true,
    };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isLoading = false;

    render();

    const notice = alert();
    expect(notice?.textContent).toContain('Hosted session storage limit reached.');
    expect(notice?.textContent).toContain('not listed with your hosted sessions');
  });

  it("does not show another chat's hosted storage limit notice", () => {
    mockAtomValues.fetchedSessionData = {
      kiloSessionId: 'ses_a',
      organizationId: null,
      hostedStorageLimit: true,
    };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isLoading = false;

    render();

    expect(alert()).toBeNull();
  });

  it('does not show the hosted storage limit notice without the flag', () => {
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isLoading = false;

    render();

    expect(alert()).toBeNull();
  });

  it("does not show a previous chat's hosted storage limit notice on a route with no chat", () => {
    mockSessionId = null;
    mockAtomValues.fetchedSessionData = {
      kiloSessionId: 'ses_b',
      organizationId: null,
      hostedStorageLimit: true,
    };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isLoading = false;

    render();

    expect(alert()).toBeNull();
  });

  it('shows the Stop retry prompt and enables retry in a ready chat when a sibling is preparing', () => {
    const message = 'Could not stop workspace preparation. Try Stop again.';
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.cloudStatus = { type: 'ready' };
    mockAtomValues.statusIndicator = { type: 'error', message };
    mockAtomValues.isStreaming = false;
    mockAtomValues.isLoading = false;
    mockAtomValues.canInterrupt = true;

    render();

    expect(alert()?.textContent).toContain(message);
    expect(mockChatInput).toMatchObject({
      isStreaming: false,
      isPreparing: false,
      canInterrupt: true,
      canRetryStop: true,
    });
  });

  it('does not resume the ?at= anchor until the requested session owns the transcript', () => {
    mockAtParam = 'msg_1';

    render();
    expect(mockPlanResumeAttempt).not.toHaveBeenCalled();

    act(() => {
      mockAtomValues.staticMessages = [anchorMessage('msg_1')];
      mockAtomValues.isLoading = false;
      root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
    });

    expect(mockPlanResumeAttempt).not.toHaveBeenCalled();

    act(() => {
      mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
      root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
    });

    expect(mockPlanResumeAttempt).toHaveBeenCalledTimes(1);
  });

  it('does not run the ?at= resume or move the viewport until the open is live', () => {
    mockAtParam = 'msg_1';

    render();

    expect(mockPlanResumeAttempt).not.toHaveBeenCalled();
    expect(scrollContainer().scrollTop ?? 0).toBe(0);

    act(() => {
      mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
      mockAtomValues.staticMessages = [anchorMessage('msg_1')];
      mockAtomValues.isLoading = false;
      root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
    });

    expect(mockPlanResumeAttempt).toHaveBeenCalledTimes(1);
  });

  it('reuses the resolved resume anchor across pagination-flag rerenders until grouping inputs change', () => {
    mockAtParam = 'msg_1';
    mockResumeAnchorForTranscript.mockReturnValue({ groupIndex: 0, selectorIds: ['msg_missing'] });
    mockPlanResumeAttempt.mockReturnValue('wait');
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.hasOlderMessages = true;
    mockAtomValues.isLoadingOlderMessages = true;
    mockAtomValues.isLoading = false;
    render();

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);
    expect(mockPlanResumeAttempt).toHaveBeenCalledTimes(1);

    act(() => {
      mockAtomValues.isLoadingOlderMessages = false;
      mockAtomValues.hasOlderMessages = false;
      root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
    });

    expect(mockPlanResumeAttempt).toHaveBeenCalledTimes(2);
    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);

    act(() => {
      mockAtomValues.staticMessages = [anchorMessage('msg_1')];
      root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
    });

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(2);
  });

  it('does not regroup or rescan the DOM after the resume attempt completes', () => {
    mockAtParam = 'msg_1';
    mockResumeAnchorForTranscript.mockReturnValue({
      groupIndex: 0,
      selectorIds: ['msg_missing', 'msg_1'],
    });
    mockPlanResumeAttempt.mockReturnValue('scroll');
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.hasOlderMessages = true;
    mockAtomValues.isLoadingOlderMessages = true;
    mockAtomValues.isLoading = false;

    const originalQuerySelectorAll = window.HTMLElement.prototype.querySelectorAll;
    let messageIdScans = 0;
    const querySpy = jest
      .spyOn(window.HTMLElement.prototype, 'querySelectorAll')
      .mockImplementation(function (this: HTMLElement, selector: string) {
        if (selector === '[data-message-id]') messageIdScans += 1;
        return originalQuerySelectorAll.call(this, selector);
      });

    try {
      render();

      expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);
      expect(messageIdScans).toBe(1);
      expect(scrollContainer().scrollTop).toBe(300);

      act(() => {
        mockAtomValues.isLoadingOlderMessages = false;
        mockAtomValues.hasOlderMessages = false;
        root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
      });

      expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);
      expect(messageIdScans).toBe(1);
    } finally {
      querySpy.mockRestore();
    }
  });

  it('scans [data-message-id] once and probes anchor candidates nearest-first', () => {
    const firstA = { dataset: { messageId: 'msg_a' } };
    const secondA = { dataset: { messageId: 'msg_a' } };
    const b = { dataset: { messageId: 'msg_b' } };
    const querySelectorAll = jest.fn(() => [firstA, secondA, b]);
    const container = { querySelectorAll } as unknown as HTMLElement;

    expect(findAnchorElement(container, ['msg_missing', 'msg_a', 'msg_b'])).toBe(firstA);
    expect(querySelectorAll).toHaveBeenCalledTimes(1);
    expect(querySelectorAll).toHaveBeenCalledWith('[data-message-id]');

    expect(findAnchorElement(container, ['msg_b'])).toBe(b);
    expect(querySelectorAll).toHaveBeenCalledTimes(2);
  });

  it('invalidates the cached resume anchor when any grouping input changes', () => {
    const messages = [anchorMessage('msg_1'), anchorMessage('msg_2')] as unknown as StoredMessage[];
    const preparationByMessageId = new Map();
    const commitsAfterMessage = new Map();
    mockResumeAnchorForTranscript.mockReturnValue({ groupIndex: 0, selectorIds: ['msg_1'] });

    const first = cachedResumeAnchorForTranscript(
      null,
      messages,
      preparationByMessageId,
      commitsAfterMessage,
      'msg_1'
    );
    expect(
      cachedResumeAnchorForTranscript(
        first,
        messages,
        preparationByMessageId,
        commitsAfterMessage,
        'msg_1'
      )
    ).toBe(first);
    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);

    const variants: (typeof first)[] = [
      cachedResumeAnchorForTranscript(
        first,
        [...messages],
        preparationByMessageId,
        commitsAfterMessage,
        'msg_1'
      ),
      cachedResumeAnchorForTranscript(first, messages, new Map(), commitsAfterMessage, 'msg_1'),
      cachedResumeAnchorForTranscript(first, messages, preparationByMessageId, new Map(), 'msg_1'),
      cachedResumeAnchorForTranscript(
        first,
        messages,
        preparationByMessageId,
        commitsAfterMessage,
        'msg_2'
      ),
    ];

    for (const variant of variants) {
      expect(variant).not.toBe(first);
    }
    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(5);
  });

  it('waits for a resume-requested older page without regrouping or scanning while it loads', () => {
    mockAtParam = 'msg_target';
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isLoading = false;
    mockPlanResumeAttempt.mockReturnValue('load-older');
    render();

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);
    expect(mockPlanResumeAttempt).toHaveBeenCalledTimes(1);
    expect(mockRequestOlderMessages).toHaveBeenCalledTimes(1);
    expect(mockSetAtom).toHaveBeenCalledWith({ shouldAutoScroll: false });
    const countPausedWrites = () =>
      mockSetAtom.mock.calls.filter(
        call => JSON.stringify(call[0]) === JSON.stringify({ shouldAutoScroll: false })
      ).length;
    const pausedWrites = countPausedWrites();
    expect(pausedWrites).toBeGreaterThan(0);

    const scroller = scrollContainer();
    const scan = jest.spyOn(scroller, 'querySelectorAll');
    mockAtomValues.isLoadingOlderMessages = true;
    render();

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);
    expect(mockPlanResumeAttempt).toHaveBeenCalledTimes(1);
    expect(scan).not.toHaveBeenCalled();
    expect(countPausedWrites()).toBeGreaterThan(pausedWrites);

    mockResumeAnchorForTranscript.mockReturnValue({ groupIndex: 0, selectorIds: ['msg_1'] });
    mockPlanResumeAttempt.mockReturnValue('wait');
    mockAtomValues.isLoadingOlderMessages = false;
    mockAtomValues.staticMessages = [anchorMessage('msg_older'), anchorMessage('msg_1')];
    render();

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(2);
    expect(mockPlanResumeAttempt).toHaveBeenCalledTimes(2);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('probes anchor candidates nearest-first with one DOM scan per attempt', () => {
    const offsetDescriptor = Object.getOwnPropertyDescriptor(
      window.HTMLElement.prototype,
      'offsetTop'
    );
    Object.defineProperty(window.HTMLElement.prototype, 'offsetTop', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset.messageId === 'msg_decoy') return 150;
        return this.dataset.messageId === 'msg_target' ? 420 : 300;
      },
    });
    try {
      mockAtParam = 'msg_target';
      mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
      mockAtomValues.staticMessages = [
        anchorMessage('msg_decoy'),
        anchorMessage('msg_target'),
        anchorMessage('msg_near'),
      ];
      mockAtomValues.isLoading = false;
      mockResumeAnchorForTranscript.mockReturnValue({
        groupIndex: 0,
        selectorIds: ['msg_missing', 'msg_near', 'msg_target'],
      });
      mockPlanResumeAttempt.mockReturnValue('wait');
      render();

      const scroller = scrollContainer();
      const scan = jest.spyOn(scroller, 'querySelectorAll');
      mockPlanResumeAttempt.mockReturnValue('scroll');
      mockAtomValues.hasOlderMessages = true;
      render();

      expect(scan).toHaveBeenCalledTimes(1);
      // `msg_decoy` is rendered first but absent from `selectorIds`, and
      // `msg_target` precedes `msg_near` in DOM order while the selector list
      // prefers `msg_near`; only probing selector order lands on 300.
      expect(scroller.scrollTop).toBe(300);
    } finally {
      if (offsetDescriptor) {
        Object.defineProperty(window.HTMLElement.prototype, 'offsetTop', offsetDescriptor);
      }
    }
  });

  it('keeps the first DOM node when a message id is duplicated', () => {
    mockAtParam = 'msg_target';
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_target')];
    mockAtomValues.isLoading = false;
    mockResumeAnchorForTranscript.mockReturnValue({ groupIndex: 0, selectorIds: ['msg_target'] });
    mockPlanResumeAttempt.mockReturnValue('wait');
    render();

    const scroller = scrollContainer();
    const original = scroller.querySelector<HTMLElement>('[data-message-id="msg_target"]');
    if (!original) throw new Error('rendered message missing');
    const duplicate = document.createElement('div');
    duplicate.dataset.messageId = 'msg_target';
    Object.defineProperty(duplicate, 'offsetTop', { configurable: true, value: 600 });
    original.parentNode?.appendChild(duplicate);
    const scan = jest.spyOn(scroller, 'querySelectorAll');

    mockPlanResumeAttempt.mockReturnValue('scroll');
    mockAtomValues.hasOlderMessages = true;
    render();

    expect(scan).toHaveBeenCalledTimes(1);
    expect(scroller.scrollTop).toBe(300);
  });

  it('reuses the resolved resume anchor until its source arrays or route reset changes', () => {
    mockAtParam = 'msg_1';
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isLoading = false;
    mockPlanResumeAttempt.mockReturnValue('wait');
    render();

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);
    const firstCombined = mockResumeAnchorForTranscript.mock.calls[0][0];

    mockAtomValues.hasOlderMessages = true;
    render();

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);
    expect(mockResumeAnchorForTranscript.mock.calls[0][0]).toBe(firstCombined);

    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    render();

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(2);
    const secondCombined = mockResumeAnchorForTranscript.mock.calls[1][0];
    expect(secondCombined).not.toBe(firstCombined);

    mockAtomValues.dynamicMessages = [anchorMessage('msg_2')];
    render();

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(3);
    const thirdCombined = mockResumeAnchorForTranscript.mock.calls[2][0];
    expect(thirdCombined).not.toBe(secondCombined);

    mockAtParam = 'msg_2';
    render();

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(4);
    expect(mockResumeAnchorForTranscript.mock.calls[3][0]).not.toBe(thirdCombined);
  });

  it('resolves resume anchors against the rendered transcript, excluding hidden messages', () => {
    mockAtParam = 'msg_visible';
    mockResumeAnchorForTranscript.mockReturnValue({
      groupIndex: 0,
      selectorIds: ['msg_visible'],
    });
    mockPlanResumeAttempt.mockReturnValue('wait');
    mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
    mockAtomValues.staticMessages = [anchorMessage('msg_hidden'), anchorMessage('msg_visible')];
    mockAtomValues.resolvedDeliveryFailures = new Set(['msg_hidden']);
    mockAtomValues.isLoading = false;
    render();

    expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);
    const anchorMessages = mockResumeAnchorForTranscript.mock.calls[0][0] as {
      info: { id: string };
    }[];
    expect(anchorMessages.map(message => message.info.id)).toEqual(['msg_visible']);
  });

  it.each(['scroll', 'follow-tail'] as const)(
    'releases the cached resume transcript after %s completes',
    async completionStep => {
      const { useCloudThreadScroll } = await import('./assistant-ui/use-cloud-thread-scroll');
      const emptyPreparations = new Map();
      const emptyCommits = new Map();

      function ResumeScrollHarness({
        messages,
        hasOlderMessages,
        transcriptVisible,
      }: {
        messages: StoredMessage[];
        hasOlderMessages: boolean;
        transcriptVisible: boolean;
      }) {
        const scroll = useCloudThreadScroll({
          manager: mockManager as unknown as Parameters<typeof useCloudThreadScroll>[0]['manager'],
          sessionIdFromParams: 'ses_b',
          anchorMessageIdFromParams: 'msg_1',
          chatTabActive: true,
          transcriptVisible,
          transcriptReady: true,
          messages,
          hasOlderMessages,
          isLoadingOlderMessages: false,
          olderMessagesError: null,
          isLoading: false,
          preparationByMessageId: emptyPreparations,
          commitsAfterMessage: emptyCommits,
        });
        return createElement(
          'div',
          { ref: scroll.scrollContainerRef, 'data-resume-scroller': true },
          ...messages.map(message =>
            createElement('div', { key: message.info.id, 'data-message-id': message.info.id })
          )
        );
      }

      const renderHarness = (
        messages: StoredMessage[],
        hasOlderMessages: boolean,
        transcriptVisible = true
      ) => {
        act(() =>
          root.render(
            createElement(ResumeScrollHarness, {
              messages,
              hasOlderMessages,
              transcriptVisible,
            })
          )
        );
      };

      mockPlanResumeAttempt.mockReturnValue('wait');
      mockResumeAnchorForTranscript.mockReturnValue({
        groupIndex: 0,
        selectorIds: ['msg_1'],
      });

      // Mount before the transcript arrives so callbacks created on the first
      // render do not pin the cached message through their closure context.
      renderHarness([], false);

      let message: StoredMessage | null = anchorMessage('msg_1') as unknown as StoredMessage;
      let messages: StoredMessage[] | null = [message];
      const weakMessage = new WeakRef(message);
      renderHarness(messages, false);
      expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);

      mockPlanResumeAttempt.mockReturnValue(completionStep);
      renderHarness(messages, true);
      expect(mockResumeAnchorForTranscript).toHaveBeenCalledTimes(1);

      // The resume is done: fresh transcript arrays must not keep the previous
      // rendered transcript (and rows trimmed from storage) reachable.
      messages = null;
      message = null;
      mockResumeAnchorForTranscript.mockReset().mockReturnValue(null);
      mockPlanResumeAttempt.mockReset().mockReturnValue('wait');
      // Hide the transcript while replacing its rows so the completed branch
      // cannot do the cleanup that belongs to this render's completion path.
      for (let index = 0; index < 5; index += 1) {
        renderHarness(
          [anchorMessage(`msg_next_${index}`) as unknown as StoredMessage],
          true,
          false
        );
        dom.flushFrame();
      }

      expect(await collectUntilReleased(weakMessage)).toBe(true);
    }
  );

  it('does not re-run the URL reset when a cached ?at= open finishes refreshing', () => {
    mockAtParam = 'msg_1';
    mockAtomValues.staticMessages = [anchorMessage('msg_1')];
    mockAtomValues.isRefreshingCachedTranscript = true;
    mockAtomValues.isLoading = false;
    render();

    const scroller = scrollContainer();
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 100 });
    scroller.scrollTop = 0;
    act(() => {
      scroller.dispatchEvent(new window.Event('scroll'));
    });
    expect(scrollButton()).not.toBeNull();

    act(() => {
      mockAtomValues.fetchedSessionData = { kiloSessionId: 'ses_b', organizationId: null };
      mockAtomValues.isRefreshingCachedTranscript = false;
      mockAtomValues.staticMessages = [anchorMessage('msg_1')];
      mockAtomValues.isLoading = false;
      root.render(createElement(CloudChatPage, { currentUserId: 'owner' }));
    });

    expect(scrollButton()).not.toBeNull();
  });
});
