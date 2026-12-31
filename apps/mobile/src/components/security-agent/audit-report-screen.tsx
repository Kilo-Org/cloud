/* eslint-disable max-lines -- the audit report screen keeps its query branching, report header/summary, finding sections, and error and empty states together */
import { FlashList } from '@shopify/flash-list';
import {
  isPersonalSecurityScope,
  SecurityAuditLogAction,
} from '@kilocode/app-shared/security-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { type TFunction } from 'i18next';
import { memo, type ReactNode, useCallback, useMemo, useState } from 'react';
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
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { SCREEN_BODY_CLASS, SCREEN_GUTTER_DP } from '@/lib/layout';
import { classifyReadFailureKind, readFailureKindVariant } from '@/lib/query/read-failure-variant';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useSideInsetMarginStyle } from '@/lib/screen-insets';
import { useTRPC } from '@/lib/trpc';
import { cn, parseTimestamp } from '@/lib/utils';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type AuditReportSummaryResponse = RouterOutputs['securityAgent']['getAuditReportSummary'];
type SecurityAgentAuditReportSummary = Extract<
  AuditReportSummaryResponse,
  { status: 'ok' }
>['report'];
type SecurityFindingAuditSummary = SecurityAgentAuditReportSummary['findings'][number];
type FindingEventsResponse = RouterOutputs['securityAgent']['getAuditReportFindingEvents'];
type SecurityFindingAuditEvent = Extract<FindingEventsResponse, { status: 'ok' }>['events'][number];
type SecurityAgentAuditReportActor = SecurityFindingAuditEvent['actor'];

const FINDING_EVENTS_PAGE_SIZE = 20;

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
function useSecurityAgentAuditReportSummary(scope: string) {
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

function findingEventsErrorMessage(
  t: TFunction,
  failureKind: ReturnType<typeof classifyReadFailureKind>,
  queryFailed: boolean
): string {
  if (queryFailed) {
    return t('securityAgent.auditReport.queryFailed');
  }
  if (failureKind === 'offline') {
    return t('organization.boundary.loadErrorMessage');
  }
  return t('securityAgent.auditReport.couldNotLoad');
}

function nextFindingEventsCursor(
  lastPage: FindingEventsResponse,
  allPages: readonly FindingEventsResponse[]
): { effectiveAt: string; id: string } | undefined {
  if (lastPage.status === 'ok') {
    return lastPage.nextCursor ?? undefined;
  }
  for (let index = allPages.length - 2; index >= 0; index -= 1) {
    const page = allPages[index];
    if (page?.status === 'ok') {
      return page.nextCursor ?? undefined;
    }
  }
  return undefined;
}

const FindingEventsCard = memo(function FindingEventsCard({
  finding,
  meta,
  scope,
  startDate,
  endDate,
  dataThrough,
}: Readonly<{
  finding: SecurityFindingAuditSummary;
  meta: string;
  scope: string;
  startDate: string;
  endDate: string;
  dataThrough: string;
}>) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const personalScope = isPersonalSecurityScope(scope);
  const input = {
    findingId: finding.findingId,
    startDate,
    endDate,
    dataThrough,
    limit: FINDING_EVENTS_PAGE_SIZE,
  };
  const personal = useInfiniteQuery({
    ...trpc.securityAgent.getAuditReportFindingEvents.infiniteQueryOptions(input, {
      gcTime: 0,
      getNextPageParam: nextFindingEventsCursor,
      // A paused read cannot be retried: an uncached refetch joins the running
      // paused promise. Let the read settle so Retry sends a real request.
      ...SETTLE_WHILE_OFFLINE,
    }),
    enabled: personalScope,
  });
  const organization = useInfiniteQuery({
    ...trpc.organizations.securityAgent.getAuditReportFindingEvents.infiniteQueryOptions(
      { organizationId: scope, ...input },
      {
        gcTime: 0,
        getNextPageParam: nextFindingEventsCursor,
        ...SETTLE_WHILE_OFFLINE,
      }
    ),
    enabled: !personalScope,
  });
  const query = personalScope ? personal : organization;
  const pages = (query.data?.pages ?? []) as FindingEventsResponse[];
  const lastPage = pages.at(-1);
  const events = pages.flatMap(page => (page.status === 'ok' ? page.events : []));
  // The read settles instead of pausing (`SETTLE_WHILE_OFFLINE`), so the
  // failure itself and committed connectivity classify why it could not load.
  const connectivity = useCommittedConnectivityStatus();
  const failureKind = classifyReadFailureKind({
    errors: query.error ? [query.error] : [],
    isPaused: false,
    connectivity,
  });
  const failureVariant = readFailureKindVariant(failureKind);
  const initialQueryFailed = pages.length <= 1 && lastPage?.status === 'query_failed';
  const initialError =
    (query.isError && !query.isFetchNextPageError && pages.length === 0) || initialQueryFailed;
  const initialLoading = query.isPending && !initialError;
  const lastPageQueryFailed = pages.length > 1 && lastPage?.status === 'query_failed';
  const laterPageError = !initialError && (query.isError || lastPageQueryFailed);
  // A failed background refetch still has every page loaded; retrying it must
  // refetch that read rather than appending the next page from the old cursor.
  const retryingFetchNextPage = query.isFetchNextPageError || lastPageQueryFailed;
  const retryingLaterPage = retryingFetchNextPage ? query.isFetchingNextPage : query.isRefetching;
  const showLaterPageError = laterPageError && !retryingLaterPage;
  const loadMore = useCallback(() => {
    if (query.hasNextPage) {
      void query.fetchNextPage();
    }
  }, [query]);
  const retryLaterPage = useCallback(() => {
    if (query.isFetchNextPageError || lastPageQueryFailed) {
      void query.fetchNextPage();
    } else {
      void query.refetch();
    }
  }, [query, lastPageQueryFailed]);

  return (
    <Card>
      <Text variant="muted" className="text-xs">
        {meta}
      </Text>
      <View className="gap-3">
        {initialLoading ? (
          <>
            <Skeleton className="h-4 w-2/3 rounded" />
            <Skeleton className="h-4 w-1/2 rounded" />
            <Skeleton className="h-4 w-2/3 rounded" />
          </>
        ) : null}
        {initialError ? (
          <QueryError
            variant={failureVariant}
            message={findingEventsErrorMessage(t, failureKind, initialQueryFailed)}
            onRetry={() => void query.refetch()}
          />
        ) : null}
        {!initialError ? events.map(event => <AuditEventRow key={event.id} event={event} />) : null}
        {query.isFetchingNextPage ? <Skeleton className="h-4 w-1/2 rounded" /> : null}
        {showLaterPageError ? (
          <QueryError
            variant={failureVariant}
            message={findingEventsErrorMessage(t, failureKind, lastPage?.status === 'query_failed')}
            onRetry={retryLaterPage}
          />
        ) : null}
        {!initialError && !laterPageError && query.hasNextPage ? (
          <Button
            variant="secondary"
            accessibilityLabel={t('common.loadMore')}
            disabled={query.isFetchingNextPage}
            onPress={loadMore}
          >
            <Text>{t('common.loadMore')}</Text>
          </Button>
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
  startDate,
  endDate,
  dataThrough,
}: Readonly<{
  finding: SecurityFindingAuditSummary;
  expanded: boolean;
  toggleFinding: (findingId: string) => void;
  scope: string;
  startDate: string;
  endDate: string;
  dataThrough: string;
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
          startDate={startDate}
          endDate={endDate}
          dataThrough={dataThrough}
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

  const startDate = report.period.start.slice(0, 10);
  const endDate = report.period.displayEnd;
  const dataThrough = report.dataThrough;
  const renderFinding = useCallback(
    ({ item: finding }: { item: SecurityFindingAuditSummary | undefined }) => {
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
          startDate={startDate}
          endDate={endDate}
          dataThrough={dataThrough}
        />
      );
    },
    [dataThrough, endDate, expandedFindingIds, scope, startDate, toggleFinding]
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
    const period = reportPeriod(report);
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
                {t('securityAgent.auditReport.periodUtc', period)}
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
      keyExtractor={(finding: SecurityFindingAuditSummary | undefined, index) =>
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
  const query = useSecurityAgentAuditReportSummary(scope);
  const errorCode = query.error?.data?.code;
  const hasReport = query.data?.status === 'ok' && query.data.report.findings.length > 0;
  // An empty report has nowhere else to name its owner: the header carries the
  // name, and the findings view names it in its own first line.
  const report = query.data?.status === 'ok' ? query.data.report : undefined;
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

      {!query.isLoading &&
        !forbidden &&
        (!query.isError || hasReport) &&
        query.data?.status === 'ok' && (
          <AuditReportView
            report={query.data.report}
            scope={scope}
            onRetry={query.isError ? () => void query.refetch() : undefined}
          />
        )}
    </View>
  );
}
