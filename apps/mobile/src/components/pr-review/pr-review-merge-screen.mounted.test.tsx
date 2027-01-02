// The merge screen gates its sheet on the provider reads' DATA (ux2): an
// errored `providerReview.getMergeState` must not mount the GitLab sheet
// without its restrictions list, and an errored `providerReview.getCapabilities`
// must not mount the Bitbucket auto-merge sheet without its capability banner.
// The gate is data presence, not `isSuccess`: a foreground refresh whose
// refetch fails retains the last good read, and the open sheet must stay
// mounted on that retained data rather than drop the user's typed message.
// The failure body's Retry refetches the failed provider reads alongside the
// overview. Mounted with a keyed `useQuery` mock so each read can settle into a
// different state than its siblings.

/* eslint-disable require-await, @typescript-eslint/require-await -- the fake refetch factories settle without await because they resolve immediately */

import type * as ReactQuery from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { PrReviewMergeScreen } from './pr-review-merge-screen';
import { type ProviderPrScope, ProviderPrScopeProvider } from '@/lib/pr-review/provider-pr-ref';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

type MockQueryResult = {
  data: unknown;
  isLoading: boolean;
  isPending: boolean;
  isSuccess: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: () => Promise<unknown>;
};

type ResultKey = 'overview' | 'mergeState' | 'capabilities';

type CapturedQueryOptions = {
  queryKey: readonly unknown[];
  enabled?: boolean;
};

type MockState = {
  results: Partial<Record<ResultKey, MockQueryResult>>;
  params: Record<string, string | string[]>;
  scope: ProviderPrScope | null;
  queryOptions: CapturedQueryOptions[];
  sheetMounts: number;
};

const mock = vi.hoisted((): MockState => ({
  results: {},
  params: {},
  scope: null,
  queryOptions: [],
  sheetMounts: 0,
}));

function mockResult(overrides: Partial<MockQueryResult> = {}): MockQueryResult {
  return {
    data: undefined,
    isLoading: false,
    isPending: false,
    isSuccess: true,
    isError: false,
    isFetching: false,
    refetch: vi.fn(async () => undefined),
    ...overrides,
  };
}

function resultOf(key: ResultKey): MockQueryResult {
  const query = mock.results[key];
  if (query === undefined) {
    throw new Error(`the test did not set a mock result for the ${key} read`);
  }
  return query;
}

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof ReactQuery>()),
  useQuery: (options: CapturedQueryOptions) => {
    mock.queryOptions.push(options);
    return mock.results[String(options.queryKey[0]) as ResultKey];
  },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: vi.fn(), push: vi.fn() }),
  useLocalSearchParams: () => mock.params,
  useSegments: () => ['(app)'],
}));
vi.mock('react-native', () => ({
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
// The screen renders the UI spinner while the overview loads; the real one
// reaches the motion policy (expo-battery), unmocked in this harness.
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/pr-review/pr-form-sheet-chrome', () => ({
  PrFormSheetHeader: 'PrFormSheetHeader',
}));
vi.mock('@/components/pr-review/merge/pr-merge-sheet', async () => {
  const React = await import('react');
  function MockPrMergeSheet(props: Record<string, unknown>) {
    React.useEffect(() => {
      mock.sheetMounts += 1;
    }, []);
    return React.createElement('PrMergeSheet', props);
  }
  return { PrMergeSheet: MockPrMergeSheet };
});
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {},
  useTRPC: () => ({
    githubPrReview: { getPullRequest: { queryOptions: () => ({ queryKey: ['overview'] }) } },
    providerReview: {
      getPullRequest: { queryOptions: () => ({ queryKey: ['overview'] }) },
      getMergeState: { queryOptions: () => ({ queryKey: ['mergeState'] }) },
      getCapabilities: { queryOptions: () => ({ queryKey: ['capabilities'] }) },
    },
  }),
}));

function ScopeWrapper({ children }: Readonly<{ children: ReactNode }>) {
  const { scope } = mock;
  if (scope === null) {
    throw new Error('the test did not set a provider scope');
  }
  return <ProviderPrScopeProvider value={scope}>{children}</ProviderPrScopeProvider>;
}

const gitlabMergeState = {
  canMerge: false,
  approvalsRequired: 2,
  pipelineMustSucceed: true,
  conflicts: false,
  blockedReasons: [{ code: 'approvals', message: '2 approvals required' }],
};

const overviewData = {
  headSha: 'abc123',
  headRef: 'feature',
  isCrossRepo: false,
  prNodeId: 'gitlab:group/repo!12',
  title: 'Ship it',
  bodyMarkdown: '',
  baseRef: 'main',
  repo: { allowMergeCommit: true, allowSquashMerge: true, allowRebaseMerge: false },
};

const autoMergeUnsupported = { supported: false, reason: 'Workspace has no auto-merge' };

function gitlabMergeParams() {
  mock.params = {
    platform: 'gitlab',
    identity: ['group', 'repo', '12'],
    expectedHeadSha: overviewData.headSha,
  };
  mock.scope = {
    ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 12 },
    organizationId: null,
  };
}

function bitbucketAutoMergeParams() {
  mock.params = {
    platform: 'bitbucket',
    identity: ['ws', 'repo', '7'],
    mode: 'enable-auto-merge',
    expectedHeadSha: overviewData.headSha,
  };
  mock.scope = {
    ref: { platform: 'bitbucket', workspace: 'ws', repoSlug: 'repo', prId: 7 },
    organizationId: 'org-1',
  };
}

async function renderScreen() {
  return renderWithProviders(<PrReviewMergeScreen />, { wrapper: ScopeWrapper });
}

function findSheet(renderer: ReactTestRenderer) {
  return renderer.root.findAll(node => String(node.type) === 'PrMergeSheet');
}

function oneSheet(renderer: ReactTestRenderer): ReactTestInstance {
  const [sheet] = findSheet(renderer);
  if (sheet === undefined) {
    throw new Error('the merge sheet did not mount');
  }
  return sheet;
}

function findError(renderer: ReactTestRenderer) {
  return renderer.root.findAll(node => String(node.type) === 'QueryError');
}

function oneError(renderer: ReactTestRenderer): ReactTestInstance {
  const [error] = findError(renderer);
  if (error === undefined) {
    throw new Error('the failure body did not render');
  }
  return error;
}

beforeEach(() => {
  vi.clearAllMocks();
  mock.queryOptions = [];
  mock.sheetMounts = 0;
  mock.results = {
    overview: mockResult({ data: overviewData }),
    mergeState: mockResult({ data: gitlabMergeState }),
    capabilities: mockResult({ data: { autoMerge: autoMergeUnsupported } }),
  };
});

describe('PrReviewMergeScreen provider-read gating', () => {
  it('keeps the GitLab sheet unmounted when getMergeState fails while the overview succeeds', async () => {
    gitlabMergeParams();
    mock.results.mergeState = mockResult({ data: undefined, isSuccess: false, isError: true });
    const { renderer, unmount } = await renderScreen();
    expect(findSheet(renderer)).toHaveLength(0);
    expect(findError(renderer)).toHaveLength(1);
    unmount();
  });

  it('refetches the failed merge-state read alongside the overview on Retry', async () => {
    gitlabMergeParams();
    mock.results.mergeState = mockResult({ data: undefined, isSuccess: false, isError: true });
    const { renderer, unmount } = await renderScreen();
    const error = oneError(renderer);
    (error.props.onRetry as () => void)();
    await vi.waitFor(() => {
      expect(resultOf('overview').refetch).toHaveBeenCalledOnce();
      expect(resultOf('mergeState').refetch).toHaveBeenCalledOnce();
    });
    expect(resultOf('capabilities').refetch).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps the Bitbucket auto-merge sheet unmounted when getCapabilities fails', async () => {
    bitbucketAutoMergeParams();
    mock.results.mergeState = mockResult({ data: { ...gitlabMergeState, canMerge: true } });
    mock.results.capabilities = mockResult({ data: undefined, isSuccess: false, isError: true });
    const { renderer, unmount } = await renderScreen();
    expect(findSheet(renderer)).toHaveLength(0);
    expect(findError(renderer)).toHaveLength(1);
    const error = oneError(renderer);
    (error.props.onRetry as () => void)();
    await vi.waitFor(() => {
      expect(resultOf('overview').refetch).toHaveBeenCalledOnce();
      expect(resultOf('capabilities').refetch).toHaveBeenCalledOnce();
    });
    // The merge-state read succeeded, so Retry does not refetch it.
    expect(resultOf('mergeState').refetch).not.toHaveBeenCalled();
    unmount();
  });

  it('mounts the sheet with the restrictions list and the capability banner once both reads succeed', async () => {
    bitbucketAutoMergeParams();
    mock.results.mergeState = mockResult({ data: { ...gitlabMergeState, canMerge: true } });
    const { renderer, unmount } = await renderScreen();
    expect(findSheet(renderer)).toHaveLength(1);
    const sheet = oneSheet(renderer);
    expect(sheet.props.mergeState).toEqual({ ...gitlabMergeState, canMerge: true });
    expect(sheet.props.autoMergeCapability).toEqual(autoMergeUnsupported);
    expect(sheet.props.headSha).toBe(overviewData.headSha);
    expect(sheet.props).not.toHaveProperty('onRefetch');
    expect(findError(renderer)).toHaveLength(0);
    unmount();
  });

  it('shows one loading body while the merge-state read is in flight, not a sheet without it', async () => {
    gitlabMergeParams();
    mock.results.mergeState = mockResult({
      data: undefined,
      isSuccess: false,
      isPending: true,
      isLoading: true,
    });
    const { renderer, unmount } = await renderScreen();
    expect(findSheet(renderer)).toHaveLength(0);
    expect(findError(renderer)).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'CenteredState')).toHaveLength(1);
    unmount();
  });

  it('keeps the open GitLab sheet mounted when a refresh refetch of getMergeState fails on retained data', async () => {
    // A foreground refresh invalidates the provider reads; the refetch errors
    // but the query keeps its last good data. Gating on `isSuccess` would
    // unmount the sheet and drop the commit message the user typed.
    gitlabMergeParams();
    mock.results.mergeState = mockResult({
      data: gitlabMergeState,
      isSuccess: false,
      isError: true,
      isFetching: true,
    });
    const { renderer, unmount } = await renderScreen();
    expect(findSheet(renderer)).toHaveLength(1);
    const sheet = oneSheet(renderer);
    expect(sheet.props.mergeState).toEqual(gitlabMergeState);
    expect(findError(renderer)).toHaveLength(0);
    unmount();
  });

  it('rejects a partially numeric GitHub number before querying and omits the eyebrow', async () => {
    mock.params = { owner: 'org', repo: 'repo', number: '12abc' };
    mock.results.overview = mockResult({ data: undefined, isSuccess: false, isError: true });
    const { renderer, unmount } = await renderWithProviders(<PrReviewMergeScreen />);
    const header = renderer.root.find(node => String(node.type) === 'PrFormSheetHeader');
    expect(header.props.eyebrow).toBeUndefined();
    const overview = mock.queryOptions.findLast(options => options.queryKey[0] === 'overview');
    expect(overview?.enabled).toBe(false);
    unmount();
  });

  it('uses the parsed provider identity over GitHub params and labels the eyebrow with the provider ref', async () => {
    mock.params = {
      platform: 'gitlab',
      identity: ['group', 'repo', '12'],
      owner: 'spoofed',
      repo: 'wrong',
      number: '99',
      expectedHeadSha: overviewData.headSha,
    };
    mock.scope = {
      ref: { platform: 'gitlab', projectPath: 'group/repo', mrIid: 12 },
      organizationId: null,
    };
    const { renderer, unmount } = await renderScreen();
    const sheet = oneSheet(renderer);
    expect(sheet.props.owner).toBe('group');
    expect(sheet.props.repoName).toBe('repo');
    expect(sheet.props.number).toBe(12);
    expect(sheet.props.eyebrow).toBe('group/repo!12');
    unmount();
  });

  it('keeps the GitHub owner/repo#number eyebrow and enables the overview for a valid route', async () => {
    mock.params = {
      owner: 'org',
      repo: 'repo',
      number: '42',
      expectedHeadSha: overviewData.headSha,
    };
    mock.results.overview = mockResult({ data: undefined, isSuccess: false, isError: true });
    const { renderer, unmount } = await renderWithProviders(<PrReviewMergeScreen />);
    const header = renderer.root.find(node => String(node.type) === 'PrFormSheetHeader');
    expect(header.props.eyebrow).toBe('org/repo#42');
    const overview = mock.queryOptions.findLast(options => options.queryKey[0] === 'overview');
    expect(overview?.enabled).toBe(true);
    unmount();
  });

  it('matches an uppercase expectedHeadSha against the lowercase overview head', async () => {
    gitlabMergeParams();
    mock.params = { ...mock.params, expectedHeadSha: overviewData.headSha.toUpperCase() };
    const { renderer, unmount } = await renderScreen();
    const sheet = oneSheet(renderer);
    expect(sheet.props.headSha).toBe(overviewData.headSha);
    expect(sheet.props.reviewedHeadSha).toBe(overviewData.headSha);
    unmount();
  });

  it('remounts the sheet when the reviewed head changes', async () => {
    gitlabMergeParams();
    mock.params = { ...mock.params, expectedHeadSha: 'abc123' };
    const { renderer, unmount } = await renderScreen();
    expect(oneSheet(renderer).props.reviewedHeadSha).toBe('abc123');
    expect(mock.sheetMounts).toBe(1);

    mock.params = { ...mock.params, expectedHeadSha: 'def456' };
    mock.results.overview = mockResult({ data: { ...overviewData, headSha: 'def456' } });
    act(() => {
      renderer.update(<PrReviewMergeScreen />);
    });
    expect(oneSheet(renderer).props.reviewedHeadSha).toBe('def456');
    expect(mock.sheetMounts).toBe(2);
    unmount();
  });

  it('keeps the open Bitbucket auto-merge sheet mounted when a refresh refetch of getCapabilities fails on retained data', async () => {
    bitbucketAutoMergeParams();
    mock.results.mergeState = mockResult({ data: { ...gitlabMergeState, canMerge: true } });
    mock.results.capabilities = mockResult({
      data: { autoMerge: autoMergeUnsupported },
      isSuccess: false,
      isError: true,
      isFetching: true,
    });
    const { renderer, unmount } = await renderScreen();
    expect(findSheet(renderer)).toHaveLength(1);
    const sheet = oneSheet(renderer);
    expect(sheet.props.autoMergeCapability).toEqual(autoMergeUnsupported);
    expect(findError(renderer)).toHaveLength(0);
    unmount();
  });
});

describe('PrReviewMergeScreen reviewed-head fencing', () => {
  const rejectedHeadShas: [string, string | string[] | undefined][] = [
    ['missing', undefined],
    ['empty', ''],
    ['repeated', [overviewData.headSha, overviewData.headSha]],
    ['malformed', 'not-a-sha'],
  ];
  it.each(rejectedHeadShas)(
    'keeps the sheet unmounted without a retry when expectedHeadSha is %s',
    async (_label, headSha) => {
      gitlabMergeParams();
      if (headSha === undefined) {
        delete mock.params.expectedHeadSha;
      } else {
        mock.params.expectedHeadSha = headSha;
      }
      const { renderer, unmount } = await renderScreen();
      expect(findSheet(renderer)).toHaveLength(0);
      const error = oneError(renderer);
      expect(error.props.onRetry).toBeUndefined();
      expect(error.props.title).toBe(i18n.t('prReview.merge.loadFailedTitle'));
      expect(error.props.message).toBe(i18n.t('prReview.mutationError.conflict'));
      expect(
        mock.queryOptions.findLast(options => options.queryKey[0] === 'overview')?.enabled
      ).toBe(false);
      expect(
        mock.queryOptions.findLast(options => options.queryKey[0] === 'mergeState')?.enabled
      ).toBe(false);
      unmount();
    }
  );

  it('keeps the sheet unmounted without a retry when expectedHeadSha is mismatched', async () => {
    gitlabMergeParams();
    mock.params.expectedHeadSha = 'def456';
    const { renderer, unmount } = await renderScreen();
    expect(findSheet(renderer)).toHaveLength(0);
    const error = oneError(renderer);
    expect(error.props.onRetry).toBeUndefined();
    expect(error.props.title).toBe(i18n.t('prReview.merge.loadFailedTitle'));
    expect(error.props.message).toBe(i18n.t('prReview.mutationError.conflict'));
    unmount();
  });

  it('refuses the sheet when a refresh advances the head away from expectedHeadSha', async () => {
    gitlabMergeParams();
    const { renderer, unmount } = await renderScreen();
    expect(oneSheet(renderer).props.headSha).toBe(overviewData.headSha);

    mock.results.overview = mockResult({
      data: { ...overviewData, headSha: 'fedcba' },
    });
    act(() => {
      renderer.update(<PrReviewMergeScreen />);
    });
    expect(findSheet(renderer)).toHaveLength(0);
    const error = oneError(renderer);
    expect(error.props.onRetry).toBeUndefined();
    expect(error.props.message).toBe(i18n.t('prReview.mutationError.conflict'));
    unmount();
  });
});
