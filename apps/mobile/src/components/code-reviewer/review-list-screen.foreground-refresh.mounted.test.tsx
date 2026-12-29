/* eslint-disable max-lines -- one mounted suite covers the review list's foreground refresh and cursor pagination contracts. */
import { type ReactNode } from 'react';
import { type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { ReviewListScreen } from './review-list-screen';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

const listForUserQueryMock = vi.hoisted(() => vi.fn());

const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    listeners,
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
  };
});

const focusEffect = vi.hoisted(() => ({
  effect: undefined as (() => void) | undefined,
}));

const focusState = vi.hoisted(() => ({ isFocused: true }));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    codeReviews: {
      listForUser: { queryKey: () => [['codeReviews', 'listForUser']] },
      listForOrganization: {
        queryKey: (input: { organizationId: string }) => [
          ['codeReviews', 'listForOrganization'],
          input,
        ],
      },
    },
  }),
  trpcClient: {
    codeReviews: {
      listForUser: { query: (vars: unknown) => listForUserQueryMock(vars) },
      listForOrganization: { query: vi.fn() },
    },
  },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useNavigation: () => ({
    isFocused: () => focusState.isFocused,
    getParent: () => undefined,
  }),
  useFocusEffect: (effect: () => void) => {
    focusEffect.effect = effect;
  },
}));
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: appState.addEventListener,
  },
  Pressable: 'Pressable',
  View: 'View',
  I18nManager: { isRTL: false },
  StatusBar: { currentHeight: 24 },
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ fontScale: 1, width: 390, height: 844, scale: 3 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@shopify/flash-list', async () => {
  const { createElement: create } = await import('react');
  return {
    FlashList: (props: {
      data?: unknown[];
      renderItem: (info: { item: never; index: number }) => ReactNode;
      ListHeaderComponent?: ReactNode;
      ListFooterComponent?: ReactNode;
    }) =>
      create(
        'FlashList',
        null,
        props.ListHeaderComponent ?? null,
        (props.data ?? []).map((item, index) =>
          create(
            'ReviewRow',
            { key: index, review: item },
            props.renderItem({ item: item as never, index })
          )
        ),
        props.ListFooterComponent ?? null
      ),
  };
});
vi.mock('react-native-reanimated', () => ({
  default: { View: 'Animated.View' },
  FadeOut: { duration: vi.fn() },
}));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ useTabBarBottomPadding: () => 0 }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  ArrowRight: 'ArrowRight',
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  GitPullRequest: 'GitPullRequest',
  Settings: 'Settings',
}));
vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  PERSONAL_SCOPE: 'personal',
  useGitHubStatus: () => ({ data: { connected: false }, isError: false }),
  useGitLabStatus: () => ({ data: { connected: false }, isError: false }),
  useBitbucketReadiness: () => ({ data: undefined, isError: false }),
}));
vi.mock('@/lib/hooks/use-reviewer-permission', () => ({
  useReviewerPermission: () => ({ status: 'ready', canEdit: true, canManage: true }),
}));
vi.mock('@/lib/hooks/use-reviewer-scope-title', () => ({
  useReviewerScopeTitle: () => 'Personal',
}));
vi.mock('@/lib/hooks/use-now-ticker', () => ({
  useRelativeTimeNow: () => 0,
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));
vi.mock('@/lib/config', () => ({ API_BASE_URL: 'https://example.test' }));

type ReviewStub = {
  id: string;
  pr_title: string;
  repo_full_name: string;
  pr_number: number;
  status: string;
  created_at: string;
};

function review(id: string, prTitle = `Review ${id}`): ReviewStub {
  return {
    id,
    pr_title: prTitle,
    repo_full_name: 'org/repo',
    pr_number: 1,
    status: 'completed',
    created_at: '2026-11-01T00:00:00Z',
  };
}

type ReviewCursor = { createdAt: string; id: string };

const CURSOR_B: ReviewCursor = { createdAt: '2026-03-04T05:06:07.123456Z', id: 'b' };

function page(reviews: ReviewStub[], hasMore = false) {
  const lastReview = reviews.at(-1);
  return {
    success: true,
    reviews,
    total: reviews.length,
    hasMore,
    ...(hasMore && lastReview
      ? {
          nextCursor: {
            createdAt: '2026-03-04T05:06:07.123456Z',
            id: lastReview.id,
          },
        }
      : {}),
  };
}

const LIST_KEY = [['codeReviews', 'listForUser']];

let queryClient: QueryClient = createTestQueryClient();
let unmount: (() => void) | undefined = undefined;

function seedList(pages: ReturnType<typeof page>[], pageParams: (ReviewCursor | null)[]): void {
  queryClient.setQueryData(LIST_KEY, { pages, pageParams });
}

type ReviewTestNode = ReactTestInstance & { props: { review: ReviewStub } };

function rows(renderer: ReactTestRenderer): ReviewTestNode[] {
  return renderer.root.findAll(
    node => typeof node.type === 'string' && (node.type as string) === 'ReviewRow'
  ) as ReviewTestNode[];
}

function rowIds(renderer: ReactTestRenderer): string[] {
  return rows(renderer).map(node => node.props.review.id);
}

function rowTitle(renderer: ReactTestRenderer, id: string): string | undefined {
  return rows(renderer).find(node => node.props.review.id === id)?.props.review.pr_title;
}

async function mount(): Promise<ReactTestRenderer> {
  const result = await renderWithProviders(<ReviewListScreen scope="personal" />, {
    queryClient,
  });
  unmount = result.unmount;
  return result.renderer;
}

function foreground(): PromiseLike<void> {
  return act(() => {
    appState.emit('background');
    appState.emit('active');
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  appState.listeners.clear();
  focusState.isFocused = true;
  focusEffect.effect = undefined;
  listForUserQueryMock.mockReset();
  queryClient = createTestQueryClient();
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  queryClient.clear();
  appState.listeners.clear();
  vi.clearAllMocks();
});

describe('ReviewListScreen foreground refresh', () => {
  it('reconciles only page one when the retained page-one boundary is unchanged', async () => {
    seedList(
      [page([review('a', 'Old A'), review('b', 'Old B')], true), page([review('c', 'Old C')])],
      [null, CURSOR_B]
    );
    listForUserQueryMock.mockResolvedValue(
      page([review('a', 'Fresh A'), review('b', 'Fresh B')], true)
    );
    const renderer = await mount();
    await waitFor(() => rows(renderer).length === 3);
    listForUserQueryMock.mockClear();

    await foreground();
    await waitFor(() => rowTitle(renderer, 'a') === 'Fresh A');
    await flush();

    expect(listForUserQueryMock).toHaveBeenCalledTimes(1);
    expect(listForUserQueryMock).toHaveBeenCalledWith({ limit: 50, includeTotal: false });
    expect(rowIds(renderer)).toEqual(['a', 'b', 'c']);
    expect(rowTitle(renderer, 'c')).toBe('Old C');
  });

  it('refetches the retained pages when a new row shifts the page-one boundary', async () => {
    seedList(
      [page([review('a', 'Old A'), review('b', 'Old B')], true), page([review('c', 'Old C')])],
      [null, CURSOR_B]
    );
    listForUserQueryMock.mockImplementation((input: { cursor?: ReviewCursor }) => {
      if (input.cursor === undefined) {
        return Promise.resolve(page([review('new', 'New'), review('a', 'Old A')], true));
      }
      return Promise.resolve(page([review('b', 'Old B'), review('c', 'Old C')]));
    });
    const renderer = await mount();
    await waitFor(() => rows(renderer).length === 3);
    listForUserQueryMock.mockClear();

    await foreground();
    await waitFor(() => rowIds(renderer).includes('new'));
    await flush();

    expect(rowIds(renderer)).toEqual(['new', 'a', 'b', 'c']);
    const inputs = listForUserQueryMock.mock.calls.map(
      call =>
        call[0] as {
          cursor?: ReviewCursor;
          limit: number;
          includeTotal: boolean;
          offset?: number;
        }
    );
    expect(inputs.filter(input => input.cursor === undefined)).toHaveLength(2);
    expect(inputs.filter(input => input.cursor !== undefined)).toHaveLength(1);
    expect(
      inputs.every(input => input.limit === 50 && !input.includeTotal && input.offset === undefined)
    ).toBe(true);
  });

  it('refetches the exact list query when only one page is retained', async () => {
    seedList([page([review('a', 'Old A')])], [null]);
    listForUserQueryMock.mockResolvedValue(page([review('a', 'Fresh A')]));
    const renderer = await mount();
    await waitFor(() => rows(renderer).length === 1);
    listForUserQueryMock.mockClear();

    await foreground();
    await waitFor(() => rowTitle(renderer, 'a') === 'Fresh A');
    await flush();

    expect(listForUserQueryMock).toHaveBeenCalledTimes(1);
    expect(listForUserQueryMock).toHaveBeenCalledWith({ limit: 50, includeTotal: false });
  });

  it('keeps cached rows and surfaces the stale notice when the page-one refresh fails', async () => {
    seedList(
      [page([review('a', 'Old A'), review('b', 'Old B')], true), page([review('c', 'Old C')])],
      [null, CURSOR_B]
    );
    const renderer = await mount();
    await waitFor(() => rows(renderer).length === 3);
    listForUserQueryMock.mockRejectedValue(new Error('network down'));

    await foreground();
    await waitFor(() => renderer.root.findAllByType('QueryError' as never).length === 1);
    await flush();

    expect(rowIds(renderer)).toEqual(['a', 'b', 'c']);
    expect(queryClient.getQueryState(LIST_KEY)?.status).toBe('error');
    expect(queryClient.getQueryState(LIST_KEY)?.data).toBeDefined();
  });
});
