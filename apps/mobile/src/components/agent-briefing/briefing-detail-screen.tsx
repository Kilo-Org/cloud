import { briefingHasActivity } from '@kilocode/app-shared/agent-briefing';
import { FlashList } from '@shopify/flash-list';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { type TFunction } from 'i18next';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import { BriefingScorecard } from './briefing-card';
import { BriefingMetadataRows } from './briefing-metadata-rows';
import { briefingSourceHref } from './briefing-session-href';
import { BriefingSessionList } from './briefing-session-list';
import { BriefingSummary } from './briefing-summary';
import { BriefingPeriodLabel } from './briefing-period-label';
import { formatBriefingTimestamp } from './briefing-window';
import { useBriefingLocale } from './briefing-locale';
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
  type BriefingReport,
  useBriefingAccess,
  useBriefingDismissals,
  useBriefingInvalidation,
} from '@/lib/agent-briefing';
import { rememberAnnouncedDismissal } from '@/lib/agent-briefing-drain';
import {
  briefingAccessDenied,
  briefingReportMissing,
  selectBriefingDetailPhase,
} from '@/lib/agent-briefing-state';
import { openExternalUrl } from '@/lib/external-link';
import { useOfflineBannerState } from '@/lib/hooks/use-offline-banner-state';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { parseParam } from '@/lib/route-params';
import { trpcClient, useTRPC } from '@/lib/trpc';

const SOURCE_LABEL_KEYS = {
  activity: 'agentBriefing.sourceActivity',
  pull_request: 'common.pullRequest',
  blocker: 'agentBriefing.sourceBlocker',
  artifact: 'agentBriefing.sourceMetadata',
} as const satisfies Record<BriefingReport['sources'][number]['kind'], string>;

/**
 * The evidence under a source row: structured metadata when the payload
 * carries it, else the stored excerpt an older report still holds.
 */
function BriefingSourceDetail({
  source,
  t,
  language,
}: {
  readonly source: BriefingReport['sources'][number];
  readonly t: TFunction;
  readonly language: string;
}) {
  if (source.metadata) {
    return <BriefingMetadataRows metadata={source.metadata} t={t} language={language} />;
  }
  if (!source.excerpt) {
    return null;
  }
  return (
    <Text className="text-sm text-muted-foreground" selectable>
      {source.excerpt}
    </Text>
  );
}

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
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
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
    enabled: access.enabled && Boolean(reportId) && !gone,
    // A cached unread report must still attempt its read mark on reopen.
    staleTime: 0,
    refetchInterval: state =>
      state.state.data?.summary.status === 'pending' ||
      state.state.data?.summary.status === 'running'
        ? 15_000
        : false,
    retry: (failureCount, error) => !briefingReportMissing(error) && failureCount < 3,
  });
  useBriefingInvalidation(query.error);
  const missing = gone || reportId === '' || briefingReportMissing(query.error);
  useEffect(() => {
    if (!briefingReportMissing(query.error) || gone) {
      return;
    }
    setGoneReportId(reportId);
    queryClient.removeQueries({
      queryKey: trpc.agentBriefing.get.queryKey({ reportId }),
      exact: true,
    });
  }, [gone, query.error, queryClient, reportId, trpc]);
  const report =
    !missing &&
    query.data &&
    !briefingAccessDenied(query.error) &&
    access.canRead(query.data.context.organizationId)
      ? query.data
      : undefined;
  const phase = selectBriefingDetailPhase({
    hasReport: report !== undefined,
    offline,
    isPending: query.isPending,
    isError: query.isError,
    accessDenied: briefingAccessDenied(query.error),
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
          renderItem={({ item: source }) => {
            // A stored row of a non-activity kind still carries an old
            // server-composed English title; the kind label replaces it.
            const label =
              source.kind === 'activity'
                ? (source.title ?? t(SOURCE_LABEL_KEYS.activity))
                : t(SOURCE_LABEL_KEYS[source.kind]);
            return (
              <Pressable
                accessibilityRole="link"
                className="mx-4 mb-3 active:opacity-70"
                onPress={() => {
                  const href = briefingSourceHref(report, source);
                  if (href === null) {
                    void openExternalUrl(source.url, { label });
                    return;
                  }
                  router.push(href);
                }}
              >
                <Card>
                  <Text>{label}</Text>
                  <BriefingSourceDetail source={source} t={t} language={locale} />
                  <Text variant="caption">
                    {formatBriefingTimestamp(source.occurredAt, locale, report.timezone).text}
                  </Text>
                </Card>
              </Pressable>
            );
          }}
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
