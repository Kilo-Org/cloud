import { InfiniteQueryObserver, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders } from '@/test/render-with-providers';
import { PrReviewDiscussionTab } from './pr-review-discussion-tab';
import { PrReviewFilesTab } from './pr-review-files-tab';
import { buildPrReviewFileListQueryOptions } from '@/lib/pr-review/diff/pr-review-file-list-state';
import { buildPrReviewDiscussionThreadsQueryOptions } from '@/lib/pr-review/discussion/use-pr-review-discussion-threads';
import { type ProviderPrScope, ProviderPrScopeProvider } from '@/lib/pr-review/provider-pr-ref';

const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
    emit: (state: string): void => {
      for (const listener of listeners) {
        listener(state);
      }
    },
    clear: () => {
      listeners.clear();
    },
  };
});

const { handlers, trpcMock } = vi.hoisted(() => {
  const mockHandlers: {
    files: ((context: { pageParam: unknown }) => unknown) | undefined;
    threads: ((context: { pageParam: unknown }) => unknown) | undefined;
  } = { files: undefined, threads: undefined };
  function make(
    namespace: 'githubPrReview' | 'providerReview',
    procedure: string,
    fetcher: 'files' | 'threads'
  ) {
    return {
      infiniteQueryOptions: (
        input: unknown,
        options: { staleTime?: number; enabled?: boolean } = {}
      ) => ({
        ...options,
        queryKey: [[namespace, procedure], { input, type: 'infinite' }],
        queryFn: (context: { pageParam: unknown }) => mockHandlers[fetcher]?.(context),
        initialPageParam: undefined as unknown,
        getNextPageParam: (lastPage: { nextCursor?: string | null }) =>
          lastPage.nextCursor ?? undefined,
      }),
    };
  }
  const mockTrpc = {
    githubPrReview: {
      listFiles: make('githubPrReview', 'listFiles', 'files'),
      listReviewThreads: make('githubPrReview', 'listReviewThreads', 'threads'),
    },
    providerReview: {
      listFiles: make('providerReview', 'listFiles', 'files'),
      listDiscussions: make('providerReview', 'listDiscussions', 'threads'),
    },
  };
  return { handlers: mockHandlers, trpcMock: mockTrpc };
});

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => trpcMock,
}));

vi.mock('react-native', () => ({
  AppState: { addEventListener: appState.addEventListener },
  I18nManager: { isRTL: false, doLeftAndRightSwapInRTL: true },
  Platform: { OS: 'ios' },
  View: 'View',
}));

const navigation = vi.hoisted(() => ({
  isFocused: () => true,
  getParent: () => undefined,
}));
const push = vi.hoisted(() => vi.fn());

vi.mock('expo-router', () => ({
  useNavigation: () => navigation,
  useFocusEffect: () => undefined,
  useIsFocused: () => true,
  useRouter: () => ({ push }),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1' }),
}));

vi.mock('@/lib/pr-review/viewed-files', () => ({
  getViewedFiles: vi.fn(() => Promise.resolve([] as string[])),
  toggleViewedFile: vi.fn(() => Promise.resolve()),
  viewedFilesKey: () => 'viewed',
}));

vi.mock('@/components/pr-review/diff/pr-diff-file-list', () => ({
  PrReviewFileList: () => null,
}));

vi.mock('@/components/pr-review/discussion/comment-moderation', () => ({
  CommentModerationProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/pr-review/discussion/discussion-mutations', () => ({
  DiscussionMutationsProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/pr-review/discussion/pr-review-discussion-list', () => ({
  PrReviewDiscussionList: 'PrReviewDiscussionList',
}));
vi.mock('@/components/pr-review/discussion/provider-view-action', () => ({
  ProviderViewAction: 'ProviderViewAction',
}));
vi.mock('@/components/pr-review/discussion/pr-comment-cta', () => ({
  PrCommentCta: 'PrCommentCta',
}));
vi.mock('@/components/pr-review/pr-review-reconnect-notice', () => ({
  PrReviewReconnectNotice: 'PrReviewReconnectNotice',
}));
vi.mock('@/components/pr-review/pr-review-unavailable-actions', () => ({
  PrReviewUnavailableActions: 'PrReviewUnavailableActions',
}));
vi.mock('@/components/centered-state', () => ({
  CenteredState: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/components/ui/icons', () => ({
  FolderOpen: 'FolderOpen',
  MessageSquarePlus: 'MessageSquarePlus',
}));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  getCommittedConnectivityStatus: () => 'online',
  useCommittedConnectivityStatus: () => 'online',
  connectionRefusesWrites: () => false,
}));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({ scrollAnimated: false }),
}));
vi.mock('@/lib/pr-review/discussion/use-reply-focus-scroll', () => ({
  useReplyFocusScroll: () => ({
    markFocus: vi.fn(),
    onViewportLayout: vi.fn(),
    invalidate: vi.fn(),
  }),
}));
vi.mock('@/lib/pr-review/discussion/use-pr-comment-crud-mutations', () => ({
  useDeletePrCommentMutation: () => ({ mutate: vi.fn() }),
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

const GITHUB_SCOPE: ProviderPrScope = {
  ref: { platform: 'github', owner: 'octocat', repo: 'hello', number: 7 },
  organizationId: null,
};
const GITLAB_SCOPE: ProviderPrScope = {
  ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 3 },
  organizationId: 'org-1',
};

const FILES_PAGE_ONE = { files: [{ path: 'one.ts' }], nextCursor: 'cursor-2' };
const FILES_PAGE_TWO = { files: [{ path: 'two.ts' }], nextCursor: null };
const FRESH_FILES_PAGE = { files: [{ path: 'fresh.ts' }], nextCursor: null };

const THREADS_PAGE_ONE = {
  threads: [],
  conversation: [],
  nextCursor: 'cursor-2',
  threadCommentsTruncated: false,
  threadsTruncated: false,
};
const THREADS_PAGE_TWO = {
  threads: [],
  conversation: [],
  nextCursor: null,
  threadCommentsTruncated: false,
  threadsTruncated: false,
};
const FRESH_THREADS_PAGE = {
  threads: [],
  conversation: [],
  nextCursor: null,
  threadCommentsTruncated: false,
  threadsTruncated: false,
};

function filesKey(scope: ProviderPrScope): QueryKey {
  return buildPrReviewFileListQueryOptions(trpcMock as never, {
    owner: 'octocat',
    repo: 'hello',
    number: 7,
    enabled: true,
    scope,
  }).queryKey as QueryKey;
}

function threadsKey(scope: ProviderPrScope): QueryKey {
  return buildPrReviewDiscussionThreadsQueryOptions(trpcMock as never, {
    owner: 'octocat',
    repo: 'hello',
    number: 7,
    scope,
  }).queryKey as QueryKey;
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>(_resolve => {
    resolve = _resolve;
  });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

function mountFilesTab(queryClient: QueryClient, scope: ProviderPrScope) {
  const tab = (
    <PrReviewFilesTab owner="octocat" repo="hello" number={7} headSha="sha" changedFiles={2} />
  );
  const ui =
    scope.ref.platform === 'github' ? (
      tab
    ) : (
      <ProviderPrScopeProvider value={scope}>{tab}</ProviderPrScopeProvider>
    );
  return renderWithProviders(ui, { queryClient });
}

function mountDiscussionTab(queryClient: QueryClient, scope: ProviderPrScope) {
  const tab = <PrReviewDiscussionTab owner="octocat" repo="hello" number={7} />;
  const ui =
    scope.ref.platform === 'github' ? (
      tab
    ) : (
      <ProviderPrScopeProvider value={scope}>{tab}</ProviderPrScopeProvider>
    );
  return renderWithProviders(ui, { queryClient });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  appState.clear();
  handlers.files = undefined;
  handlers.threads = undefined;
});

afterEach(() => {
  appState.clear();
  vi.clearAllMocks();
});

describe('active PR detail tabs refresh page one on foreground', () => {
  it.each([
    ['github', GITHUB_SCOPE],
    ['provider', GITLAB_SCOPE],
  ] as const)(
    'reconciles the active %s Files tab page one while retaining loaded pages',
    async (_, scope) => {
      const queryClient = createTestQueryClient();
      const key = filesKey(scope);
      const refresh = deferred<typeof FRESH_FILES_PAGE>();
      const fetcher = vi.fn((_context: { pageParam: unknown }) => refresh.promise);
      handlers.files = fetcher;
      queryClient.setQueryData(
        key,
        { pages: [FILES_PAGE_ONE, FILES_PAGE_TWO], pageParams: [undefined, 'cursor-2'] },
        { updatedAt: Date.now() }
      );
      const observer = new InfiniteQueryObserver(queryClient, {
        queryKey: key,
        queryFn: fetcher as never,
        initialPageParam: undefined as unknown,
        getNextPageParam: (lastPage: { nextCursor?: string | null }) =>
          lastPage.nextCursor ?? undefined,
        staleTime: Infinity,
      });
      const unsubscribe = observer.subscribe(() => undefined);
      const mounted = await mountFilesTab(queryClient, scope);
      try {
        await act(() => {
          appState.emit('active');
        });
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(fetcher.mock.calls[0]?.[0]).toMatchObject({ pageParam: undefined });
        expect(queryClient.getQueryState(key)?.data).toEqual({
          pages: [FILES_PAGE_ONE, FILES_PAGE_TWO],
          pageParams: [undefined, 'cursor-2'],
        });

        refresh.resolve(FRESH_FILES_PAGE);
        await flush();
        expect(queryClient.getQueryState(key)?.data).toEqual({
          pages: [FRESH_FILES_PAGE],
          pageParams: [undefined],
        });
      } finally {
        mounted.unmount();
        unsubscribe();
      }
    }
  );

  it.each([
    ['github', GITHUB_SCOPE],
    ['provider', GITLAB_SCOPE],
  ] as const)(
    'reconciles the active %s Discussion tab page one while retaining loaded pages',
    async (_, scope) => {
      const queryClient = createTestQueryClient();
      const key = threadsKey(scope);
      const refresh = deferred<typeof FRESH_THREADS_PAGE>();
      const fetcher = vi.fn((_context: { pageParam: unknown }) => refresh.promise);
      handlers.threads = fetcher;
      queryClient.setQueryData(
        key,
        {
          pages: [THREADS_PAGE_ONE, THREADS_PAGE_TWO],
          pageParams: [undefined, 'cursor-2'],
        },
        { updatedAt: Date.now() }
      );
      const mounted = await mountDiscussionTab(queryClient, scope);
      try {
        await act(() => {
          appState.emit('active');
        });
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(fetcher.mock.calls[0]?.[0]).toMatchObject({ pageParam: undefined });
        expect(queryClient.getQueryState(key)?.data).toEqual({
          pages: [THREADS_PAGE_ONE, THREADS_PAGE_TWO],
          pageParams: [undefined, 'cursor-2'],
        });

        refresh.resolve(FRESH_THREADS_PAGE);
        await flush();
        expect(queryClient.getQueryState(key)?.data).toEqual({
          pages: [FRESH_THREADS_PAGE],
          pageParams: [undefined],
        });
      } finally {
        mounted.unmount();
      }
    }
  );
});
