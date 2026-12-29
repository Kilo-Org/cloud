import { parseCodeReviewAnalyticsPeriodDays } from '@kilocode/app-shared/code-review';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { type Href, useLocalSearchParams } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { InvalidRouteState } from '@/components/invalid-route-state';
import { QueryError } from '@/components/query-error';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { ScopeAccessDeniedScreen } from '@/components/organization/scope-access-denied-screen';
import { AnalyticsDashboardView } from '@/components/code-reviewer/analytics-dashboard-view';
import { PERIOD_OPTIONS, PLATFORM_OPTIONS } from '@/components/code-reviewer/analytics-chrome';
import { resolveRepositorySelection } from '@/components/code-reviewer/analytics-helpers';
import { Section } from '@/components/ui/section';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useCodeReviewerAnalyticsFilters } from '@/lib/hooks/use-code-reviewer-analytics-filters';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { parseReviewerScope, PERSONAL_SCOPE } from '@/lib/code-reviewer-config';
import { reviewerScopeTitle } from '@/lib/code-reviewer-scope-title';
import { useReviewerScopeName } from '@/lib/hooks/use-reviewer-scope-title';
import { classifyOrganizationScopeAccess } from '@/lib/organization-scope-access';
import { CODE_REVIEWER_HOME_PATH } from '@/lib/profile-agent-navigation';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import { useTRPC } from '@/lib/trpc';
import { isRetryableTrpcError, trpcErrorVariant } from '@/lib/trpc-error';

export default function CodeReviewerAnalyticsRoute() {
  const { scope: rawScope } = useLocalSearchParams<{ scope: string }>();
  const scope = parseReviewerScope(rawScope);
  if (!scope || scope === PERSONAL_SCOPE) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <AnalyticsScreen scope={scope} />;
}

function AnalyticsScreen({ scope }: Readonly<{ scope: string }>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const { platform, period, setPlatform, setPeriod } = useCodeReviewerAnalyticsFilters(scope);

  // Repository choices belong to one (organization, platform) view: switching
  // either drops the previous selection before the next read can reuse it.
  const scopeKey = `${scope}:${platform}`;
  const [repositoryState, setRepositoryState] = useState<{
    scopeKey: string;
    repository: string | undefined;
  }>({ scopeKey, repository: undefined });
  const repository = repositoryState.scopeKey === scopeKey ? repositoryState.repository : undefined;
  const setRepository = useCallback(
    (next: string | undefined) => {
      setRepositoryState({ scopeKey, repository: next });
    },
    [scopeKey]
  );
  useEffect(() => {
    setRepositoryState(current =>
      current.scopeKey === scopeKey ? current : { scopeKey, repository: undefined }
    );
  }, [scopeKey]);

  // The organization's own name for the header, and the row a denial titles
  // itself with. The route already rejected the personal scope, so this read
  // always has an organization to look up.
  const organizations = useOrganizationsList();
  // The name this app last showed stands in once the reader loses the
  // membership, so the denial below still names the organization it is about.
  const knownScopeName = useReviewerScopeName(scope, organizations.data);
  const scopeTitle = reviewerScopeTitle(
    scope,
    organizations.data,
    {
      personal: t('common.personal'),
      organization: t('common.organization'),
    },
    knownScopeName
  );

  const baseDashboardInput = {
    organizationId: scope,
    platform,
    periodDays: period,
  };
  const dashboardInput =
    repository === undefined ? baseDashboardInput : { ...baseDashboardInput, repository };
  const dashboard = useQuery(
    trpc.codeReviews.analytics.getDashboard.queryOptions(dashboardInput, {
      placeholderData: keepPreviousData,
    })
  );

  // A settled response that does not offer the selected repository means the
  // selection moved with the period or data set; fall back to All repositories
  // rather than keeping a filter the dashboard cannot satisfy.
  useEffect(() => {
    if (dashboard.data === undefined) {
      return;
    }
    const next = resolveRepositorySelection(
      repository,
      dashboard.data.repositoryOptions,
      dashboard.isPlaceholderData
    );
    if (next !== repository) {
      setRepository(next);
    }
  }, [dashboard.data, dashboard.isPlaceholderData, repository, setRepository]);

  // A denial is not a failed read: the reader cannot see this organization's
  // analytics at all, so the screen says so with the same surface the platform
  // list renders, and Retry re-resolves the membership a restored one lands.
  // Every other failure, and the cached data beside a failed refetch, keeps the
  // dashboard's own error state below.
  const access = classifyOrganizationScopeAccess({
    isOrganizationScope: true,
    errors: [dashboard.error],
  });

  // The dashboard read classifies through the shared body state: a read the
  // online manager pauses while the device is offline never reaches
  // react-query's error branch, so the screen would keep its skeleton forever.
  // The classifier names a confirmed pause as the offline state with Retry and
  // keeps an unsettled probe inside loading.
  const readState = useQueryBodyState({
    data: dashboard.data,
    isError: dashboard.isError,
    isFetching: dashboard.isFetching,
    fetchStatus: dashboard.fetchStatus,
    refetch: () => {
      void dashboard.refetch();
    },
  });
  const failure = queryBodyFailure(readState, dashboard.isFetching);

  const periodOptions = PERIOD_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));

  if (access !== 'granted') {
    return (
      <ScopeAccessDeniedScreen
        title={t('codeReviewer.analytics.title')}
        // The denied header carries the granted header's identity: this
        // screen's own name over the organization, so a lost membership still
        // reads as the analytics screen the reader tried to open.
        subtitle={scopeTitle}
        backFallback={CODE_REVIEWER_HOME_PATH}
        kind={access}
        onRetry={() => {
          void Promise.allSettled([organizations.refetch(), dashboard.refetch()]);
        }}
        isRetrying={organizations.isFetching || dashboard.isFetching}
      />
    );
  }

  // Cached metrics with a refresh that cannot run: the notice stays mounted
  // while that retry runs and offers Retry only when the read is paused or the
  // error is retryable (`isRetryableTrpcError`); terminal refetch errors omit
  // the retry action.
  const stale = dashboard.data != null && (dashboard.isError || dashboard.fetchStatus === 'paused');
  const stalePaused = !dashboard.isError && dashboard.fetchStatus === 'paused';

  let errorContent: ReactNode = undefined;
  let staleNotice: ReactNode = undefined;
  let isLoading = false;
  if (failure) {
    // A paused read names itself offline; a failed one keeps its own tRPC
    // variant and offers Retry only for a retryable code.
    const failedVariant = stalePaused ? 'offline' : trpcErrorVariant(dashboard.error);
    errorContent = (
      <QueryError
        variant={failedVariant}
        title={
          failedVariant === 'offline'
            ? t('queryError.offlineTitle')
            : t('codeReviewer.analytics.couldNotLoad')
        }
        onRetry={
          stalePaused || isRetryableTrpcError(dashboard.error)
            ? () => void dashboard.refetch()
            : undefined
        }
        isRetrying={failure.isRetrying}
      />
    );
  } else if (readState.body.status === 'loading' || dashboard.data === undefined) {
    isLoading = true;
  } else if (stale) {
    staleNotice = (
      <QueryError
        variant={stalePaused ? 'offline' : trpcErrorVariant(dashboard.error)}
        placement="top"
        className="px-0 pt-0"
        title={stalePaused ? t('queryError.offlineTitle') : t('common.somethingWentWrong')}
        onRetry={
          stalePaused || isRetryableTrpcError(dashboard.error)
            ? () => void dashboard.refetch()
            : undefined
        }
        isRetrying={dashboard.isFetching}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader
        title={t('codeReviewer.analytics.title')}
        // The scope sits on the subtitle line: the name arrives with the
        // membership read and a longer one tail-truncates inside that line
        // instead of growing the header.
        subtitle={scopeTitle}
      />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        {/* Two segmented controls of the same face, one under the other, read
            as one control; each takes its own section label and the body's
            section gap. */}
        <Section label={t('common.platform')}>
          <SegmentedControl
            options={PLATFORM_OPTIONS}
            value={platform}
            accessibilityLabel={t('common.platform')}
            onChange={setPlatform}
          />
        </Section>
        <Section label={t('usage.rangePicker')}>
          <SegmentedControl
            options={periodOptions}
            value={String(period)}
            accessibilityLabel={t('usage.rangePicker')}
            onChange={value => {
              const next = parseCodeReviewAnalyticsPeriodDays(value);
              if (next !== undefined) {
                setPeriod(next);
              }
            }}
          />
        </Section>
        <AnalyticsDashboardView
          dashboard={errorContent === undefined && !isLoading ? dashboard.data : undefined}
          error={errorContent}
          isLoading={isLoading}
          platform={platform}
          repository={repository}
          onRepositoryChange={setRepository}
          staleNotice={staleNotice}
        />
      </TabScreenScrollView>
    </View>
  );
}
