import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { type Href, useRouter } from 'expo-router';
import {
  openAuthorizationAndWaitForReturn,
  reportLateLaunchFailure,
} from '@/lib/pr-review/connect-gate-platform';
import { CheckCheck, Download, GitPullRequest, RefreshCw } from '@/components/ui/icons';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { type ScrollViewProps, View } from 'react-native';
import { toast } from 'sonner-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState, StateAction } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { MarkdownText } from '@/components/agents/markdown-text';
import { Card } from '@/components/ui/card';
import { Section } from '@/components/ui/section';
import { PrOverviewMeta } from '@/components/pr-review/pr-review-meta-parts';
import { PrReviewChecksSection } from '@/components/pr-review/pr-review-checks-section';
import { PrReviewOverviewSkeleton } from '@/components/pr-review/pr-review-overview-skeleton';
import { PrReviewReconnectNotice } from '@/components/pr-review/pr-review-reconnect-notice';
import { PrReviewUnavailableActions } from '@/components/pr-review/pr-review-unavailable-actions';
import { PrMergeSection } from '@/components/pr-review/merge/pr-merge-section';
import { PrMergeSectionProvider } from '@/components/pr-review/merge/pr-merge-section-provider';
import {
  describePrState,
  formatPrCounts,
  PrAuthorRow,
  PrCountsLine,
  PrRefsRow,
  PrStateChip,
} from '@/components/pr-review/pr-review-overview-parts';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { appShellStartUrl } from '@/lib/app-shell-handoff';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { classifyPrReviewQueryState } from '@/lib/pr-review/classify-pr-review-query-state';
import { useProviderPrQueries } from '@/lib/pr-review/provider-pr-queries';
import { useCheckGitHubConnection } from '@/lib/pr-review/use-check-github-connection';

const REVIEW_SUBMIT_PATH = '/(app)/pr-review/[owner]/[repo]/[number]/review-submit' as const;

type PrReviewOverviewProps = {
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  /**
   * True when this tab is the live, visible body in the tab container.
   * Reserved for a future focus-driven refetch — the Overview is
   * otherwise a self-contained consumer of `getPullRequest` + the
   * inner `listChecks` consumer in `PrReviewChecksSection`.
   */
  readonly isActive: boolean;
  readonly refreshControl?: ScrollViewProps['refreshControl'];
};

export function PrReviewOverview({
  owner,
  repo,
  number,
  isActive: _isActive,
  refreshControl,
}: PrReviewOverviewProps) {
  const queries = useProviderPrQueries({ owner, repo, number });
  const connection = useCheckGitHubConnection();
  const router = useRouter();
  const colors = useThemeColors();
  const { t } = useTranslation();

  // GitHub-only affordances: the install/reconnect CTAs and the review-submit
  // sheet are GitHub App flows and GitHub-route siblings. On GitLab and
  // Bitbucket the same states render without a CTA that cannot work.
  const isGitHub = queries.platform === 'github';
  const isMergeRequest = queries.platform === 'gitlab';

  const pr = useQuery(queries.overviewOptions());

  // The checks card below the description grows downward from whatever frame
  // it first paints: a head with no runs renders one copy line (plus the
  // view-on-provider button when the screen published a URL), a head with runs
  // renders a count header plus one row per status group. The Review button and
  // PrMergeSection sit below it, so a card that painted a placeholder first and
  // its body later pushed them down by the difference (30.9 dp on
  // dev/pr-review-copy-fixture/overview, design gate at b3b389e1), and a
  // placeholder that reserved the tallest shape pulled them ~100 dp upward
  // whenever the head had no checks (`pr-review-acme-widgets-1`). No single
  // placeholder height holds in all three states, so the body paints only once
  // this read has settled: the card's first frame is its final one and the two
  // actions never move. The read is enabled by the overview's own answer (it
  // needs the head SHA), and a failed read settles here too, so the error arm
  // and the empty/terminal states paint at once.
  //
  // The key carries the head SHA, so a refresh that returns a new commit starts
  // a new read. `keepPreviousData` keeps the card that is already on screen
  // until that read answers: without it the settled body would fall back to the
  // skeleton on every head change, and the card's own answer would arrive into
  // an empty page.
  const headSha = pr.data?.headSha;
  const checks = useQuery({
    ...queries.checksOptions(headSha ?? '', headSha !== undefined),
    placeholderData: keepPreviousData,
  });

  const handleOpenReviewSubmit = useCallback(() => {
    const href: Href = {
      pathname: REVIEW_SUBMIT_PATH,
      params: { owner, repo, number },
    };
    router.push(href);
  }, [owner, repo, number, router]);

  const handleInstallApp = useCallback(() => {
    const couldNotOpen = () => {
      toast.error(t('prReview.couldNotOpenGitHubAppSettings'));
    };
    void (async () => {
      try {
        const wait = await openAuthorizationAndWaitForReturn(
          appShellStartUrl({ page: 'github-app' })
        );
        reportLateLaunchFailure(wait, { onFailure: couldNotOpen });
      } catch {
        couldNotOpen();
      }
    })();
  }, [t]);

  const state = pr.isError ? classifyPrReviewQueryState(pr.error) : null;
  // A recoverable failure (transient, gateway, or a read that never reached
  // the server) with cached data keeps it on screen: a failed background
  // refetch of a previously loaded PR must not blank the overview — and a
  // reader who went offline has even less reason to lose what they had.
  // Every other state, or a first load with no data, renders the error states
  // below.
  const keepCachedData =
    state?.kind === 'retryable' ||
    state?.kind === 'service-unavailable' ||
    state?.kind === 'offline';
  if (state && (!pr.data || !keepCachedData)) {
    if (state.kind === 'not-found') {
      return (
        <EmptyState
          refreshControl={refreshControl}
          icon={GitPullRequest}
          title={
            isMergeRequest
              ? t('prReview.terms.mergeRequestUnavailable')
              : t('prReview.pullRequestUnavailable')
          }
          description={
            isGitHub
              ? t('prReview.pullRequestUnavailableDescription')
              : t('prReview.terms.unavailableDescription')
          }
          action={
            isGitHub ? (
              <StateAction
                label={t('prReview.installKiloGitHubApp')}
                icon={Download}
                onPress={handleInstallApp}
              />
            ) : (
              // GitLab folds its connection failures (no integration, inactive
              // integration) into the same NOT_FOUND a deleted merge request
              // produces, so this state cannot be terminal: retry the read and
              // offer the provider connection check alongside it.
              <PrReviewUnavailableActions
                onRetry={() => void pr.refetch()}
                isRetrying={pr.isFetching}
              />
            )
          }
        />
      );
    }
    if (state.kind === 'permission') {
      // Terminal — no CTA. The user has no recourse from this screen.
      return (
        <EmptyState
          refreshControl={refreshControl}
          icon={GitPullRequest}
          title={t('common.accessDenied')}
          description={
            isMergeRequest
              ? t('prReview.terms.accessDeniedMergeRequest')
              : t('prReview.accessDeniedDescription')
          }
        />
      );
    }
    if (state.kind === 'reconnect') {
      // GitHub keeps the centered empty state with its connection CTA. A
      // provider surface reuses the shared reconnect notice instead: it carries
      // the provider's own title/message and re-checks that provider's
      // connection, because the GitHub copy and CTA cannot recover a GitLab or
      // Bitbucket session.
      if (!isGitHub) {
        return (
          <DetailScreenScrollView
            className="flex-1"
            contentContainerClassName="px-4 pb-4 pt-3"
            overlayRefreshProgress
            refreshControl={refreshControl}
          >
            <PrReviewReconnectNotice />
          </DetailScreenScrollView>
        );
      }
      return (
        <EmptyState
          refreshControl={refreshControl}
          icon={GitPullRequest}
          title={t('prReview.reconnectNotice.title')}
          description={t('prReview.reconnectNotice.message')}
          action={
            <StateAction
              label={t('prReview.checkConnection')}
              icon={RefreshCw}
              loading={connection.isPending}
              onPress={() => {
                connection.mutate();
              }}
            />
          }
        />
      );
    }
    // The read never reached the server: name the connection, not the backend,
    // and keep the Retry a restored network makes useful.
    if (state.kind === 'offline') {
      return (
        <QueryError
          refreshControl={refreshControl}
          variant="offline"
          onRetry={() => {
            void pr.refetch();
          }}
          isRetrying={pr.isFetching}
        />
      );
    }
    // retryable / service-unavailable: the review read path could not serve
    // the request. A BAD_GATEWAY (service-unavailable) — the authorization
    // layer in front of GitHub, a GitHub 5xx, or a provider transport
    // failure — names its own cause, while every other failure keeps the
    // generic server-error copy. Both offer Retry. This arm runs only on a
    // first load; a failed background refetch with cached data keeps the
    // loaded overview (see the guard above).
    let errorTitle = t('prReview.couldNotLoadPullRequest');
    if (state.kind === 'service-unavailable') {
      errorTitle = t('prReview.reviewServiceUnavailable');
    } else if (isMergeRequest) {
      errorTitle = t('prReview.terms.couldNotLoadMergeRequest');
    }
    return (
      <QueryError
        refreshControl={refreshControl}
        variant="server"
        title={errorTitle}
        message={
          state.kind === 'service-unavailable'
            ? t('prReview.reviewServiceUnavailableDescription')
            : undefined
        }
        onRetry={() => {
          void pr.refetch();
        }}
        isRetrying={pr.isFetching}
      />
    );
  }

  const data = pr.data;
  if (!data || checks.isLoading) {
    return (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName="px-4 pt-3"
        overlayRefreshProgress
        refreshControl={refreshControl}
      >
        <PrReviewOverviewSkeleton />
      </DetailScreenScrollView>
    );
  }
  const chip = describePrState({
    state: data.state,
    draft: data.draft,
    reviewDecision: data.reviewDecision,
  });

  return (
    <DetailScreenScrollView
      className="flex-1"
      contentContainerClassName="gap-5 px-4 pt-3"
      keyboardShouldPersistTaps="handled"
      overlayRefreshProgress
      refreshControl={refreshControl}
    >
      <View className="gap-3">
        <PrStateChip descriptor={chip} />
        <Text className="text-lg font-semibold text-foreground" numberOfLines={3}>
          {data.title}
        </Text>
        <PrAuthorRow author={data.author} />
        <PrRefsRow
          baseRef={data.baseRef}
          headRef={data.headRef}
          headRepoFullName={data.headRepoFullName}
          isCrossRepo={data.isCrossRepo}
        />
        <PrCountsLine commits={data.counts.commits} changedFiles={data.counts.changedFiles} />
      </View>

      <PrOverviewMeta overview={data} />

      <Section label={t('prReview.description')}>
        {data.bodyMarkdown && data.bodyMarkdown.trim().length > 0 ? (
          <Card>
            <MarkdownText value={data.bodyMarkdown} variant="assistant" />
          </Card>
        ) : (
          <Text variant="muted" className="text-sm italic">
            {t('prReview.noDescriptionProvided')}
          </Text>
        )}
      </Section>

      <PrReviewChecksSection owner={owner} repo={repo} number={number} checks={checks} />

      {isGitHub && data.state === 'open' ? (
        // The ScreenHeader already carries the primary Submit-review CTA
        // (same route). This section is its secondary re-entry, so it must
        // not be a second olive primary: the merge section below owns the
        // overview body's single primary action. A merged or closed review
        // takes no review, so its body offers none.
        <Button
          variant="outline"
          onPress={handleOpenReviewSubmit}
          accessibilityLabel={t('prReview.reviewPullRequest')}
        >
          <View className="flex-row items-center gap-2">
            <CheckCheck size={14} color={colors.foreground} />
            <Text>{t('prReview.review')}</Text>
          </View>
        </Button>
      ) : null}

      {isGitHub ? (
        <PrMergeSection
          owner={owner}
          repo={repo}
          overview={data}
          onRefetch={async () => {
            await pr.refetch();
          }}
          isRefetching={pr.isFetching}
        />
      ) : (
        // The provider merge arm (s6): the merge affordance and the
        // capability-gated auto-merge row, pushing the ref's own sheet route.
        <PrMergeSectionProvider prRef={queries.ref} state={data.state} />
      )}

      <Text variant="muted" className="text-xs">
        {t('prReview.headLine', {
          counts: formatPrCounts(data.counts.additions, data.counts.deletions),
          sha: data.headSha.slice(0, 7),
        })}
      </Text>
    </DetailScreenScrollView>
  );
}
