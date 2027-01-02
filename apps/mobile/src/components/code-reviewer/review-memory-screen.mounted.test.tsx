/* eslint-disable max-lines -- cohesive mounted suite for the review-memory screen state contract */

// Review-memory screen state contract: loading skeleton, retryable summary and
// proposals errors, the feature-disabled off-state (enable CTA for billing
// roles and for a loading/error permission, static text with no CTA for a
// plain member), the empty state, and the paginated happy list. The query
// layer is mocked so each state is driven directly through the screen JSX.

import { createElement, Fragment, type ReactElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { ReviewMemoryScreen } from './review-memory-screen';
import { collectAccessibilityLabels, collectText } from './review-memory-screen.test-helpers';

// The migrated proposal rows draw through `RowSkeleton`, whose switch/row
// primitive reaches the haptics module; the module import loads the expo
// runtime, which needs `__DEV__` in this harness. The haptic itself is the
// primitive's own contract, tested beside it.
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn(), notificationAsync: vi.fn() }));

// The header's scope subtitle reads the membership list; this suite tests the
// memory body, so the subtitle is a fixed name for each kind of scope.
vi.mock('@/lib/hooks/use-reviewer-scope-title', () => ({
  useReviewerScopeTitle: (scope: string) => (scope === 'personal' ? 'Personal' : 'Drain Labs'),
}));

vi.mock('@/components/code-reviewer/review-memory-analyze-section', () => ({
  ReviewMemoryAnalyzeSection: 'ReviewMemoryAnalyzeSection',
}));
vi.mock('@/components/code-reviewer/review-memory-proposal-sheet', () => ({
  ReviewMemoryProposalSheet: 'ReviewMemoryProposalSheet',
}));
// The screen reads route focus to close the proposal sheet when the route is
// left, and the sheet's own suite owns that behavior; the state contract below
// only needs the hook to exist.
vi.mock('expo-router', () => ({
  useFocusEffect: () => undefined,
  useRouter: () => ({ push: vi.fn() }),
}));

const summary = vi.hoisted(() => ({
  isPending: false,
  isError: false,
  isFetching: false,
  error: null as unknown,
  data: null as unknown,
  refetch: vi.fn(),
}));

const proposals = vi.hoisted(() => ({
  isPending: false,
  isError: false,
  error: null as unknown,
  isFetching: false,
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  hasNextPage: false,
  data: null as unknown,
  refetch: vi.fn(),
  fetchNextPage: vi.fn(),
}));

const setEnabled = vi.hoisted(() => ({
  isPending: false,
  data: undefined as unknown,
  mutate: vi.fn(),
}));

const permission = vi.hoisted(() => ({
  status: 'ready' as 'loading' | 'error' | 'ready',
  canEdit: false,
}));

const queryErrors = vi.hoisted(() => ({
  errors: [] as { variant?: string; title?: string; onRetry?: () => void }[],
}));

const buttons = vi.hoisted(() => ({
  rendered: [] as { children?: unknown; onPress?: () => void; accessibilityLabel?: string }[],
}));

const switches = vi.hoisted(() => ({
  rendered: [] as {
    value?: boolean;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityHint?: string;
    accessibilityState?: { disabled?: boolean; busy?: boolean; checked?: boolean };
    onValueChange?: (value: boolean) => void;
  }[],
}));

const pressables = vi.hoisted(() => ({
  rendered: [] as {
    accessible?: boolean;
    importantForAccessibility?: string;
    accessibilityRole?: string;
    accessibilityLabel?: string;
    accessibilityState?: { disabled?: boolean; busy?: boolean; checked?: boolean };
    disabled?: boolean;
    onPress?: () => void;
  }[],
}));

const flashList = vi.hoisted(() => ({
  onEndReached: null as (() => void) | null,
}));

const tabScreen = vi.hoisted(() => ({ bottomPadding: 0 }));

const views = vi.hoisted(() => ({
  rendered: [] as { pointerEvents?: string; style?: { height?: number } }[],
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => summary,
  useInfiniteQuery: () => proposals,
  useMutation: () => setEnabled,
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    reviewMemory: {
      getDashboardSummary: {
        queryOptions: () => ({}),
        queryKey: () => ['summary'],
      },
      listProposalsPage: {
        infiniteQueryOptions: () => ({}),
      },
      setEnabled: {
        mutationOptions: () => ({}),
      },
    },
  }),
}));

vi.mock('@/lib/code-reviewer-config', () => ({
  PERSONAL_SCOPE: 'personal',
}));

vi.mock('@/lib/hooks/use-code-reviewer', () => ({
  useReviewerPermission: () => permission,
  useSetReviewMemoryEnabled: () => setEnabled,
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: 'gray' }),
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: vi.fn() },
}));

// The proposal sheet reads the reader's organization role for its refusal line
// (`@/lib/trial-refusal`), which resolves the membership list; only the list and
// the persisted selection are faked here.
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: 'org_1', isLoaded: true }),
}));
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({
    data: [{ organizationId: 'org_1', role: 'member' }],
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('react-native', () => ({
  View: (props: { children?: unknown; pointerEvents?: string; style?: { height?: number } }) => {
    views.rendered.push(props);
    return createElement('View', props);
  },
  // The migrated list rows draw their chevron through the directional icon.
  I18nManager: { isRTL: false },
  ActivityIndicator: 'ActivityIndicator',
  Platform: { OS: 'ios' },
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ fontScale: 1, width: 390, height: 844, scale: 3 }),
  Pressable: (props: {
    children?: unknown;
    disabled?: boolean;
    accessible?: boolean;
    importantForAccessibility?: string;
    accessibilityRole?: string;
    accessibilityLabel?: string;
    accessibilityState?: { disabled?: boolean; busy?: boolean; checked?: boolean };
    onPress?: () => void;
  }) => {
    pressables.rendered.push(props);
    return props.children;
  },
  Switch: (props: {
    value?: boolean;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityHint?: string;
    accessibilityState?: { disabled?: boolean; busy?: boolean; checked?: boolean };
    onValueChange?: (value: boolean) => void;
  }) => {
    switches.rendered.push(props);
    return 'Switch';
  },
}));

vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: {
    data?: unknown[];
    renderItem?: (info: { item: unknown; index: number }) => ReactElement;
    ListEmptyComponent?: ReactElement;
    ListFooterComponent?: ReactElement | null;
    onEndReached?: () => void;
  }): ReactElement | null => {
    flashList.onEndReached = props.onEndReached ?? null;
    const data = props.data ?? [];
    if (data.length === 0) {
      return props.ListEmptyComponent ?? null;
    }
    return createElement(
      'View',
      null,
      data.map((item, index) =>
        createElement(Fragment, { key: index }, props.renderItem?.({ item, index }))
      ),
      props.ListFooterComponent ?? null
    );
  },
}));

vi.mock('@/components/empty-state', () => ({
  StateAction: 'StateAction',
  EmptyState: ({
    title,
    description,
    action,
  }: {
    title: string;
    description?: ReactNode;
    action?: ReactNode;
  }) => createElement('EmptyState', null, `EMPTY:${title}`, description, action),
}));

vi.mock('@/components/query-error', () => ({
  QueryError: (props: { variant?: string; title?: string; onRetry?: () => void }) => {
    queryErrors.errors.push(props);
    return null;
  },
}));

vi.mock('@/components/screen-header', () => ({ ScreenHeader: () => null }));

vi.mock('@/components/tab-screen', () => ({
  useTabBarBottomPadding: () => tabScreen.bottomPadding,
}));

vi.mock('@/components/ui/button', () => ({
  Button: (props: { children?: unknown; onPress?: () => void; accessibilityLabel?: string }) => {
    buttons.rendered.push(props);
    return props.children;
  },
}));

vi.mock('@/components/ui/skeleton', () => ({ Skeleton: () => null }));

vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

vi.mock('@/components/ui/icons', () => ({
  Brain: 'Brain',
  ChevronLeft: 'ChevronLeft',
  ChevronRight: 'ChevronRight',
  Sparkles: 'Sparkles',
}));

function renderScreen(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(ReviewMemoryScreen, { scope: 'personal' }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

beforeEach(() => {
  summary.isPending = false;
  summary.isError = false;
  summary.isFetching = false;
  summary.error = null;
  summary.data = null;
  summary.refetch.mockClear();
  proposals.isPending = false;
  proposals.isError = false;
  proposals.isFetching = false;
  proposals.error = null;
  proposals.isFetchingNextPage = false;
  proposals.isFetchNextPageError = false;
  proposals.hasNextPage = false;
  proposals.data = null;
  proposals.refetch.mockClear();
  proposals.fetchNextPage.mockClear();
  setEnabled.isPending = false;
  setEnabled.data = undefined;
  setEnabled.mutate.mockClear();
  permission.status = 'ready';
  permission.canEdit = false;
  queryErrors.errors = [];
  buttons.rendered = [];
  switches.rendered = [];
  pressables.rendered = [];
  views.rendered = [];
  tabScreen.bottomPadding = 0;
  flashList.onEndReached = null;
});

describe('ReviewMemoryScreen loading', () => {
  it('renders the loading skeleton while the summary loads', () => {
    summary.isPending = true;

    const renderer = renderScreen();

    expect(collectAccessibilityLabels(renderer.toJSON())).toContain('Loading review memory');
  });
});

describe('ReviewMemoryScreen retryable errors', () => {
  it('renders a retryable error with Retry when the summary fails', () => {
    summary.isError = true;

    renderScreen();

    expect(flashList.onEndReached).toBeNull();
    expect(queryErrors.errors).toHaveLength(1);
    expect(queryErrors.errors[0]?.variant).toBe('server');
    expect(queryErrors.errors[0]?.onRetry).toBeDefined();
  });

  it('names a lost membership and offers no Retry for the summary read', () => {
    summary.isError = true;
    summary.error = { data: { code: 'UNAUTHORIZED' } };

    renderScreen();

    expect(queryErrors.errors).toHaveLength(1);
    expect(queryErrors.errors[0]?.variant).toBe('permission');
    expect(queryErrors.errors[0]?.onRetry).toBeUndefined();
  });

  it('renders a retryable error with Retry when the first proposals page fails', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 0 };
    proposals.isError = true;

    renderScreen();

    expect(flashList.onEndReached).toBeNull();
    expect(queryErrors.errors).toHaveLength(1);
    expect(queryErrors.errors[0]?.variant).toBe('server');
    expect(queryErrors.errors[0]?.onRetry).toBeDefined();
  });
});

describe('ReviewMemoryScreen feature disabled', () => {
  it('offers an enable CTA to billing roles', () => {
    summary.data = { enabled: false, repositories: [], openProposalCount: 0 };
    permission.canEdit = true;

    const renderer = renderScreen();

    const enable = renderer.root.findAll(node => String(node.type) === 'StateAction')[0];
    expect(enable?.props.label).toBe('Enable review memory');
    expect(enable?.props.icon).toBe('Sparkles');
    expect(enable?.props.onPress).toBeDefined();
    act(() => {
      (enable?.props.onPress as (() => void) | undefined)?.();
    });
    expect(setEnabled.mutate).toHaveBeenCalledWith(true);
  });

  it('shows static off-state text with no CTA for a plain member', () => {
    summary.data = { enabled: false, repositories: [], openProposalCount: 0 };
    permission.canEdit = false;

    const renderer = renderScreen();

    expect(collectText(renderer.toJSON())).toContain(
      'Only organization owners, admins, and billing managers can change review memory.'
    );
    expect(renderer.root.findAll(node => String(node.type) === 'StateAction')).toHaveLength(0);
  });

  it.each(['loading', 'error'] as const)(
    'shows the enable CTA instead of the member copy when permission is %s',
    status => {
      summary.data = { enabled: false, repositories: [], openProposalCount: 0 };
      permission.status = status;
      permission.canEdit = false;

      const renderer = renderScreen();

      expect(renderer.root.findAll(node => String(node.type) === 'StateAction')).toHaveLength(1);
      expect(collectText(renderer.toJSON())).not.toContain(
        'Only organization owners, admins, and billing managers can change review memory.'
      );
    }
  );
});

describe('ReviewMemoryScreen enabled state', () => {
  it('renders the on-state row above the empty proposals state', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 0 };
    permission.canEdit = true;
    proposals.data = { pages: [{ proposals: [], nextCursor: null }] };

    const renderer = renderScreen();

    const texts = collectText(renderer.toJSON());
    const rowIndex = texts.indexOf('Review memory is on');
    expect(rowIndex).toBeGreaterThanOrEqual(0);
    expect(rowIndex).toBeLessThan(texts.indexOf('EMPTY:No proposals'));
    expect(switches.rendered).toHaveLength(1);
    expect(switches.rendered[0]?.value).toBe(true);
    expect(switches.rendered[0]?.disabled).toBe(false);
  });

  it('names the switch and takes the sentence out of the accessibility tree', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 0 };
    permission.canEdit = true;
    proposals.data = { pages: [{ proposals: [], nextCursor: null }] };

    renderScreen();

    expect(switches.rendered).toHaveLength(1);
    expect(switches.rendered[0]).toMatchObject({
      accessibilityLabel: 'Review memory',
      accessibilityState: { checked: true, disabled: false },
    });
    const row = pressables.rendered.find(pressable => pressable.accessible === false);
    expect(row).toMatchObject({
      importantForAccessibility: 'no-hide-descendants',
    });
    expect(row?.accessibilityRole).toBeUndefined();
    expect(row?.accessibilityLabel).toBeUndefined();
  });

  it('turns review memory off from the row text and from the switch', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 0 };
    permission.canEdit = true;
    proposals.data = { pages: [{ proposals: [], nextCursor: null }] };

    renderScreen();

    const row = pressables.rendered.find(pressable => pressable.accessible === false);
    act(() => {
      row?.onPress?.();
    });
    expect(setEnabled.mutate).toHaveBeenCalledWith(false);
    act(() => {
      switches.rendered[0]?.onValueChange?.(false);
    });
    expect(setEnabled.mutate).toHaveBeenCalledTimes(2);
  });

  it('reserves the tab bar clearance after the last proposal row', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 1 };
    permission.canEdit = true;
    tabScreen.bottomPadding = 83;
    proposals.data = {
      pages: [
        {
          proposals: [{ id: 'p1', title: 'Add auth guidance', repo_full_name: 'acme/repo' }],
          nextCursor: null,
        },
      ],
    };

    renderScreen();

    expect(views.rendered.at(-1)).toMatchObject({ pointerEvents: 'none', style: { height: 83 } });
  });

  it('disables the row while the mutation settles', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 0 };
    permission.canEdit = true;
    proposals.data = { pages: [{ proposals: [], nextCursor: null }] };
    setEnabled.isPending = true;

    renderScreen();

    expect(switches.rendered[0]?.disabled).toBe(true);
    expect(switches.rendered[0]?.accessibilityState).toMatchObject({
      disabled: true,
      busy: true,
      checked: true,
    });
  });

  it('keeps the row visible and inert for a reader who cannot edit', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 0 };
    permission.canEdit = false;
    proposals.data = { pages: [{ proposals: [], nextCursor: null }] };

    const renderer = renderScreen();

    expect(switches.rendered).toHaveLength(1);
    expect(switches.rendered[0]?.disabled).toBe(true);
    expect(switches.rendered[0]?.accessibilityState).toMatchObject({
      checked: true,
      disabled: true,
    });
    expect(switches.rendered[0]?.accessibilityHint).toBe(
      'Only organization owners, admins, and billing managers can change review memory.'
    );
    expect(collectText(renderer.toJSON())).toContain(
      'Only organization owners, admins, and billing managers can change review memory.'
    );
  });
});

describe('ReviewMemoryScreen proposals', () => {
  it('renders the empty state when there are no proposals', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 0 };
    proposals.data = { pages: [{ proposals: [], nextCursor: null }] };

    const renderer = renderScreen();

    expect(collectText(renderer.toJSON())).toContain('EMPTY:No proposals');
    expect(flashList.onEndReached).toBeNull();
  });

  it('renders the paginated proposal list', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 1 };
    proposals.data = {
      pages: [
        {
          proposals: [{ id: 'p1', title: 'Add auth guidance', repo_full_name: 'acme/repo' }],
          nextCursor: null,
        },
      ],
    };

    const renderer = renderScreen();

    const texts = collectText(renderer.toJSON());
    expect(texts).toContain('Add auth guidance');
    expect(texts).toContain('acme/repo');
  });

  it('fetches the next page when the list end is reached', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 2 };
    proposals.data = {
      pages: [
        {
          proposals: [{ id: 'p1', title: 'First', repo_full_name: 'acme/repo' }],
          nextCursor: 'c1',
        },
      ],
    };
    proposals.hasNextPage = true;

    renderScreen();

    expect(flashList.onEndReached).toBeDefined();
    act(() => {
      flashList.onEndReached?.();
    });
    expect(proposals.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('does not fetch again while a next page is already loading', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 2 };
    proposals.data = {
      pages: [
        {
          proposals: [{ id: 'p1', title: 'First', repo_full_name: 'acme/repo' }],
          nextCursor: 'c1',
        },
      ],
    };
    proposals.hasNextPage = true;
    proposals.isFetchingNextPage = true;

    renderScreen();

    act(() => {
      flashList.onEndReached?.();
    });
    expect(proposals.fetchNextPage).not.toHaveBeenCalled();
  });

  it('shows the later-page error footer with a retry that fetches the next page', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 2 };
    proposals.data = {
      pages: [
        {
          proposals: [{ id: 'p1', title: 'First', repo_full_name: 'acme/repo' }],
          nextCursor: 'c1',
        },
      ],
    };
    proposals.isError = true;

    const renderer = renderScreen();

    expect(collectText(renderer.toJSON())).toContain("Couldn't load more");

    const retryButton = buttons.rendered.find(
      button => button.accessibilityLabel === 'Retry loading more'
    );
    expect(retryButton).toBeDefined();
    act(() => {
      retryButton?.onPress?.();
    });
    expect(proposals.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('does not auto-fetch from onEndReached while the next-page error is active', () => {
    summary.data = { enabled: true, repositories: [], openProposalCount: 2 };
    proposals.data = {
      pages: [
        {
          proposals: [{ id: 'p1', title: 'First', repo_full_name: 'acme/repo' }],
          nextCursor: 'c1',
        },
      ],
    };
    proposals.hasNextPage = true;
    proposals.isError = true;
    proposals.isFetchNextPageError = true;

    renderScreen();

    expect(flashList.onEndReached).toBeDefined();
    act(() => {
      flashList.onEndReached?.();
      flashList.onEndReached?.();
    });
    expect(proposals.fetchNextPage).not.toHaveBeenCalled();
  });
});
