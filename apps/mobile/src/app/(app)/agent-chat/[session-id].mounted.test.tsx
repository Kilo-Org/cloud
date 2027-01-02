/* eslint-disable max-lines -- keep the real SDK lifecycle probes with the route's shared mounted fixture. */
import { createElement, type ReactElement, useEffect } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type * as ReactQuery from '@tanstack/react-query';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  type AssistantMessage,
  createSessionManager,
  type KiloSessionId,
  type Part,
  type SessionManager,
  type SessionManagerConfig,
  type SessionSnapshotPageOutcome,
} from '@kilocode/cloud-agent-sdk';
import { kiloId, stubTextPart, stubUserMessage } from '@kilocode/cloud-agent-sdk/test-helpers';

import { AgentSessionProvider, useSessionManager } from '@/components/agents/session-provider';
import { SESSION_SLOW_LOAD_MS } from '@/components/agents/session-slow-load';
import { UserWebConnectionProvider } from '@/components/agents/user-web-connection-provider';
import { useSessionDetailRename } from '@/components/agents/use-session-detail-rename';
import { rememberUserSessionTitle } from '@/components/agents/session-detail-rename-state';
import { __resetUserSessionTitlesForTests } from '@/components/agents/session-user-titles';
import { SESSION_HEADER_TITLE_LINES } from '@/components/agents/session-header';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { i18n } from '@/i18n';
import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import {
  beginAuthenticatedOwner,
  confirmAuthenticatedOwner,
  getAuthenticatedOwner,
  markRestoredAuthenticatedOwner,
} from '@/lib/context-scope';
import { _resetLastRouteForTests, noteRestoredRouteOpen } from '@/lib/last-route';
import type * as SpawnedNotFoundRetry from '@/lib/spawned-not-found-retry';
import SessionDetailScreen from './[session-id]';

const useLocalSearchParamsMock = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
const useRouterMock = vi.hoisted(() => vi.fn());
const useQueryMock = vi.hoisted(() => vi.fn());
const queryOptionsMock = vi.hoisted(() => vi.fn());
const metadataFetchCache = vi.hoisted(
  () => new Map<string, { data: unknown; dataUpdatedAt: number; invalidated: boolean }>()
);
const queryClientMock = vi.hoisted(() => ({
  invalidateQueries: vi.fn(),
  refetchQueries: vi.fn(),
  fetchQuery: vi.fn(
    (options: {
      queryKey?: unknown;
      queryHash?: string;
      staleTime?: number;
      retry?: unknown;
      queryFn?: (context?: unknown) => unknown;
    }) => {
      const cacheKey = options.queryHash ?? JSON.stringify(options.queryKey);
      const cached = metadataFetchCache.get(cacheKey);
      const staleTime = options.staleTime ?? 30_000;
      const cachedUpdatedAt = cached?.dataUpdatedAt ?? 0;
      const withinStaleTime =
        staleTime === Infinity || (staleTime > 0 && Date.now() - cachedUpdatedAt < staleTime);
      if (cached !== undefined && !cached.invalidated && withinStaleTime) {
        return Promise.resolve(cached.data);
      }
      let result: unknown = undefined;
      try {
        result = options.queryFn?.({
          queryKey: options.queryKey,
          queryHash: options.queryHash,
          meta: { source: 'test-query-client' },
        });
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      return Promise.resolve(result).then(data => {
        metadataFetchCache.set(cacheKey, {
          data,
          dataUpdatedAt: Date.now(),
          invalidated: false,
        });
        return data;
      });
    }
  ),
}));
// The route builds its narrowed foreground key from this session-scoped input.
const cliSessionGetWithRuntimeStateQueryKeyMock = vi.hoisted(() =>
  vi.fn((input: { session_id: string }) => [
    ['cliSessionsV2', 'getWithRuntimeState'],
    { input, type: 'query' },
  ])
);
const modelPreferencesGetQueryKeyMock = vi.hoisted(() =>
  vi.fn((input?: { organizationId?: string }) => [
    ['modelPreferences', 'get'],
    { ...(input === undefined ? {} : { input }), type: 'query' },
  ])
);
const sessionRuntimeStateQueryMock = vi.hoisted(() => vi.fn());
const organizations = vi.hoisted(() => [
  {
    organizationId: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
    organizationName: 'Session organization',
  },
]);
const createMobileManagerMock = vi.hoisted(() => vi.fn());
const authState = vi.hoisted(() => ({
  token: 'account-a-token' as string | undefined,
  authEpoch: 1,
  isLoading: false,
  isSigningOut: false,
  sessionEnded: false,
}));

const CHILD_ID = kiloId('ses_child_scope_probe');
// Copy-link action boundaries: the native clipboard/haptics modules and the
// toast host cannot load in the node-mounted harness.
const clipboardSetStringAsync = vi.hoisted(() => vi.fn());
const hapticsSelection = vi.hoisted(() => vi.fn());
const toastSuccess = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
const childPageMock = vi.fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>();
// Root transcript override: the default implementation serves the standard
// root page, so one test can replace it without disturbing siblings.
const rootPageMock = vi.fn<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>();
// KILO-APP-99 repro mode: render the real transcript build and real message
// bubbles instead of the flat text stub. Off for every sibling test.
const realTranscriptProbe = vi.hoisted(() => ({ active: false }));
type ManagerProbe = { manager: SessionManager; store: SessionManagerConfig['store'] };
const managers: ManagerProbe[] = [];
// Request credentials can change independently of the React token (request-time refresh).
let requestAccount: 'A' | 'B' = 'A';
const rootRequests: { account: 'A' | 'B'; sessionId: KiloSessionId }[] = [];
let rootMetadataReady: Promise<undefined> | null = null;

const queryState = vi.hoisted(() => ({
  isPending: false,
  isError: false,
  isFetching: false,
  // TanStack Query's `fetchStatus`: `fetching` while the read is in flight,
  // `paused` when the online manager has taken the device offline so the read
  // will not run. The route holds its skeleton only for the first.
  fetchStatus: 'fetching' as 'fetching' | 'paused' | 'idle',
  error: null as { data?: { code?: string } } | null,
  data: null as {
    organization_id?: string | null;
    id?: string;
    session_id?: string;
    title?: string | null;
  } | null,
  // Epoch ms of the successful read, or 0 before one. The route's
  // rendered-session guard reads this to tell a fresh open's data from a
  // previous mount's cached row.
  dataUpdatedAt: 0,
  refetch: vi.fn(),
}));

const confirmationRequests = vi.hoisted(() => ({
  getMe: vi.fn<() => Promise<{ id: string }>>(),
  ticket: vi.fn<() => Promise<{ token: string }>>(),
}));

const navigationRoutes = ['session-detail'];
// The header's back press with history: the route's own pop.
const routerBack = vi.fn(() => {
  navigationRoutes.pop();
});
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
// The New-session composer mounts only from its own route; this suite asserts
// the session route never puts it on screen for a `session-id` param. The
// composer's full graph (drafts, voice input, spawn hooks) cannot load in the
// node-mounted harness, so both parts are stubs.
vi.mock('@/components/agents/new-session-model-provider', () => ({
  NewSessionModelProvider: 'NewSessionModelProvider',
}));
vi.mock('@/components/agents/new-session-screen-body', () => ({
  NewSessionScreenBody: 'NewSessionScreenBody',
}));
vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  ActivityIndicator: 'ActivityIndicator',
  // EmptyState reads the scheme for its dark disc and glyph ink.
  useColorScheme: () => 'light',
  I18nManager: { isRTL: false },
  Platform: { OS: 'android' },
  // The session route's system Back listener registers on mount. These tests
  // never press Android Back, so the subscription stays inert.
  BackHandler: {
    addEventListener: () => ({ remove: () => undefined }),
  },
  // The header reads the window to decide whether its actions share the title
  // row; this phone is wide enough for them to.
  useWindowDimensions: () => ({ width: 390, fontScale: 1, height: 844 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowLeft: 'DirectionalArrowLeft',
  DirectionalChevronLeft: 'ChevronLeft',
  DirectionalChevronRight: 'ChevronRight',
}));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
// The route's restored-scope hook reads the persisted account hint through
// this mock; each test answers it for its own scope scenario.
const secureStoreMock = vi.hoisted(() => ({
  getItemAsync: vi.fn<(key: string) => Promise<string | null>>(),
}));
vi.mock('expo-secure-store', () => ({ getItemAsync: secureStoreMock.getItemAsync }));
vi.mock('@/lib/config', () => ({ SESSION_INGEST_WS_URL: 'wss://ingest.example.com' }));
vi.mock('@/lib/user-web-connection-lifecycle', () => ({
  createNativeUserWebConnectionLifecycleHooks: () => ({}),
}));
vi.mock('@/lib/a11y/announce', () => ({ announceForA11y: vi.fn() }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useMutedDisabledInk: () => '#999999',
  useThemeColors: () => ({}),
}));
vi.mock('@/components/ui/icons', () => ({
  RotateCcw: 'RotateCcw',
  AlertCircle: 'AlertCircle',
  ChevronDown: 'ChevronDown',
  Clock: 'Clock',
  Link2: 'Link2',
  Lock: 'Lock',
  SearchX: 'SearchX',
  ServerCrash: 'ServerCrash',
  WifiOff: 'WifiOff',
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: clipboardSetStringAsync }));
vi.mock('expo-haptics', () => ({ selectionAsync: hapticsSelection }));
vi.mock('sonner-native', () => ({ toast: { success: toastSuccess, error: toastError } }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));

// Leaves of the real bubble pipeline that the KILO-APP-99 repro mode mounts:
// their own render trees are irrelevant to the defect, only the visibility
// gates and the copy collector above them must be real.
vi.mock('@/components/agents/file-part-renderer', () => ({
  FilePartRenderer: 'FilePartRenderer',
}));
vi.mock('@/components/agents/child-session-callback-card', () => ({
  ChildSessionCallbackCard: 'ChildSessionCallbackCard',
}));
vi.mock('@/components/agents/runtime-continuation-card', () => ({
  RuntimeContinuationCard: 'RuntimeContinuationCard',
}));
vi.mock('@/components/agents/tool-part-renderer', () => ({
  ToolPartRenderer: 'ToolPartRenderer',
}));
vi.mock('@/components/agents/chat-markdown-text', () => ({
  // The factory runs after the test module's imports are initialized, so the
  // outer `createElement` is available; echoing the value keeps the transcript
  // text assertions meaningful without loading the markdown stack.
  ChatMarkdownText: ({ value }: { value: string }) => createElement('Text', null, value),
}));

vi.mock('expo-router', () => ({
  useLocalSearchParams: useLocalSearchParamsMock,
  useNavigationContainerRef: () => ({ addListener: () => () => undefined }),
  // The stack the route is rendered in: the exit rule reads its index to tell
  // a dismissal from the only-route case.
  useNavigation: () => ({
    getState: () => ({
      index: navigationRoutes.length - 1,
      routes: navigationRoutes.map((name, index) => ({ name, key: `route-${index}` })),
    }),
    // The stack-safe replacement listens for its push's transition end.
    addListener: () => () => undefined,
  }),
  useRouter: useRouterMock,
  // The session route's Back listener runs while the route is focused, which
  // for these tests is its mount lifetime.
  useFocusEffect: (effect: () => undefined | (() => void)) => {
    useEffect(effect, [effect]);
  },
}));

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof ReactQuery>()),
  useQuery: useQueryMock,
  useQueryClient: () => queryClientMock,
}));

type ForegroundRefreshOptions = { onRefresh?: () => void | Promise<void> };

// Foreground query refresh is separate from route parsing and provider lifetime.
const useRouteForegroundRefreshMock = vi.hoisted(() =>
  vi.fn<(queryKeys: readonly (readonly unknown[])[], options?: ForegroundRefreshOptions) => void>()
);
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({
  useRouteForegroundRefresh: useRouteForegroundRefreshMock,
}));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ ...authState, hasSession: authState.token != null }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    user: {
      // The route resolves the persisted account scope from this query. The
      // shared `useQuery` mock above serves `queryState`, whose data carries no
      // `id`, so the persisted scope stays absent unless a test sets one.
      getMe: { queryOptions: () => ({ queryKey: ['user', 'getMe'] }) },
    },
    organizations: {
      list: {
        queryOptions: () => ({
          queryKey: ['organizations', 'list'],
          queryFn: () => organizations,
          initialData: organizations,
        }),
      },
    },
    cliSessionsV2: {
      getWithRuntimeState: {
        queryOptions: queryOptionsMock,
        queryKey: cliSessionGetWithRuntimeStateQueryKeyMock,
      },
    },
    modelPreferences: {
      get: {
        queryKey: modelPreferencesGetQueryKeyMock,
      },
    },
  }),
  trpcClient: {
    user: { getMe: { query: confirmationRequests.getMe } },
    activeSessions: { createWebTicket: { mutate: confirmationRequests.ticket } },
    cliSessionsV2: {
      getWithRuntimeState: { query: sessionRuntimeStateQueryMock },
    },
  },
}));

vi.mock('@/components/invalid-route-state', () => ({
  InvalidRouteState: 'InvalidRouteState',
}));

// The real bubble draws a failed preparation group, whose output block pulls in
// react-native-gesture-handler; the stored transcripts here carry no attempts.
vi.mock('@/components/agents/preparation-group', () => ({
  PreparationGroup: 'PreparationGroup',
}));

vi.mock('@/lib/hooks/use-session-mutations', () => ({
  useSessionMutations: () => ({ renameSessionAsync: vi.fn() }),
}));

vi.mock('@/components/agents/session-detail-content', async () => {
  const { mergeSessionTranscript } = await import('@/components/agents/session-transcript');
  const { MessageBubble } = await import('@/components/agents/message-bubble');
  const { namedSessionTitle } = await import('@/components/agents/session-detail-rename-state');
  return {
    SessionDetailContent: function SessionDetailContent(
      props: Readonly<{ sessionId: KiloSessionId; cachedTitle?: string }>
    ) {
      const manager = useSessionManager();
      const { t } = useTranslation();
      const { sessionId, cachedTitle } = props;
      // Match the real detail lifecycle for the original manager and every successor.
      useEffect(() => {
        void manager.switchSession(sessionId);
      }, [sessionId, manager]);
      const rootMessages = useAtomValue(manager.atoms.messagesList);
      const childMessages = useAtomValue(manager.atoms.childMessages)(CHILD_ID);
      const fetchedData = useAtomValue(manager.atoms.fetchedSessionData);
      const isSessionLoaded = fetchedData?.kiloSessionId === sessionId;
      // Use the real title hook with metadata from the real manager, not a fixed mock title.
      const rename = useSessionDetailRename({
        sessionId,
        isLoaded: isSessionLoaded,
        serverTitle: isSessionLoaded ? namedSessionTitle(fetchedData.title, sessionId) : undefined,
        fallbackTitle: cachedTitle ?? t('agentChat.session.title'),
      });
      if (realTranscriptProbe.active) {
        // KILO-APP-99 repro mode: the REAL transcript build and REAL bubbles over
        // the stored messages. mergeSessionTranscript → messageRendersContent →
        // partRendersContent → shouldRenderReasoningPart is the Sentry crash stack;
        // every bubble renders collectCopyableText and mounts PartRenderer gates.
        const items = mergeSessionTranscript(rootMessages, []);
        return createElement(
          'SessionDetailContent',
          props,
          createElement(ScreenHeader, { title: rename.title }),
          items.map(item =>
            item.type === 'message'
              ? createElement(MessageBubble, { key: item.message.info.id, message: item.message })
              : null
          )
        );
      }
      return createElement(
        'SessionDetailContent',
        props,
        createElement(ScreenHeader, { title: rename.title }),
        rootMessages.flatMap(message =>
          message.parts.flatMap(part =>
            part.type === 'text' ? [createElement('RootText', { key: part.id }, part.text)] : []
          )
        ),
        childMessages.flatMap(message =>
          message.parts.flatMap(part =>
            part.type === 'text' ? [createElement('Text', { key: part.id }, part.text)] : []
          )
        )
      );
    },
  };
});

vi.mock('@/components/agents/session-detail-skeleton', () => ({
  SessionSkeletonMessages: 'SessionSkeletonMessages',
  SessionComposerSkeleton: 'SessionComposerSkeleton',
  SessionReadOnlyFooterPlaceholder: 'SessionReadOnlyFooterPlaceholder',
}));

vi.mock('@/components/agents/session-context-metrics', () => ({
  SessionContextMetrics: 'SessionContextMetrics',
}));

vi.mock('@/components/agents/mobile-session-manager', () => ({
  createMobileAgentSessionManager: createMobileManagerMock,
}));

vi.mock('@/components/agents/terminal-error-copy-text', () => ({
  buildTerminalErrorCopyText: () => '',
}));

vi.mock('@/components/agents/use-message-copy', () => ({
  performCopy: vi.fn(),
  useMessageCopy: () => ({ copyMessage: vi.fn() }),
}));

vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: vi.fn() }),
}));
const globalContext = vi.hoisted(() => ({
  organizationId: 'global-org' as string | null,
  isLoaded: true,
  error: null as 'restore' | 'save' | null,
  retry: vi.fn(),
  setOrganizationId: vi.fn(),
}));
vi.mock('@/lib/organization-context', () => ({ useOrganization: () => globalContext }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));

vi.mock('@/components/ui/text', async () => {
  const { createContext } = await import('react');
  return { Text: 'Text', TextClassContext: createContext<string | undefined>(undefined) };
});

// The route's retry decision is a pure helper with its own suite; this suite
// drives the query options it receives, so answer with the helper as loaded.
vi.mock('@/lib/spawned-not-found-retry', async importOriginal => ({
  ...(await importOriginal<typeof SpawnedNotFoundRetry>()),
}));

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  if (type === 'QueryError') {
    return root.findAllByType(QueryError);
  }
  if (type === 'Button') {
    return root.findAllByType(Button);
  }
  if (type === 'ScreenHeader') {
    return root.findAllByType(ScreenHeader);
  }
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

function propOf(instance: TestRenderer.ReactTestInstance | undefined, key: string): unknown {
  if (!instance) {
    return undefined;
  }
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return instance.props[key];
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

async function mountRoute(
  element: ReactElement = createElement(SessionDetailScreen)
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(UserWebConnectionProvider, null, element));
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('route did not render');
  }
  const renderer = ref.current;
  onTestFinished(() => {
    act(() => {
      renderer.unmount();
    });
  });
  return renderer;
}

async function updateRoute(renderer: TestRenderer.ReactTestRenderer) {
  await act(async () => {
    renderer.update(
      createElement(UserWebConnectionProvider, null, createElement(SessionDetailScreen))
    );
    await Promise.resolve();
  });
}

function metadataQueryOptions():
  | {
      enabled?: boolean;
      queryKey?: string[];
      queryFn?: (context?: unknown) => Promise<unknown>;
    }
  | undefined {
  // The route mounts its metadata query after `useRestoredAccountId`'s
  // `user.getMe` read, so the shared `useQuery` mock sees both; the metadata
  // call is the last one whose query key is not the getMe key.
  const calls = useQueryMock.mock.calls as { queryKey?: string[]; enabled?: boolean }[][];
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const options = calls[index]?.[0];
    if (options?.queryKey?.[0] !== 'user') {
      return options;
    }
  }
  return undefined;
}

function queryEnabled(): boolean | undefined {
  return metadataQueryOptions()?.enabled;
}

function queryInput(): { session_id?: string } | undefined {
  return queryOptionsMock.mock.calls[0]?.[0] as { session_id?: string } | undefined;
}

function beginReplacement() {
  setSignOutActive(true);
  authState.isSigningOut = true;
  authState.token = undefined;
  bumpAuthEpoch();
  authState.authEpoch = currentAuthEpoch();
  beginAuthenticatedOwner();
}

function commitCredentials(account: 'A' | 'B') {
  requestAccount = account;
  authState.token = account === 'A' ? 'account-a-token' : 'account-b-token';
  authState.isSigningOut = false;
  setSignOutActive(false);
}

function commitAccount(account: 'A' | 'B') {
  commitCredentials(account);
  confirmAuthenticatedOwner(getAuthenticatedOwner(), `user-${account}`);
}

beforeEach(() => {
  beginReplacement();
  commitAccount('A');
  confirmationRequests.getMe
    .mockReset()
    .mockReturnValue(Promise.withResolvers<{ id: string }>().promise);
  // Keep sockets deterministic; connection integration has its own real-SDK socket suite.
  confirmationRequests.ticket
    .mockReset()
    .mockReturnValue(Promise.withResolvers<{ token: string }>().promise);
  managers.length = 0;
  requestAccount = 'A';
  rootRequests.length = 0;
  rootMetadataReady = null;
  childPageMock.mockReset();
  rootPageMock.mockReset();
  rootPageMock.mockImplementation(async id => {
    // Mirrors the async fetchSnapshotPage contract. `requestAccount` is read at
    // call time so account-replacement tests observe the live value.
    await Promise.resolve();
    return transcriptPage(id, `msg-root-${requestAccount}`, `Account ${requestAccount} root row`);
  });
  createMobileManagerMock.mockReset();
  createMobileManagerMock.mockImplementation(
    ({ store, userWebConnection }: Pick<SessionManagerConfig, 'store' | 'userWebConnection'>) => {
      const manager = createSessionManager({
        store,
        userWebConnection,
        resolveSession: async id => {
          await Promise.resolve();
          return { type: 'read-only', kiloSessionId: id };
        },
        getTicket: vi.fn(),
        fetchSnapshot: vi
          .fn()
          .mockResolvedValue({ info: { id: 'ses_12345678901234567890123456' }, messages: [] }),
        fetchSnapshotPage: async (id, options) => {
          if (id === CHILD_ID) {
            const page = await childPageMock(id, options);
            return page;
          }
          return rootPageMock(id, options);
        },
        api: {
          send: vi.fn(),
          interrupt: vi.fn(),
          answer: vi.fn(),
          reject: vi.fn(),
          respondToPermission: vi.fn(),
        },
        prepare: vi.fn(),
        initiate: vi.fn(),
        fetchSession: async id => {
          const account = requestAccount;
          rootRequests.push({ account, sessionId: id });
          await rootMetadataReady;
          return {
            kiloSessionId: id,
            cloudAgentSessionId: null,
            title: `Account ${account} current title`,
            organizationId: null,
            gitUrl: null,
            gitBranch: null,
            mode: null,
            model: null,
            variant: null,
            repository: null,
            isInitiated: true,
            isPreparingAsync: false,
            prompt: null,
            initialMessageId: null,
            associatedPr: null,
          };
        },
      });
      managers.push({ manager, store });
      return Object.assign(manager, { seedCatalogSession: vi.fn() });
    }
  );
  useLocalSearchParamsMock.mockReset();
  useRouterMock.mockReset();
  useRouteForegroundRefreshMock.mockClear();
  metadataFetchCache.clear();
  queryClientMock.invalidateQueries.mockReset();
  queryClientMock.refetchQueries.mockReset();
  queryClientMock.fetchQuery.mockClear();
  cliSessionGetWithRuntimeStateQueryKeyMock.mockClear();
  modelPreferencesGetQueryKeyMock.mockClear();
  sessionRuntimeStateQueryMock.mockReset();
  sessionRuntimeStateQueryMock.mockResolvedValue({ associatedPr: null });
  navigationRoutes.splice(0, navigationRoutes.length, 'session-detail');
  routerBack.mockClear();
  useRouterMock.mockReturnValue({
    canGoBack: () => navigationRoutes.length > 1,
    back: routerBack,
    replace: (href: string) => {
      navigationRoutes.splice(-1, 1, href);
    },
    // The stack-safe replacement pushes its destination, then retires the route
    // it came from once that push settles: the end state is the one `replace`
    // produces, so the source is gone from the modelled stack.
    push: (href: string | { pathname: string }) => {
      const path = typeof href === 'string' ? href : href.pathname;
      const source = navigationRoutes.length - 1;
      navigationRoutes.push(path);
      if (source >= 0) {
        navigationRoutes.splice(source, 1);
      }
    },
    // The POP_TO end state the component relies on: find the destination at or
    // below the current index, truncate everything above it; with no match,
    // drop the current route and land on the destination. An object href lands
    // on its pathname, as the real router does.
    dismissTo: (href: string | { pathname: string }) => {
      const path = typeof href === 'string' ? (href.split('?')[0] ?? href) : href.pathname;
      const index = navigationRoutes.lastIndexOf(path);
      if (index === -1) {
        navigationRoutes.splice(0, navigationRoutes.length, path);
      } else {
        navigationRoutes.splice(index + 1);
      }
    },
  });
  useQueryMock.mockReset();
  useQueryMock.mockImplementation(
    (options: { enabled?: boolean; queryKey?: string[] } | undefined) => {
      if (options?.queryKey?.[0] === 'organizations') {
        return { data: organizations };
      }
      // A disabled TanStack query stays pending forever (`isPending: true` when
      // `enabled` is false). Model that so the invalid-param tests exercise the
      // real branch order instead of a skeleton that never resolves.
      const disabled = options?.enabled === false;
      return {
        ...queryState,
        isPending: disabled ? true : queryState.isPending,
      };
    }
  );
  queryOptionsMock.mockReset();
  queryOptionsMock.mockReturnValue({});
  queryState.isPending = false;
  queryState.isError = false;
  queryState.isFetching = false;
  queryState.fetchStatus = 'fetching';
  queryState.error = null;
  queryState.data = {};
  // No successful read yet (dataUpdatedAt 0); tests that need the
  // rendered-session guard armed set a fresh timestamp after mounting.
  queryState.dataUpdatedAt = 0;
  queryState.refetch.mockReset();
  secureStoreMock.getItemAsync.mockReset();
  secureStoreMock.getItemAsync.mockResolvedValue(null);
  _resetLastRouteForTests();
  globalContext.organizationId = 'global-org';
  globalContext.setOrganizationId.mockClear();
});

describe('SessionDetailScreen remembered placeholder title', () => {
  const SESSION_ID = 'ses_12345678901234567890123456';
  const PLACEHOLDER = 'New session - 2026-09-22T02:05:22.778Z';

  it('passes a remembered placeholder-shaped cached title through while metadata loads', async () => {
    __resetUserSessionTitlesForTests();
    onTestFinished(() => {
      __resetUserSessionTitlesForTests();
    });
    rememberUserSessionTitle(SESSION_ID, PLACEHOLDER);
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    queryState.data = { session_id: SESSION_ID, title: PLACEHOLDER };
    rootMetadataReady = new Promise<undefined>(() => undefined);

    const renderer = await mountRoute();

    const content = findByType(renderer.root, 'SessionDetailContent');
    expect(content).toHaveLength(1);
    expect(propOf(content[0], 'cachedTitle')).toBe(PLACEHOLDER);
    expect(propOf(findByType(renderer.root, 'ScreenHeader')[0], 'title')).toBe(PLACEHOLDER);
  });
});

describe('SessionDetailScreen invalid session-id', () => {
  it('renders InvalidRouteState with the app backTo when session-id is undefined', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': undefined });
    const renderer = await mountRoute();

    const invalid = findByType(renderer.root, 'InvalidRouteState');
    expect(invalid).toHaveLength(1);
    expect(propOf(invalid[0], 'backTo')).toBe('/(app)');
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
    expect(queryEnabled()).toBe(false);
  });

  it('renders InvalidRouteState with the app backTo when session-id is an array', async () => {
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': ['ses_12345678901234567890123456', 'ses_12345678901234567890123457'],
    });
    const renderer = await mountRoute();

    const invalid = findByType(renderer.root, 'InvalidRouteState');
    expect(invalid).toHaveLength(1);
    expect(propOf(invalid[0], 'backTo')).toBe('/(app)');
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
    expect(queryEnabled()).toBe(false);
  });

  it('opens a stored session whose id predates the canonical shape instead of the composer', async () => {
    // History rows carry the id the store holds. A session created before the
    // canonical `ses_` shape was issued keeps its own id (an older editor
    // session, for example), and the row press pushes exactly that id. The
    // route must open it as a session: the metadata read is what decides, and
    // the composer the user did not ask for must never replace the row.
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'xmw2l780h18',
      title: 'Stored session title',
    });
    const renderer = await mountRoute();

    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    expect(findByType(renderer.root, 'NewSessionScreenBody')).toHaveLength(0);
    expect(findByType(renderer.root, 'InvalidRouteState')).toHaveLength(0);
    expect(queryEnabled()).toBe(true);
  });

  it('shows the permanent not-found state for a param the store cannot address', async () => {
    // A hand-built destination can carry a segment no stored id can take (a
    // space here). It can never resolve, so the route says so once and starts
    // no read; the composer is never the answer to a session param.
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_123 456' });
    const renderer = await mountRoute();

    const errors = findByType(renderer.root, 'QueryError');
    expect(errors).toHaveLength(1);
    expect(propOf(errors[0], 'variant')).toBe('not-found');
    expect(propOf(errors[0], 'onRetry')).toBeUndefined();
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
    expect(findByType(renderer.root, 'NewSessionScreenBody')).toHaveLength(0);
    expect(queryEnabled()).toBe(false);
  });
});

describe('SessionDetailScreen relaunch restore', () => {
  const SESSION_ID = 'ses_12345678901234567890123456';
  const RECORDED_HREF = `/(app)/agent-chat/${SESSION_ID}`;

  function mountTerminalSession(code: string) {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    queryState.data = null;
    queryState.isError = true;
    queryState.error = { data: { code } };
  }

  it.each(['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN'])(
    'falls back to the start screen when the restored session answers %s',
    async code => {
      mountTerminalSession(code);
      noteRestoredRouteOpen(RECORDED_HREF);

      await mountRoute();

      // The restore replaced itself, so nothing the person did not ask for
      // stays on screen.
      expect(navigationRoutes).toEqual(['/(app)/(tabs)/(0_home)']);
    }
  );

  it('keeps the not-found screen for a session opened by a tap or a live link', async () => {
    mountTerminalSession('NOT_FOUND');

    const renderer = await mountRoute();

    expect(navigationRoutes).toEqual(['session-detail']);
    expect(propOf(findByType(renderer.root, 'QueryError')[0], 'variant')).toBe('not-found');
  });

  it('takes the restore mark once, so a later open answers for itself', async () => {
    mountTerminalSession('NOT_FOUND');
    noteRestoredRouteOpen(RECORDED_HREF);
    await mountRoute();
    expect(navigationRoutes).toEqual(['/(app)/(tabs)/(0_home)']);

    navigationRoutes.splice(0, navigationRoutes.length, 'session-detail');
    const renderer = await mountRoute();

    expect(navigationRoutes).toEqual(['session-detail']);
    expect(propOf(findByType(renderer.root, 'QueryError')[0], 'variant')).toBe('not-found');
  });

  it('keeps the retryable failure on a restored route', async () => {
    mountTerminalSession('INTERNAL_SERVER_ERROR');
    noteRestoredRouteOpen(RECORDED_HREF);

    const renderer = await mountRoute();

    expect(navigationRoutes).toEqual(['session-detail']);
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
  });
});

describe('SessionDetailScreen display scope', () => {
  it.each([
    {
      label: 'route organization',
      route: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
      data: null,
      expected: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
    },
    {
      label: 'fetched organization',
      route: undefined,
      data: { organization_id: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10' },
      expected: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
    },
    {
      label: 'explicit Personal',
      route: undefined,
      data: { organization_id: null },
      expected: null,
    },
    { label: 'legacy Personal', route: undefined, data: {}, expected: null },
    {
      // A hand-built link can carry a value the org procedures reject. It must
      // not become the route scope: reading as absent lets the metadata read
      // resolve the real organization instead of failing every request.
      label: 'unusable route organization',
      route: 'not-a-uuid',
      data: { organization_id: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10' },
      expected: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
    },
  ])('passes resolved $label without changing global scope', async state => {
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'ses_12345678901234567890123456',
      organizationId: state.route,
    });
    queryState.data = state.data;
    globalContext.organizationId = state.expected === null ? 'global-org' : null;
    const globalId = globalContext.organizationId;
    const renderer = await mountRoute();
    const content = findByType(renderer.root, 'SessionDetailContent')[0];
    expect(propOf(content, 'displayScope')).toEqual({
      organizationId: state.expected,
      isResolved: true,
    });
    expect(propOf(renderer.root.findByType(AgentSessionProvider), 'organizationId')).toBe(
      state.expected ?? undefined
    );
    expect(globalContext.organizationId).toBe(globalId);
    expect(globalContext.setOrganizationId).not.toHaveBeenCalled();
  });

  it.each(['pending', 'INTERNAL_SERVER_ERROR', 'NOT_FOUND', 'UNAUTHORIZED'])(
    'omits context labels from the %s header and preserves recovery actions',
    async state => {
      useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
      queryState.data = null;
      queryState.isPending = state === 'pending';
      queryState.isError = state !== 'pending';
      queryState.error = { data: { code: state } };
      const renderer = await mountRoute();
      expect(findByType(renderer.root, 'Text').flatMap(node => node.children)).not.toContain(
        'Personal'
      );
      expect(
        findByType(renderer.root, 'Pressable').filter(
          node => propOf(node, 'accessibilityHint') === 'Select account'
        )
      ).toHaveLength(0);
      if (state === 'INTERNAL_SERVER_ERROR') {
        // A retryable metadata failure hands off to the session, which owns the
        // recovery action and paints the persisted transcript. The route must
        // not replace it with its own error screen.
        expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
        expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
      } else if (state !== 'pending') {
        // The terminal body repeats no exit: the header's back chevron is the
        // only one, and a permanent denial draws no body action.
        const error = findByType(renderer.root, 'QueryError')[0];
        expect(Boolean(propOf(error, 'onRetry'))).toBe(false);
        expect(propOf(error, 'action')).toBeUndefined();
        expect(findByType(renderer.root, 'Button')).toHaveLength(0);
        expect(propOf(renderer.root.findByType(ScreenHeader), 'onBack')).toEqual(
          expect.any(Function)
        );
      }
      expect(globalContext.organizationId).toBe('global-org');
      expect(globalContext.setOrganizationId).not.toHaveBeenCalled();
    }
  );

  it('resolves scope when a failed metadata read later succeeds', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    queryState.data = null;
    queryState.isError = true;
    queryState.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const renderer = await mountRoute();
    expect(propOf(findByType(renderer.root, 'SessionDetailContent')[0], 'displayScope')).toEqual({
      organizationId: null,
      isResolved: false,
    });

    queryState.isError = false;
    queryState.error = null;
    queryState.data = { organization_id: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10' };
    await updateRoute(renderer);

    expect(queryState.refetch).not.toHaveBeenCalled();
    expect(propOf(findByType(renderer.root, 'SessionDetailContent')[0], 'displayScope')).toEqual({
      organizationId: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
      isResolved: true,
    });
    expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
    expect(globalContext.organizationId).toBe('global-org');
    expect(globalContext.setOrganizationId).not.toHaveBeenCalled();
  });
});

describe('SessionDetailScreen metadata read that cannot settle', () => {
  it('mounts the session when the offline metadata read is paused', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    queryState.data = null;
    queryState.isPending = true;
    queryState.fetchStatus = 'paused';
    const renderer = await mountRoute();

    // The device is offline, so the read will not run until connectivity
    // returns: the session must mount and paint the persisted transcript
    // instead of holding a skeleton the person cannot use.
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    expect(findByType(renderer.root, 'SessionComposerSkeleton')).toHaveLength(0);
  });

  it('keeps an offline session mounted while its metadata starts fetching on reconnect', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    queryState.data = null;
    queryState.isPending = true;
    queryState.fetchStatus = 'paused';
    const renderer = await mountRoute();
    const manager = managers.at(-1)?.manager;

    queryState.fetchStatus = 'fetching';
    await updateRoute(renderer);

    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    expect(findByType(renderer.root, 'SessionSkeletonMessages')).toHaveLength(0);
    expect(managers).toHaveLength(1);
    expect(managers.at(-1)?.manager).toBe(manager);
  });

  it('does not reuse the mounted scope admission for a different session', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    const renderer = await mountRoute();
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);

    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123457' });
    queryState.data = null;
    queryState.isPending = true;
    queryState.fetchStatus = 'fetching';
    await updateRoute(renderer);

    expect(findByType(renderer.root, 'SessionSkeletonMessages')).toHaveLength(1);
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
  });

  it('mounts the session once an in-flight metadata read outlives the open grace', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    queryState.data = null;
    queryState.isPending = true;
    queryState.fetchStatus = 'fetching';
    const renderer = await mountRoute();

    // Nothing has resolved the session's kind, so the bottom slot reserves the
    // read-only footer's shape instead of offering a composer the session may
    // not get.
    expect(findByType(renderer.root, 'SessionReadOnlyFooterPlaceholder')).toHaveLength(1);
    expect(findByType(renderer.root, 'SessionComposerSkeleton')).toHaveLength(0);
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);

    // The same threshold the session body applies to a stalled transport.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_SLOW_LOAD_MS);
    });

    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    expect(findByType(renderer.root, 'SessionReadOnlyFooterPlaceholder')).toHaveLength(0);
    expect(findByType(renderer.root, 'SessionComposerSkeleton')).toHaveLength(0);
  });

  it('keeps the mounted manager when the paused read later resolves an organization', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    queryState.data = null;
    queryState.isPending = true;
    queryState.fetchStatus = 'paused';
    const renderer = await mountRoute();
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    const mountedManager = managers.at(-1)?.manager;
    expect(mountedManager).toBeDefined();

    // Connectivity returns and the read resolves the session's organization.
    // The manager adopts that scope from its own metadata read, so the route
    // must not re-key the provider for it: a re-key would remount the
    // transcript and drop the composer text under it.
    queryState.isPending = false;
    queryState.fetchStatus = 'idle';
    queryState.data = { organization_id: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10' };
    await updateRoute(renderer);

    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    expect(managers).toHaveLength(1);
    expect(managers.at(-1)?.manager).toBe(mountedManager);
    expect(propOf(renderer.root.findByType(AgentSessionProvider), 'organizationId')).toBe(
      '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10'
    );
  });
});

describe('SessionDetailScreen restored scope', () => {
  /** Mounts the route on the restored identity: credentials committed, owner unconfirmed, hint persisted. */
  async function mountRestoredScope(): Promise<TestRenderer.ReactTestRenderer> {
    beginReplacement();
    commitCredentials('A');
    // Credentials restored from storage on a cold start, not freshly signed in:
    // only this state may scope the session from the persisted hint.
    markRestoredAuthenticatedOwner();
    secureStoreMock.getItemAsync.mockResolvedValue('user-A');
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    queryState.data = null;
    queryState.isPending = true;
    queryState.fetchStatus = 'paused';
    const renderer = await mountRoute();
    // Let the persisted-hint read settle so the route mounts the session.
    await act(async () => {
      for (let round = 0; round < 3; round += 1) {
        // eslint-disable-next-line no-await-in-loop -- one macrotask per round lets the keystore read and its state update settle
        await new Promise<void>(resolve => {
          setTimeout(resolve, 0);
        });
      }
    });
    return renderer;
  }

  it.each(['paused', 'fetching'] as const)(
    'keeps the session mounted when the live confirmation matches with metadata %s',
    async fetchStatus => {
      const renderer = await mountRestoredScope();
      expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
      const restoredManager = managers.at(-1)?.manager;
      expect(restoredManager).toBeDefined();

      // The live getMe confirms the same account the hint restored: the resolved
      // scope id is unchanged, so the provider key must not remount the session
      // subtree — the painted transcript, the manager and the composer text all
      // live below this key.
      queryState.fetchStatus = fetchStatus;
      await act(async () => {
        confirmAuthenticatedOwner(getAuthenticatedOwner(), 'user-A');
        await Promise.resolve();
      });

      expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
      expect(findByType(renderer.root, 'SessionSkeletonMessages')).toHaveLength(0);
      expect(managers).toHaveLength(1);
      expect(managers.at(-1)?.manager).toBe(restoredManager);
    }
  );

  it('starts a fresh coordinator when live confirmation enables the metadata query', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    const oldResult = {
      session_id: sessionId,
      associatedPr: { url: 'https://example.test/pull/1', state: 'open' },
    };
    const nextResult = {
      session_id: sessionId,
      associatedPr: { url: 'https://example.test/pull/2', state: 'open' },
    };
    const nextQueryFn = vi.fn().mockResolvedValue(nextResult);
    queryOptionsMock.mockImplementation((input: { session_id: string }) => ({
      queryKey: [['cliSessionsV2', 'getWithRuntimeState'], { input, type: 'query' }],
      queryFn: nextQueryFn,
    }));
    const renderer = await mountRestoredScope();
    const content = findByType(renderer.root, 'SessionDetailContent')[0];
    const listener = vi.fn<(result: unknown) => void>();
    const unsubscribe = (
      propOf(content, 'subscribeSessionMetadata') as (
        callback: (result: unknown) => void
      ) => () => void
    )(listener);
    const oldDeferred = Promise.withResolvers<typeof oldResult>();
    sessionRuntimeStateQueryMock.mockReturnValue(oldDeferred.promise);
    const refreshFromContent = propOf(content, 'refreshSessionMetadata') as () => Promise<unknown>;
    const pendingOld = Promise.resolve(refreshFromContent());
    expect(sessionRuntimeStateQueryMock).toHaveBeenCalledTimes(1);
    expect(nextQueryFn).not.toHaveBeenCalled();

    // Confirmation moves the snapshot from the restored identity (route
    // metadata disabled) to the live account (enabled) without changing the
    // provider key. The new refresh must not share the old in-flight slot or
    // keep listening to the old coordinator, while the mounted listener stays
    // subscribed for the new identity.
    await act(async () => {
      confirmAuthenticatedOwner(getAuthenticatedOwner(), 'user-A');
      await Promise.resolve();
    });
    const nextOptions = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];
    await act(async () => {
      await nextOptions?.onRefresh?.();
      await Promise.resolve();
    });
    expect(nextQueryFn).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(nextResult);

    await act(async () => {
      oldDeferred.resolve(oldResult);
      await pendingOld;
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(nextResult);
    unsubscribe();
  });

  it('remounts the session when the confirmation names a different account than the hint', async () => {
    const renderer = await mountRestoredScope();
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    const restoredManager = managers.at(-1)?.manager;

    // A stale hint restored another account's scope; the confirmed account
    // changes the resolved scope id, so the provider must remount.
    await act(async () => {
      confirmAuthenticatedOwner(getAuthenticatedOwner(), 'user-B');
      await Promise.resolve();
    });

    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    expect(managers).toHaveLength(2);
    expect(managers.at(-1)?.manager).not.toBe(restoredManager);
  });

  it.each(['NOT_FOUND', 'FORBIDDEN', 'UNAUTHORIZED'])(
    'retires a restored session when metadata returns %s after confirmation',
    async code => {
      const renderer = await mountRestoredScope();
      queryState.fetchStatus = 'fetching';
      act(() => {
        confirmAuthenticatedOwner(getAuthenticatedOwner(), 'user-A');
      });
      expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);

      queryState.isPending = false;
      queryState.isError = true;
      queryState.error = { data: { code } };
      await updateRoute(renderer);

      expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
      expect(propOf(findByType(renderer.root, 'QueryError')[0], 'onRetry')).toBeUndefined();
    }
  );

  it('does not mount the previous account restored scope during a direct credential switch', async () => {
    const renderer = await mountRestoredScope();
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    const managersBeforeSwitch = managers.length;

    // A direct switch signs in as B: the new credentials are committed but not
    // yet confirmed, while A's persisted hint and cached transcript are still
    // on the device. The hint must not mount A's scope under B.
    act(() => {
      beginReplacement();
      commitCredentials('B');
    });
    await updateRoute(renderer);

    // B is unconfirmed, so the route holds its pending state: no session
    // subtree (and no manager reading A's scope) is created for the switch.
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
    expect(findByType(renderer.root, 'SessionSkeletonMessages')).toHaveLength(1);
    expect(managers).toHaveLength(managersBeforeSwitch);

    // B's getMe confirms: the session mounts in B's own scope.
    act(() => {
      commitAccount('B');
    });
    await updateRoute(renderer);

    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    expect(transcriptText(renderer, 'RootText')).toBe('Account B root row');
  });
});

describe('SessionDetailScreen valid session-id', () => {
  it('keeps the mounted transcript when a background metadata refresh fails', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    const renderer = await mountRoute();
    const manager = managers.at(-1)?.manager;
    queryState.isError = true;
    queryState.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    await updateRoute(renderer);
    expect(transcriptText(renderer, 'RootText')).toBe('Account A root row');
    expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
    expect(managers.at(-1)?.manager).toBe(manager);
  });

  it.each(['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN'])(
    'keeps the mounted transcript when a background metadata refresh returns %s',
    async code => {
      useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
      const renderer = await mountRoute();
      expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
      const manager = managers.at(-1)?.manager;

      // The metadata read landed during this open: its success timestamp is
      // fresh for the open the rendered-session guard measures from.
      queryState.dataUpdatedAt = Date.now();
      // A denial arriving on a background refresh after the session rendered
      // must not blank the screen: the cached metadata beside the error still
      // scopes the provider, and the transcript stays for the reader.
      queryState.isError = true;
      queryState.error = { data: { code } };
      await updateRoute(renderer);

      expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
      expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
      expect(managers.at(-1)?.manager).toBe(manager);
      expect(transcriptText(renderer, 'RootText')).toBe('Account A root row');
    }
  );

  it('retires a session whose metadata was cached by a previous mount', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    const renderer = await mountRoute();
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);

    // The row in the query cache succeeded on a PREVIOUS mount: its timestamp
    // predates this open, so the rendered-session guard does not arm and the
    // denial retires the screen immediately.
    queryState.dataUpdatedAt = 1;
    queryState.isError = true;
    queryState.error = { data: { code: 'NOT_FOUND' } };
    await updateRoute(renderer);

    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
    expect(propOf(findByType(renderer.root, 'QueryError')[0], 'onRetry')).toBeUndefined();
  });

  it('renders the session content with the parsed session-id and enables the query', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    const renderer = await mountRoute();

    const content = findByType(renderer.root, 'SessionDetailContent');
    expect(content).toHaveLength(1);
    expect(propOf(content[0], 'sessionId')).toBe('ses_12345678901234567890123456');
    expect(findByType(renderer.root, 'InvalidRouteState')).toHaveLength(0);
    expect(queryEnabled()).toBe(true);
    expect(queryInput()).toEqual({ session_id: 'ses_12345678901234567890123456' });
  });

  it('forwards the parsed `at` anchor to the session content', async () => {
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'ses_12345678901234567890123456',
      at: 'msg_42',
    });
    const renderer = await mountRoute();

    const content = findByType(renderer.root, 'SessionDetailContent');
    expect(content).toHaveLength(1);
    expect(propOf(content[0], 'resumeAt')).toBe('msg_42');
  });

  it('opens at the bottom with no anchor when `at` is missing or unusable', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    const renderer = await mountRoute();
    expect(propOf(findByType(renderer.root, 'SessionDetailContent')[0], 'resumeAt')).toBeNull();
  });

  // Owner request item 4 moved the Copy link action off the conversation header
  // and into the context details sheet. The loading header therefore reserves
  // the loaded header's context pill only: it carries no copy control, because
  // the sheet — the copy affordance's home — mounts with SessionDetailContent
  // below. Rendering one here would resurrect the control the request removed
  // and shift the pill at the loading -> loaded swap.
  it('reserves the context pill without a copy control on the loading header', async () => {
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'ses_12345678901234567890123456',
      at: 'msg_42',
    });
    queryState.data = null;
    queryState.isPending = true;
    const renderer = await mountRoute();

    expect(findByType(renderer.root, 'SessionSkeletonMessages')).toHaveLength(1);
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
    const header = renderer.root.findByType(ScreenHeader);
    const metrics = findByType(header, 'SessionContextMetrics');
    expect(metrics).toHaveLength(1);
    expect(propOf(metrics[0], 'loading')).toBe(true);
    // No `onPress`: the context sheet, which owns both copy rows, is not
    // mounted until SessionDetailContent takes over.
    expect(propOf(metrics[0], 'onPress')).toBeUndefined();
    expect(
      findByType(header, 'Pressable').filter(
        node => propOf(node, 'accessibilityLabel') === i18n.t('common.copyLink')
      )
    ).toHaveLength(0);
  });
});

describe('SessionDetailScreen foreground refresh scope', () => {
  const SESSION_ID = 'ses_12345678901234567890123456';
  const metadataKey = [
    ['cliSessionsV2', 'getWithRuntimeState'],
    { input: { session_id: SESSION_ID }, type: 'query' },
  ];
  const rawQueryFn = vi.fn((input: { session_id: string }, _context?: unknown) =>
    sessionRuntimeStateQueryMock({ session_id: input.session_id })
  );

  beforeEach(() => {
    rawQueryFn.mockClear();
    queryOptionsMock.mockImplementation((input: { session_id: string }) => ({
      queryKey: [['cliSessionsV2', 'getWithRuntimeState'], { input, type: 'query' }],
      queryFn: (context: unknown) => rawQueryFn(input, context),
    }));
  });

  it('builds the recovery scope from the session metadata and resolved preference keys', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    await mountRoute();

    // The key is built from the opened session's own input, not a procedure-wide
    // prefix and not the empty-id fallback.
    expect(cliSessionGetWithRuntimeStateQueryKeyMock).toHaveBeenCalledWith({
      session_id: SESSION_ID,
    });
    expect(useRouteForegroundRefreshMock).toHaveBeenCalled();
    const keys = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[0];
    expect(keys).toEqual([metadataKey, [['modelPreferences', 'get'], { type: 'query' }]]);
    // The whole-procedure prefix would refetch every retained `cliSessionsV2`
    // query — the stored `cliSessionsV2.list` pages behind this pushed route.
    expect(keys).not.toContainEqual([['cliSessionsV2']]);
    // The broad preference prefix would refresh unrelated mounted scopes.
    expect(keys).not.toContainEqual([['modelPreferences']]);
  });

  it('coalesces overlapping foreground and content focus refreshes into one request', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    const renderer = await mountRoute();
    const content = findByType(renderer.root, 'SessionDetailContent')[0];
    const listener = vi.fn<(result: unknown) => void>();
    const unsubscribe = (
      propOf(content, 'subscribeSessionMetadata') as (
        callback: (result: unknown) => void
      ) => () => void
    )(listener);
    const refreshFromContent = propOf(content, 'refreshSessionMetadata') as () => Promise<unknown>;
    const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];

    const first = Promise.withResolvers<{ associatedPr: unknown; session_id: string }>();
    sessionRuntimeStateQueryMock.mockReturnValue(first.promise);
    const firstResult = {
      associatedPr: { url: 'https://github.com/acme/repo/pull/42', state: 'open' },
      session_id: SESSION_ID,
    };

    const routeRefresh = Promise.resolve(options?.onRefresh?.());
    const contentRefresh = refreshFromContent();
    expect(sessionRuntimeStateQueryMock).toHaveBeenCalledTimes(1);
    expect(sessionRuntimeStateQueryMock).toHaveBeenCalledWith({ session_id: SESSION_ID });

    await act(async () => {
      first.resolve(firstResult);
      await Promise.all([routeRefresh, contentRefresh]);
    });

    expect(rawQueryFn).toHaveBeenCalledTimes(1);
    expect(rawQueryFn).toHaveBeenCalledWith(
      { session_id: SESSION_ID },
      expect.objectContaining({
        queryKey: metadataKey,
        meta: { source: 'test-query-client' },
      })
    );
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(firstResult);
    expect(queryClientMock.fetchQuery).toHaveBeenCalledTimes(1);
    const fetchOptions = queryClientMock.fetchQuery.mock.calls[0]?.[0];
    expect(fetchOptions?.queryKey).toEqual(metadataKey);
    expect(fetchOptions?.staleTime).toBeUndefined();
    expect(fetchOptions?.retry).toBe(false);
    expect(fetchOptions?.queryFn).toBeTypeOf('function');
    expect(await queryClientMock.fetchQuery.mock.results[0]?.value).toEqual(firstResult);
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
    expect(queryClientMock.refetchQueries).toHaveBeenCalledWith(
      {
        queryKey: [['modelPreferences', 'get'], { type: 'query' }],
        exact: true,
        type: 'active',
        stale: true,
      },
      { cancelRefetch: false }
    );
    expect(queryClientMock.refetchQueries).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: [['modelPreferences']] }),
      expect.anything()
    );
    expect(queryClientMock.refetchQueries).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: metadataKey }),
      expect.anything()
    );
    expect(modelPreferencesGetQueryKeyMock).toHaveBeenCalledWith(undefined);

    // A later return while the cached metadata is still fresh leaves both the
    // metadata and preference queries untouched.
    await act(async () => {
      await options?.onRefresh?.();
      await Promise.resolve();
    });
    expect(sessionRuntimeStateQueryMock).toHaveBeenCalledTimes(1);
    expect(rawQueryFn).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);

    // Once the metadata entry is stale, the next return issues exactly one
    // fresh request.
    const secondResult = { associatedPr: null, session_id: SESSION_ID };
    sessionRuntimeStateQueryMock.mockResolvedValue(secondResult);
    queryOptionsMock.mockImplementation((input: { session_id: string }) => ({
      queryKey: [['cliSessionsV2', 'getWithRuntimeState'], { input, type: 'query' }],
      staleTime: 0,
      queryFn: (context: unknown) => rawQueryFn(input, context),
    }));
    await updateRoute(renderer);
    const staleOptions = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];
    await act(async () => {
      await staleOptions?.onRefresh?.();
      await Promise.resolve();
    });
    expect(sessionRuntimeStateQueryMock).toHaveBeenCalledTimes(2);
    expect(rawQueryFn).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenLastCalledWith(secondResult);
    unsubscribe();
  });

  it('lets content force a metadata refresh while foreground refresh honors staleTime', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    const renderer = await mountRoute();
    const content = findByType(renderer.root, 'SessionDetailContent')[0];
    const refreshFromContent = propOf(content, 'refreshSessionMetadata') as (options?: {
      staleTime?: number;
    }) => Promise<unknown>;
    const firstResult = {
      associatedPr: { url: 'https://github.com/acme/repo/pull/42', state: 'open' },
      session_id: SESSION_ID,
    };
    const secondResult = { associatedPr: null, session_id: SESSION_ID };
    sessionRuntimeStateQueryMock.mockResolvedValueOnce(firstResult).mockResolvedValue(secondResult);

    await act(async () => {
      expect(await refreshFromContent({ staleTime: 0 })).toEqual(firstResult);
    });
    expect(rawQueryFn).toHaveBeenCalledTimes(1);

    // A foreground refresh while the cached entry is fresh stays cache-only.
    const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];
    await act(async () => {
      await options?.onRefresh?.();
      await Promise.resolve();
    });
    expect(rawQueryFn).toHaveBeenCalledTimes(1);

    // The content's pending-review follow-up bypasses the freshness gate.
    await act(async () => {
      expect(await refreshFromContent({ staleTime: 0 })).toEqual(secondResult);
    });
    expect(rawQueryFn).toHaveBeenCalledTimes(2);

    // A later foreground refresh still honors the default freshness window.
    await act(async () => {
      await options?.onRefresh?.();
      await Promise.resolve();
    });
    expect(rawQueryFn).toHaveBeenCalledTimes(2);
  });

  it('refreshes only the resolved organization preference query', async () => {
    const organizationId = organizations[0]?.organizationId ?? 'org-a';
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    queryState.data = { session_id: SESSION_ID, organization_id: organizationId };
    await mountRoute();

    const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];
    await act(async () => {
      await options?.onRefresh?.();
      await Promise.resolve();
    });

    expect(modelPreferencesGetQueryKeyMock).toHaveBeenCalledWith({ organizationId });
    const expectedPreferencesKey = [
      ['modelPreferences', 'get'],
      { input: { organizationId }, type: 'query' },
    ];
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
    expect(queryClientMock.refetchQueries).toHaveBeenCalledWith(
      {
        queryKey: expectedPreferencesKey,
        exact: true,
        type: 'active',
        stale: true,
      },
      { cancelRefetch: false }
    );
    expect(queryClientMock.refetchQueries).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: [['modelPreferences']] }),
      expect.anything()
    );
    expect(queryClientMock.refetchQueries).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: [['modelPreferences', 'get'], { type: 'query' }] }),
      expect.anything()
    );
    expect(queryClientMock.refetchQueries).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: metadataKey }),
      expect.anything()
    );
    expect(queryClientMock.fetchQuery).toHaveBeenCalledTimes(1);
    expect(rawQueryFn).toHaveBeenCalledTimes(1);
  });

  it('keeps refresh available on explicit organization routes', async () => {
    const organizationId = organizations[0]?.organizationId ?? 'org-a';
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': SESSION_ID,
      organizationId,
    });
    const renderer = await mountRoute();
    const content = findByType(renderer.root, 'SessionDetailContent')[0];
    const listener = vi.fn<(result: unknown) => void>();
    const unsubscribe = (
      propOf(content, 'subscribeSessionMetadata') as (
        callback: (result: unknown) => void
      ) => () => void
    )(listener);
    const result = {
      associatedPr: { url: 'https://github.com/acme/repo/pull/7' },
      session_id: SESSION_ID,
    };
    sessionRuntimeStateQueryMock.mockResolvedValue(result);
    const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];

    await act(async () => {
      await options?.onRefresh?.();
      await Promise.resolve();
    });

    // The route-level metadata read is disabled on explicit organization
    // routes, so the refresh still reaches the session runtime state and the
    // mounted content listener without writing a personal metadata cache row.
    expect(sessionRuntimeStateQueryMock).toHaveBeenCalledTimes(1);
    expect(rawQueryFn).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledWith(result);
    expect(queryClientMock.fetchQuery).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
    expect(queryClientMock.refetchQueries).toHaveBeenCalledWith(
      {
        queryKey: [['modelPreferences', 'get'], { input: { organizationId }, type: 'query' }],
        exact: true,
        type: 'active',
        stale: true,
      },
      { cancelRefetch: false }
    );
    unsubscribe();
  });

  it('keeps the session rendered when a foreground refresh rejects', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    queryState.data = { session_id: SESSION_ID, organization_id: null };
    queryState.dataUpdatedAt = Date.now();
    const renderer = await mountRoute();
    const content = findByType(renderer.root, 'SessionDetailContent')[0];
    const listener = vi.fn<(result: unknown) => void>();
    const unsubscribe = (
      propOf(content, 'subscribeSessionMetadata') as (
        callback: (result: unknown) => void
      ) => () => void
    )(listener);
    sessionRuntimeStateQueryMock.mockRejectedValue(new Error('offline'));
    const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];

    // A failed refresh must not reject out of the route lifecycle event or
    // blank the session that is already on screen.
    await expect(options?.onRefresh?.()).resolves.toBeUndefined();

    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    expect(listener).not.toHaveBeenCalled();
    expect(queryClientMock.fetchQuery).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('keeps metadata refresh available before the session content mounts', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    queryState.data = null;
    queryState.isPending = true;
    queryState.fetchStatus = 'fetching';
    const renderer = await mountRoute();

    expect(findByType(renderer.root, 'SessionSkeletonMessages')).toHaveLength(1);
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
    const result = { associatedPr: null, session_id: SESSION_ID };
    sessionRuntimeStateQueryMock.mockResolvedValue(result);
    const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];

    await act(async () => {
      await options?.onRefresh?.();
      await Promise.resolve();
    });

    expect(queryClientMock.fetchQuery).toHaveBeenCalledTimes(1);
    expect(sessionRuntimeStateQueryMock).toHaveBeenCalledTimes(1);
    // The session scope is unresolved, so there is no preference query to
    // refresh yet.
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
    expect(queryClientMock.refetchQueries).not.toHaveBeenCalled();
  });

  it('leaves fresh active preference scopes untouched under real query matching', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    queryState.data = { session_id: SESSION_ID, organization_id: null };
    const organizationId =
      organizations[0]?.organizationId ?? '00000000-0000-4000-8000-000000000001';
    const personalPreferenceKey = [['modelPreferences', 'get'], { type: 'query' }];
    const organizationPreferenceKey = [
      ['modelPreferences', 'get'],
      { input: { organizationId }, type: 'query' },
    ];
    const personalFetch = vi.fn(() => Promise.resolve('personal preferences'));
    const organizationFetch = vi.fn(() => Promise.resolve('organization preferences'));
    const realClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } },
    });
    realClient.setQueryData(personalPreferenceKey, 'cached personal preferences');
    realClient.setQueryData(organizationPreferenceKey, 'cached organization preferences');
    const personalObserver = new QueryObserver(realClient, {
      queryKey: personalPreferenceKey,
      queryFn: personalFetch,
      staleTime: Infinity,
    });
    const organizationObserver = new QueryObserver(realClient, {
      queryKey: organizationPreferenceKey,
      queryFn: organizationFetch,
      staleTime: Infinity,
    });
    const unsubscribePersonal = personalObserver.subscribe(() => undefined);
    const unsubscribeOrganization = organizationObserver.subscribe(() => undefined);
    onTestFinished(() => {
      unsubscribePersonal();
      unsubscribeOrganization();
      realClient.clear();
    });
    queryClientMock.refetchQueries.mockImplementation(
      (
        filters: Parameters<QueryClient['refetchQueries']>[0],
        options: Parameters<QueryClient['refetchQueries']>[1]
      ) => realClient.refetchQueries(filters, options)
    );
    await mountRoute();
    const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];

    await act(async () => {
      await options?.onRefresh?.();
      await Promise.all(
        queryClientMock.refetchQueries.mock.results.map(result => result.value as Promise<void>)
      );
    });

    expect(queryClientMock.refetchQueries).toHaveBeenCalledWith(
      {
        queryKey: personalPreferenceKey,
        exact: true,
        type: 'active',
        stale: true,
      },
      { cancelRefetch: false }
    );
    expect(personalFetch).not.toHaveBeenCalled();
    expect(organizationFetch).not.toHaveBeenCalled();
    expect(realClient.getQueryState(personalPreferenceKey)?.isInvalidated).not.toBe(true);
  });

  it('refreshes an invalidated active preference scope under real query matching', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    queryState.data = { session_id: SESSION_ID, organization_id: null };
    const organizationId =
      organizations[0]?.organizationId ?? '00000000-0000-4000-8000-000000000001';
    const personalPreferenceKey = [['modelPreferences', 'get'], { type: 'query' }];
    const organizationPreferenceKey = [
      ['modelPreferences', 'get'],
      { input: { organizationId }, type: 'query' },
    ];
    const personalFetch = vi.fn(() => Promise.resolve('personal preferences'));
    const organizationFetch = vi.fn(() => Promise.resolve('organization preferences'));
    const realClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } },
    });
    realClient.setQueryData(personalPreferenceKey, 'cached personal preferences');
    realClient.setQueryData(organizationPreferenceKey, 'cached organization preferences');
    const personalObserver = new QueryObserver(realClient, {
      queryKey: personalPreferenceKey,
      queryFn: personalFetch,
      staleTime: Infinity,
    });
    const organizationObserver = new QueryObserver(realClient, {
      queryKey: organizationPreferenceKey,
      queryFn: organizationFetch,
      staleTime: Infinity,
    });
    const unsubscribePersonal = personalObserver.subscribe(() => undefined);
    const unsubscribeOrganization = organizationObserver.subscribe(() => undefined);
    onTestFinished(() => {
      unsubscribePersonal();
      unsubscribeOrganization();
      realClient.clear();
    });
    await realClient.invalidateQueries({
      queryKey: personalPreferenceKey,
      exact: true,
      refetchType: 'none',
    });
    queryClientMock.refetchQueries.mockImplementation(
      (
        filters: Parameters<QueryClient['refetchQueries']>[0],
        options: Parameters<QueryClient['refetchQueries']>[1]
      ) => realClient.refetchQueries(filters, options)
    );
    await mountRoute();
    const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];

    await act(async () => {
      await options?.onRefresh?.();
      await Promise.all(
        queryClientMock.refetchQueries.mock.results.map(result => result.value as Promise<void>)
      );
    });

    expect(personalFetch).toHaveBeenCalledTimes(1);
    expect(organizationFetch).not.toHaveBeenCalled();
  });

  it('fences a late refresh result after the account switches on the same route', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    queryState.data = { session_id: SESSION_ID, organization_id: null };
    const renderer = await mountRoute();
    const firstContent = findByType(renderer.root, 'SessionDetailContent')[0];
    const firstListener = vi.fn<(result: unknown) => void>();
    const unsubscribeFirst = (
      propOf(firstContent, 'subscribeSessionMetadata') as (
        callback: (result: unknown) => void
      ) => () => void
    )(firstListener);
    const firstRefresh = Promise.withResolvers<{ associatedPr: null; session_id: string }>();
    sessionRuntimeStateQueryMock.mockReturnValue(firstRefresh.promise);
    const firstOptions = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];
    const pendingFirst = Promise.resolve(firstOptions?.onRefresh?.());
    expect(sessionRuntimeStateQueryMock).toHaveBeenCalledTimes(1);
    expect(queryClientMock.fetchQuery).toHaveBeenCalledTimes(1);
    const firstQueryHash = queryClientMock.fetchQuery.mock.calls[0]?.[0].queryHash;

    act(beginReplacement);
    await updateRoute(renderer);
    act(() => {
      commitAccount('B');
    });
    await updateRoute(renderer);
    queryState.data = { session_id: SESSION_ID, organization_id: null };
    await updateRoute(renderer);
    const secondContent = findByType(renderer.root, 'SessionDetailContent')[0];
    const secondListener = vi.fn<(result: unknown) => void>();
    const unsubscribeSecond = (
      propOf(secondContent, 'subscribeSessionMetadata') as (
        callback: (result: unknown) => void
      ) => () => void
    )(secondListener);
    const secondResult = { associatedPr: null, session_id: SESSION_ID };
    sessionRuntimeStateQueryMock.mockResolvedValue(secondResult);

    await act(async () => {
      firstRefresh.resolve({ associatedPr: null, session_id: SESSION_ID });
      await pendingFirst;
    });
    expect(firstListener).not.toHaveBeenCalled();
    expect(secondListener).not.toHaveBeenCalled();
    expect(queryClientMock.fetchQuery).toHaveBeenCalledTimes(1);

    const secondOptions = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];
    await act(async () => {
      await secondOptions?.onRefresh?.();
      await Promise.resolve();
    });
    expect(sessionRuntimeStateQueryMock).toHaveBeenCalledTimes(2);
    expect(secondListener).toHaveBeenCalledWith(secondResult);
    expect(queryClientMock.fetchQuery).toHaveBeenCalledTimes(2);
    const secondQueryHash = queryClientMock.fetchQuery.mock.calls[1]?.[0].queryHash;
    expect(secondQueryHash).not.toBe(firstQueryHash);
    unsubscribeFirst();
    unsubscribeSecond();
  });

  it('uses the latest metadata query options for a refresh on the same identity', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': SESSION_ID });
    const firstQueryFn = vi.fn().mockResolvedValue({
      session_id: SESSION_ID,
      associatedPr: null,
    });
    const nextQueryFn = vi.fn().mockResolvedValue({
      session_id: SESSION_ID,
      associatedPr: null,
    });
    queryOptionsMock.mockImplementation((input: { session_id: string }) => ({
      queryKey: [['cliSessionsV2', 'getWithRuntimeState'], { input, type: 'query' }],
      queryFn: firstQueryFn,
    }));
    const renderer = await mountRoute();
    const content = findByType(renderer.root, 'SessionDetailContent')[0];
    const listener = vi.fn<(result: unknown) => void>();
    const unsubscribe = (
      propOf(content, 'subscribeSessionMetadata') as (
        callback: (result: unknown) => void
      ) => () => void
    )(listener);

    // Re-render the same session/owner identity with a fresh query options
    // closure; the next refresh must use it rather than the snapshot's old one.
    queryOptionsMock.mockImplementation((input: { session_id: string }) => ({
      queryKey: [['cliSessionsV2', 'getWithRuntimeState'], { input, type: 'query' }],
      queryFn: nextQueryFn,
    }));
    await updateRoute(renderer);
    const nextResult = { session_id: SESSION_ID, associatedPr: null };
    nextQueryFn.mockResolvedValue(nextResult);
    const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];

    await act(async () => {
      await options?.onRefresh?.();
      await Promise.resolve();
    });

    expect(firstQueryFn).not.toHaveBeenCalled();
    expect(nextQueryFn).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(nextResult);
    unsubscribe();
  });

  it('keeps a resuming metadata query bound to the session it started for', async () => {
    const firstSessionId = 'ses_12345678901234567890123456';
    const nextSessionId = 'ses_12345678901234567890123457';
    const firstQueryFn = vi.fn().mockResolvedValue({
      session_id: firstSessionId,
      associatedPr: null,
    });
    const nextQueryFn = vi.fn().mockResolvedValue({
      session_id: nextSessionId,
      associatedPr: null,
    });
    queryOptionsMock.mockImplementation((input: { session_id: string }) => ({
      queryKey: [['cliSessionsV2', 'getWithRuntimeState'], { input, type: 'query' }],
      queryFn: input.session_id === firstSessionId ? firstQueryFn : nextQueryFn,
    }));
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': firstSessionId });
    queryState.data = { session_id: firstSessionId, organization_id: null };
    const renderer = await mountRoute();
    const oldQueryFn = metadataQueryOptions()?.queryFn;
    expect(oldQueryFn).toBeTypeOf('function');

    // Reuse the route instance for the next session. An older session's query
    // can still resume or retry after this identity switch.
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': nextSessionId });
    queryState.data = { session_id: nextSessionId, organization_id: null };
    await updateRoute(renderer);
    const content = findByType(renderer.root, 'SessionDetailContent')[0];
    const listener = vi.fn<(result: unknown) => void>();
    const unsubscribe = (
      propOf(content, 'subscribeSessionMetadata') as (
        callback: (result: unknown) => void
      ) => () => void
    )(listener);
    firstQueryFn.mockClear();
    nextQueryFn.mockClear();

    let resumedResult: unknown = undefined;
    await act(async () => {
      resumedResult = await oldQueryFn?.();
    });

    expect(firstQueryFn).toHaveBeenCalledTimes(1);
    expect(nextQueryFn).not.toHaveBeenCalled();
    // The overridden query options stand in for `getWithRuntimeState`, so the
    // tRPC fallback path must not also fire for the resumed query.
    expect(sessionRuntimeStateQueryMock).not.toHaveBeenCalled();
    expect(resumedResult).toEqual({ session_id: firstSessionId, associatedPr: null });
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('forwards the route metadata to the session provider on personal routes', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': sessionId });
    queryState.data = { session_id: sessionId };
    queryState.dataUpdatedAt = Date.now();
    await mountRoute();

    expect(createMobileManagerMock).toHaveBeenCalled();
    const options = createMobileManagerMock.mock.calls.at(-1)?.[0] as
      | { initialCatalogSession?: unknown }
      | undefined;
    expect(options).toBeDefined();
    expect(options?.initialCatalogSession).toMatchObject({
      sessionId,
      row: { session_id: sessionId },
      updatedAt: queryState.dataUpdatedAt,
    });
  });

  it('omits initial session metadata on explicit organization routes', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': sessionId,
      organizationId: '00000000-0000-4000-8000-000000000001',
    });
    queryState.data = { session_id: sessionId };
    queryState.dataUpdatedAt = Date.now();
    await mountRoute();

    expect(createMobileManagerMock).toHaveBeenCalled();
    const options = createMobileManagerMock.mock.calls.at(-1)?.[0] as
      | { initialCatalogSession?: unknown }
      | undefined;
    expect(options).toBeDefined();
    expect(options?.initialCatalogSession).toBeUndefined();
  });

  it('omits initial session metadata when the cached read has no fresh timestamp', async () => {
    const sessionId = 'ses_12345678901234567890123456';
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': sessionId });
    queryState.data = { session_id: sessionId };
    queryState.dataUpdatedAt = 0;
    await mountRoute();

    expect(createMobileManagerMock).toHaveBeenCalled();
    const options = createMobileManagerMock.mock.calls.at(-1)?.[0] as
      | { initialCatalogSession?: unknown }
      | undefined;
    expect(options).toBeDefined();
    expect(options?.initialCatalogSession).toBeUndefined();
  });
});

describe('SessionDetailScreen metadata retry', () => {
  type Retry = (failureCount: number, error: unknown) => boolean;

  function setSessionParam(params: { spawned?: string; cloned?: string } = {}): void {
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'ses_12345678901234567890123456',
      ...params,
    });
  }

  function retryOption(): Retry {
    const options: unknown = queryOptionsMock.mock.calls[0]?.[1];
    if (typeof options !== 'object' || options === null || !('retry' in options)) {
      throw new Error('the route passed no retry to the metadata read');
    }
    const { retry } = options;
    if (typeof retry !== 'function') {
      throw new TypeError('the metadata retry is not a function');
    }
    return (failureCount, error) => Boolean(Reflect.apply(retry, undefined, [failureCount, error]));
  }

  it.each([{ spawned: '1' }, { cloned: '1' }])(
    'repeats an unsettled NOT_FOUND for a pending-ingest open',
    async params => {
      setSessionParam(params);
      await mountRoute();

      expect(retryOption()(0, { data: { code: 'NOT_FOUND' } })).toBe(true);
    }
  );

  it('does not repeat NOT_FOUND for an open without a pending ingest', async () => {
    setSessionParam();
    await mountRoute();

    expect(retryOption()(0, { data: { code: 'NOT_FOUND' } })).toBe(false);
  });

  it.each([{}, { spawned: '1' }, { cloned: '1' }])(
    'does not repeat an access denial, so the account boundary stays immediate',
    async params => {
      setSessionParam(params);
      await mountRoute();
      const retry = retryOption();

      expect(retry(0, { data: { code: 'UNAUTHORIZED' } })).toBe(false);
      expect(retry(0, { data: { code: 'FORBIDDEN' } })).toBe(false);
    }
  );

  it.each([{}, { spawned: '1' }, { cloned: '1' }])(
    'issues at most one lookup on a foreground metadata refresh without sharing the pending-ingest retry budget',
    async params => {
      setSessionParam(params);
      await mountRoute();
      sessionRuntimeStateQueryMock.mockRejectedValue({ data: { code: 'NOT_FOUND' } });
      const options = useRouteForegroundRefreshMock.mock.calls.at(-1)?.[1];

      await act(async () => {
        await options?.onRefresh?.();
        await Promise.resolve();
      });

      const fetchOptions = queryClientMock.fetchQuery.mock.calls.at(-1)?.[0];
      expect(fetchOptions?.retry).toBe(false);
      expect(sessionRuntimeStateQueryMock).toHaveBeenCalledTimes(1);
    }
  );
});

function transcriptPage(sessionId: KiloSessionId, messageId: string, text: string) {
  return {
    kind: 'success',
    info: {
      id: sessionId,
      ...(sessionId === CHILD_ID ? { parentID: 'ses_12345678901234567890123456' } : {}),
    },
    messages: [
      {
        info: stubUserMessage({ id: messageId, sessionID: sessionId }),
        parts: [
          stubTextPart({
            id: `part-${messageId}`,
            sessionID: sessionId,
            messageID: messageId,
            text,
          }),
        ],
      },
    ],
    nextCursor: null,
    omittedItemCount: 0,
  } satisfies SessionSnapshotPageOutcome;
}

function childPage(messageId: string, text: string, nextCursor: string | null = null) {
  return { ...transcriptPage(CHILD_ID, messageId, text), nextCursor };
}

function transcriptText(renderer: TestRenderer.ReactTestRenderer, type = 'Text'): string {
  if (renderer.toJSON() === null) {
    return '';
  }
  const headerText = new Set(
    renderer.root.findAllByType(ScreenHeader).flatMap(header => findByType(header, type))
  );
  return findByType(renderer.root, type)
    .filter(node => !headerText.has(node))
    .flatMap(node => node.children.filter(child => typeof child === 'string'))
    .join('\n');
}

function childIds({ store, manager }: ManagerProbe): string[] {
  return store
    .get(manager.atoms.childMessages)(CHILD_ID)
    .map(message => message.info.id);
}

async function startChildPage(pageKind: 'first' | 'older') {
  useLocalSearchParamsMock.mockReturnValue({
    'session-id': 'ses_12345678901234567890123456',
    organizationId: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
  });
  const renderer = await mountRoute();
  const current = managers.at(-1);
  if (!current) {
    throw new Error('route did not create a manager');
  }
  // The rendered detail effect, not this helper, must initialize the manager.
  expect(transcriptText(renderer, 'RootText')).toBe('Account A root row');

  if (pageKind === 'older') {
    childPageMock.mockResolvedValueOnce(
      childPage('msg-account-a-cached', 'Account A cached row', 'older-cursor')
    );
    await act(async () => {
      await current.manager.hydrateChildSession(CHILD_ID);
    });
    expect(transcriptText(renderer)).toContain('Account A cached row');
  }

  const deferred = Promise.withResolvers<SessionSnapshotPageOutcome | null>();
  childPageMock.mockReturnValueOnce(deferred.promise);
  const pending: { request?: Promise<void> } = {};
  act(() => {
    pending.request =
      pageKind === 'first'
        ? current.manager.hydrateChildSession(CHILD_ID)
        : current.manager.loadOlderChildMessages(CHILD_ID);
  });
  if (!pending.request) {
    throw new Error('child request did not start');
  }
  expect(childPageMock).toHaveBeenLastCalledWith(
    CHILD_ID,
    pageKind === 'first' ? {} : { cursor: 'older-cursor' }
  );
  return { renderer, current, request: pending.request, resolvePage: deferred.resolve };
}

// Exercise the real provider, manager, child replay, and Jotai storage with
// controlled auth snapshots, network results, and a native transcript renderer stub.
describe.each(['first', 'older'] as const)('SessionDetailScreen %s child-page scope', pageKind => {
  it.each([
    {
      transition: 'root replacement',
      change: () => {
        useLocalSearchParamsMock.mockReturnValue({
          'session-id': 'ses_12345678901234567890123457',
          organizationId: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
        });
      },
    },
    {
      transition: 'context replacement',
      change: () => {
        useLocalSearchParamsMock.mockReturnValue({
          'session-id': 'ses_12345678901234567890123456',
          organizationId: '7c1e4b2d-5a3f-4e8c-b9d6-1f2a3b4c5d6e',
        });
      },
    },
    {
      transition: 'account replacement before credential publication',
      change: () => {
        beginReplacement();
      },
    },
    {
      transition: 'account replacement after credential publication',
      change: () => {
        beginReplacement();
        commitAccount('B');
      },
    },
    {
      transition: 'logout before credential cleanup',
      change: () => {
        authState.isSigningOut = true;
        setSignOutActive(true);
        beginAuthenticatedOwner();
      },
    },
  ])('rejects deferred rows after $transition', async ({ change }) => {
    const { renderer, current, request, resolvePage } = await startChildPage(pageKind);
    act(change);
    await updateRoute(renderer);
    await act(async () => {
      resolvePage(childPage('msg-account-a-late', 'Account A late row'));
      await request;
    });

    // Keep both observations even when one fails: hidden content is not retired storage.
    expect.soft(childIds(current)).not.toContain('msg-account-a-late');
    expect.soft(transcriptText(renderer)).not.toContain('Account A');
  });

  it('keeps valid rows and accepts deferred rows during ordinary token refresh', async () => {
    const { renderer, current, request, resolvePage } = await startChildPage(pageKind);
    authState.token = 'account-a-refreshed-token';
    await updateRoute(renderer);
    await act(async () => {
      resolvePage(childPage('msg-account-a-late', 'Account A late row'));
      await request;
    });

    expect(transcriptText(renderer)).toContain('Account A late row');
    expect(childIds(current)).toContain('msg-account-a-late');
    if (pageKind === 'older') {
      expect(transcriptText(renderer)).toContain('Account A cached row');
    }
  });
});

describe.each(['first', 'older'] as const)(
  'SessionDetailScreen %s replacement sequence',
  pageKind => {
    it('retires the manager synchronously before React can unmount its route', async () => {
      const { renderer, current, request, resolvePage } = await startChildPage(pageKind);
      await act(async () => {
        beginReplacement();
        // Root rows exist in both cases, so this fails if retirement waits for React cleanup.
        expect(current.store.get(current.manager.atoms.messagesList)).toEqual([]);
        expect(childIds(current)).toEqual([]);
        resolvePage(childPage('msg-account-a-late', 'Account A late row'));
        await request;
      });

      expect(childIds(current)).toEqual([]);
      expect(transcriptText(renderer)).toBe('');
    });

    it('retires the old owner while pending and initializes the committed successor', async () => {
      const { renderer, current, request, resolvePage } = await startChildPage(pageKind);
      const startedRequests = rootRequests.length;

      // Pending ownership publishes while credential persistence still holds account A.
      act(beginReplacement);
      await updateRoute(renderer);
      expect.soft(transcriptText(renderer, 'RootText')).not.toContain('Account A');
      expect.soft(transcriptText(renderer)).not.toContain('Account A');
      expect.soft(rootRequests.slice(startedRequests)).toEqual([]);

      await act(async () => {
        resolvePage(childPage('msg-account-a-late', 'Account A late row'));
        await request;
      });
      expect.soft(childIds(current)).toEqual([]);
      expect.soft(transcriptText(renderer)).not.toContain('Account A');

      // A current getMe response confirms the committed credentials.
      act(() => {
        commitAccount('B');
      });
      await updateRoute(renderer);
      expect.soft(transcriptText(renderer, 'RootText')).toBe('Account B root row');

      const successor = managers.at(-1);
      if (successor && renderer.toJSON() !== null) {
        childPageMock.mockResolvedValueOnce(
          childPage('msg-account-b-current', 'Account B current row')
        );
        await act(async () => {
          await successor.manager.hydrateChildSession(CHILD_ID);
        });
      }
      expect.soft(childIds(current)).toEqual([]);
      expect.soft(transcriptText(renderer)).toBe('Account B current row');

      authState.token = 'account-b-refreshed-token';
      await updateRoute(renderer);
      expect.soft(transcriptText(renderer, 'RootText')).toBe('Account B root row');
      expect.soft(transcriptText(renderer)).toBe('Account B current row');
    });
  }
);

describe('SessionDetailScreen owner-scoped metadata and recovery', () => {
  it('does not initialize a successor from the previous account metadata cache', async () => {
    const actual = await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
    useQueryMock.mockImplementation(actual.useQuery);
    const metadata = Promise.withResolvers<{ organization_id: string }>();
    queryOptionsMock.mockImplementation(() => ({
      queryKey: [['cliSessionsV2', 'getWithRuntimeState']],
      queryFn: async () => {
        const account = requestAccount;
        await Promise.resolve();
        return account === 'A'
          ? { organization_id: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10' }
          : metadata.promise;
      },
    }));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    vi.useFakeTimers();
    onTestFinished(() => {
      client.clear();
      vi.useRealTimers();
    });
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    const tree = createElement(QueryClientProvider, { client }, createElement(SessionDetailScreen));
    const renderer = await mountRoute(tree);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(transcriptText(renderer, 'RootText')).toBe('Account A root row');
    const requestsBeforeReplacement = rootRequests.length;

    await act(async () => {
      beginReplacement();
      commitAccount('B');
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(transcriptText(renderer, 'RootText')).toBe('');
    expect(rootRequests.slice(requestsBeforeReplacement)).toEqual([]);

    await act(async () => {
      metadata.resolve({ organization_id: '7c1e4b2d-5a3f-4e8c-b9d6-1f2a3b4c5d6e' });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(transcriptText(renderer, 'RootText')).toBe('Account B root row');
  });

  it('waits for current identity after credentials commit on a fresh mount', async () => {
    beginReplacement();
    requestAccount = 'B';
    authState.token = 'account-b-token';
    authState.isSigningOut = false;
    setSignOutActive(false);
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'ses_12345678901234567890123456',
      organizationId: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
    });
    const renderer = await mountRoute();
    expect(rootRequests).toEqual([]);
    expect(transcriptText(renderer, 'RootText')).toBe('');

    act(() => {
      commitAccount('B');
    });
    await updateRoute(renderer);
    expect(transcriptText(renderer, 'RootText')).toBe('Account B root row');
  });

  it('mounts the session for a temporary metadata failure so the cached transcript can paint', async () => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    queryState.data = null;
    queryState.isError = true;
    queryState.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const renderer = await mountRoute();

    // A failed metadata refresh must not replace a session the device can still
    // show from its persisted transcript: the route hands off to the session,
    // which reads the cached page first and owns the retryable failure.
    expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
  });

  it.each([
    { code: 'NOT_FOUND', variant: 'not-found' },
    { code: 'UNAUTHORIZED', variant: 'permission' },
  ])('keeps $code terminal with no retry action', async ({ code, variant }) => {
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    // First-load denial: no cached metadata beside the error (the
    // background-refetch denial with cached data keeps the session mounted —
    // see the mounted-transcript suite above).
    queryState.data = null;
    queryState.isError = true;
    queryState.error = { data: { code } };
    const renderer = await mountRoute();
    const error = findByType(renderer.root, 'QueryError')[0];

    expect(propOf(error, 'variant')).toBe(variant);
    expect(propOf(error, 'onRetry')).toBeUndefined();
    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
    // The exit is the header's back chevron: the terminal body repeats no way
    // out, and a permanent denial has no action to draw at all.
    expect(findByType(renderer.root, 'Button')).toHaveLength(0);
    expect(propOf(error, 'action')).toBeUndefined();
  });
});

describe('SessionDetailScreen fresh authentication scope', () => {
  // Fresh mounts now consume the producer's pending/confirmed association, not token history.
  it('starts no old-account work when first mounted during pending replacement', async () => {
    beginReplacement();
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'ses_12345678901234567890123456',
      organizationId: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
    });
    const renderer = await mountRoute();

    expect.soft(rootRequests).toEqual([]);
    expect.soft(transcriptText(renderer, 'RootText')).toBe('');
    expect.soft(transcriptText(renderer)).toBe('');

    act(() => {
      commitAccount('B');
    });
    await updateRoute(renderer);
    expect.soft(transcriptText(renderer, 'RootText')).toBe('Account B root row');
  });

  it('initializes current-account rows on a fresh mount and route re-entry', async () => {
    beginReplacement();
    commitAccount('A');
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'ses_12345678901234567890123456',
      organizationId: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
    });
    const renderer = await mountRoute();
    expect(transcriptText(renderer, 'RootText')).toBe('Account A root row');
    const previous = managers.at(-1);
    if (!previous) {
      throw new Error('route did not create a manager');
    }
    act(() => {
      renderer.unmount();
    });
    expect(previous.store.get(previous.manager.atoms.messagesList)).toEqual([]);

    const reentered = await mountRoute();
    expect(transcriptText(reentered, 'RootText')).toBe('Account A root row');
  });
});

function retryControl(renderer: TestRenderer.ReactTestRenderer) {
  const retry = findByType(renderer.root, 'Pressable').find(
    node => propOf(node, 'accessibilityLabel') === 'Retry'
  );
  if (!retry) {
    throw new Error('confirmation Retry is missing');
  }
  return retry;
}

function pressControl(control: TestRenderer.ReactTestInstance | undefined) {
  const onPress = propOf(control, 'onPress') as (() => void) | undefined;
  if (!onPress) {
    throw new Error('route control is not operable');
  }
  onPress();
}

describe.each([true, false])('SessionDetailScreen header return with history=%s', hasHistory => {
  it.each([
    { state: 'pending identity', source: 'identity', code: undefined },
    { state: 'retryable identity failure', source: 'identity', code: 'INTERNAL_SERVER_ERROR' },
    { state: 'pending metadata', source: 'metadata', code: undefined },
    { state: 'terminal missing session', source: 'metadata', code: 'NOT_FOUND' },
    { state: 'terminal access denial', source: 'metadata', code: 'UNAUTHORIZED' },
  ] as const)('leaves $state without admitting session data', async ({ source, code }) => {
    if (hasHistory) {
      navigationRoutes.unshift('previous-screen');
    }
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
    if (source === 'identity') {
      beginReplacement();
      commitCredentials('B');
      if (code) {
        confirmationRequests.getMe.mockRejectedValueOnce(new Error('offline'));
      }
    } else {
      queryState.data = null;
      queryState.isPending = code === undefined;
      queryState.isError = code !== undefined;
      queryState.error = code ? { data: { code } } : null;
    }
    const renderer = await mountRoute();
    expect(findByType(renderer.root, code ? 'QueryError' : 'SessionSkeletonMessages')).toHaveLength(
      1
    );
    const header = renderer.root.findByType(ScreenHeader);
    const title = header.findByProps({ accessibilityRole: 'header' });
    // The loading header reserves the loaded header's line cap, so the title
    // cannot re-wrap when the real session name swaps in.
    expect(propOf(title, 'numberOfLines')).toBe(SESSION_HEADER_TITLE_LINES);
    expect(propOf(title, 'ellipsizeMode')).toBe('tail');
    // The header holds that cap in the band beside the heading, so the title
    // keeps its own height and cannot move the body when it swaps in.
    expect(
      header.findByProps({ className: 'w-0 overflow-hidden' }).findByProps({
        className: 'min-h-21',
      })
    ).toBeDefined();
    const back = findByType(header, 'Pressable').find(
      node => propOf(node, 'accessibilityLabel') === 'Go back'
    );
    act(() => {
      pressControl(back);
    });

    expect(navigationRoutes).toEqual(
      hasHistory ? ['previous-screen'] : ['/(app)/(tabs)/(2_agents)']
    );
    expect(rootRequests).toEqual([]);
  });
});

describe('SessionDetailScreen identity confirmation feedback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    beginReplacement();
    commitCredentials('B');
    useLocalSearchParamsMock.mockReturnValue({ 'session-id': 'ses_12345678901234567890123456' });
  });

  it.each([undefined, '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10'])(
    'shows the header and existing skeletons while identity is pending with organization %s',
    async organizationId => {
      useLocalSearchParamsMock.mockReturnValue({
        'session-id': 'ses_12345678901234567890123456',
        organizationId,
        title: 'Account A private title',
      });
      const renderer = await mountRoute(
        createElement(
          'RouteAndSibling',
          null,
          createElement(SessionDetailScreen),
          createElement('UnrelatedScreen')
        )
      );

      const header = findByType(renderer.root, 'ScreenHeader')[0];
      expect(propOf(header, 'title')).toBeTruthy();
      expect(propOf(header, 'title')).not.toBe('Account A private title');
      expect(findByType(renderer.root, 'SessionSkeletonMessages')).toHaveLength(1);
      // The account is unconfirmed, so no metadata has named the session's
      // kind: the bottom slot reserves the read-only footer's shape.
      expect(findByType(renderer.root, 'SessionReadOnlyFooterPlaceholder')).toHaveLength(1);
      expect(findByType(renderer.root, 'SessionComposerSkeleton')).toHaveLength(0);
      expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
      expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
      expect(
        findByType(renderer.root, 'Pressable').filter(
          node => propOf(node, 'accessibilityLabel') === 'Retry'
        )
      ).toHaveLength(0);
      expect(findByType(renderer.root, 'UnrelatedScreen')).toHaveLength(1);
      expect(transcriptText(renderer, 'RootText')).toBe('');
      expect(rootRequests).toEqual([]);
      expect(queryEnabled()).toBe(false);
    }
  );

  it('holds the composer while the remote-spawn open waits for its new session', async () => {
    // A `kilo remote` spawn has no row to read yet (the ingest one the retry
    // below waits for), but the spawn itself is the writer: the account window
    // holds the composer the spawned session ends in.
    queryState.data = null;
    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'ses_12345678901234567890123456',
      spawned: '1',
    });
    const renderer = await mountRoute(
      createElement('RouteAndSibling', null, createElement(SessionDetailScreen))
    );

    expect(findByType(renderer.root, 'SessionComposerSkeleton')).toHaveLength(1);
    expect(findByType(renderer.root, 'SessionReadOnlyFooterPlaceholder')).toHaveLength(0);
  });

  it('keeps repeated failures recoverable and opens current root and child rows after user Retry', async () => {
    const repeatedFailure = Promise.withResolvers<{ id: string }>();
    const success = Promise.withResolvers<{ id: string }>();
    confirmationRequests.getMe
      .mockRejectedValueOnce(new Error('offline'))
      .mockReturnValueOnce(repeatedFailure.promise)
      .mockReturnValueOnce(success.promise);
    const renderer = await mountRoute();

    expect(transcriptText(renderer)).toContain('Could not load your account');
    expect(transcriptText(renderer)).toContain('Check your connection and try again.');
    expect(propOf(retryControl(renderer), 'accessibilityState')).toMatchObject({
      disabled: false,
      busy: false,
    });
    act(() => {
      pressControl(retryControl(renderer));
    });
    expect(findByType(renderer.root, 'QueryError')).toHaveLength(1);
    expect(propOf(retryControl(renderer), 'disabled')).toBe(true);
    expect(propOf(retryControl(renderer), 'accessibilityState')).toMatchObject({
      disabled: true,
      busy: true,
    });
    expect(findByType(renderer.root, 'ActivityIndicator')).toHaveLength(1);
    expect(rootRequests).toEqual([]);

    await act(async () => {
      repeatedFailure.reject(new Error('still offline'));
      await Promise.resolve();
    });
    expect(transcriptText(renderer)).toContain('Could not load your account');
    // The header's back chevron is the only way out; the retryable card owns
    // its Retry and repeats no exit of the screen's.
    expect(transcriptText(renderer)).not.toContain('Back to sessions');
    expect(propOf(retryControl(renderer), 'accessibilityState')).toMatchObject({
      disabled: false,
      busy: false,
    });
    expect(transcriptText(renderer, 'RootText')).toBe('');
    act(() => {
      pressControl(retryControl(renderer));
    });
    expect(propOf(retryControl(renderer), 'accessibilityState')).toMatchObject({
      disabled: true,
      busy: true,
    });
    await act(async () => {
      success.resolve({ id: 'user-B' });
      await success.promise;
    });

    expect(getAuthenticatedOwner().userId).toBe('user-B');
    expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
    expect(transcriptText(renderer, 'RootText')).toBe('Account B root row');
    const current = managers.at(-1);
    if (!current) {
      throw new Error('confirmed route did not initialize its manager');
    }
    childPageMock.mockResolvedValueOnce(childPage('msg-current-child', 'Account B child row'));
    await act(async () => {
      await current.manager.hydrateChildSession(CHILD_ID);
    });
    expect(transcriptText(renderer)).toBe('Account B child row');
  });

  it('leaves a failed confirmation through the header back', async () => {
    confirmationRequests.getMe.mockRejectedValueOnce(new Error('offline'));
    // The composer-under-session shape: the terminal body draws no exit of its
    // own, so the header's back press is the route's own history and returns to
    // the composer that opened the session.
    navigationRoutes.unshift('agent-chat/new');
    const renderer = await mountRoute();
    act(() => {
      pressControl(
        findByType(renderer.root.findByType(ScreenHeader), 'Pressable').find(
          node => propOf(node, 'accessibilityLabel') === 'Go back'
        )
      );
    });

    expect(routerBack).toHaveBeenCalledTimes(1);
    expect(navigationRoutes).toEqual(['agent-chat/new']);
    expect(rootRequests).toEqual([]);
  });

  it('lands on the sessions list when the session route has nothing beneath it', async () => {
    confirmationRequests.getMe.mockRejectedValueOnce(new Error('offline'));
    // The only-route shape: a cold open leaves the session as the stack's only
    // screen, so the header back has no history to pop. The press must still
    // land on the sessions list, which the stack-safe replacement pushes over
    // this route before retiring it.
    const renderer = await mountRoute();
    act(() => {
      pressControl(
        findByType(renderer.root.findByType(ScreenHeader), 'Pressable').find(
          node => propOf(node, 'accessibilityLabel') === 'Go back'
        )
      );
    });

    expect(routerBack).not.toHaveBeenCalled();
    expect(navigationRoutes).toEqual(['/(app)/(tabs)/(2_agents)']);
    expect(rootRequests).toEqual([]);
  });

  it.each(['success', 'failure'] as const)(
    'keeps successor feedback and ownership unchanged after retired identity %s',
    async outcome => {
      beginReplacement();
      commitCredentials('A');
      const retired = Promise.withResolvers<{ id: string }>();
      const current = Promise.withResolvers<{ id: string }>();
      confirmationRequests.getMe
        .mockReturnValueOnce(retired.promise)
        .mockReturnValueOnce(current.promise);
      const renderer = await mountRoute();
      act(beginReplacement);
      commitCredentials('B');
      await updateRoute(renderer);
      const owner = getAuthenticatedOwner();
      await act(async () => {
        if (outcome === 'success') {
          retired.resolve({ id: 'user-A' });
        } else {
          retired.reject(new Error('retired account failure'));
        }
        await Promise.resolve();
      });

      expect(getAuthenticatedOwner()).toBe(owner);
      expect(owner.userId).toBeNull();
      expect(findByType(renderer.root, 'ScreenHeader')).toHaveLength(1);
      expect(findByType(renderer.root, 'SessionSkeletonMessages')).toHaveLength(1);
      expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
      expect(transcriptText(renderer, 'RootText')).toBe('');
      expect(rootRequests).toEqual([]);
      await act(async () => {
        current.resolve({ id: 'user-B' });
        await current.promise;
      });
      expect(transcriptText(renderer, 'RootText')).toBe('Account B root row');
      expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
    }
  );
});

describe.each([
  { route: 'personal', organizationId: undefined },
  { route: 'explicit organization', organizationId: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10' },
])('SessionDetailScreen title isolation on $route routes', ({ organizationId }) => {
  it.each(['retained replacement', 'fresh pending mount'] as const)(
    'does not restore an inherited title after %s confirms with delayed metadata',
    async mountKind => {
      const actual = await vi.importActual<typeof ReactQuery>('@tanstack/react-query');
      useQueryMock.mockImplementation(actual.useQuery);
      const routeMetadata = Promise.withResolvers<{ organization_id: string }>();
      const sessionMetadata = Promise.withResolvers<undefined>();
      const identity = Promise.withResolvers<{ id: string }>();
      confirmationRequests.getMe.mockReturnValueOnce(identity.promise);
      queryOptionsMock.mockImplementation(() => ({
        queryKey: [['cliSessionsV2', 'getWithRuntimeState']],
        queryFn: async () => {
          const account = requestAccount;
          await Promise.resolve();
          return account === 'A'
            ? { organization_id: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10' }
            : routeMetadata.promise;
        },
      }));
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      vi.useFakeTimers();
      onTestFinished(() => {
        client.clear();
        vi.useRealTimers();
      });
      useLocalSearchParamsMock.mockReturnValue({
        'session-id': 'ses_12345678901234567890123456',
        organizationId,
        title:
          mountKind === 'fresh pending mount'
            ? ['Account A private title']
            : 'Account A private title',
      });
      const tree = createElement(
        QueryClientProvider,
        { client },
        createElement(SessionDetailScreen)
      );
      if (mountKind === 'fresh pending mount') {
        beginReplacement();
        commitCredentials('B');
        rootMetadataReady = sessionMetadata.promise;
      }
      const renderer = await mountRoute(tree);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      if (mountKind === 'retained replacement') {
        expect(propOf(findByType(renderer.root, 'ScreenHeader')[0], 'title')).toBe(
          'Account A current title'
        );
        expect(transcriptText(renderer, 'RootText')).toBe('Account A root row');
        await act(async () => {
          rootMetadataReady = sessionMetadata.promise;
          beginReplacement();
          commitCredentials('B');
          renderer.update(createElement(UserWebConnectionProvider, null, tree));
          await vi.advanceTimersByTimeAsync(0);
        });
      }

      expect(propOf(findByType(renderer.root, 'ScreenHeader')[0], 'title')).toBe('Session');
      expect(findByType(renderer.root, 'SessionSkeletonMessages')).toHaveLength(1);
      expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
      expect(transcriptText(renderer, 'RootText')).toBe('');
      await act(async () => {
        identity.resolve({ id: 'user-B' });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(getAuthenticatedOwner().userId).toBe('user-B');
      expect.soft(propOf(findByType(renderer.root, 'ScreenHeader')[0], 'title')).toBe('Session');
      if (organizationId === undefined) {
        expect(findByType(renderer.root, 'SessionSkeletonMessages')).toHaveLength(1);
        expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(0);
        await act(async () => {
          routeMetadata.resolve({ organization_id: '7c1e4b2d-5a3f-4e8c-b9d6-1f2a3b4c5d6e' });
          await vi.advanceTimersByTimeAsync(0);
        });
      }

      // Explicit organization routes reach content without resolving the route metadata query.
      const content = findByType(renderer.root, 'SessionDetailContent');
      expect(content).toHaveLength(1);
      expect.soft(propOf(content[0], 'cachedTitle')).toBeUndefined();
      expect.soft(propOf(findByType(renderer.root, 'ScreenHeader')[0], 'title')).toBe('Session');
      expect(transcriptText(renderer, 'RootText')).toBe('');
      await act(async () => {
        sessionMetadata.resolve(undefined);
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(propOf(findByType(renderer.root, 'ScreenHeader')[0], 'title')).toBe(
        'Account B current title'
      );
      expect(transcriptText(renderer, 'RootText')).toBe('Account B root row');
      act(() => {
        authState.isSigningOut = true;
        setSignOutActive(true);
        beginAuthenticatedOwner();
      });
      expect(renderer.toJSON()).toBeNull();
    }
  );
});

// KILO-APP-99: a textless reasoning part on the wire used to crash the whole
// agent chat screen. This repro mounts the real route and renders the real
// transcript build and bubbles over the stored messages, so the Sentry crash
// stack (mergeSessionTranscript → messageRendersContent →
// partRendersContent → shouldRenderReasoningPart) runs for real.
describe('SessionDetailScreen malformed part transcript', () => {
  it('renders the transcript without crashing when a reasoning part arrives with no text', async () => {
    realTranscriptProbe.active = true;
    onTestFinished(() => {
      realTranscriptProbe.active = false;
    });

    // The wire omits `text` (per-event schemas are `.passthrough()`), so the
    // cast is the fixture, not a smell. The reasoning part's id sorts before
    // the answer part's id (storage orders parts by id), so the malformed part
    // is the first one the transcript's `.some(partRendersContent)` visits —
    // the crash surfaces in shouldRenderReasoningPart exactly as Sentry saw it.
    const reasoningNoText = {
      id: 'part-a-broken-reasoning',
      sessionID: 'ses_12345678901234567890123456',
      messageID: 'msg-assistant-broken',
      type: 'reasoning',
      time: { start: 1, end: 2 },
    } as unknown as Part;
    const assistantInfo: AssistantMessage = {
      id: 'msg-assistant-broken',
      sessionID: 'ses_12345678901234567890123456',
      role: 'assistant',
      time: { created: 2 },
      parentID: 'msg-user-question',
      modelID: 'claude',
      providerID: 'anthropic',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    rootPageMock.mockResolvedValueOnce({
      kind: 'success',
      info: { id: 'ses_12345678901234567890123456' },
      messages: [
        {
          info: stubUserMessage({
            id: 'msg-user-question',
            sessionID: 'ses_12345678901234567890123456',
          }),
          parts: [
            stubTextPart({
              id: 'part-question',
              sessionID: 'ses_12345678901234567890123456',
              messageID: 'msg-user-question',
              text: 'Question about the queue',
            }),
          ],
        },
        {
          info: assistantInfo,
          parts: [
            reasoningNoText,
            {
              id: 'part-z-answer',
              sessionID: 'ses_12345678901234567890123456',
              messageID: 'msg-assistant-broken',
              type: 'text',
              text: 'Answer visible after broken reasoning',
            },
          ],
        },
      ],
      nextCursor: null,
      omittedItemCount: 0,
    } satisfies SessionSnapshotPageOutcome);

    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'ses_12345678901234567890123456',
      organizationId: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
    });
    const renderer = await mountRoute();

    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    const transcript = transcriptText(renderer);
    expect(transcript).toContain('Question about the queue');
    expect(transcript).toContain('Answer visible after broken reasoning');
    expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
  });
});

// KILO-APP-BZ: a patch part with no `files` on the wire crashed the whole agent
// chat screen (`part.files.length` in partRendersContent). This repro mounts the
// real route and renders the real transcript build and bubbles over the stored
// messages, so the screen the reporter screenshotted — the root error boundary
// with "Something went wrong" — is what the assertion rules out.
describe('SessionDetailScreen malformed patch part transcript', () => {
  it('renders the transcript without crashing when a patch part arrives with no files', async () => {
    realTranscriptProbe.active = true;
    onTestFinished(() => {
      realTranscriptProbe.active = false;
    });

    // The wire omits `files` (per-event schemas are `.passthrough()`), so the
    // cast is the fixture, not a smell. The patch part's id sorts before the
    // answer part's id (storage orders parts by id), so the malformed part is
    // the first one the transcript's `.some(partRendersContent)` visits.
    const patchNoFiles = {
      id: 'part-a-broken-patch',
      sessionID: 'ses_12345678901234567890123456',
      messageID: 'msg-assistant-broken-patch',
      type: 'patch',
      hash: 'abc',
    } as unknown as Part;
    const assistantInfo: AssistantMessage = {
      id: 'msg-assistant-broken-patch',
      sessionID: 'ses_12345678901234567890123456',
      role: 'assistant',
      time: { created: 2 },
      parentID: 'msg-user-question',
      modelID: 'claude',
      providerID: 'anthropic',
      mode: 'code',
      agent: 'build',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    rootPageMock.mockResolvedValueOnce({
      kind: 'success',
      info: { id: 'ses_12345678901234567890123456' },
      messages: [
        {
          info: stubUserMessage({
            id: 'msg-user-question',
            sessionID: 'ses_12345678901234567890123456',
          }),
          parts: [
            stubTextPart({
              id: 'part-question',
              sessionID: 'ses_12345678901234567890123456',
              messageID: 'msg-user-question',
              text: 'Question about the patch',
            }),
          ],
        },
        {
          info: assistantInfo,
          parts: [
            patchNoFiles,
            {
              id: 'part-z-answer',
              sessionID: 'ses_12345678901234567890123456',
              messageID: 'msg-assistant-broken-patch',
              type: 'text',
              text: 'Answer visible after broken patch',
            },
          ],
        },
      ],
      nextCursor: null,
      omittedItemCount: 0,
    } satisfies SessionSnapshotPageOutcome);

    useLocalSearchParamsMock.mockReturnValue({
      'session-id': 'ses_12345678901234567890123456',
      organizationId: '3f6c1d9a-8b2e-4c7f-9a1d-5e8b2c4f6a10',
    });
    const renderer = await mountRoute();

    expect(findByType(renderer.root, 'SessionDetailContent')).toHaveLength(1);
    const transcript = transcriptText(renderer);
    expect(transcript).toContain('Question about the patch');
    expect(transcript).toContain('Answer visible after broken patch');
    expect(findByType(renderer.root, 'QueryError')).toHaveLength(0);
  });
});
