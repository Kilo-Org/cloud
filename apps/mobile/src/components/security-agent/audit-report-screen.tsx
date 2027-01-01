/* eslint-disable max-lines -- the audit report screen keeps its query branching, report header/summary, finding sections, and error and empty states together */
import { FlashList } from '@shopify/flash-list';
import {
  isPersonalSecurityScope,
  SecurityAuditLogAction,
} from '@kilocode/app-shared/security-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import {
  onlineManager,
  QueryClientContext,
  useInfiniteQuery,
  useQuery,
} from '@tanstack/react-query';
import { type TFunction } from 'i18next';
import { memo, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { FileText, ShieldOff } from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { CollapsibleSection } from '@/components/security-agent/collapsible-section';
import {
  eventEvidenceLines,
  SEVERITY_LABEL_KEYS,
} from '@/components/security-agent/audit-report-copy';
import { ReportSummary } from '@/components/security-agent/audit-report-summary';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { TabScreenScrollView, useTabBarBottomPadding } from '@/components/tab-screen';
import { i18n } from '@/i18n';
import { formatCalendarDate, formatDate } from '@/lib/format';
import { SCREEN_BODY_CLASS, SCREEN_GUTTER_DP } from '@/lib/layout';
import {
  hasInFlightFirstPageFetch,
  hasRetentionBudget,
  reconcileFirstPage,
  retryFailedInfiniteFirstPage,
  stoppedAtRetentionBound,
  withInfiniteRetention,
} from '@/lib/query/infinite-retention';
import { useSideInsetMarginStyle } from '@/lib/screen-insets';
import { useTRPC } from '@/lib/trpc';
import { cn, parseTimestamp } from '@/lib/utils';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type AuditReportSummaryResponse = RouterOutputs['securityAgent']['getAuditReportSummary'];
type SecurityAgentAuditReportSummary = Extract<
  AuditReportSummaryResponse,
  { status: 'ok' }
>['report'];
type SecurityFindingAuditSection = SecurityAgentAuditReportSummary['findings'][number];
type AuditReportFindingEventsResponse =
  RouterOutputs['securityAgent']['listAuditReportFindingEvents'];
type SecurityFindingEventsPage = Extract<AuditReportFindingEventsResponse, { status: 'ok' }>;
type SecurityFindingAuditEvent = SecurityFindingEventsPage['events'][number];
type SecurityAgentAuditReportActor = SecurityFindingAuditEvent['actor'];
type AuditReportCursor = NonNullable<SecurityFindingEventsPage['nextCursor']>;

// Event rows paginate on the server in 20-row keyset pages; only an expanded
// finding requests a page, so collapsing every finding fetches no events.
const FINDING_EVENTS_PAGE_SIZE = 20;
// Retained event pages per finding, bounded so long sessions stay small.
const FINDING_EVENTS_MAX_PAGES = 5;

const MASKED_ACTOR_LABEL_KEYS = {
  kilo_admin: 'securityAgent.auditReport.actorMaskedKiloAdmin',
  user: 'securityAgent.auditReport.actorMaskedUser',
} as const;

// Every timestamp inside the report formats the same way, so one frozen
// options object serves them all instead of one allocation per rendered row.
const UTC_TIMESTAMP_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = Object.freeze({
  timeZone: 'UTC',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

// The period line is labelled UTC, so every timestamp inside the report carries
// the same zone: a reader west of UTC must never see a generated date their own
// calendar has not reached yet. `formatDate` renders the date and clock in the
// language's own order and 12/24-hour cycle; the zone marker stays invariant,
// like `periodUtc`'s.
function formatUtcTimestamp(value: string): string {
  return `${formatDate(parseTimestamp(value), i18n.language, UTC_TIMESTAMP_FORMAT_OPTIONS)} UTC`;
}

// A masked actor's displayName is a server-side English label; the localized
// label is chosen from the mask the server reports, never from that string.
function actorLabel(actor: SecurityAgentAuditReportActor, t: TFunction): string {
  if (actor.type === 'system') {
    return t('securityAgent.auditReport.actorSystem');
  }
  if (!actor.masked) {
    return actor.displayName;
  }
  return t(MASKED_ACTOR_LABEL_KEYS[actor.maskedKind ?? 'user']);
}

// Literal catalog keys, never a template: the catalog check scans the source
// for the keys passed to `t`, and a computed key is invisible to it. An action
// the server adds before this app learns it falls back to the server label.
const EVENT_ACTION_LABEL_KEYS: Record<string, string> = Object.freeze({
  [SecurityAuditLogAction.FindingCreated]: 'securityAgent.auditReport.eventActions.findingCreated',
  [SecurityAuditLogAction.FindingSeverityChanged]:
    'securityAgent.auditReport.eventActions.findingSeverityChanged',
  [SecurityAuditLogAction.FindingStatusChange]:
    'securityAgent.auditReport.eventActions.findingStatusChange',
  [SecurityAuditLogAction.FindingDismissed]:
    'securityAgent.auditReport.eventActions.findingDismissed',
  [SecurityAuditLogAction.FindingAutoDismissed]:
    'securityAgent.auditReport.eventActions.findingAutoDismissed',
  [SecurityAuditLogAction.FindingSuperseded]:
    'securityAgent.auditReport.eventActions.findingSuperseded',
  [SecurityAuditLogAction.FindingAnalysisCompleted]:
    'securityAgent.auditReport.eventActions.findingAnalysisCompleted',
  [SecurityAuditLogAction.FindingAnalysisFailed]:
    'securityAgent.auditReport.eventActions.findingAnalysisFailed',
  [SecurityAuditLogAction.RemediationQueued]:
    'securityAgent.auditReport.eventActions.remediationQueued',
  [SecurityAuditLogAction.RemediationPrOpened]:
    'securityAgent.auditReport.eventActions.remediationPrOpened',
  [SecurityAuditLogAction.RemediationFailed]:
    'securityAgent.auditReport.eventActions.remediationFailed',
  [SecurityAuditLogAction.RemediationBlocked]:
    'securityAgent.auditReport.eventActions.remediationBlocked',
  [SecurityAuditLogAction.RemediationNoChangesNeeded]:
    'securityAgent.auditReport.eventActions.remediationNoChangesNeeded',
  [SecurityAuditLogAction.RemediationCancelled]:
    'securityAgent.auditReport.eventActions.remediationCancelled',
  [SecurityAuditLogAction.FindingDeleted]: 'securityAgent.auditReport.eventActions.findingDeleted',
});

function eventLabel(action: string, serverLabel: string): string {
  // Object.hasOwn: a bare index would return inherited members like
  // `constructor` or `toString` instead of undefined for an unknown action.
  const key = Object.hasOwn(EVENT_ACTION_LABEL_KEYS, action)
    ? EVENT_ACTION_LABEL_KEYS[action]
    : undefined;
  return key === undefined ? serverLabel : i18n.t(key);
}

// Personal and org procedures resolve to nominally distinct tRPC option
// types even when structurally identical, so we always call both hooks (one
// disabled) and return whichever is active — the same branching pattern as
// use-security-agent.ts.
function useSecurityAgentAuditReport(scope: string) {
  const trpc = useTRPC();
  const personal = useQuery({
    ...trpc.securityAgent.getAuditReportSummary.queryOptions({}),
    enabled: isPersonalSecurityScope(scope),
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.getAuditReportSummary.queryOptions({
      organizationId: scope,
    }),
    enabled: !isPersonalSecurityScope(scope),
  });
  return isPersonalSecurityScope(scope) ? personal : organization;
}

function pageNextCursor(page: AuditReportFindingEventsResponse): AuditReportCursor | undefined {
  if (page.status !== 'ok' || page.nextCursor === null) {
    return undefined;
  }
  return page.nextCursor;
}

function pageEvents(page: AuditReportFindingEventsResponse): SecurityFindingAuditEvent[] {
  return page.status === 'ok' ? page.events : [];
}

function useFindingEvents(
  scope: string,
  input: {
    startDate: string;
    endDate: string;
    findingId: string;
    limit: number;
    dataThroughCursor: string;
  }
) {
  const trpc = useTRPC();
  const queryClient = useContext(QueryClientContext);
  const infiniteOptions = {
    // A reopen over retained pages reconciles page one below instead of letting
    // React Query refetch every retained page, one after another.
    refetchOnMount: false,
    refetchOnReconnect: false,
    getNextPageParam: (
      lastPage: AuditReportFindingEventsResponse,
      pages: AuditReportFindingEventsResponse[]
    ) =>
      hasRetentionBudget(pages.length, FINDING_EVENTS_MAX_PAGES)
        ? pageNextCursor(lastPage)
        : undefined,
  };
  const personalOptions = withInfiniteRetention(
    trpc.securityAgent.listAuditReportFindingEvents.infiniteQueryOptions(input, infiniteOptions),
    FINDING_EVENTS_MAX_PAGES
  );
  const organizationOptions = withInfiniteRetention(
    trpc.organizations.securityAgent.listAuditReportFindingEvents.infiniteQueryOptions(
      { organizationId: scope, ...input },
      infiniteOptions
    ),
    FINDING_EVENTS_MAX_PAGES
  );
  const activeQueryKey = useMemo(
    () =>
      isPersonalSecurityScope(scope)
        ? trpc.securityAgent.listAuditReportFindingEvents.infiniteQueryKey(input)
        : trpc.organizations.securityAgent.listAuditReportFindingEvents.infiniteQueryKey({
            organizationId: scope,
            ...input,
          }),
    [input, scope, trpc]
  );

  const personal = useInfiniteQuery({
    ...personalOptions,
    enabled: isPersonalSecurityScope(scope),
  });
  const organization = useInfiniteQuery({
    ...organizationOptions,
    enabled: !isPersonalSecurityScope(scope),
  });

  // Declared after both observers so the mount reconcile runs once the active
  // query has subscribed; an unobserved entry is dropped instead of refreshed.
  useEffect(() => {
    if (!queryClient) {
      return undefined;
    }
    const reconcileStaleFirstPage = () => {
      const entry = queryClient.getQueryCache().find({ queryKey: activeQueryKey, exact: true });
      if (entry?.state.data !== undefined && entry.isStale() && !hasInFlightFirstPageFetch(entry)) {
        void reconcileFirstPage(queryClient, activeQueryKey, { exact: true });
      }
    };
    reconcileStaleFirstPage();
    return onlineManager.subscribe(online => {
      if (!online) {
        return;
      }
      reconcileStaleFirstPage();
      const entry = queryClient.getQueryCache().find({ queryKey: activeQueryKey, exact: true });
      if (entry !== undefined && entry.state.data === undefined && entry.state.status === 'error') {
        void retryFailedInfiniteFirstPage(entry);
      }
    });
  }, [activeQueryKey, queryClient]);

  return isPersonalSecurityScope(scope) ? personal : organization;
}

function AuditReportSkeleton() {
  return (
    <View className={cn('flex-1', SCREEN_BODY_CLASS)}>
      <Skeleton className="h-4 w-2/3 rounded" />
      <Skeleton className="h-4 w-1/3 rounded" />
      <Skeleton className="h-24 w-full rounded-xl" />
      <Skeleton className="h-16 w-full rounded-xl" />
      <Skeleton className="h-16 w-full rounded-xl" />
    </View>
  );
}

// The report's window is a UTC calendar range. `start` is an instant rendered in
// UTC; `displayEnd` is a date-only calendar day, not an instant, so its calendar
// components are formatted as they are. The header and the empty state both
// render these values through `periodUtc`, so neither can describe the window in
// the reader's own calendar days without saying which zone it is.
function reportPeriod(report: SecurityAgentAuditReportSummary) {
  return {
    start: formatDate(parseTimestamp(report.period.start), i18n.language, { timeZone: 'UTC' }),
    end: formatCalendarDate(report.period.displayEnd, i18n.language),
  };
}

function ReportHeader({ report }: Readonly<{ report: SecurityAgentAuditReportSummary }>) {
  const { t } = useTranslation();
  const { start, end } = reportPeriod(report);
  const generatedAt = formatUtcTimestamp(report.generatedAt);

  return (
    <View className="gap-1">
      <Text className="text-sm font-medium">{report.owner.displayName}</Text>
      <Text variant="muted" className="text-xs">
        {t('securityAgent.auditReport.periodUtc', { start, end })}
      </Text>
      <Text variant="muted" className="text-xs">
        {t('securityAgent.auditReport.generated', { generatedAt })}
      </Text>
    </View>
  );
}

const AuditEventRow = memo(function AuditEventRow({
  event,
}: Readonly<{ event: SecurityFindingAuditEvent }>) {
  const { t } = useTranslation();

  return (
    <View className="gap-0.5">
      <Text className="text-sm">{eventLabel(event.action, event.label)}</Text>
      {eventEvidenceLines(event, t).map(line => (
        <Text key={line} variant="muted" className="text-xs">
          {line}
        </Text>
      ))}
      <Text variant="muted" className="text-xs">
        {formatUtcTimestamp(event.occurredAt)} · {actorLabel(event.actor, t)}
      </Text>
    </View>
  );
});

const FindingEventsCard = memo(function FindingEventsCard({
  finding,
  meta,
  scope,
  period,
  dataThroughCursor,
}: Readonly<{
  finding: SecurityFindingAuditSection;
  meta: string;
  scope: string;
  period: { startDate: string; endDate: string };
  dataThroughCursor: string;
}>) {
  const { t } = useTranslation();
  const input = useMemo(
    () => ({
      ...period,
      findingId: finding.findingId,
      limit: FINDING_EVENTS_PAGE_SIZE,
      dataThroughCursor,
    }),
    [dataThroughCursor, finding.findingId, period]
  );
  const query = useFindingEvents(scope, input);
  const pages = query.data?.pages;
  const events = pages?.flatMap(page => pageEvents(page)) ?? [];
  const lastPage = pages?.at(-1);
  const nextCursor = lastPage === undefined ? undefined : pageNextCursor(lastPage);
  const hasNextPage =
    nextCursor !== undefined && hasRetentionBudget(pages?.length ?? 0, FINDING_EVENTS_MAX_PAGES);
  const capped =
    pages !== undefined &&
    stoppedAtRetentionBound(pages.length, nextCursor !== undefined, FINDING_EVENTS_MAX_PAGES);
  const initialLoading = !query.data && (query.isLoading || (query.isPending && !query.isPaused));
  const initialError = query.isError && query.data === undefined;
  const errorCode = query.error?.data?.code;
  const forbidden = errorCode === 'FORBIDDEN' || errorCode === 'UNAUTHORIZED';
  const queryFailed = pages?.some(page => page.status !== 'ok') ?? false;

  return (
    <Card>
      <Text variant="muted" className="text-xs">
        {meta}
      </Text>
      {query.isPaused && query.isPending ? (
        <QueryError
          variant="offline"
          message={t('organization.boundary.loadErrorMessage')}
          onRetry={() => void query.refetch()}
        />
      ) : null}
      {initialLoading ? <Skeleton className="h-4 w-2/3 rounded" /> : null}
      {initialError ? (
        <QueryError
          message={t('securityAgent.auditReport.couldNotLoad')}
          onRetry={forbidden ? undefined : () => void query.refetch()}
        />
      ) : null}
      {queryFailed ? (
        <QueryError
          message={t('securityAgent.auditReport.queryFailed')}
          onRetry={() => void query.refetch()}
        />
      ) : null}
      <View className="gap-3">
        {events.map(event => (
          <AuditEventRow key={event.id} event={event} />
        ))}
        {hasNextPage && !query.isFetchNextPageError ? (
          <Button
            variant="secondary"
            accessibilityLabel={t('common.loadMore')}
            disabled={query.isFetchingNextPage}
            onPress={() => void query.fetchNextPage()}
          >
            <Text>{t('common.loadMore')}</Text>
          </Button>
        ) : null}
        {query.isFetchNextPageError ? (
          <Button
            variant="secondary"
            accessibilityLabel={t('common.retryLoadingMore')}
            onPress={() => void query.fetchNextPage()}
          >
            <Text>{t('common.retryLoadingMore')}</Text>
          </Button>
        ) : null}
        {capped ? (
          <Text variant="muted" className="text-xs">
            {t('common.truncated')}
          </Text>
        ) : null}
      </View>
    </Card>
  );
});

const FindingSection = memo(function FindingSection({
  finding,
  expanded,
  toggleFinding,
  scope,
  period,
  dataThroughCursor,
}: Readonly<{
  finding: SecurityFindingAuditSection;
  expanded: boolean;
  toggleFinding: (findingId: string) => void;
  scope: string;
  period: { startDate: string; endDate: string };
  dataThroughCursor: string;
}>) {
  const { t } = useTranslation();
  const onToggle = useCallback(() => {
    toggleFinding(finding.findingId);
  }, [finding.findingId, toggleFinding]);
  const meta = [
    t(SEVERITY_LABEL_KEYS[finding.severity]),
    finding.repository ?? t('securityAgent.auditReport.repositoryNotRecorded'),
  ].join(' · ');

  return (
    <CollapsibleSection
      // FlashList reuses cell component instances. Keying the section by the
      // finding makes a reassigned cell remount from this finding's state
      // instead of inheriting the previous finding's Reanimated state.
      key={finding.findingId}
      title={finding.title}
      expanded={expanded}
      onToggle={onToggle}
      animateLayout={false}
      animateInitialExpanded={false}
    >
      {/* The body formats one timestamp and one actor label per event, so it is
          built only while the section is expanded. The card is keyed by the
          finding through this section's key, so its page state never outlives
          a collapse or leaks onto a recycled cell. */}
      {() => (
        <FindingEventsCard
          finding={finding}
          meta={meta}
          scope={scope}
          period={period}
          dataThroughCursor={dataThroughCursor}
        />
      )}
    </CollapsibleSection>
  );
});

const listStyle = { flex: 1 } satisfies ViewStyle;
// The page gutter lives on the content container; the side insets stay as
// margins on the list itself, matching the scroll container's frame.
const listContentContainerStyle = {
  paddingHorizontal: SCREEN_GUTTER_DP,
} satisfies ViewStyle;

function FindingSeparator() {
  return <View className="h-6" />;
}

function AuditReportView({
  report,
  scope,
  onRetry,
}: Readonly<{ report: SecurityAgentAuditReportSummary; scope: string; onRetry?: () => void }>) {
  const { t } = useTranslation();
  const period = useMemo(
    () => ({
      startDate: report.period.start.slice(0, 10),
      endDate: report.period.displayEnd,
    }),
    [report.period.displayEnd, report.period.start]
  );
  const dataThroughCursor = report.dataThrough;
  // Finding expansion is owned here, keyed by findingId, so recycled cells
  // never inherit another finding's expanded state.
  const [expandedFindingIds, setExpandedFindingIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const bottomPadding = useTabBarBottomPadding();

  const toggleFinding = useCallback((findingId: string) => {
    setExpandedFindingIds(current => {
      const next = new Set(current);
      if (next.has(findingId)) {
        next.delete(findingId);
      } else {
        next.add(findingId);
      }
      return next;
    });
  }, []);

  const renderFinding = useCallback(
    ({ item: finding }: { item: SecurityFindingAuditSection | undefined }) => {
      if (!finding) {
        return null;
      }
      return (
        <FindingSection
          key={finding.findingId}
          finding={finding}
          expanded={expandedFindingIds.has(finding.findingId)}
          toggleFinding={toggleFinding}
          scope={scope}
          period={period}
          dataThroughCursor={dataThroughCursor}
        />
      );
    },
    [dataThroughCursor, expandedFindingIds, period, scope, toggleFinding]
  );

  // Keep the header element stable across finding toggles: expanding a row only
  // changes the list data, so the header's date and timestamp formatting does
  // not run again for every toggle.
  const header: ReactNode = useMemo(
    () => (
      <View className="gap-6 pt-3 pb-6">
        {onRetry ? (
          <QueryError
            placement="top"
            message={t('securityAgent.auditReport.couldNotLoad')}
            onRetry={onRetry}
          />
        ) : null}
        <ReportHeader report={report} />
        <ReportSummary summary={report.summary} />
      </View>
    ),
    [onRetry, report, t]
  );

  if (report.findings.length === 0) {
    const emptyPeriod = reportPeriod(report);
    // Explorer security-audit finding 3: CenteredState's measured path painted
    // the icon bubble but collapsed the copy, so the screen owns the layout and
    // EmptyState renders its plain content (`placement="static"`).
    // The heading says there is no recorded activity; the only other datum the
    // empty state has is the window, so `periodUtc` states it once, with the
    // invariant UTC marker, at the same size the non-empty header uses. A
    // second sentence saying the same thing in words was removed: it restated
    // the heading and pointed at this line. The owner is the screen header's
    // subtitle, so an empty report identifies whose window it covers without a
    // stray line between the header and the centered state.
    return (
      <TabScreenScrollView className="flex-1" contentContainerClassName="grow">
        <View className="grow justify-center">
          <EmptyState
            placement="static"
            inset="gutter"
            icon={FileText}
            title={t('securityAgent.auditReport.noActivity')}
            description={
              <Text variant="muted" className="text-xs text-center">
                {t('securityAgent.auditReport.periodUtc', emptyPeriod)}
              </Text>
            }
          />
        </View>
      </TabScreenScrollView>
    );
  }

  return (
    <FlashList
      style={[listStyle, sideInsetMarginStyle]}
      data={report.findings}
      extraData={expandedFindingIds}
      keyExtractor={(finding: SecurityFindingAuditSection | undefined, index) =>
        finding?.findingId ?? String(index)
      }
      maintainVisibleContentPosition={{ disabled: true }}
      contentContainerStyle={listContentContainerStyle}
      ListHeaderComponent={header}
      ItemSeparatorComponent={FindingSeparator}
      ListFooterComponent={<View style={{ height: bottomPadding }} pointerEvents="none" />}
      renderItem={renderFinding}
    />
  );
}

export function AuditReportScreen({ scope }: Readonly<{ scope: string }>) {
  const { t } = useTranslation();
  const query = useSecurityAgentAuditReport(scope);
  const errorCode = query.error?.data?.code;
  const report = query.data?.status === 'ok' ? query.data.report : undefined;
  const hasReport = report !== undefined && report.findings.length > 0;
  const ownerSubtitle =
    !query.isError && report?.findings.length === 0 ? report.owner.displayName : undefined;
  // The org procedure is `organizationBillingProcedure`, which rejects
  // viewers without the owner/billing_manager role. That denial is
  // non-retryable: retrying cannot change the viewer's role.
  const forbidden =
    !isPersonalSecurityScope(scope) &&
    query.isError &&
    (errorCode === 'FORBIDDEN' || errorCode === 'UNAUTHORIZED');

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('securityAgent.auditReport.title')}
        showBackButton
        subtitle={ownerSubtitle}
      />

      {query.isLoading && <AuditReportSkeleton />}

      {forbidden && (
        <TabScreenScrollView className="flex-1" contentContainerClassName="grow justify-center">
          <EmptyState
            placement="static"
            inset="gutter"
            icon={ShieldOff}
            title={t('securityAgent.auditReport.unavailable')}
            description={t('securityAgent.auditReport.unavailableDescription')}
          />
        </TabScreenScrollView>
      )}

      {!query.isLoading && query.isError && !forbidden && !hasReport && (
        <QueryError
          message={t('securityAgent.auditReport.couldNotLoad')}
          onRetry={() => void query.refetch()}
        />
      )}

      {!query.isLoading && !query.isError && query.data?.status === 'query_failed' && (
        <QueryError
          message={t('securityAgent.auditReport.queryFailed')}
          onRetry={() => void query.refetch()}
        />
      )}

      {query.isPending && query.isPaused && (
        <QueryError
          variant="offline"
          message={t('organization.boundary.loadErrorMessage')}
          onRetry={() => void query.refetch()}
        />
      )}

      {!query.isLoading && !forbidden && (!query.isError || hasReport) && report !== undefined && (
        <AuditReportView
          report={report}
          scope={scope}
          onRetry={query.isError ? () => void query.refetch() : undefined}
        />
      )}
    </View>
  );
}
