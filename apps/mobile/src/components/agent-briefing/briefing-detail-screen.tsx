import { briefingHasActivity } from '@kilocode/app-shared/agent-briefing';
import { FlashList } from '@shopify/flash-list';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { BriefingScorecard } from './briefing-card';
import { BriefingSessionList } from './briefing-session-list';
import { BriefingSourceRow } from './briefing-source-row';
import { BriefingSummary } from './briefing-summary';
import { BriefingPeriodLabel } from './briefing-period-label';
import { useBriefingLocale } from './briefing-locale';
import { useBriefingCompletionRefetch } from './use-briefing-completion-refetch';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import {
  BRIEFING_PATH,
  useBriefingAccess,
  useBriefingDismissals,
  useBriefingInvalidation,
} from '@/lib/agent-briefing';
import { rememberAnnouncedDismissal } from '@/lib/agent-briefing-drain';
import {
  briefingAccessDenied,
  briefingReportMissing,
  briefingSummaryStatusTerminalError,
  selectBriefingDetailPhase,
} from '@/lib/agent-briefing-state';
import { useOfflineBannerState } from '@/lib/hooks/use-offline-banner-state';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { parseParam } from '@/lib/route-params';
import { trpcClient, useTRPC } from '@/lib/trpc';
import { isMissingQueryProcedureError } from '@/lib/trpc-error';

export function BriefingDetailScreen() {
  const { 'report-id': rawReportId } = useLocalSearchParams<{ 'report-id': string }>();
  const reportId = parseParam(rawReportId) ?? '';
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const router = useRouter();
  const { t } = useTranslation();
  const locale = useBriefingLocale();
  const access = useBriefingAccess();
  const offline = useOfflineBannerState();
  const dismissals = useBriefingDismissals();
  const [goneReportId, setGoneReportId] = useState<string | null>(null);
  const gone = goneReportId === reportId;
  const mounted = useRef(true);
  const announcedFailureFor = useRef(new Set<string>());
  const summaryStatusUnsupportedRef = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const reportQueryEnabled = access.enabled && Boolean(reportId) && !gone;
  // Loading and marking read share one authorized pass under the read query's
  // key, so the persisted read cache and its report shape stay unchanged while
  // offline pauses the call on React Query's default online network mode.
  const query = useQuery({
    queryKey: trpc.agentBriefing.get.queryKey({ reportId }),
    queryFn: async ({ signal }) => {
      const result = await trpcClient.agentBriefing.open.mutate({ reportId }, { signal });
      if (
        result.readMarkFailed &&
        !signal.aborted &&
        mounted.current &&
        !announcedFailureFor.current.has(reportId)
      ) {
        rememberAnnouncedDismissal(announcedFailureFor.current, reportId);
        announcingToast.error(t('agentBriefing.readMarkFailed'));
      }
      return result.report;
    },
    enabled: reportQueryEnabled,
    // A cached unread report must still attempt its read mark on reopen.
    staleTime: 0,
    // Older servers do not expose the narrow status query; fall back to the
    // full report poll until that report adopts its terminal summary.
    refetchInterval: state =>
      summaryStatusUnsupportedRef.current &&
      (state.state.data?.summary.status === 'pending' ||
        state.state.data?.summary.status === 'running')
        ? 15_000
        : false,
    retry: (failureCount, error) => !briefingReportMissing(error) && failureCount < 3,
  });
  const reportDataUpdatedAt = query.dataUpdatedAt;
  const reportFetching = query.isFetching;
  const refetchReport = query.refetch;
  const loadedReport =
    query.data &&
    !briefingAccessDenied(query.error) &&
    access.canRead(query.data.context.organizationId)
      ? query.data
      : undefined;
  const summaryPolling =
    loadedReport?.summary.status === 'pending' || loadedReport?.summary.status === 'running';
  const summaryStatusQueryKey = trpc.agentBriefing.summaryStatus.queryKey({ reportId });
  // Keep the queries array empty until a loaded report is polling so no cache
  // entry is created for terminal, missing, or not-yet-loaded reports. The
  // first entry reads `initialData` and seeds a fresh 15-second poll window.
  // A terminal error in the cache disables the query too, so imperative
  // refetches (stale reconciliation on foreground/reconnect) cannot bypass the
  // automatic refetch predicates below.
  const cachedSummaryStatusError = queryClient
    .getQueryCache()
    .find({ queryKey: summaryStatusQueryKey, exact: true })?.state.error;
  const summaryStatusTerminalError = briefingSummaryStatusTerminalError(cachedSummaryStatusError);
  const summaryStatusOptions =
    loadedReport && summaryPolling
      ? trpc.agentBriefing.summaryStatus.queryOptions(
          { reportId },
          {
            enabled: reportQueryEnabled && !summaryStatusTerminalError,
            initialData: { status: loadedReport.summary.status },
            initialDataUpdatedAt: reportDataUpdatedAt,
            staleTime: 15_000,
            refetchInterval: current => {
              if (briefingSummaryStatusTerminalError(current.state.error)) {
                return false;
              }
              const status = current.state.data?.status;
              return status === 'pending' || status === 'running' ? 15_000 : false;
            },
            refetchIntervalInBackground: false,
            refetchOnMount: current => !briefingSummaryStatusTerminalError(current.state.error),
            refetchOnWindowFocus: current =>
              !briefingSummaryStatusTerminalError(current.state.error),
            refetchOnReconnect: current => !briefingSummaryStatusTerminalError(current.state.error),
            retry: (failureCount: number, error: unknown) =>
              !briefingSummaryStatusTerminalError(error) && failureCount < 3,
          }
        )
      : undefined;
  const summaryStatusQueries: NonNullable<typeof summaryStatusOptions>[] = summaryStatusOptions
    ? [summaryStatusOptions]
    : [];
  const summaryStatusResults = useQueries({ queries: summaryStatusQueries });
  const summaryStatusQuery = summaryStatusResults.length > 0 ? summaryStatusResults[0] : undefined;
  const summaryStatus = summaryStatusQuery?.data.status;
  const statusError = summaryStatusQuery?.error;
  const summaryStatusFetching = summaryStatusQuery?.isFetching ?? false;
  const statusAccessDenied = briefingAccessDenied(statusError);
  const summaryStatusUnsupported = isMissingQueryProcedureError(statusError);
  summaryStatusUnsupportedRef.current = summaryStatusUnsupported;
  const invalidationError =
    statusAccessDenied && !briefingAccessDenied(query.error) ? statusError : query.error;
  useBriefingInvalidation(invalidationError);
  const statusReportMissing = !summaryStatusUnsupported && briefingReportMissing(statusError);
  const reportMissing = briefingReportMissing(query.error) || statusReportMissing;
  const missing = gone || reportId === '' || reportMissing;
  useEffect(() => {
    if (!reportMissing || gone) {
      return;
    }
    setGoneReportId(reportId);
    queryClient.removeQueries({
      queryKey: trpc.agentBriefing.get.queryKey({ reportId }),
      exact: true,
    });
    queryClient.removeQueries({
      queryKey: trpc.agentBriefing.summaryStatus.queryKey({ reportId }),
      exact: true,
    });
  }, [gone, queryClient, reportId, reportMissing, trpc]);
  const report = !missing && loadedReport && !statusAccessDenied ? loadedReport : undefined;
  const summaryStatusTerminal =
    summaryStatus === 'ready' ||
    summaryStatus === 'failed' ||
    summaryStatus === 'unavailable' ||
    summaryStatus === 'disabled';
  useBriefingCompletionRefetch({
    reportId,
    reportDataUpdatedAt,
    active: report !== undefined && summaryPolling && summaryStatusTerminal,
    offline,
    isFetching: summaryStatusFetching,
    reportFetching,
    refetchReport,
  });
  const phase = selectBriefingDetailPhase({
    hasReport: report !== undefined,
    offline,
    isPending: query.isPending,
    isError: query.isError,
    accessDenied: briefingAccessDenied(query.error) || briefingAccessDenied(statusError),
    missing,
  });
  const hasActivity = report !== undefined && briefingHasActivity(report.scorecard);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('agentBriefing.title')}
        showBackButton
        backFallback={BRIEFING_PATH as Href}
      />
      {phase === 'loading' && (
        <View className={SCREEN_BODY_CLASS}>
          <Skeleton className="h-48 rounded-xl" />
          <Skeleton className="h-64 rounded-xl" />
        </View>
      )}
      {/* The report aged out, was deleted, or lost its sources: the copy says so
          and offers no retry that the server would answer with the same NOT_FOUND. */}
      {phase === 'missing' && <QueryError variant="not-found" />}
      {/* Connectivity pauses the first fetch instead of failing it, so the screen
          says what it is waiting for and leaves recovery to the reconnect. */}
      {phase === 'offline' && <QueryError variant="offline" title={t('offline.noInternet')} />}
      {/* The server rejected this account's access, which no retry can change. */}
      {phase === 'denied' && <QueryError variant="permission" />}
      {phase === 'failed' && (
        <QueryError
          title={t('agentBriefing.loadError')}
          variant="neutral"
          onRetry={() => {
            void query.refetch();
          }}
        />
      )}
      {phase === 'ready' && report && (
        <FlashList
          data={hasActivity ? report.sources : []}
          keyExtractor={source => source.id}
          ListHeaderComponent={
            <View className="gap-6 px-4 pt-3 pb-3">
              <Section>
                <View className="gap-1">
                  <Text variant="heading">
                    {report.context.organizationId === null
                      ? t('common.personal')
                      : report.context.name}
                  </Text>
                  <BriefingPeriodLabel report={report} />
                  {offline || query.isError ? (
                    <Text variant="caption">
                      {t(offline ? 'agentBriefing.offline' : 'agentBriefing.cached')}
                    </Text>
                  ) : null}
                </View>
              </Section>
              <Section>
                <Card>
                  <BriefingScorecard report={report} />
                </Card>
                <Text variant="caption">{t('agentBriefing.snapshotHint')}</Text>
                {report.truncated ? (
                  <Text variant="caption">{t('agentBriefing.snapshotTruncated')}</Text>
                ) : null}
                {!hasActivity ? (
                  <Text variant="muted">{t('agentBriefing.quietSnapshot')}</Text>
                ) : null}
              </Section>
              {!hasActivity ? null : (
                <>
                  <BriefingSummary report={report} />
                  <BriefingSessionList report={report} />
                  <Section label={t('agentBriefing.sources')}>{null}</Section>
                </>
              )}
            </View>
          }
          renderItem={({ item: source }) => (
            <BriefingSourceRow report={report} source={source} t={t} language={locale} />
          )}
          // The report's actions end its body: inline, never pinned above the
          // content they belong to.
          ListFooterComponent={
            <View className="mt-3 px-4 pb-12">
              <Section>
                <Button
                  variant="outline"
                  disabled={!dismissals.isSuccess}
                  onPress={() => {
                    dismissals.dismiss(report);
                    router.back();
                  }}
                >
                  <Text>{t('agentBriefing.dismiss')}</Text>
                </Button>
                <Button
                  variant="ghost"
                  onPress={() => {
                    router.push(`${BRIEFING_PATH}/settings` as Href);
                  }}
                >
                  <Text>{t('agentBriefing.settings')}</Text>
                </Button>
              </Section>
            </View>
          }
        />
      )}
    </View>
  );
}
