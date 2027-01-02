/* eslint-disable max-lines -- Submit-review, share, merge, and inset reachability tests share the direct-invocation screen harness. */
// Share, Submit review, and Merge remain in the header on every tab.
//
// This test renders the screen shell as a plain function call (the
// same pattern used by `pr-merge-sheet.test.tsx`) and walks the
// resulting tree to assert which affordances are present per tab.
// React hooks are stubbed so the call is a no-op, and every child
// component is mocked to a string node so the tree walk stays
// deterministic.

import * as React from 'react';
import { useFocusEffect } from 'expo-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import type * as ReactI18next from 'react-i18next';
import { PrReviewScreen } from './pr-review-screen';
import { type PendingReviewItem } from '@/lib/pr-review/pending-review-provider';
import { markRecentPrFailed, upsertRecentPr } from '@/lib/pr-review/recent-prs';

vi.mock('react-i18next', async importOriginal => {
  const actual = await importOriginal<typeof ReactI18next>();
  return {
    ...actual,
    useTranslation: () => {
      const i18n = actual.getI18n();
      return { t: i18n.t.bind(i18n), i18n };
    },
  };
});

const routerPush = vi.fn();
const routerBack = vi.fn();
const routerCanGoBack = vi.fn(() => true);
const routerDismissTo = vi.fn();
const shareMock = vi.hoisted(() => vi.fn(() => ({ action: 'sharedAction' })));
const consumeMergePartialSuccessMock = vi.hoisted(() =>
  vi.fn<() => { reason: string } | null>(() => null)
);

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof React>('react');
  return {
    ...actual,
    useState: vi.fn(
      <T,>(initial: T) => [initial, vi.fn() as () => void] as [T, (value: T) => void]
    ),
    useMemo: vi.fn(<T,>(factory: () => T) => factory()),
    // The provider scope context is only mounted by the provider route; the
    // GitHub route reads the fallback triple, which a null context selects.
    useContext: vi.fn(() => null),
    useRef: vi.fn(<T,>(initial: T) => {
      const ref: React.RefObject<T> = { current: initial };
      return ref;
    }),
    useEffect: vi.fn((_effect: React.EffectCallback) => {
      // no-op; the recents backfill and merge banner focus effect
      // aren't part of the header actions' reachability contract.
    }),
    useCallback: vi.fn(<T extends (...args: never[]) => unknown>(fn: T) => fn),
  };
});

vi.mock('expo-router', () => ({
  useFocusEffect: vi.fn(),
  useRouter: () => ({
    push: routerPush,
    back: routerBack,
    canGoBack: routerCanGoBack,
    dismissTo: routerDismissTo,
  }),
}));

vi.mock('@/components/ui/refresh-control', () => ({ RefreshControl: 'RefreshControl' }));
// The screen clears the window's side insets on the tab strip; the harness
// calls the component as a plain function, so the hook is a value the tests
// set (portrait by default).
const sideInsets = vi.hoisted(() => ({ style: undefined as Record<string, number> | undefined }));
vi.mock('@/lib/screen-insets', () => ({ useSideInsetStyle: () => sideInsets.style }));

vi.mock('react-native', () => ({
  BackHandler: { addEventListener: () => ({ remove: vi.fn() }) },
  Pressable: 'Pressable',
  RefreshControl: 'RefreshControl',
  ScrollView: 'ScrollView',
  Share: { share: shareMock },
  View: 'View',
  Platform: { OS: 'ios' },
}));

let prQueryResult: {
  data: unknown;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  error?: unknown;
} = {
  data: undefined,
  isLoading: true,
  isError: false,
  isFetching: false,
};

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => prQueryResult,
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock('@/components/ui/icons', () => ({
  Check: () => null,
  GitMerge: () => null,
  GitPullRequest: () => null,
  Share: () => null,
}));

vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    primaryForeground: '#FFFFFF',
    foreground: '#000000',
    mutedForeground: '#6F6A61',
  }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    githubPrReview: {
      getPullRequest: { queryOptions: () => ({ queryKey: [] }) },
      listChecks: { queryOptions: () => ({ queryKey: [] }) },
    },
    providerReview: {
      getPullRequest: { queryOptions: () => ({ queryKey: [] }) },
      listChecks: { queryOptions: () => ({ queryKey: [] }) },
      getMergeState: { queryOptions: () => ({ queryKey: [] }) },
    },
    githubApps: { getUserAuthorization: { queryKey: () => [] } },
  }),
}));

vi.mock('@/lib/pr-review/merge/merge-result-banner-store', () => ({
  consumeMergePartialSuccess: consumeMergePartialSuccessMock,
}));

vi.mock('@/lib/pr-review/recent-prs', () => ({
  upsertRecentPr: vi.fn(),
  markRecentPrFailed: vi.fn(),
}));

// A host-node mock keeps every prop the screen passes (including
// `eyebrowNumberOfLines`) on the node the `findElement` walk inspects, so the
// test can assert the header's contract directly. `headerRight` stays a named
// slot prop, which the walker follows into.
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/pr-review/merge/pr-merge-partial-success-banner', () => ({
  PrMergePartialSuccessBanner: 'PrMergePartialSuccessBanner',
}));
vi.mock('@/components/pr-review/pr-review-discussion-tab', () => ({
  PrReviewDiscussionTab: 'PrReviewDiscussionTab',
}));
vi.mock('@/components/pr-review/pr-review-files-tab', () => ({
  PrReviewFilesTab: 'PrReviewFilesTab',
}));
vi.mock('@/components/pr-review/pr-review-overview', () => ({
  PrReviewOverview: 'PrReviewOverview',
}));
vi.mock('@/components/pr-review/pr-review-tab-selector', () => ({
  PrReviewTabSelector: 'PrReviewTabSelector',
}));
vi.mock('@/components/detail-screen', () => ({
  DetailScreenScrollView: 'DetailScreenScrollView',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

// PendingReviewProvider is not used by PrReviewScreen directly, but
// the floating-actions test mocks this module; the screen import of
// @/lib/hooks/use-theme-colors already covers what we need. No-op
// stub here keeps the module resolvable in case any transitive import
// touches it.
vi.mock('@/lib/pr-review/pending-review-provider', () => ({
  usePendingReview: () => ({
    items: [] as PendingReviewItem[],
    addComment: vi.fn(() => undefined),
    updateComment: vi.fn(() => undefined),
    removeComment: vi.fn(() => undefined),
    clear: vi.fn(() => undefined),
  }),
}));

type FindElementArgs = {
  node: unknown;
  type: string;
  prop: string;
  value: unknown;
};

function findElement({ node, type, prop, value }: FindElementArgs): React.ReactElement | null {
  if (React.isValidElement(node)) {
    const element = node;
    const props = element.props as Record<string, unknown>;
    if (element.type === type && props[prop] === value) {
      return element;
    }
    const children = props.children;
    if (Array.isArray(children)) {
      for (const child of children) {
        const found = findElement({ node: child, type, prop, value });
        if (found) {
          return found;
        }
      }
    } else if (children !== undefined && children !== null) {
      const found = findElement({ node: children, type, prop, value });
      if (found) {
        return found;
      }
    }
    // Also walk into named slot props that carry a React node (e.g.
    // ScreenHeader's `headerRight`), so the reachability test can
    // find a Button mounted as a named slot without knowing the
    // component shape.
    const slotProps: readonly string[] = ['headerRight'];
    for (const slot of slotProps) {
      const slotValue = props[slot];
      if (slotValue !== undefined && slotValue !== null && slotValue !== children) {
        const found = findElement({ node: slotValue, type, prop, value });
        if (found) {
          return found;
        }
      }
    }
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement({ node: child, type, prop, value });
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function findScreenHeaderSubmitButton(): React.ReactElement | null {
  // eslint-disable-next-line new-cap
  const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
  return findElement({
    node: element,
    type: 'Button',
    prop: 'accessibilityLabel',
    value: 'Submit review',
  });
}

describe('PrReviewScreen Submit review reachability', () => {
  beforeEach(() => {
    routerPush.mockClear();
  });
  afterEach(() => {
    routerPush.mockReset();
  });

  it('renders the Submit review affordance on the Overview tab', () => {
    const button = findScreenHeaderSubmitButton();
    expect(button).not.toBeNull();
  });

  it.each(['overview', 'files', 'discussion'] as const)(
    'keeps compact actions on the %s tab',
    tab => {
      // A loaded request is what makes Share and Submit review actionable; the
      // tabs keep their own reachability contract per tab.
      prQueryResult = {
        data: {
          title: 'Fix the thing',
          state: 'open',
          mergeable: true,
          headSha: 'abc123',
          counts: { changedFiles: 1 },
        },
        isLoading: false,
        isError: false,
        isFetching: false,
      };
      vi.mocked(React.useState).mockReturnValueOnce([tab, vi.fn<() => void>()]);
      // eslint-disable-next-line new-cap
      const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
      for (const label of ['Share pull request', 'Submit review', 'Merge now']) {
        const button = findElement({
          node: element,
          type: 'Button',
          prop: 'accessibilityLabel',
          value: label,
        });
        expect(button).not.toBeNull();
        expect(button?.props).toEqual(expect.objectContaining({ size: 'icon' }));
        if (label !== 'Merge now') {
          expect(button?.props).toEqual(expect.objectContaining({ disabled: false }));
        }
      }
      const submit = findElement({
        node: element,
        type: 'Button',
        prop: 'accessibilityLabel',
        value: 'Submit review',
      });
      const submitProps = submit?.props as { onPress: () => void };
      submitProps.onPress();
      expect(routerPush).toHaveBeenCalledWith({
        pathname: '/(app)/pr-review/[owner]/[repo]/[number]/review-submit',
        params: { owner: 'octocat', repo: 'hello', number: 7 },
      });
      expect(
        findElement({
          node: element,
          type: {
            overview: 'PrReviewOverview',
            files: 'PrReviewFilesTab',
            discussion: 'PrReviewDiscussionTab',
          }[tab],
          prop: 'owner',
          value: 'octocat',
        })
      ).not.toBeNull();
    }
  );

  it('navigates to the review-submit route with owner/repo/number on press (Overview)', () => {
    const button = findScreenHeaderSubmitButton();
    if (!button) {
      throw new Error('Submit review button not found on Overview tab');
    }
    const onPress = (button.props as { onPress?: () => void }).onPress;
    onPress?.();

    expect(routerPush).toHaveBeenCalledTimes(1);
    expect(routerPush).toHaveBeenCalledWith({
      pathname: '/(app)/pr-review/[owner]/[repo]/[number]/review-submit',
      params: { owner: 'octocat', repo: 'hello', number: 7 },
    });
  });

  it.each([
    {
      ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 12 },
      href: '/(app)/pr-review/gitlab/group/repo/12/review-submit',
    },
    {
      ref: { platform: 'bitbucket', workspace: 'team', repoSlug: 'repo', prId: 12 },
      href: '/(app)/pr-review/bitbucket/team/repo/12/review-submit',
    },
  ])('keeps the $ref.platform review-submit route', ({ ref, href }) => {
    vi.mocked(React.useContext).mockReturnValue({ ref, organizationId: 'org' });
    prQueryResult = {
      data: { title: 'Bump the dep', state: 'open', mergeable: true },
      isLoading: false,
      isError: false,
      isFetching: false,
    };
    try {
      const button = findScreenHeaderSubmitButton();
      if (!button) {
        throw new Error('Provider Submit review button not found');
      }
      expect(button.props).toEqual(expect.objectContaining({ disabled: false }));
      const buttonProps = button.props as { onPress: () => void };
      buttonProps.onPress();
      expect(routerPush).toHaveBeenCalledWith(href);
    } finally {
      vi.mocked(React.useContext).mockReturnValue(null);
    }
  });
});

describe('PrReviewScreen share action', () => {
  beforeEach(() => {
    prQueryResult = {
      data: undefined,
      isLoading: true,
      isError: false,
      isFetching: false,
    };
    shareMock.mockClear();
  });

  it('renders the Share affordance in the header', () => {
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    const shareButton = findElement({
      node: element,
      type: 'Button',
      prop: 'accessibilityLabel',
      value: 'Share pull request',
    });
    expect(shareButton).not.toBeNull();
  });

  it('keeps Share inert until the request has loaded', () => {
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    const shareButton = findElement({
      node: element,
      type: 'Button',
      prop: 'accessibilityLabel',
      value: 'Share pull request',
    });
    if (!shareButton) {
      throw new Error('Share button not found');
    }
    // The harness invokes `onPress` directly, so only the affordance's state is
    // asserted here: a disabled control is what the reader meets.
    expect(shareButton.props).toEqual(expect.objectContaining({ disabled: true }));
  });

  it('shares the title and URL when the PR title is loaded', () => {
    prQueryResult = {
      data: { title: 'Fix the thing' },
      isLoading: false,
      isError: false,
      isFetching: false,
    };
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    const shareButton = findElement({
      node: element,
      type: 'Button',
      prop: 'accessibilityLabel',
      value: 'Share pull request',
    });
    if (!shareButton) {
      throw new Error('Share button not found');
    }
    const onPress = (shareButton.props as { onPress?: () => void }).onPress;
    onPress?.();

    expect(shareMock).toHaveBeenCalledTimes(1);
    expect(shareMock).toHaveBeenCalledWith({
      message: 'Fix the thing\nhttps://github.com/octocat/hello/pull/7',
    });
  });

  it('keeps Share disabled when a provider URL is unavailable', () => {
    vi.mocked(React.useContext).mockReturnValue({
      ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 12 },
      organizationId: null,
    });
    try {
      // eslint-disable-next-line new-cap
      const element = PrReviewScreen({ owner: 'group', repo: 'repo', number: 12 });
      const button = findElement({
        node: element,
        type: 'Button',
        prop: 'accessibilityLabel',
        value: 'Share merge request',
      });
      expect(button).not.toBeNull();
      expect(button?.props).toEqual(expect.objectContaining({ disabled: true }));
      const buttonProps = button?.props as { onPress: () => void };
      buttonProps.onPress();
      expect(shareMock).not.toHaveBeenCalled();
    } finally {
      vi.mocked(React.useContext).mockReturnValue(null);
    }
  });

  it('shares the merge request URL the read returned', () => {
    vi.mocked(React.useContext).mockReturnValue({
      ref: {
        platform: 'gitlab',
        projectPath: 'group/repo',
        mrIid: 12,
        // The instance the reader opened on, kept as identity.
        instanceHint: 'https://gitlab.staging.example',
      },
      organizationId: null,
    });
    prQueryResult = {
      data: {
        title: 'Bump the dep',
        webUrl: 'https://gl.example.com/group/repo/-/merge_requests/12',
      },
      isLoading: false,
      isError: false,
      isFetching: false,
    };
    try {
      // eslint-disable-next-line new-cap
      const element = PrReviewScreen({ owner: 'group', repo: 'repo', number: 12 });
      const button = findElement({
        node: element,
        type: 'Button',
        prop: 'accessibilityLabel',
        value: 'Share merge request',
      });
      if (!button) {
        throw new Error('Share button not found');
      }
      expect(button.props).toEqual(expect.objectContaining({ disabled: false }));
      (button.props as { onPress: () => void }).onPress();

      expect(shareMock).toHaveBeenCalledWith({
        message: 'Bump the dep\nhttps://gl.example.com/group/repo/-/merge_requests/12',
      });
    } finally {
      vi.mocked(React.useContext).mockReturnValue(null);
    }
  });
});

describe('PrReviewScreen Merge action', () => {
  const MERGEABLE_OVERVIEW = {
    state: 'open',
    mergeable: true,
    mergeableState: 'clean',
    number: 7,
    headSha: 'abc123',
    counts: { changedFiles: 1 },
    repo: { allowMergeCommit: true, allowSquashMerge: true, allowRebaseMerge: false },
  };

  function findHeaderMergeButton(): React.ReactElement | null {
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    return findElement({
      node: element,
      type: 'Button',
      prop: 'accessibilityLabel',
      value: 'Merge now',
    });
  }

  beforeEach(() => {
    routerPush.mockClear();
  });
  afterEach(() => {
    routerPush.mockReset();
    vi.mocked(React.useContext).mockReturnValue(null);
  });

  it('renders the Merge affordance for a mergeable open pull request', () => {
    prQueryResult = {
      data: MERGEABLE_OVERVIEW,
      isLoading: false,
      isError: false,
      isFetching: false,
    };
    expect(findHeaderMergeButton()).not.toBeNull();
  });

  it.each(['overview', 'files', 'discussion'])(
    'opens the merge confirmation sheet from %s',
    tab => {
      vi.mocked(React.useState).mockReturnValueOnce([tab, vi.fn<() => void>()]);
      prQueryResult = {
        data: MERGEABLE_OVERVIEW,
        isLoading: false,
        isError: false,
        isFetching: false,
      };
      const button = findHeaderMergeButton();
      if (!button) {
        throw new Error('Merge button not found');
      }
      expect(button.props).toEqual(expect.objectContaining({ disabled: false }));
      const buttonProps = button.props as { onPress?: () => void };
      buttonProps.onPress?.();

      expect(routerPush).toHaveBeenCalledTimes(1);
      expect(routerPush).toHaveBeenCalledWith({
        pathname: '/(app)/pr-review/[owner]/[repo]/[number]/merge',
        params: {
          owner: 'octocat',
          repo: 'hello',
          number: '7',
          mode: 'merge',
          method: 'merge',
          expectedHeadSha: 'abc123',
        },
      });
    }
  );

  it.each(['merged', 'closed', 'open'])(
    'disables Merge for an unavailable %s pull request',
    state => {
      prQueryResult = {
        data: { state, mergeable: null, mergeableState: null },
        isLoading: false,
        isError: false,
        isFetching: false,
      };
      const button = findHeaderMergeButton();
      expect(button).not.toBeNull();
      expect(button?.props).toEqual(expect.objectContaining({ disabled: true }));
    }
  );

  it('disables Merge while the PR data has not loaded', () => {
    prQueryResult = { data: undefined, isLoading: true, isError: false, isFetching: false };
    const button = findHeaderMergeButton();
    expect(button).not.toBeNull();
    expect(button?.props).toEqual(expect.objectContaining({ disabled: true }));
  });

  it.each(['', '   ', 'head-1'])(
    'disables Merge when the loaded head SHA is invalid (%j)',
    headSha => {
      prQueryResult = {
        data: { ...MERGEABLE_OVERVIEW, headSha },
        isLoading: false,
        isError: false,
        isFetching: false,
      };
      const button = findHeaderMergeButton();
      expect(button?.props).toEqual(expect.objectContaining({ disabled: true }));
    }
  );

  it('offers Merge for an open provider merge request and pushes its own sheet route', () => {
    // A GitLab/Bitbucket arm normalizes `mergeable` to null, so the gate keys
    // off the request state and the sheet reads the provider restrictions.
    vi.mocked(React.useContext).mockReturnValue({
      ref: { platform: 'gitlab', projectPath: 'group/sub/repo', mrIid: 12 },
      organizationId: null,
    });
    prQueryResult = {
      data: {
        state: 'open',
        mergeable: null,
        mergeableState: null,
        number: 12,
        headSha: 'abc123',
        repo: { allowMergeCommit: true, allowSquashMerge: true, allowRebaseMerge: false },
      },
      isLoading: false,
      isError: false,
      isFetching: false,
    };
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'group/sub', repo: 'repo', number: 12 });
    const button = findElement({
      node: element,
      type: 'Button',
      prop: 'accessibilityLabel',
      value: 'Merge now',
    });
    expect(button).not.toBeNull();
    if (!button) {
      throw new Error('Merge button not found for the provider arm');
    }
    const onPress = (button.props as { onPress?: () => void }).onPress;
    onPress?.();

    expect(routerPush).toHaveBeenCalledWith(
      '/(app)/pr-review/gitlab/group/sub/repo/12/merge?mode=merge&method=merge&expectedHeadSha=abc123'
    );
  });
});

describe('PrReviewScreen Overview scrolling', () => {
  beforeEach(() => {
    prQueryResult = {
      data: undefined,
      isLoading: true,
      isError: false,
      isFetching: false,
    };
  });

  function findOverviewScroll(): React.ReactElement | null {
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    return findElement({
      node: element,
      type: 'DetailScreenScrollView',
      prop: 'contentContainerClassName',
      value: 'gap-5 px-4 pt-3',
    });
  }

  it('does not wrap the Overview in a second scroller', () => {
    expect(findOverviewScroll()).toBeNull();
  });

  it('passes the refresh control to the Overview', () => {
    const renderScreen = PrReviewScreen;
    const element = renderScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    const overview = findElement({
      node: element,
      type: 'PrReviewOverview',
      prop: 'isActive',
      value: true,
    });
    expect(overview).not.toBeNull();
    if (!overview) {
      throw new Error('Overview not found');
    }
    const refresh = (overview.props as { refreshControl: React.ReactElement }).refreshControl;
    expect(refresh.type).toBe('RefreshControl');
    expect((refresh.props as { onRefresh: unknown }).onRefresh).toEqual(expect.any(Function));
  });
});

// The recents store is keyed on `owner/repo#number` and its rows navigate to
// the GitHub route, so only a GitHub pull request may be written there — a
// GitLab MR filed under that key would send the user to a GitHub PR on the
// way back. This describe is the only one that runs effects: the rest of the
// file asserts render output, where the recents backfill is noise.
describe('PrReviewScreen recents backfill per provider', () => {
  const GITLAB_SCOPE = {
    ref: { platform: 'gitlab', projectPath: 'group/sub/repo', mrIid: 12 },
    organizationId: null,
  };

  beforeEach(() => {
    vi.mocked(upsertRecentPr).mockClear();
    vi.mocked(markRecentPrFailed).mockClear();
    vi.mocked(React.useEffect).mockImplementation((effect: React.EffectCallback) => {
      effect();
    });
  });

  afterEach(() => {
    vi.mocked(React.useEffect).mockImplementation(() => undefined);
    vi.mocked(React.useContext).mockReturnValue(null);
  });

  it('writes a recents entry for a loaded GitHub pull request', () => {
    prQueryResult = {
      data: { title: 'Fix the thing' },
      isLoading: false,
      isError: false,
      isFetching: false,
    };
    // eslint-disable-next-line new-cap
    PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    expect(upsertRecentPr).toHaveBeenCalledWith(
      expect.objectContaining({ owner: 'octocat', repo: 'hello', number: 7, lastResult: 'ok' })
    );
  });

  it('marks the GitHub entry failed when the load errors', () => {
    prQueryResult = { data: undefined, isLoading: false, isError: true, isFetching: false };
    // eslint-disable-next-line new-cap
    PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    expect(markRecentPrFailed).toHaveBeenCalledWith({
      owner: 'octocat',
      repo: 'hello',
      number: 7,
      platform: 'github',
    });
  });

  it('files a loaded GitLab merge request under its GitLab identity, never a GitHub triple', () => {
    vi.mocked(React.useContext).mockReturnValue(GITLAB_SCOPE);
    prQueryResult = {
      data: { title: 'Bump the dep' },
      isLoading: false,
      isError: false,
      isFetching: false,
    };
    // eslint-disable-next-line new-cap
    PrReviewScreen({ owner: 'group/sub', repo: 'repo', number: 12 });
    expect(upsertRecentPr).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: 'group/sub',
        repo: 'repo',
        number: 12,
        platform: 'gitlab',
        title: 'Bump the dep',
        lastResult: 'ok',
      })
    );
    const written = vi.mocked(upsertRecentPr).mock.calls[0]?.[0];
    expect(written?.platform).toBe('gitlab');
    // No instance hint on the scope: no hint key on the entry.
    expect(written && 'instanceHint' in written).toBe(false);
  });

  it('keeps the GitLab instance hint on the entry for identity and recents', () => {
    vi.mocked(React.useContext).mockReturnValue({
      ref: {
        platform: 'gitlab',
        projectPath: 'group/sub/repo',
        mrIid: 12,
        instanceHint: 'https://gl.acme.dev',
      },
      organizationId: null,
    });
    prQueryResult = {
      data: { title: 'Bump the dep' },
      isLoading: false,
      isError: false,
      isFetching: false,
    };
    // eslint-disable-next-line new-cap
    PrReviewScreen({ owner: 'group/sub', repo: 'repo', number: 12 });
    expect(upsertRecentPr).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'gitlab', instanceHint: 'https://gl.acme.dev' })
    );
  });

  it('marks a GitLab merge request failed on its own row, not the GitHub twin', () => {
    vi.mocked(React.useContext).mockReturnValue(GITLAB_SCOPE);
    prQueryResult = { data: undefined, isLoading: false, isError: true, isFetching: false };
    // eslint-disable-next-line new-cap
    PrReviewScreen({ owner: 'group/sub', repo: 'repo', number: 12 });
    expect(markRecentPrFailed).toHaveBeenCalledWith({
      owner: 'group/sub',
      repo: 'repo',
      number: 12,
      platform: 'gitlab',
    });
  });
});

describe('PrReviewScreen fixed header and disabled actions', () => {
  afterEach(() => {
    vi.mocked(React.useContext).mockReturnValue(null);
  });

  it('keeps the title single-line and opts out of action stacking', () => {
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    const header = findElement({
      node: element,
      type: 'ScreenHeader',
      prop: 'allowHeaderRightStacking',
      value: false,
    });
    expect(header).not.toBeNull();
    expect(header?.props).toEqual(expect.objectContaining({ titleNumberOfLines: 1 }));
  });

  it('disables all actions after the initial load fails', () => {
    prQueryResult = { data: undefined, isLoading: false, isError: true, isFetching: false };
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    for (const label of ['Share pull request', 'Submit review', 'Merge now']) {
      const button = findElement({
        node: element,
        type: 'Button',
        prop: 'accessibilityLabel',
        value: label,
      });
      expect(button).not.toBeNull();
      expect(button?.props).toEqual(expect.objectContaining({ disabled: true }));
    }
  });

  it('disables every action when a terminal read replaces a loaded request', () => {
    // A refetch can fail after an earlier read left the request behind: the
    // body then shows the unavailable state while `pr.data` still holds the
    // merge request. The actions must follow the body, not the stale data.
    prQueryResult = {
      data: {
        title: 'Bump the dep',
        state: 'open',
        mergeable: true,
        webUrl: 'https://gl.example.com/group/repo/-/merge_requests/12',
      },
      isLoading: false,
      isError: true,
      error: { data: { code: 'NOT_FOUND' } },
      isFetching: false,
    };
    vi.mocked(React.useContext).mockReturnValue({
      ref: {
        platform: 'gitlab',
        projectPath: 'group/repo',
        mrIid: 12,
        instanceHint: 'https://gl.example.com',
      },
      organizationId: null,
    });
    try {
      // eslint-disable-next-line new-cap
      const element = PrReviewScreen({ owner: 'group', repo: 'repo', number: 12 });
      for (const label of ['Share merge request', 'Submit review', 'Merge now']) {
        const button = findElement({
          node: element,
          type: 'Button',
          prop: 'accessibilityLabel',
          value: label,
        });
        expect(button).not.toBeNull();
        expect(button?.props).toEqual(expect.objectContaining({ disabled: true }));
      }
    } finally {
      vi.mocked(React.useContext).mockReturnValue(null);
    }
  });

  it('keeps the actions available when a retryable read keeps the loaded request', () => {
    prQueryResult = {
      data: {
        title: 'Bump the dep',
        state: 'open',
        mergeable: true,
        headSha: 'abc123',
        webUrl: 'https://gl.example.com/group/repo/-/merge_requests/12',
      },
      isLoading: false,
      isError: true,
      error: { data: { code: 'BAD_GATEWAY' } },
      isFetching: false,
    };
    vi.mocked(React.useContext).mockReturnValue({
      ref: {
        platform: 'gitlab',
        projectPath: 'group/repo',
        mrIid: 12,
        instanceHint: 'https://gl.example.com',
      },
      organizationId: null,
    });
    try {
      // eslint-disable-next-line new-cap
      const element = PrReviewScreen({ owner: 'group', repo: 'repo', number: 12 });
      for (const label of ['Share merge request', 'Submit review', 'Merge now']) {
        const button = findElement({
          node: element,
          type: 'Button',
          prop: 'accessibilityLabel',
          value: label,
        });
        expect(button).not.toBeNull();
        expect(button?.props).toEqual(expect.objectContaining({ disabled: false }));
      }
    } finally {
      vi.mocked(React.useContext).mockReturnValue(null);
    }
  });

  it('switches to Overview when a terminal read fails from another tab', () => {
    // The reader had Files or Discussion open when a refetch turned terminal:
    // the cached tab bodies must unmount immediately and the stored tab must
    // reset so recovery does not return to the stale tab.
    for (const code of ['FORBIDDEN', 'NOT_FOUND', 'UNAUTHORIZED', 'PRECONDITION_FAILED'] as const) {
      for (const tab of ['files', 'discussion'] as const) {
        prQueryResult = {
          data: {
            title: 'Bump the dep',
            state: 'open',
            mergeable: true,
            headSha: 'abc123',
            counts: { changedFiles: 2 },
            commentCount: 3,
          },
          isLoading: false,
          isError: true,
          error: { data: { code } },
          isFetching: false,
        };
        const setTab = vi.fn<(value: unknown) => void>();
        vi.mocked(React.useState)
          .mockReturnValueOnce([tab, setTab])
          .mockReturnValueOnce([false, vi.fn<() => void>()])
          .mockReturnValueOnce(['branch-delete-failed', vi.fn<() => void>()]);
        vi.mocked(React.useEffect).mockClear();
        // eslint-disable-next-line new-cap
        const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
        expect(
          findElement({
            node: element,
            type: 'PrReviewFilesTab',
            prop: 'owner',
            value: 'octocat',
          })
        ).toBeNull();
        expect(
          findElement({
            node: element,
            type: 'PrReviewDiscussionTab',
            prop: 'owner',
            value: 'octocat',
          })
        ).toBeNull();
        expect(
          findElement({
            node: element,
            type: 'PrMergePartialSuccessBanner',
            prop: 'reason',
            value: 'branch-delete-failed',
          })
        ).toBeNull();
        expect(
          findElement({
            node: element,
            type: 'PrReviewOverview',
            prop: 'owner',
            value: 'octocat',
          })
        ).not.toBeNull();
        const selector = findElement({
          node: element,
          type: 'PrReviewTabSelector',
          prop: 'activeTab',
          value: 'overview',
        });
        expect(selector?.props).toEqual(
          expect.objectContaining({
            activeTab: 'overview',
            disabledTabs: ['files', 'discussion'],
            discussionCount: undefined,
          })
        );
        for (const effect of vi.mocked(React.useEffect).mock.calls) {
          effect[0]();
        }
        const reset = setTab.mock.calls.find(([arg]) => typeof arg === 'function')?.[0];
        expect(reset).toEqual(expect.any(Function));
        expect((reset as (current: string) => string)('files')).toBe('overview');
        expect((reset as (current: string) => string)('discussion')).toBe('overview');
        expect((reset as (current: string) => string)('overview')).toBe('overview');
      }
    }
  });

  it('keeps the Overview tab reachable after the initial load fails', () => {
    prQueryResult = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: { data: { code: 'NOT_FOUND' } },
      isFetching: false,
    };
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    const selector = findElement({
      node: element,
      type: 'PrReviewTabSelector',
      prop: 'activeTab',
      value: 'overview',
    });
    expect(selector?.props).toEqual(
      expect.objectContaining({ disabledTabs: ['files', 'discussion'] })
    );
  });

  it('keeps every tab reachable while a retryable read keeps the loaded request', () => {
    for (const tab of ['files', 'discussion'] as const) {
      prQueryResult = {
        data: {
          title: 'Bump the dep',
          state: 'open',
          mergeable: true,
          headSha: 'abc123',
          counts: { changedFiles: 2 },
          commentCount: 3,
        },
        isLoading: false,
        isError: true,
        error: { data: { code: 'BAD_GATEWAY' } },
        isFetching: false,
      };
      vi.mocked(React.useState).mockReturnValueOnce([tab, vi.fn<() => void>()]);
      // eslint-disable-next-line new-cap
      const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
      const selector = findElement({
        node: element,
        type: 'PrReviewTabSelector',
        prop: 'activeTab',
        value: tab,
      });
      expect(selector?.props).toEqual(
        expect.objectContaining({ activeTab: tab, disabledTabs: [], discussionCount: 3 })
      );
      const bodyType = tab === 'files' ? 'PrReviewFilesTab' : 'PrReviewDiscussionTab';
      expect(
        findElement({
          node: element,
          type: bodyType,
          prop: 'owner',
          value: 'octocat',
        })
      ).not.toBeNull();
    }
  });

  it('disables Review and Merge at the Bitbucket organization boundary', () => {
    vi.mocked(React.useContext).mockReturnValue({
      ref: { platform: 'bitbucket', workspace: 'team', repoSlug: 'repo', prId: 7 },
      organizationId: null,
    });
    prQueryResult = { data: undefined, isLoading: true, isError: false, isFetching: false };
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'team', repo: 'repo', number: 7 });
    for (const label of ['Submit review', 'Merge now']) {
      const button = findElement({
        node: element,
        type: 'Button',
        prop: 'accessibilityLabel',
        value: label,
      });
      expect(button).not.toBeNull();
      expect(button?.props).toEqual(expect.objectContaining({ disabled: true }));
    }
  });
});

describe('PrReviewScreen header eyebrow cap', () => {
  beforeEach(() => {
    prQueryResult = {
      data: undefined,
      isLoading: true,
      isError: false,
      isFetching: false,
    };
  });

  it('caps the repository eyebrow to a single line so it cannot wrap onto the title', () => {
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    const header = findElement({
      node: element,
      type: 'ScreenHeader',
      prop: 'eyebrowNumberOfLines',
      value: 1,
    });
    expect(header).not.toBeNull();
  });
});

describe('PrReviewScreen Back target', () => {
  beforeEach(() => {
    routerDismissTo.mockClear();
    prQueryResult = {
      data: undefined,
      isLoading: true,
      isError: false,
      isFetching: false,
    };
  });

  it('dismisses to the PR Review inbox instead of popping to the tab anchor', () => {
    // eslint-disable-next-line new-cap
    const element = PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    const header = findElement({
      node: element,
      type: 'ScreenHeader',
      prop: 'showBackButton',
      value: true,
    });
    expect(header).not.toBeNull();

    const onBack = (header?.props as { onBack?: () => void } | undefined)?.onBack;
    onBack?.();

    expect(routerDismissTo).toHaveBeenCalledExactlyOnceWith('/(app)/pr-review');
    expect(routerBack).not.toHaveBeenCalled();
  });
});

describe('PrReviewScreen partial-merge banner focus handling', () => {
  afterEach(() => {
    consumeMergePartialSuccessMock.mockReset();
    consumeMergePartialSuccessMock.mockReturnValue(null);
  });

  it('clears the reason when a focus consumes no pending result', () => {
    const setPartialMergeReason = vi.fn<(value: unknown) => void>();
    vi.mocked(React.useState)
      .mockReturnValueOnce(['overview', vi.fn<() => void>()])
      .mockReturnValueOnce([false, vi.fn<() => void>()])
      .mockReturnValueOnce([null, setPartialMergeReason]);
    consumeMergePartialSuccessMock
      .mockReturnValueOnce({ reason: 'branch-delete-failed' })
      .mockReturnValueOnce(null)
      .mockReturnValueOnce({ reason: 'fresh-reason' })
      .mockReturnValueOnce(null);

    // eslint-disable-next-line new-cap
    PrReviewScreen({ owner: 'octocat', repo: 'hello', number: 7 });
    const focusEffect = vi.mocked(useFocusEffect).mock.calls.at(-1)?.[0];
    expect(focusEffect).toBeTypeOf('function');

    focusEffect?.();
    focusEffect?.();
    focusEffect?.();
    focusEffect?.();

    expect(setPartialMergeReason.mock.calls).toEqual([
      ['branch-delete-failed'],
      [null],
      ['fresh-reason'],
      [null],
    ]);
  });
});

describe('PrReviewScreen tab strip side insets', () => {
  it('wraps the tab selector in the landscape side insets', () => {
    const style = { paddingLeft: 51, paddingRight: 8 };
    sideInsets.style = style;
    // This suite calls the screen shell as a plain function (as the rest of its
    // cases do), so the capitalised component name never reads as a call.
    const renderScreen = PrReviewScreen;
    const element = renderScreen({ owner: 'octocat', repo: 'hello', number: 7 });

    // The strip keeps its 14 dp gutter inside a wrapper that clears the
    // cutout: a padding written on the gutter box would replace that gutter.
    const wrapper = findElement({ node: element, type: 'View', prop: 'style', value: style });
    expect(wrapper).not.toBeNull();
    expect(
      findElement({ node: wrapper, type: 'View', prop: 'className', value: 'px-4 pb-2 pt-3' })
    ).not.toBeNull();

    sideInsets.style = undefined;
  });
});
