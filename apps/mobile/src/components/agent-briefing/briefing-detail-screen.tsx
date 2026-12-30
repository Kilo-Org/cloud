import { briefingHasActivity } from '@kilocode/app-shared/agent-briefing';
import { FlashList } from '@shopify/flash-list';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { BriefingScorecard } from './briefing-card';
import { BriefingSessionList } from './briefing-session-list';
import { BriefingSourceRow } from './briefing-source-row';
import { BriefingSummary } from './briefing-summary';
import { BriefingPeriodLabel } from './briefing-period-label';
import { useBriefingLocale } from './briefing-locale';
import {
  EMPTY_SUMMARY_POLL_STATE,
  type SummaryPollState,
  SummaryStatusPoller,
} from './briefing-summary-status-poller';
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
import {
  briefingAccessDenied,
  briefingReportMissing,
  selectBriefingDetailPhase,
} from '@/lib/agent-briefing-state';
import { useOfflineBannerState } from '@/lib/hooks/use-offline-banner-state';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { parseParam } from '@/lib/route-params';
import { useTRPC } from '@/lib/trpc';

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
  const query = useQuery({
    ...trpc.agentBriefing.get.queryOptions({ reportId }),
    enabled: access.enabled && Boolean(reportId) && !gone,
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
  const summaryGeneration =
    loadedReport && summaryPolling ? `${reportId}:${reportDataUpdatedAt}` : '';
  const [summaryPollState, setSummaryPollState] = useState<SummaryPollState>({
    ...EMPTY_SUMMARY_POLL_STATE,
    generation: summaryGeneration,
  });
  const handleSummaryPollState = useCallback((next: SummaryPollState) => {
    setSummaryPollState(previous =>
      previous.generation === next.generation &&
      previous.status === next.status &&
      previous.isFetching === next.isFetching &&
      previous.error === next.error
        ? previous
        : next
    );
  }, []);
  const pollState =
    summaryPollState.generation === summaryGeneration
      ? summaryPollState
      : { ...EMPTY_SUMMARY_POLL_STATE, generation: summaryGeneration };
  const statusError = pollState.error;
  const statusAccessDenied = briefingAccessDenied(statusError);
  const summaryPollEnabled =
    access.enabled &&
    Boolean(reportId) &&
    !gone &&
    summaryPolling &&
    !statusAccessDenied &&
    !briefingReportMissing(statusError);
  const invalidationError =
    statusAccessDenied && !briefingAccessDenied(query.error) ? statusError : query.error;
  useBriefingInvalidation(invalidationError);
  const reportMissing = briefingReportMissing(query.error) || briefingReportMissing(statusError);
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
  const summaryStatus = pollState.status;
  const summaryStatusTerminal =
    summaryStatus === 'ready' ||
    summaryStatus === 'failed' ||
    summaryStatus === 'unavailable' ||
    summaryStatus === 'disabled';
  const completionRefetchedFor = useRef<string | null>(null);
  useEffect(() => {
    if (
      !report ||
      !summaryPolling ||
      !summaryStatusTerminal ||
      offline ||
      pollState.isFetching ||
      reportFetching
    ) {
      return;
    }
    const generation = `${reportId}:${reportDataUpdatedAt}`;
    if (completionRefetchedFor.current === generation) {
      return;
    }
    completionRefetchedFor.current = generation;
    void refetchReport();
  }, [
    offline,
    pollState.isFetching,
    refetchReport,
    report,
    reportDataUpdatedAt,
    reportFetching,
    reportId,
    summaryPolling,
    summaryStatusTerminal,
  ]);
  const announcedFailureFor = useRef<string | null>(null);
  const read = useMutation(
    trpc.agentBriefing.read.mutationOptions({
      onError: (_error, variables) => {
        // The mark retries on a later payload, so a brief whose summary is still
        // generating polls and can fail more than once; the person hears the
        // failure once per report in this visit.
        if (announcedFailureFor.current === variables.reportId) {
          return;
        }
        announcedFailureFor.current = variables.reportId;
        announcingToast.error(t('agentBriefing.readMarkFailed'));
      },
    })
  );
  // One attempt per fetched payload. A keyed-by-report-id attempt made a failure
  // sticky for the rest of the visit; keying by the payload generation tries the
  // mark again on the next fetch or the next visit, without a retry timer or a
  // counter that could loop. The failure itself is announced once per report, so
  // a poll while the summary is still generating does not repeat it.
  const attemptedAt = useRef<number | null>(null);
  useEffect(() => {
    if (!report || offline || report.readAt || attemptedAt.current === reportDataUpdatedAt) {
      return;
    }
    attemptedAt.current = reportDataUpdatedAt;
    read.mutate({ reportId: report.id });
  }, [offline, report, reportDataUpdatedAt, read]);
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
      {summaryGeneration !== '' && loadedReport && summaryPolling ? (
        <SummaryStatusPoller
          reportId={reportId}
          generation={summaryGeneration}
          initialStatus={loadedReport.summary.status}
          initialUpdatedAt={reportDataUpdatedAt}
          enabled={summaryPollEnabled}
          onState={handleSummaryPollState}
        />
      ) : null}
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
