// File-navigator repair coverage (S4 r1): the three impl-review findings.
//
//   1. A failed later page with no active search shows a retry CTA that
//      re-fetches just the failed page (`query.fetchNextPage`).
//   2. The memoized row receives identity-stable `onSelect`/`onToggleViewed`
//      callbacks, so a search keystroke does not re-render recycled cells.
//   3. `onEndReached` is gated to "no active search", so during a search only
//      fetch-to-completion loads the remaining pages.

/* eslint-disable max-lines -- cohesive component-test suite for the navigator fetch rules */
import { QueryClientProvider } from '@tanstack/react-query';
import type * as FoldForSearchModule from '@/i18n/fold-for-search';
import type * as NavigatorFileFilterModule from '@/lib/pr-review/diff/navigator-file-filter';
import { createElement, Fragment, type ReactElement } from 'react';
import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { foldForSearch } from '@/i18n/fold-for-search';
import { PrDiffFileNavigator } from '@/components/pr-review/diff/pr-diff-file-navigator';
import {
  countNavigatorViewedFiles,
  type NavigatorViewedCount,
  type PreparedNavigatorFiles,
  prepareNavigatorFiles,
} from '@/lib/pr-review/diff/navigator-file-filter';
import { type PageRunFailure } from '@/lib/pr-review/diff/pr-review-file-list-state';
import { type PrReviewFile } from '@/lib/pr-review/diff/pr-review-file-types';
import { type ProviderPrRef, ProviderPrScopeProvider } from '@/lib/pr-review/provider-pr-ref';
import { type SurfaceFeedback } from '@/lib/surface-feedback';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';

// ── Hoisted mocks ──────────────────────────────────────────────────────────

vi.mock('@/i18n/fold-for-search', async importOriginal => {
  const actual = await importOriginal<typeof FoldForSearchModule>();
  return { foldForSearch: vi.fn(actual.foldForSearch) };
});

vi.mock('@/lib/pr-review/diff/navigator-file-filter', async importOriginal => {
  const actual = await importOriginal<typeof NavigatorFileFilterModule>();
  return {
    ...actual,
    prepareNavigatorFiles: vi.fn(actual.prepareNavigatorFiles),
    countNavigatorViewedFiles: vi.fn(actual.countNavigatorViewedFiles),
  };
});

const fetchNextPageMock = vi.hoisted(() => vi.fn());
const fetchAllRunMock = vi.hoisted(() => vi.fn());
const platformState = vi.hoisted(() => ({ OS: 'ios' as string }));
const insetsState = vi.hoisted(() => ({ top: 0, bottom: 0, left: 0, right: 0 }));

// Records every `NavigatorFileRow` render. Because the navigator wraps the row
// in `memo`, a memo hit (stable callbacks) does NOT push a new entry.
const rowRenders = vi.hoisted(
  () => [] as { path: string; onSelect: () => void; onToggleViewed: () => void }[]
);

// Records every (ref, headSha) the navigator hands to the viewed-files hook,
// so the provider-scoped keying (s6, identity rule 17) is proven at the call
// site rather than only in the store's unit tests.
const viewedFilesCalls = vi.hoisted(() => [] as unknown[][]);
// Records every scroll request the navigator emits, so the bridge identity
// wiring (rule 17) is proven at the call site too.
const scrollRequests = vi.hoisted(() => [] as unknown[]);

// Captures the latest FlashList props so tests can read `onEndReached`.
const flashListProps = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));

vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: Record<string, unknown>) => {
    flashListProps.current = props;
    const data = (props.data ?? []) as PrReviewFile[];
    const renderItem = props.renderItem as (args: {
      item: PrReviewFile;
      index: number;
    }) => ReactElement;
    return createElement(
      // A host node, not a Fragment: the navigator's sheet contract is about
      // where the scroller sits among the sheet's direct children, and a
      // Fragment disappears from the tree before that can be asserted.
      'FlashList',
      null,
      data.map((item, index) =>
        createElement(Fragment, { key: index }, renderItem({ item, index }))
      )
    );
  },
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ canGoBack: () => false, back: vi.fn() }),
}));

vi.mock('@/components/ui/icons', () => ({
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  Search: 'Search',
  X: 'X',
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
// `Button` (the later-page retry CTA) wraps its label in this provider, so the
// text mock must export the same context the real module does.
vi.mock('@/components/ui/text', async () => {
  const { createContext } = await import('react');
  return { Text: 'Text', TextClassContext: createContext<string | undefined>(undefined) };
});
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#888888' }),
}));
vi.mock('@/lib/pr-review/file-navigator-bridge', () => ({
  requestScrollToFile: (...args: unknown[]) => {
    scrollRequests.push(args[0]);
  },
}));
vi.mock('@/components/pr-review/pr-review-unavailable-actions', () => ({
  PrReviewUnavailableActions: 'PrReviewUnavailableActions',
}));

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  View: 'View',
  Pressable: 'Pressable',
  TextInput: 'TextInput',
  ActivityIndicator: 'ActivityIndicator',
  Platform: platformState,
  // `@/components/ui/input` reads `I18nManager.isRTL` through
  // `withRtlInputAlignment` on every render.
  I18nManager: { isRTL: false },
}));

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => insetsState,
}));

vi.mock('@/components/pr-review/diff/pr-diff-navigator-file-row', () => ({
  NavigatorFileRow: (props: {
    file: PrReviewFile;
    viewed: boolean;
    onSelect: () => void;
    onToggleViewed: () => void;
  }) => {
    rowRenders.push({
      path: props.file.path,
      onSelect: props.onSelect,
      onToggleViewed: props.onToggleViewed,
    });
    return null;
  },
}));

// ── Hook mocks (module-level mutable state, reset per test) ────────────────

type ListQueryResult = {
  query: {
    isLoading: boolean;
    isFetching: boolean;
    isFetchingNextPage: boolean;
    hasNextPage: boolean;
    fetchNextPage: () => unknown;
    refetch: () => unknown;
  };
  files: PrReviewFile[];
  firstPageErrorState: { kind: 'permission' | 'not-found' | 'retryable' | 'reconnect' } | null;
  laterPageError: boolean;
};

type ViewedResult = {
  isViewed: (path: string) => boolean;
  toggle: (path: string) => void;
  isLoading: boolean;
};

type FetchAllResult = {
  run: () => unknown;
  loadedFiles: number;
  totalFiles: null;
  feedback: SurfaceFeedback<PageRunFailure>;
  failure: PageRunFailure | null;
};

let listQueryResult: ListQueryResult = {
  query: {
    isLoading: false,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    fetchNextPage: fetchNextPageMock,
    refetch: vi.fn(),
  },
  files: [],
  firstPageErrorState: null,
  laterPageError: false,
};
let viewedResult: ViewedResult = {
  isViewed: () => false,
  toggle: () => undefined,
  isLoading: false,
};
let fetchAllResult: FetchAllResult = {
  run: fetchAllRunMock,
  feedback: { status: 'idle' },
  loadedFiles: 0,
  totalFiles: null,
  failure: null,
};

vi.mock('@/lib/pr-review/diff/pr-review-file-list-state', () => ({
  usePrReviewFileListQuery: () => listQueryResult,
  usePrReviewViewedFiles: (...args: unknown[]) => {
    viewedFilesCalls.push(args);
    return viewedResult;
  },
  useFetchToCompletion: () => fetchAllResult,
}));

// ── Helpers ────────────────────────────────────────────────────────────────

function makeFile(path: string): PrReviewFile {
  return {
    path,
    previousPath: null,
    status: 'modified',
    additions: 0,
    deletions: 0,
    patch: null,
    patchMissing: false,
  };
}

const BASE_PROPS = {
  owner: 'octocat',
  repo: 'hello-world',
  number: 7,
  headSha: 'sha',
  changedFiles: 1,
};

async function mountNavigator() {
  const result = await renderWithProviders(createElement(PrDiffFileNavigator, BASE_PROPS));
  return result;
}

// The navigator's field is `@/components/ui/input`: the accessibility label
// sits on the composite and on the host TextInput it renders. Match the host so
// the lookup stays single (`findByProps` throws on two matches).
function isSearchInput(node: { type: unknown; props: { accessibilityLabel?: string } }) {
  return (
    String(node.type) === 'TextInput' && node.props.accessibilityLabel === 'Filter files by path'
  );
}

function findSearchInput(renderer: Awaited<ReturnType<typeof mountNavigator>>['renderer']) {
  return renderer.root.find(node => isSearchInput(node));
}

function typeSearch(
  renderer: Awaited<ReturnType<typeof mountNavigator>>['renderer'],
  text: string
) {
  const input = findSearchInput(renderer);
  act(() => {
    (input.props.onChangeText as (value: string) => void)(text);
  });
}

// Every string a mocked `Text` node rendered, one per line: the terminal
// states are asserted on their copy, not on a key name.
function renderedText(renderer: RenderWithProvidersResult['renderer']) {
  return renderer.root
    .findAll(node => String(node.type) === 'Text')
    .map(node => (typeof node.props.children === 'string' ? node.props.children : ''))
    .join('\n');
}

function findRetryButton(renderer: Awaited<ReturnType<typeof mountNavigator>>['renderer']) {
  return renderer.root.findByProps({ accessibilityLabel: 'Retry loading more files' });
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('PrDiffFileNavigator later-page retry (finding 1)', () => {
  beforeEach(() => {
    fetchNextPageMock.mockReset();
    fetchAllRunMock.mockReset();
    rowRenders.length = 0;
    flashListProps.current = null;
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: true,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [makeFile('src/a.ts')],
      firstPageErrorState: null,
      laterPageError: true,
    };
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
  });

  it('shows a retry CTA for a failed later page with no active search', async () => {
    const { renderer } = await mountNavigator();

    expect(findRetryButton(renderer)).toBeTruthy();
  });

  it('announces the later-page failure through AccessibleStatus', async () => {
    const { renderer } = await mountNavigator();

    const statuses = renderer.root.findAll(node => String(node.type) === 'AccessibleStatus');
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.props.message).toBe(i18n.t('prReview.fileNavigator.couldNotLoadMoreFiles'));
    expect(statuses[0]?.props.tone).toBe('error');
    expect(statuses[0]?.props.className).toBe('text-xs');
  });

  it('retries the failed page via fetchNextPage when the CTA is pressed', async () => {
    const { renderer } = await mountNavigator();

    const button = findRetryButton(renderer);
    act(() => {
      (button.props.onPress as () => void)();
    });

    expect(fetchNextPageMock).toHaveBeenCalledTimes(1);
  });

  it('does not show the later-page CTA when a search is active', async () => {
    const { renderer } = await mountNavigator();

    typeSearch(renderer, 'src');

    expect(
      renderer.root.findAllByProps({ accessibilityLabel: 'Retry loading more files' })
    ).toHaveLength(0);
  });
});

describe('PrDiffFileNavigator stable row callbacks (finding 2)', () => {
  beforeEach(() => {
    fetchNextPageMock.mockReset();
    fetchAllRunMock.mockReset();
    rowRenders.length = 0;
    flashListProps.current = null;
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [makeFile('src/a.ts')],
      firstPageErrorState: null,
      laterPageError: false,
    };
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
  });

  it('keeps the search input mounted while the list becomes empty and returns', async () => {
    const { renderer } = await mountNavigator();
    const input = findSearchInput(renderer);
    typeSearch(renderer, 'missing');
    expect(findSearchInput(renderer)).toBe(input);
    const centered = renderer.root.find(node => String(node.type) === 'CenteredState');
    expect(centered.findByProps({ children: 'No files match "missing"' })).toBeDefined();
    const header = renderer.root.findByProps({ collapsable: false });
    expect(header.find(node => isSearchInput(node))).toBe(input);
    expect(header.parent).toBe(centered.parent);
    typeSearch(renderer, 'src');
    expect(findSearchInput(renderer)).toBe(input);
    expect(renderer.root.findAll(node => String(node.type) === 'CenteredState')).toHaveLength(0);
  });

  it.each(['permission', 'not-found', 'retryable', 'reconnect'] as const)(
    'centers the %s body outside the list',
    async kind => {
      listQueryResult.files = [];
      listQueryResult.firstPageErrorState = { kind };
      const { renderer } = await mountNavigator();
      expect(renderer.root.findAll(node => String(node.type) === 'CenteredState')).toHaveLength(1);
      expect(flashListProps.current).toBeNull();
      expect(findSearchInput(renderer)).toBeDefined();
      // The retry CTA is the shared `Button`, which forwards this label to the
      // pressable it renders; count the host node so the composite and its
      // element are not read as two controls.
      const retries = renderer.root.findAll(
        node =>
          typeof node.type === 'string' && node.props.accessibilityLabel === 'Retry loading files'
      );
      if (kind === 'retryable' || kind === 'reconnect') {
        expect(retries).toHaveLength(1);
        const retry = retries[0];
        if (!retry) {
          throw new Error('missing retry');
        }
        act(() => {
          (retry.props.onPress as () => void)();
        });
        expect(listQueryResult.query.refetch).toHaveBeenCalledOnce();
      } else {
        expect(retries).toHaveLength(0);
      }
    }
  );

  it('renders the empty state without mounting a list', async () => {
    listQueryResult.files = [];
    const { renderer } = await mountNavigator();
    const empty = renderer.root.find(node => String(node.type) === 'EmptyState');
    expect(empty.props.placement).toBeUndefined();
    expect(flashListProps.current).toBeNull();
  });

  it('does not re-render the memoized row on a search keystroke', async () => {
    const { renderer } = await mountNavigator();

    expect(rowRenders).toHaveLength(1);

    typeSearch(renderer, 'src');

    // The file still matches the search, so the row stays mounted. Stable
    // callbacks make the memo hit, so the row does not render again.
    expect(rowRenders).toHaveLength(1);
  });
});

describe('PrDiffFileNavigator onEndReached gating (finding 3)', () => {
  beforeEach(() => {
    fetchNextPageMock.mockReset();
    fetchAllRunMock.mockReset();
    rowRenders.length = 0;
    flashListProps.current = null;
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: true,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [makeFile('src/a.ts')],
      firstPageErrorState: null,
      laterPageError: false,
    };
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
  });

  it('loads the next page on end-reached with no active search', async () => {
    await mountNavigator();

    const onEndReached = flashListProps.current?.onEndReached as () => void;
    onEndReached();

    expect(fetchNextPageMock).toHaveBeenCalledTimes(1);
  });

  it('does not load the next page on end-reached during an active search', async () => {
    const { renderer } = await mountNavigator();

    typeSearch(renderer, 'src');

    const onEndReached = flashListProps.current?.onEndReached as () => void;
    onEndReached();

    expect(fetchNextPageMock).not.toHaveBeenCalled();
  });
});

describe('PrDiffFileNavigator active-search fetch-to-completion (finding 4)', () => {
  beforeEach(() => {
    fetchNextPageMock.mockReset();
    fetchAllRunMock.mockReset();
    rowRenders.length = 0;
    flashListProps.current = null;
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: true,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [makeFile('src/a.ts')],
      firstPageErrorState: null,
      laterPageError: false,
    };
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
  });

  it('starts fetch-to-completion when a search becomes active', async () => {
    const { renderer } = await mountNavigator();

    // No active search yet: fetch-to-completion must not have run.
    expect(fetchAllRunMock).not.toHaveBeenCalled();

    typeSearch(renderer, 'src');

    expect(fetchAllRunMock).toHaveBeenCalledTimes(1);
  });

  it('shows the load-all retry when fetch-to-completion has an error', async () => {
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'failed', failure: { kind: 'load-all-failed', at: 1 } },
      loadedFiles: 1,
      totalFiles: null,
      failure: { kind: 'load-all-failed', at: 1 },
    };
    const { renderer } = await mountNavigator();

    expect(
      renderer.root.findByProps({ accessibilityLabel: 'Retry loading all files' })
    ).toBeTruthy();
  });
});

describe('PrDiffFileNavigator stale row callbacks (finding 5)', () => {
  beforeEach(() => {
    fetchNextPageMock.mockReset();
    fetchAllRunMock.mockReset();
    rowRenders.length = 0;
    flashListProps.current = null;
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [makeFile('src/a.ts')],
      firstPageErrorState: null,
      laterPageError: false,
    };
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
  });

  it('calls the latest viewed.toggle after the hook returns a new viewed object', async () => {
    const toggleA = vi.fn(() => undefined);
    viewedResult = { isViewed: () => false, toggle: toggleA, isLoading: false };

    const { renderer } = await mountNavigator();

    // The hook now returns a new `viewed` object (e.g. after a head-SHA change).
    const toggleB = vi.fn(() => undefined);
    viewedResult = { isViewed: () => false, toggle: toggleB, isLoading: false };
    typeSearch(renderer, 'src');

    // The cached row callback must call the latest toggle, not the stale one.
    const firstRender = rowRenders[0];
    if (!firstRender) {
      throw new Error('expected a row render');
    }
    const onToggleViewed = firstRender.onToggleViewed;
    act(() => {
      onToggleViewed();
    });

    expect(toggleB).toHaveBeenCalledTimes(1);
    expect(toggleA).not.toHaveBeenCalled();
  });
});

describe('PrDiffFileNavigator list bottom inset (plan §6)', () => {
  beforeEach(() => {
    fetchNextPageMock.mockReset();
    fetchAllRunMock.mockReset();
    rowRenders.length = 0;
    flashListProps.current = null;
    platformState.OS = 'ios';
    insetsState.bottom = 0;
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [makeFile('src/a.ts')],
      firstPageErrorState: null,
      laterPageError: false,
    };
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
  });

  function listContentStyle(): Record<string, unknown> | null {
    return (
      (flashListProps.current?.contentContainerStyle as Record<string, unknown> | null) ?? null
    );
  }

  it('keeps the 32-point base padding on iOS regardless of the inset', async () => {
    platformState.OS = 'ios';
    insetsState.bottom = 34;
    await mountNavigator();

    expect(listContentStyle()).toEqual({ paddingBottom: 32, paddingTop: 8 });
  });

  it('keeps the 32-point base padding on Android at a zero inset', async () => {
    platformState.OS = 'android';
    insetsState.bottom = 0;
    await mountNavigator();

    expect(listContentStyle()).toEqual({ paddingBottom: 32, paddingTop: 8 });
  });

  it('adds the Android system inset to the list bottom padding', async () => {
    platformState.OS = 'android';
    insetsState.bottom = 34;
    await mountNavigator();

    expect(listContentStyle()).toEqual({ paddingBottom: 66, paddingTop: 8 });
  });
});

// s6 (identity rule 17): the sheet toggling a file here and the diff list
// behind it share the viewed store, so both must key it by the LIVE provider
// ref. A bare triple would silently collide across providers and GitLab
// instances; the store only folds the collision-free key when it receives
// the ref.
describe('PrDiffFileNavigator viewed-set provider keying (s6)', () => {
  const GITLAB_REF: ProviderPrRef = {
    platform: 'gitlab',
    projectPath: 'group/sub/repo',
    mrIid: 12,
  };

  beforeEach(() => {
    viewedFilesCalls.length = 0;
    scrollRequests.length = 0;
    rowRenders.length = 0;
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [makeFile('src/a.ts')],
      firstPageErrorState: null,
      laterPageError: false,
    };
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
  });

  it('keys the viewed set by the provider ref under the provider scope', async () => {
    await renderWithProviders(
      <ProviderPrScopeProvider value={{ ref: GITLAB_REF, organizationId: null }}>
        <PrDiffFileNavigator {...BASE_PROPS} />
      </ProviderPrScopeProvider>
    );

    expect(viewedFilesCalls[0]).toEqual([GITLAB_REF, 'sha']);
  });

  it('falls back to the GitHub ref triple on the GitHub route', async () => {
    await renderWithProviders(<PrDiffFileNavigator {...BASE_PROPS} />);

    expect(viewedFilesCalls[0]).toEqual([
      { platform: 'github', owner: 'octocat', repo: 'hello-world', number: 7 },
      'sha',
    ]);
  });

  // The scroll request carries the same live ref the viewed set uses, so the
  // bridge resolves its provider-scoped key (rule 17) from the identity the
  // call site hands it.
  it('carries the provider ref on the scroll request under the provider scope', async () => {
    await renderWithProviders(
      <ProviderPrScopeProvider value={{ ref: GITLAB_REF, organizationId: null }}>
        <PrDiffFileNavigator {...BASE_PROPS} />
      </ProviderPrScopeProvider>
    );

    const row = rowRenders.find(entry => entry.path === 'src/a.ts');
    if (!row) {
      throw new Error('navigator row for src/a.ts did not render');
    }
    act(() => {
      row.onSelect();
    });

    expect(scrollRequests).toEqual([
      {
        owner: 'octocat',
        repo: 'hello-world',
        number: 7,
        ref: GITLAB_REF,
        path: 'src/a.ts',
      },
    ]);
  });
});

// The terminal states speak the scope's provider: the navigator reuses the
// same `usePrDiffStateCopy` selector the Files tab reads, so a GitLab merge
// request keeps its own noun and only GitHub can blame a missing Kilo GitHub
// App (Bitbucket Cloud has no such App).
describe('PrDiffFileNavigator provider wording', () => {
  const GITHUB_APP_CLAUSE = "the Kilo GitHub App isn't installed on it";
  const NEUTRAL_DESCRIPTION =
    'The connection may have failed, or the item may be deleted or inaccessible.';

  const GITLAB_REF: ProviderPrRef = {
    platform: 'gitlab',
    projectPath: 'group/sub/repo',
    mrIid: 12,
  };
  const BITBUCKET_REF: ProviderPrRef = {
    platform: 'bitbucket',
    workspace: 'acme',
    repoSlug: 'widgets',
    prId: 42,
  };
  const GITHUB_REF: ProviderPrRef = {
    platform: 'github',
    owner: 'octocat',
    repo: 'hello-world',
    number: 7,
  };

  beforeEach(() => {
    fetchNextPageMock.mockReset();
    fetchAllRunMock.mockReset();
    rowRenders.length = 0;
    flashListProps.current = null;
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
  });

  function setFirstPageState(kind: 'not-found' | 'permission') {
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [],
      firstPageErrorState: { kind },
      laterPageError: false,
    };
  }

  // The 0-listed-files state: the read answered, and the navigator has no row
  // to show, which is the empty state rather than a terminal error.
  function setEmptyState() {
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [],
      firstPageErrorState: null,
      laterPageError: false,
    };
  }

  async function mountInScope(ref: ProviderPrRef) {
    const { renderer } = await renderWithProviders(
      <ProviderPrScopeProvider value={{ ref, organizationId: null }}>
        <PrDiffFileNavigator {...BASE_PROPS} />
      </ProviderPrScopeProvider>
    );
    return renderer;
  }

  it('says "merge request" and drops the GitHub App clause for GitLab', async () => {
    setFirstPageState('not-found');

    const text = renderedText(await mountInScope(GITLAB_REF));

    expect(text).toContain('Merge request unavailable');
    expect(text).toContain(NEUTRAL_DESCRIPTION);
    expect(text).not.toContain(GITHUB_APP_CLAUSE);
  });

  it('keeps the pull-request noun but drops the GitHub App clause for Bitbucket', async () => {
    setFirstPageState('not-found');

    const text = renderedText(await mountInScope(BITBUCKET_REF));

    expect(text).toContain('Pull request unavailable');
    expect(text).toContain(NEUTRAL_DESCRIPTION);
    expect(text).not.toContain(GITHUB_APP_CLAUSE);
  });

  it('keeps the GitHub App clause for GitHub', async () => {
    setFirstPageState('not-found');

    const text = renderedText(await mountInScope(GITHUB_REF));

    expect(text).toContain('Pull request unavailable');
    expect(text).toContain(GITHUB_APP_CLAUSE);
  });

  it('names a merge request in the GitLab permission copy', async () => {
    setFirstPageState('permission');

    const text = renderedText(await mountInScope(GITLAB_REF));

    expect(text).toContain("You don't have permission to view this merge request.");
    expect(text).not.toContain('this pull request');
  });

  it('keeps the pull-request permission copy for GitHub', async () => {
    setFirstPageState('permission');

    const text = renderedText(await mountInScope(GITHUB_REF));

    expect(text).toContain("You don't have permission to view this pull request.");
  });

  // The navigator's 0-listed-files state is the same shared empty state the
  // Files tab renders, so it reads the provider key too: a GitLab merge
  // request is never described as a pull request.
  const PULL_REQUEST_EMPTY = 'This pull request has no file changes.';
  const MERGE_REQUEST_EMPTY = 'This merge request has no file changes.';

  function emptyDescription(renderer: RenderWithProvidersResult['renderer']) {
    const empty = renderer.root.find(node => String(node.type) === 'EmptyState');
    return empty.props.description as string;
  }

  it('describes a GitLab empty file list as a merge request', async () => {
    setEmptyState();

    const description = emptyDescription(await mountInScope(GITLAB_REF));

    expect(description).toBe(MERGE_REQUEST_EMPTY);
  });

  it('keeps the pull-request empty copy for GitHub', async () => {
    setEmptyState();

    const description = emptyDescription(await mountInScope(GITHUB_REF));

    expect(description).toBe(PULL_REQUEST_EMPTY);
  });

  it('keeps the pull-request empty copy for Bitbucket', async () => {
    setEmptyState();

    const description = emptyDescription(await mountInScope(BITBUCKET_REF));

    expect(description).toBe(PULL_REQUEST_EMPTY);
  });
});

// The listed-file progress line inflects for the language it renders in, so the
// caller must hand i18next the count beside the figure the copy interpolates.
describe('PrDiffFileNavigator listed-file progress', () => {
  beforeEach(async () => {
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [makeFile('src/a.ts')],
      firstPageErrorState: null,
      laterPageError: false,
    };
    viewedResult = { isViewed: () => true, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
    await i18n.changeLanguage('fr');
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('agrees the French participle with the one listed file', async () => {
    const { renderer } = await renderWithProviders(
      createElement(PrDiffFileNavigator, { ...BASE_PROPS, changedFiles: 2 })
    );

    // Truncated: the copy names the listed files instead of the whole set.
    expect(renderedText(renderer)).toContain('1 sur 1 consulté parmi les fichiers affichés');
  });
});

describe('PrDiffFileNavigator body side insets', () => {
  const LANDSCAPE_LEFT = 51;

  beforeEach(() => {
    rowRenders.length = 0;
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [makeFile('src/a.ts')],
      firstPageErrorState: null,
      laterPageError: false,
    };
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
    insetsState.left = 0;
    insetsState.right = 0;
  });

  /** Every `View` that carries the helper's inline side padding. */
  function paddedViews(renderer: Awaited<ReturnType<typeof mountNavigator>>['renderer']) {
    return renderer.root.findAll(node => {
      if (String(node.type) !== 'View') {
        return false;
      }
      const style: unknown = node.props.style;
      return typeof style === 'object' && style !== null && 'paddingLeft' in style;
    });
  }

  it('clears the landscape cutout on the search block', async () => {
    insetsState.left = LANDSCAPE_LEFT;
    const { renderer } = await mountNavigator();

    // The fixed block above the list takes the padding: the search row, the
    // viewed count and the retry card are one column inside it. The 8 dp on
    // the other side is the shared helper's clearance for a side status area
    // that leaves the top inset at zero.
    expect(paddedViews(renderer).map(node => node.props.style)).toEqual([
      { paddingLeft: LANDSCAPE_LEFT, paddingRight: 8 },
    ]);
  });

  it('keeps the list a direct child of the sheet and insets it by margin', async () => {
    insetsState.left = LANDSCAPE_LEFT;
    await mountNavigator();

    // react-native-screens sizes a formSheet by finding the scroller among the
    // sheet's direct children, so the list cannot sit inside a padded wrapper:
    // it takes the same insets as a margin on its own frame.
    expect(flashListProps.current?.style).toEqual({
      marginLeft: LANDSCAPE_LEFT,
      marginRight: 8,
    });
  });

  it("keeps the header and the list as the sheet content's two children", async () => {
    const { renderer } = await renderWithProviders(
      createElement(PrDiffFileNavigator, {
        ...BASE_PROPS,
        header: createElement('NavigatorHeader'),
      })
    );

    // react-native-screens honors a formSheet's pinned header only when the
    // content's direct children are [header, scroll view]: the header and the
    // fixed search column share the first child, and the scroller is the
    // second. Keep them apart and a third sibling pins the list full-bleed over
    // the header.
    const blocks = renderer.root.findAll(
      node => String(node.type) === 'View' && node.props.collapsable === false
    );
    expect(blocks).toHaveLength(1);
    const block = blocks[0];
    if (block === undefined) {
      throw new Error('the navigator renders no header block');
    }
    const blockChildren = block.children.filter(child => typeof child !== 'string');
    // The header, then the search column: what the header child owns.
    expect(blockChildren).toHaveLength(2);
    expect(block.findAll(node => String(node.type) === 'NavigatorHeader')).toHaveLength(1);
    // The scroller is a sibling of that block, never inside it.
    expect(block.findAll(node => String(node.type) === 'FlashList')).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'FlashList')).toHaveLength(1);
  });

  it('leaves the portrait body without an inset style', async () => {
    const { renderer } = await mountNavigator();

    expect(paddedViews(renderer)).toHaveLength(0);
    expect(flashListProps.current?.style).toBeUndefined();
  });
});

describe('PrDiffFileNavigator pre-folded path search work', () => {
  const foldMock = vi.mocked(foldForSearch);
  const initialFiles = [makeFile('src/a.ts'), makeFile('src/b.ts'), makeFile('src/c.ts')];

  beforeEach(() => {
    fetchNextPageMock.mockReset();
    fetchAllRunMock.mockReset();
    rowRenders.length = 0;
    flashListProps.current = null;
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: false,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: initialFiles,
      firstPageErrorState: null,
      laterPageError: false,
    };
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
    foldMock.mockClear();
  });

  it('folds only the query per keystroke and re-folds paths only when files changes', async () => {
    const { renderer, queryClient } = await mountNavigator();
    expect(foldMock.mock.calls.map(([value]) => value)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
      '',
    ]);

    for (const query of ['src', 'APP', 'café', 'missing']) {
      foldMock.mockClear();
      typeSearch(renderer, query);
      expect(foldMock).toHaveBeenCalledTimes(1);
      expect(foldMock).toHaveBeenCalledWith(query);
    }

    const nextFiles = [makeFile('src/new/one.ts'), makeFile('src/new/two.ts')];
    listQueryResult = { ...listQueryResult, files: nextFiles };
    foldMock.mockClear();
    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(PrDiffFileNavigator, BASE_PROPS)
        )
      );
    });
    expect(foldMock.mock.calls.map(([value]) => value).toSorted()).toEqual(
      ['missing', 'src/new/one.ts', 'src/new/two.ts'].toSorted()
    );

    foldMock.mockClear();
    typeSearch(renderer, 'new');
    expect(foldMock).toHaveBeenCalledTimes(1);
    expect(foldMock).toHaveBeenCalledWith('new');
  });

  it('reuses prior entries and skips a full viewed recount when a page appends', async () => {
    const firstFiles = [makeFile('src/a.ts'), makeFile('src/b.ts')];
    listQueryResult = { ...listQueryResult, files: firstFiles };
    const isViewed = vi.fn((path: string) => path.endsWith('b.ts') || path.endsWith('c.ts'));
    viewedResult = { isViewed, toggle: vi.fn(() => undefined), isLoading: false };
    const prepareMock = vi.mocked(prepareNavigatorFiles);
    const navigatorCountMock = vi.mocked(countNavigatorViewedFiles);
    prepareMock.mockClear();
    navigatorCountMock.mockClear();
    const { renderer, queryClient } = await mountNavigator();

    expect(prepareMock).toHaveBeenCalledTimes(1);
    const firstPrepared = prepareMock.mock.results[0]?.value as PreparedNavigatorFiles;
    expect(navigatorCountMock).toHaveBeenCalledTimes(1);
    expect(navigatorCountMock.mock.calls[0]?.[0]).toBeNull();
    expect(navigatorCountMock.mock.calls[0]?.[1]).toBe(firstFiles);
    expect(navigatorCountMock.mock.calls[0]?.[2]).toBe(isViewed);
    const firstCountState = navigatorCountMock.mock.results[0]?.value as NavigatorViewedCount;
    expect(firstCountState.count).toBe(1);
    expect(renderedText(renderer)).toContain('1 of 2 viewed');

    const appended = [makeFile('src/c.ts')];
    const cumulative = [...firstFiles, ...appended];
    listQueryResult = { ...listQueryResult, files: cumulative };
    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(PrDiffFileNavigator, { ...BASE_PROPS, changedFiles: 3 })
        )
      );
    });

    expect(prepareMock).toHaveBeenCalledTimes(2);
    expect(prepareMock.mock.calls[1]?.[1]).toBe(firstPrepared);
    const secondPrepared = prepareMock.mock.results[1]?.value as PreparedNavigatorFiles;
    expect(secondPrepared.entries[0]).toBe(firstPrepared.entries[0]);
    expect(secondPrepared.entries[1]).toBe(firstPrepared.entries[1]);
    expect(navigatorCountMock).toHaveBeenCalledTimes(2);
    expect(navigatorCountMock.mock.calls[1]?.[0]).toBe(firstCountState);
    expect(navigatorCountMock.mock.calls[1]?.[1]).toBe(cumulative);
    expect(navigatorCountMock.mock.calls[1]?.[2]).toBe(isViewed);
    const secondCountState = navigatorCountMock.mock.results[1]?.value as NavigatorViewedCount;
    expect(secondCountState.count).toBe(2);
    expect(renderedText(renderer)).toContain('2 of 3 viewed');
  });

  it('folds only newly appended file objects when the next page keeps prior files', async () => {
    const firstFiles = [makeFile('src/a.ts'), makeFile('src/b.ts'), makeFile('src/c.ts')];
    listQueryResult = { ...listQueryResult, files: firstFiles };
    const { renderer, queryClient } = await mountNavigator();
    expect(foldMock.mock.calls.map(([value]) => value)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
      '',
    ]);

    const appended = [makeFile('src/d.ts'), makeFile('src/e.ts')];
    const cumulative = [...firstFiles, ...appended];
    listQueryResult = { ...listQueryResult, files: cumulative };
    foldMock.mockClear();
    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(PrDiffFileNavigator, BASE_PROPS)
        )
      );
    });

    expect(foldMock.mock.calls.map(([value]) => value).toSorted()).toEqual(
      ['', 'src/d.ts', 'src/e.ts'].toSorted()
    );
    expect(rowRenders.slice(-cumulative.length).map(row => row.path)).toEqual(
      cumulative.map(file => file.path)
    );
  });
});

describe('PrDiffFileNavigator search cancellation', () => {
  beforeEach(() => {
    fetchNextPageMock.mockReset();
    fetchAllRunMock.mockReset();
    rowRenders.length = 0;
    flashListProps.current = null;
    listQueryResult = {
      query: {
        isLoading: false,
        isFetching: false,
        isFetchingNextPage: false,
        hasNextPage: true,
        fetchNextPage: fetchNextPageMock,
        refetch: vi.fn(),
      },
      files: [makeFile('src/a.ts')],
      firstPageErrorState: null,
      laterPageError: false,
    };
    viewedResult = { isViewed: () => false, toggle: vi.fn(() => undefined), isLoading: false };
    fetchAllResult = {
      run: fetchAllRunMock,
      feedback: { status: 'idle' },
      loadedFiles: 0,
      totalFiles: null,
      failure: null,
    };
  });

  it('passes an active signal to search runs and aborts it when the search clears', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const run = vi.fn((signal?: AbortSignal) => {
      signals.push(signal);
    });
    fetchAllResult = { ...fetchAllResult, run };
    const { renderer } = await mountNavigator();

    typeSearch(renderer, 'src');
    expect(run).toHaveBeenCalledTimes(1);
    const activeSignal = signals[0];
    expect(activeSignal).toBeDefined();
    expect(activeSignal?.aborted).toBe(false);

    typeSearch(renderer, '   ');
    expect(activeSignal?.aborted).toBe(true);

    typeSearch(renderer, 'src');
    const secondSignal = signals[1];
    expect(secondSignal).toBeDefined();
    expect(secondSignal?.aborted).toBe(false);
  });

  it('aborts the active signal when the navigator unmounts', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const run = vi.fn((signal?: AbortSignal) => {
      signals.push(signal);
    });
    fetchAllResult = { ...fetchAllResult, run };
    const { renderer, unmount } = await mountNavigator();

    typeSearch(renderer, 'src');
    const activeSignal = signals[0];
    expect(activeSignal).toBeDefined();
    expect(activeSignal?.aborted).toBe(false);

    unmount();
    expect(activeSignal?.aborted).toBe(true);
  });

  it('passes the active signal when load-all retry is pressed during a search', async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const run = vi.fn((signal?: AbortSignal) => {
      signals.push(signal);
    });
    fetchAllResult = {
      ...fetchAllResult,
      run,
      feedback: { status: 'failed', failure: { kind: 'load-all-failed', at: 1 } },
      failure: { kind: 'load-all-failed', at: 1 },
    };
    const { renderer } = await mountNavigator();

    typeSearch(renderer, 'src');
    const button = renderer.root.findByProps({
      accessibilityLabel: 'Retry loading all files',
    });
    act(() => {
      (button.props.onPress as () => void)();
    });

    expect(run).toHaveBeenCalledTimes(1);
    const retrySignal = signals[0];
    expect(retrySignal).toBeDefined();
    expect(retrySignal?.aborted).toBe(false);

    typeSearch(renderer, '');
    expect(retrySignal?.aborted).toBe(true);
  });
});
