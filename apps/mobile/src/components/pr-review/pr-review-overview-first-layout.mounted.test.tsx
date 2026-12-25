import type * as React from 'react';
import { createElement } from 'react';
import { act } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { ProviderPrScopeProvider } from '@/lib/pr-review/provider-pr-ref';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { PrReviewOverview } from './pr-review-overview';

// Regression for the overview's first body frame. The body paints as soon as
// the PR/MR read answers, already carrying the checks section and both actions,
// instead of waiting behind a serial `listChecks` round trip. The checks card
// itself paints its loading card first and swaps to the settled card when the
// checks read answers; the settled height depends on the answer (no-checks card
// versus count strip plus status rows), so the one-time settle shift below the
// card is the accepted tradeoff for the earlier body paint and is covered by
// the overview copy-fixture surfaces in the design gate.

/** Every body element the overview renders records its name, in render order. */
const rendered = vi.hoisted(() => ({ names: [] as string[] }));

type RecordedChecksRead = {
  data: unknown;
  isPending: boolean;
  isLoading: boolean;
  isFetching: boolean;
  isPlaceholderData: boolean;
};

const recordedChecks = vi.hoisted(() => ({ reads: [] as RecordedChecksRead[] }));

const reads = vi.hoisted(() => {
  const initialHeadSha = '0123456789abcdef0123456789abcdef01234567';
  const checks = Promise.withResolvers<undefined>();
  const nextHeadChecks = Promise.withResolvers<undefined>();
  const providerOverview = Promise.withResolvers<undefined>();
  const state = {
    overviewAnswered: false,
    headSha: initialHeadSha,
    providerChecksStarted: false,
    nextHeadChecksStarted: false,
  };
  return {
    initialHeadSha,
    state,
    /** Let the GitHub checks read answer. */
    releaseChecks: () => {
      checks.resolve(undefined);
    },
    checksAnswered: checks.promise,
    /** Let the checks read for a changed head answer. */
    releaseNextHeadChecks: () => {
      nextHeadChecks.resolve(undefined);
    },
    nextHeadChecksAnswered: nextHeadChecks.promise,
    /** Let the non-GitHub overview read answer. */
    releaseProviderOverview: () => {
      providerOverview.resolve(undefined);
    },
    providerOverviewAnswered: providerOverview.promise,
  };
});

const overview = {
  number: 1,
  title: 'Review copy',
  bodyMarkdown: 'Sample pull request.',
  author: { login: 'ada', avatarUrl: null },
  state: 'open',
  draft: false,
  baseRef: 'main',
  headRef: 'review-copy',
  isCrossRepo: false,
  headRepoFullName: 'sample/review-copy',
  headSha: '0123456789abcdef0123456789abcdef01234567',
  prNodeId: 'fixture-overview',
  counts: { commits: 2, changedFiles: 2, additions: 3, deletions: 1 },
  mergeable: true,
  mergeableState: 'clean',
  autoMerge: null,
  reviewDecision: 'REVIEW_REQUIRED',
};

const checks = {
  checkRuns: [
    {
      name: 'Formatting',
      status: 'completed',
      conclusion: 'success',
      detailsUrl: null,
      appName: null,
    },
  ],
  rollup: { total: 1, success: 1, failure: 0, pending: 0, skipped: 0 },
};

function record(name: string) {
  return () => {
    rendered.names.push(name);
    return name;
  };
}

vi.mock('@/lib/trpc', () => ({
  TRPCProvider: ({ children }: { readonly children: React.ReactNode }) => children,
  trpcClient: {},
  useTRPC: () => ({
    githubPrReview: {
      getPullRequest: {
        queryOptions: (input: unknown) => ({
          queryKey: ['overview', input],
          queryFn: () => {
            reads.state.overviewAnswered = true;
            return { ...overview, headSha: reads.state.headSha };
          },
        }),
      },
      listChecks: {
        queryOptions: (input: unknown, options?: { readonly enabled?: boolean }) => ({
          queryKey: ['checks', input],
          queryFn: async () => {
            const ref = (input as { readonly ref?: string } | undefined)?.ref;
            if (ref !== undefined && ref !== reads.initialHeadSha) {
              reads.state.nextHeadChecksStarted = true;
              await reads.nextHeadChecksAnswered;
            }
            await reads.checksAnswered;
            return checks;
          },
          enabled: options?.enabled ?? true,
        }),
      },
      pathFilter: () => ({ queryKey: ['githubPrReview'] }),
    },
    githubApps: { getUserAuthorization: { queryOptions: () => ({ queryKey: ['authorization'] }) } },
    providerReview: {
      getPullRequest: {
        queryOptions: (input: unknown) => ({
          queryKey: ['provider-overview', input],
          queryFn: async () => {
            await reads.providerOverviewAnswered;
            return overview;
          },
        }),
      },
      listChecks: {
        queryOptions: (input: unknown, options?: { readonly enabled?: boolean }) => ({
          queryKey: ['provider-checks', input],
          queryFn: () => {
            reads.state.providerChecksStarted = true;
            return checks;
          },
          enabled: options?.enabled ?? true,
        }),
      },
    },
  }),
}));
vi.mock('@/components/pr-review/pr-review-overview-skeleton', () => ({
  PrReviewOverviewSkeleton: record('skeleton'),
}));
vi.mock('@/components/pr-review/pr-review-checks-section', () => ({
  PrReviewChecksSection: (props: {
    readonly checks: {
      readonly data: unknown;
      readonly isPending: boolean;
      readonly isLoading: boolean;
      readonly isFetching: boolean;
      readonly isPlaceholderData: boolean;
    };
  }) => {
    rendered.names.push('checks');
    recordedChecks.reads.push({
      data: props.checks.data,
      isPending: props.checks.isPending,
      isLoading: props.checks.isLoading,
      isFetching: props.checks.isFetching,
      isPlaceholderData: props.checks.isPlaceholderData,
    });
    return 'checks';
  },
}));
vi.mock('@/components/pr-review/merge/pr-merge-section', () => ({
  PrMergeSection: record('merge'),
}));
vi.mock('@/components/pr-review/merge/pr-merge-section-provider', () => ({
  PrMergeSectionProvider: record('merge'),
}));
vi.mock('@/components/pr-review/pr-review-overview-parts', () => ({
  describePrState: () => ({ labelKey: 'prReview.overview.stateOpen', tone: 'muted' }),
  formatPrCounts: () => '',
  PrAuthorRow: 'PrAuthorRow',
  PrCountsLine: 'PrCountsLine',
  PrRefsRow: 'PrRefsRow',
  PrStateChip: record('chip'),
}));
vi.mock('@/components/pr-review/pr-review-meta-parts', () => ({
  PrOverviewMeta: 'PrOverviewMeta',
}));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/pr-review/pr-review-reconnect-notice', () => ({
  PrReviewReconnectNotice: 'PrReviewReconnectNotice',
}));
vi.mock('@/components/pr-review/pr-review-unavailable-actions', () => ({
  PrReviewUnavailableActions: 'PrReviewUnavailableActions',
}));
vi.mock('@/components/agents/markdown-text', () => ({ MarkdownText: 'MarkdownText' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'ScrollView' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/button', () => ({ Button: record('button') }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  CheckCheck: 'CheckCheck',
  GitPullRequest: 'GitPullRequest',
}));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://example.test' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({ foreground: '#000' }) }));
vi.mock('@/lib/pr-review/use-check-github-connection', () => ({
  useCheckGitHubConnection: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@/i18n', () => ({ i18n: { language: 'en', t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('expo-web-browser', () => ({ openBrowserAsync: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

const props = {
  owner: 'sample',
  repo: 'review-copy',
  number: 1,
  isActive: true,
} as const;

function bodyFrames() {
  // The chip opens every body paint, so its occurrences split the recording
  // into one slice per body frame. Anything painted before the first chip is
  // not a body frame at all (the skeleton).
  const frames: string[][] = [];
  for (const name of rendered.names) {
    if (name === 'chip') {
      frames.push([]);
    }
    frames.at(-1)?.push(name);
  }
  return frames;
}

describe('PrReviewOverview first body frame', () => {
  it('paints the overview body as soon as the overview read answers', async () => {
    rendered.names.length = 0;
    const { unmount } = await renderWithProviders(createElement(PrReviewOverview, props));

    // The overview answered; the checks read is still in flight. Flush the
    // query scheduler a few times so that commit is observed: the body must
    // paint now rather than hold behind a serial checks round trip.
    await waitFor(() => reads.state.overviewAnswered);
    for (let flush = 0; flush < 5; flush += 1) {
      // eslint-disable-next-line no-await-in-loop -- each flush must be observed before the next
      await act(async () => {
        await new Promise(resolve => {
          setTimeout(resolve, 0);
        });
      });
    }

    const [firstFrame] = bodyFrames();
    // The card's first frame is its final one: it paints in the same frame as
    // the Review button and the merge section below it, never before them and
    // never behind the in-flight checks read.
    expect(firstFrame).toEqual(['chip', 'checks', 'button', 'merge']);
    // Only the skeleton painted before that frame — no card, no action.
    const beforeBody = rendered.names.slice(0, rendered.names.indexOf('chip'));
    expect(beforeBody.length).toBeGreaterThan(0);
    expect(beforeBody.every(name => name === 'skeleton')).toBe(true);

    act(() => {
      reads.releaseChecks();
    });
    act(() => {
      unmount();
    });
  });

  it('starts non-GitHub checks in parallel with the overview read', async () => {
    rendered.names.length = 0;
    const scope = {
      ref: { platform: 'gitlab' as const, projectPath: 'group/sub/repo', mrIid: 1 },
      organizationId: null,
    };
    const { unmount } = await renderWithProviders(createElement(PrReviewOverview, props), {
      wrapper: ({ children }) => (
        <ProviderPrScopeProvider value={scope}>{children}</ProviderPrScopeProvider>
      ),
    });

    // The overview has not answered yet, so no head SHA exists; GitLab and
    // Bitbucket checks do not need one and must already be in flight.
    await waitFor(() => reads.state.providerChecksStarted);

    act(() => {
      reads.releaseProviderOverview();
    });
    act(() => {
      unmount();
    });
  });

  it('keeps the previous checks card on screen while a new head read is pending', async () => {
    // The checks read is keyed by the head SHA, so a refresh that returns a new
    // commit starts a new read. `keepPreviousData` holds the settled card that
    // is already on screen while the new head read is pending: without it the
    // checks section receives no data and paints its loading card over the
    // previous result. This case settles the base read itself, so it also runs
    // alone: the other case releases the same read, and resolving twice is a
    // no-op.
    rendered.names.length = 0;
    recordedChecks.reads.length = 0;
    reads.state.headSha = reads.initialHeadSha;
    const { queryClient, unmount } = await renderWithProviders(
      createElement(PrReviewOverview, props)
    );
    act(() => {
      reads.releaseChecks();
    });
    await waitFor(() => rendered.names.includes('merge'));
    await waitFor(() => recordedChecks.reads.some(read => read.data === checks));
    const paintedFrames = bodyFrames().length;

    reads.state.headSha = 'fedcba9876543210fedcba9876543210fedcba98';
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['overview'] });
    });
    await waitFor(() => reads.state.nextHeadChecksStarted);
    await waitFor(() => bodyFrames().length > paintedFrames);

    const firstBody = rendered.names.indexOf('chip');
    expect(rendered.names.slice(firstBody)).not.toContain('skeleton');
    // The placeholder data is the previous head's answer, and the section is
    // not given a pending/loading read while the new head is in flight.
    const latest = recordedChecks.reads.at(-1);
    expect(latest?.data).toBe(checks);
    expect(latest?.isPending).toBe(false);
    expect(latest?.isLoading).toBe(false);

    act(() => {
      reads.releaseNextHeadChecks();
    });
    act(() => {
      unmount();
    });
  });
});
