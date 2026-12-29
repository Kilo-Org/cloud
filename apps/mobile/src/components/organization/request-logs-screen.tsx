/* eslint-disable max-lines -- the connected request-logs screen and its presentational guardrails view share one module. */
import {
  canManageOrganizationBilling,
  isKiloEncryptEnabled,
  REQUEST_LOGS_LIMIT,
} from '@kilocode/app-shared/organizations';
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import {
  canStepOlderTo,
  ENKRYPT_USAGE_WINDOW_HOURS,
  ENKRYPT_WINDOW_MS,
  WINDOW_MS,
} from '@/components/organization/request-log-window';
import {
  ENKRYPT_GUARDRAIL_VALUES,
  ENKRYPT_OUTCOME_VALUES,
  EnkryptUsageRow,
  GUARDRAIL_LABEL_KEYS,
  OUTCOME_LABEL_KEYS,
} from '@/components/organization/enkrypt-usage-row';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { RequestLogRow } from '@/components/organization/request-log-row';
import { RequestLogsSkeleton } from '@/components/organization/request-logs-skeleton';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView, useTabBarBottomPadding } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { FilterChip } from '@/components/ui/filter-chip';
import { MenuSheet } from '@/components/ui/menu-sheet';
import {
  DirectionalArrowLeft,
  DirectionalArrowRight,
  DirectionalLogs,
} from '@/components/ui/directional-icons';
import { X } from '@/components/ui/icons';
import { RefreshControl } from '@/components/ui/refresh-control';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateBidiText } from '@/lib/bidi';
import { formatClockTime, formatDate } from '@/lib/format';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import {
  type OrgEnkryptUsageEntry,
  type OrgEnkryptUsageFilters,
  type OrgRequestLogEntry,
  useOrgEnkryptUsage,
  useOrgRequestLogs,
} from '@/lib/hooks/use-org-billing-queries';
import { useOrgBoundary, useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import { useMutedDisabledInk, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import {
  classifyReadFailureKind,
  type ReadFailureKind,
  readFailureKindIsRetryable,
  readFailureKindVariant,
} from '@/lib/query/read-failure-variant';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { cn } from '@/lib/utils';

/**
 * The server caps one window at `REQUEST_LOGS_LIMIT` rows over its window.
 * Request logs use the shared `REQUEST_LOGS_WINDOW_HOURS` hour; guardrails use
 * the 24-hour `ENKRYPT_USAGE_WINDOW_HOURS` interval. A full window therefore
 * means older rows inside it exist and the window is the only way to reach
 * them.
 */

// The cards carry the page gutter themselves. The tab bar's own bottom padding
// rides on the footer, which `gap` would not cover, and the body's top pad sits
// on a header component because a FlashList cannot take a class on its content
// container.
const listStyle = { flex: 1 } satisfies ViewStyle;

const ListTopPad = () => <View className="pt-3" />;

const WINDOW_DATE = { weekday: 'short', month: 'short', day: 'numeric' } as const;

const RowSeparator = () => <View className="h-3" />;

type RequestLogsTab = 'requests' | 'guardrails';

type GuardrailFilters = Readonly<{
  outcome: NonNullable<OrgEnkryptUsageFilters['outcome']> | null;
  guardrail: NonNullable<OrgEnkryptUsageFilters['guardrail']> | null;
  userId: NonNullable<OrgEnkryptUsageFilters['userId']> | null;
}>;

const EMPTY_GUARDRAIL_FILTERS: GuardrailFilters = {
  outcome: null,
  guardrail: null,
  userId: null,
};

type RequestLogsMember = Readonly<{
  id?: string;
  name?: string | null;
  email?: string | null;
  status: string;
}>;

type WindowQueryState<T> = Readonly<{
  windowEndMs: number;
  canStepOlder: boolean;
  canStepNewer: boolean;
  onStepOlder: () => void;
  onStepNewer: () => void;
  data: readonly T[] | undefined;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  refreshing: boolean;
  onRefresh: () => void;
}>;

type OrganizationRequestLogsViewProps = Readonly<{
  activeTab: RequestLogsTab;
  guardrailsEnabled: boolean;
  onTabChange: (tab: RequestLogsTab) => void;
  members: readonly RequestLogsMember[];
  requests: WindowQueryState<OrgRequestLogEntry>;
  guardrails: WindowQueryState<OrgEnkryptUsageEntry> &
    Readonly<{
      filters: GuardrailFilters;
      onFiltersChange: (filters: GuardrailFilters) => void;
    }>;
}>;

/**
 * The body one window paints. A window keeps the rows it already holds while a
 * refetch runs, so only a window with no data at all reads as loading or as a
 * failure; every outcome that leaves no rows to show names its own recovery.
 */
type WindowBody<T> =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'list'; rows: readonly T[]; truncated: boolean }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'failure'; failure: ReadFailureKind }>;

function windowBody<T>(rows: readonly T[] | undefined, error: unknown): WindowBody<T> {
  if (rows !== undefined) {
    return rows.length === 0
      ? { kind: 'empty' }
      : { kind: 'list', rows, truncated: rows.length >= REQUEST_LOGS_LIMIT };
  }
  if (error === null || error === undefined) {
    return { kind: 'loading' };
  }
  // The read settles instead of pausing (`SETTLE_WHILE_OFFLINE`), so `isPaused`
  // is always false here. Connectivity stays `unknown` on purpose: a transport
  // rejection carries no server answer (`servedAnswer` is false), so it is
  // already named the connection, while a stale NetInfo report fed in here
  // could rename a coded refusal.
  return {
    kind: 'failure',
    failure: classifyReadFailureKind({ errors: [error], isPaused: false, connectivity: 'unknown' }),
  };
}

/**
 * The presentation layer for the organization request logs and AI guardrails
 * tabs. The connected screen owns the queries and paging state, so the
 * development fixture can render each state without backend mocks.
 */
export function OrganizationRequestLogsView({
  activeTab,
  guardrailsEnabled,
  onTabChange,
  members,
  requests,
  guardrails,
}: Readonly<OrganizationRequestLogsViewProps>) {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();
  const colors = useThemeColors();
  const mutedDisabledInk = useMutedDisabledInk();
  const paddingBottom = useTabBarBottomPadding();
  const [outcomeMenuOpen, setOutcomeMenuOpen] = useState(false);
  const [guardrailMenuOpen, setGuardrailMenuOpen] = useState(false);
  const [userMenuOpen, setUserMenuOpen] = useState(false);

  const activeUsers = useMemo(
    () =>
      members
        .flatMap(member => {
          if (member.status !== 'active' || member.id === undefined) {
            return [];
          }
          const label = [member.name, member.email, member.id].find(Boolean) ?? member.id;
          return [{ value: member.id, label }];
        })
        .sort((a, b) => a.label.localeCompare(b.label)),
    [members]
  );

  const userChoices = useMemo(() => {
    const selectedUserId = guardrails.filters.userId;
    if (selectedUserId === null || activeUsers.some(user => user.value === selectedUserId)) {
      return activeUsers;
    }
    return [...activeUsers, { value: selectedUserId, label: selectedUserId }];
  }, [activeUsers, guardrails.filters.userId]);

  const outcomeOptions = useMemo(
    () => [
      {
        value: null as GuardrailFilters['outcome'],
        label: t('organization.requestLogs.guardrails.allDecisions'),
      },
      ...ENKRYPT_OUTCOME_VALUES.map(value => ({
        value,
        label: t(OUTCOME_LABEL_KEYS[value]),
      })),
    ],
    [t]
  );

  const guardrailOptions = useMemo(
    () => [
      {
        value: null as GuardrailFilters['guardrail'],
        label: t('organization.requestLogs.guardrails.allGuardrails'),
      },
      ...ENKRYPT_GUARDRAIL_VALUES.map(value => ({
        value,
        label: t(GUARDRAIL_LABEL_KEYS[value]),
      })),
    ],
    [t]
  );

  const outcomeMenuOptions = useMemo(
    () =>
      outcomeOptions.map(option => ({
        label: option.label,
        selected: guardrails.filters.outcome === option.value,
      })),
    [guardrails.filters.outcome, outcomeOptions]
  );

  const guardrailMenuOptions = useMemo(
    () =>
      guardrailOptions.map(option => ({
        label: option.label,
        selected: guardrails.filters.guardrail === option.value,
      })),
    [guardrailOptions, guardrails.filters.guardrail]
  );

  const userMenuOptions = useMemo(
    () => [
      {
        label: t('organization.requestLogs.guardrails.allUsers'),
        selected: guardrails.filters.userId === null,
      },
      ...userChoices.map(user => ({
        label: user.label,
        selected: guardrails.filters.userId === user.value,
      })),
    ],
    [guardrails.filters.userId, t, userChoices]
  );

  const requestsBody = windowBody(requests.data, requests.error);
  const guardrailsBody = windowBody(guardrails.data, guardrails.error);
  const handleRequestsRefresh = requests.onRefresh;
  const handleGuardrailsRefresh = guardrails.onRefresh;
  const handleRequestsStepOlder = requests.onStepOlder;
  const handleRequestsStepNewer = requests.onStepNewer;
  const handleGuardrailsStepOlder = guardrails.onStepOlder;
  const handleGuardrailsStepNewer = guardrails.onStepNewer;
  const requestsRefreshControl = (
    <RefreshControl refreshing={requests.refreshing} onRefresh={handleRequestsRefresh} />
  );
  const guardrailsRefreshControl = (
    <RefreshControl refreshing={guardrails.refreshing} onRefresh={handleGuardrailsRefresh} />
  );

  const renderRequestItem = useCallback(
    ({ item }: ListRenderItemInfo<OrgRequestLogEntry>) => <RequestLogRow entry={item} />,
    []
  );
  const renderGuardrailItem = useCallback(
    ({ item }: ListRenderItemInfo<OrgEnkryptUsageEntry>) => <EnkryptUsageRow entry={item} />,
    []
  );

  const renderRequestBody = (current: WindowBody<OrgRequestLogEntry>): ReactNode => {
    switch (current.kind) {
      case 'loading': {
        return <RequestLogsSkeleton />;
      }
      case 'failure': {
        const { failure } = current;
        return (
          <QueryError
            placement="top"
            inset="gutter"
            variant={readFailureKindVariant(failure)}
            // A retryable or terminal failure keeps the screen's own sentence:
            // the shared server copy would ask for a retry the terminal state
            // withholds, and the retryable one already points at this read. The
            // other kinds carry the refusal, the missing item, the wait or the
            // connection in their own words.
            message={
              failure === 'retryable' || failure === 'terminal'
                ? t('organization.requestLogs.loadError')
                : undefined
            }
            onRetry={
              readFailureKindIsRetryable(failure)
                ? () => {
                    requests.onRetry();
                  }
                : undefined
            }
            isRetrying={requests.isFetching}
          />
        );
      }
      case 'empty': {
        return (
          <EmptyState
            placement="top"
            inset="gutter"
            icon={DirectionalLogs}
            title={t('organization.requestLogs.emptyTitle')}
            // The description points at the paging control while an older hour
            // can still be reached; at the history bound it names the bound
            // instead, so the state always says why the window is empty.
            description={
              requests.canStepOlder
                ? t('organization.requestLogs.emptyDescription')
                : t('organization.requestLogs.emptyBoundDescription')
            }
          />
        );
      }
      case 'list': {
        return (
          <FlashList
            style={listStyle}
            data={current.rows}
            keyExtractor={item => item.id}
            renderItem={renderRequestItem}
            getItemType={() => 'requestLog'}
            ItemSeparatorComponent={RowSeparator}
            ListHeaderComponent={<ListTopPad />}
            refreshControl={requestsRefreshControl}
            ListFooterComponent={
              <View className="pt-3">
                {current.truncated ? (
                  <Text variant="caption" className="px-4 text-center">
                    {t('organization.requestLogs.truncated')}
                  </Text>
                ) : null}
                <View style={{ height: paddingBottom }} pointerEvents="none" />
              </View>
            }
          />
        );
      }
      default: {
        const _exhaustive: never = current;
        return _exhaustive;
      }
    }
  };

  const guardrailsFiltered =
    guardrails.filters.outcome !== null ||
    guardrails.filters.guardrail !== null ||
    guardrails.filters.userId !== null;

  const clearGuardrailFilters = () => {
    guardrails.onFiltersChange(EMPTY_GUARDRAIL_FILTERS);
  };

  let guardrailsEmptyTitle = t('organization.requestLogs.guardrails.emptyTitle');
  let guardrailsEmptyDescription = guardrails.canStepOlder
    ? t('organization.requestLogs.guardrails.emptyDescription', {
        hours: ENKRYPT_USAGE_WINDOW_HOURS,
      })
    : t('organization.requestLogs.guardrails.emptyBoundDescription');
  if (guardrailsFiltered) {
    guardrailsEmptyTitle = t('organization.requestLogs.guardrails.emptyFilteredTitle');
    guardrailsEmptyDescription = t('organization.requestLogs.guardrails.emptyFilteredDescription');
  }

  const renderGuardrailsBody = (current: WindowBody<OrgEnkryptUsageEntry>): ReactNode => {
    switch (current.kind) {
      case 'loading': {
        return <RequestLogsSkeleton />;
      }
      case 'failure': {
        const { failure } = current;
        return (
          <QueryError
            placement="top"
            inset="gutter"
            variant={readFailureKindVariant(failure)}
            title={
              failure === 'retryable' || failure === 'terminal'
                ? t('codeReviewer.reviewDetail.anErrorOccurred')
                : undefined
            }
            message={
              failure === 'retryable' || failure === 'terminal'
                ? t('organization.requestLogs.guardrails.loadError')
                : undefined
            }
            onRetry={
              readFailureKindIsRetryable(failure)
                ? () => {
                    guardrails.onRetry();
                  }
                : undefined
            }
            isRetrying={guardrails.isFetching}
          />
        );
      }
      case 'empty': {
        return (
          <EmptyState
            placement="top"
            inset="gutter"
            icon={DirectionalLogs}
            title={guardrailsEmptyTitle}
            description={guardrailsEmptyDescription}
            action={
              guardrailsFiltered ? (
                <StateAction
                  label={t('common.clearFilters')}
                  icon={X}
                  onPress={clearGuardrailFilters}
                />
              ) : undefined
            }
          />
        );
      }
      case 'list': {
        return (
          <FlashList
            style={listStyle}
            data={current.rows}
            keyExtractor={item => item.id}
            renderItem={renderGuardrailItem}
            getItemType={() => 'enkryptUsage'}
            ItemSeparatorComponent={RowSeparator}
            ListHeaderComponent={<ListTopPad />}
            refreshControl={guardrailsRefreshControl}
            ListFooterComponent={
              <View className="pt-3">
                {current.truncated ? (
                  <Text variant="caption" className="px-4 text-center">
                    {t('organization.requestLogs.guardrails.truncated')}
                  </Text>
                ) : null}
                <View style={{ height: paddingBottom }} pointerEvents="none" />
              </View>
            }
          />
        );
      }
      default: {
        const _exhaustive: never = current;
        return _exhaustive;
      }
    }
  };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('organization.settingsOnWeb.requestLogs')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
      {guardrailsEnabled ? (
        <View style={sideInsetStyle}>
          <View className="px-4 pt-3">
            <SegmentedControl
              options={[
                {
                  value: 'requests',
                  label: t('organization.usageStats.requests'),
                },
                {
                  value: 'guardrails',
                  label: t('organization.requestLogs.guardrails.tabGuardrails'),
                },
              ]}
              value={activeTab}
              onChange={onTabChange}
              accessibilityLabel={t('organization.settingsOnWeb.requestLogs')}
              semantics="tabs"
            />
          </View>
        </View>
      ) : null}
      {activeTab === 'guardrails' ? (
        <>
          <View style={sideInsetStyle}>
            <View className="gap-2 px-4 pt-3">
              <WindowRange windowEndMs={guardrails.windowEndMs} windowMs={ENKRYPT_WINDOW_MS} />
              <WindowSteps
                canStepOlder={guardrails.canStepOlder}
                canStepNewer={guardrails.canStepNewer}
                olderLabel={t('organization.requestLogs.guardrails.older')}
                newerLabel={t('organization.requestLogs.guardrails.newer')}
                onStepOlder={handleGuardrailsStepOlder}
                onStepNewer={handleGuardrailsStepNewer}
                colors={colors}
                mutedDisabledInk={mutedDisabledInk}
              />
              <View className="flex-row gap-2">
                <FilterChip
                  className="flex-1"
                  label={t('codeReviewer.reviewDetail.decision')}
                  selected={guardrails.filters.outcome !== null}
                  testID="guardrails-outcome-filter"
                  onPress={() => {
                    setOutcomeMenuOpen(true);
                  }}
                />
                <FilterChip
                  className="flex-1"
                  label={t('organization.requestLogs.guardrails.filterGuardrail')}
                  selected={guardrails.filters.guardrail !== null}
                  testID="guardrails-direction-filter"
                  onPress={() => {
                    setGuardrailMenuOpen(true);
                  }}
                />
                <FilterChip
                  className="flex-1"
                  label={t('agentChat.messageDetails.roleUser')}
                  selected={guardrails.filters.userId !== null}
                  testID="guardrails-user-filter"
                  onPress={() => {
                    setUserMenuOpen(true);
                  }}
                />
              </View>
            </View>
          </View>
          {guardrailsBody.kind === 'empty' || guardrailsBody.kind === 'failure' ? (
            // `flex-grow` lets short content still pull: a content box only as
            // tall as the state cannot be dragged far enough to trigger the
            // gesture. The state draws its own gutter through `inset="gutter"`,
            // so this body adds none.
            <TabScreenScrollView
              className="flex-1"
              contentContainerClassName="flex-grow"
              showsVerticalScrollIndicator={false}
              refreshControl={guardrailsRefreshControl}
            >
              {renderGuardrailsBody(guardrailsBody)}
            </TabScreenScrollView>
          ) : (
            <View className="flex-1" style={sideInsetStyle}>
              {renderGuardrailsBody(guardrailsBody)}
            </View>
          )}
          <MenuSheet
            visible={outcomeMenuOpen}
            title={t('codeReviewer.reviewDetail.decision')}
            options={outcomeMenuOptions}
            cancelLabel={t('common.cancel')}
            onSelect={index => {
              const option = outcomeOptions[index];
              guardrails.onFiltersChange({
                ...guardrails.filters,
                outcome: option?.value ?? null,
              });
              setOutcomeMenuOpen(false);
            }}
            onClose={() => {
              setOutcomeMenuOpen(false);
            }}
          />
          <MenuSheet
            visible={guardrailMenuOpen}
            title={t('organization.requestLogs.guardrails.filterGuardrail')}
            options={guardrailMenuOptions}
            cancelLabel={t('common.cancel')}
            onSelect={index => {
              const option = guardrailOptions[index];
              guardrails.onFiltersChange({
                ...guardrails.filters,
                guardrail: option?.value ?? null,
              });
              setGuardrailMenuOpen(false);
            }}
            onClose={() => {
              setGuardrailMenuOpen(false);
            }}
          />
          <MenuSheet
            visible={userMenuOpen}
            title={t('agentChat.messageDetails.roleUser')}
            options={userMenuOptions}
            cancelLabel={t('common.cancel')}
            onSelect={index => {
              const user = userChoices[index - 1];
              guardrails.onFiltersChange({
                ...guardrails.filters,
                userId: index === 0 ? null : (user?.value ?? null),
              });
              setUserMenuOpen(false);
            }}
            onClose={() => {
              setUserMenuOpen(false);
            }}
          />
        </>
      ) : (
        <>
          {/* The window the rows below belong to, and the only filter the phone
              needs: the procedure answers one hour at a time, so moving the window
              is both the time range and the paging. The hint states the window's
              one rule in place, and it never changes, so no row moves when a
              window loads. */}
          <View style={sideInsetStyle}>
            <View className="gap-2 px-4 pt-3">
              <WindowRange windowEndMs={requests.windowEndMs} windowMs={WINDOW_MS} />
              {/* A step with no further hour is still readable: it takes the muted
                  fill and ink at full strength, where the outline variant would halve
                  both into the page. */}
              <WindowSteps
                canStepOlder={requests.canStepOlder}
                canStepNewer={requests.canStepNewer}
                olderLabel={t('organization.requestLogs.older')}
                newerLabel={t('organization.requestLogs.newer')}
                onStepOlder={handleRequestsStepOlder}
                onStepNewer={handleRequestsStepNewer}
                colors={colors}
                mutedDisabledInk={mutedDisabledInk}
              />
            </View>
          </View>
          {requestsBody.kind === 'empty' || requestsBody.kind === 'failure' ? (
            // `flex-grow` lets short content still pull: a content box only as tall
            // as the state cannot be dragged far enough to trigger the gesture. The
            // state draws its own gutter through `inset="gutter"`, so this body
            // adds none.
            <TabScreenScrollView
              className="flex-1"
              contentContainerClassName="flex-grow"
              showsVerticalScrollIndicator={false}
              refreshControl={requestsRefreshControl}
            >
              {renderRequestBody(requestsBody)}
            </TabScreenScrollView>
          ) : (
            <View className="flex-1" style={sideInsetStyle}>
              {renderRequestBody(requestsBody)}
            </View>
          )}
        </>
      )}
    </View>
  );
}

type WindowStepsProps = Readonly<{
  canStepOlder: boolean;
  canStepNewer: boolean;
  olderLabel: string;
  newerLabel: string;
  onStepOlder: () => void;
  onStepNewer: () => void;
  colors: ReturnType<typeof useThemeColors>;
  mutedDisabledInk: string;
}>;

function WindowRange({
  windowEndMs,
  windowMs,
}: Readonly<{ windowEndMs: number; windowMs: number }>) {
  const { t } = useTranslation();
  const windowStart = new Date(windowEndMs - windowMs);
  const windowEnd = new Date(windowEndMs);
  const startDate = formatDate(windowStart, i18n.language, WINDOW_DATE);
  const endDate = formatDate(windowEnd, i18n.language, WINDOW_DATE);
  const sameCalendarDay =
    windowStart.getFullYear() === windowEnd.getFullYear() &&
    windowStart.getMonth() === windowEnd.getMonth() &&
    windowStart.getDate() === windowEnd.getDate();
  return (
    <View className="gap-0.5">
      <Text className="text-sm font-medium text-foreground">
        {sameCalendarDay
          ? startDate
          : t('common.timeRange', {
              start: isolateBidiText(startDate),
              end: isolateBidiText(endDate),
            })}
      </Text>
      {/* Each time is isolated on its own, so the AM/PM marker it carries
          stays beside its own clock, and the join is the catalog's, so a
          right-to-left reader gets the pair in that language's order
          instead of one reversed run. */}
      <Text variant="caption" className="tabular-nums">
        {t('common.timeRange', {
          start: isolateBidiText(formatClockTime(windowStart, i18n.language)),
          end: isolateBidiText(formatClockTime(windowEnd, i18n.language)),
        })}
      </Text>
    </View>
  );
}

function WindowSteps({
  canStepOlder,
  canStepNewer,
  olderLabel,
  newerLabel,
  onStepOlder: handleStepOlder,
  onStepNewer: handleStepNewer,
  colors,
  mutedDisabledInk,
}: WindowStepsProps) {
  return (
    <View className="flex-row gap-2">
      <Button
        variant="outline"
        size="sm"
        className={cn('flex-1', !canStepOlder && 'bg-muted opacity-100')}
        disabled={!canStepOlder}
        onPress={handleStepOlder}
        accessibilityLabel={olderLabel}
      >
        <DirectionalArrowLeft
          size={16}
          color={canStepOlder ? colors.foreground : mutedDisabledInk}
        />
        <Text className={canStepOlder ? undefined : 'text-muted-foreground'}>{olderLabel}</Text>
      </Button>
      <Button
        variant="outline"
        size="sm"
        className={cn('flex-1', !canStepNewer && 'bg-muted opacity-100')}
        disabled={!canStepNewer}
        onPress={handleStepNewer}
        accessibilityLabel={newerLabel}
      >
        <Text className={canStepNewer ? undefined : 'text-muted-foreground'}>{newerLabel}</Text>
        <DirectionalArrowRight
          size={16}
          color={canStepNewer ? colors.foreground : mutedDisabledInk}
        />
      </Button>
    </View>
  );
}

const EMPTY_MEMBERS: readonly RequestLogsMember[] = [];

/**
 * The organization's request logs, read-only.
 *
 * The web page is the same table over `organizations.requestLogs.list`, which
 * answers the newest `REQUEST_LOGS_LIMIT` gateway requests from the shared
 * window before a start time. When AI guardrails are enabled for the
 * organization, the Guardrails tab reads the same organization's guardrail
 * calls over 24-hour windows.
 *
 * The wrapper resolves the organization boundary, membership enablement and the
 * active tab's query; `OrganizationRequestLogsView` owns the presentation.
 * The screen carries the web page's gate, the billing role, and repeats it to
 * itself because a deep link can reach the screen without the row that opens
 * it.
 */
export function OrganizationRequestLogsScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  // The window's newest end. The anchor is captured once, so "Newer" has a
  // fixed edge to return to instead of sliding with the clock.
  const [anchorMs] = useState(() => Date.now());
  const [requestsWindowEndMs, setRequestsWindowEndMs] = useState(anchorMs);
  const [guardrailsWindowEndMs, setGuardrailsWindowEndMs] = useState(anchorMs);
  const [activeTab, setActiveTab] = useState<RequestLogsTab>('requests');
  const [guardrailFilters, setGuardrailFilters] =
    useState<GuardrailFilters>(EMPTY_GUARDRAIL_FILTERS);
  const allowed = canManageOrganizationBilling(role);
  const membership = useOrgWithMembers(organizationId, allowed);
  const guardrailsEnabled = isKiloEncryptEnabled(membership.data?.settings);
  // Membership can still be loading, errored, or answer without guardrails.
  // The Requests tab stays the effective tab in every one of those states.
  const effectiveTab: RequestLogsTab = guardrailsEnabled ? activeTab : 'requests';

  useEffect(() => {
    if (!guardrailsEnabled && activeTab !== 'requests') {
      setActiveTab('requests');
    }
  }, [activeTab, guardrailsEnabled]);

  const logs = useOrgRequestLogs(
    organizationId,
    new Date(requestsWindowEndMs).toISOString(),
    allowed && effectiveTab === 'requests'
  );
  const enkrypt = useOrgEnkryptUsage(
    organizationId,
    {
      startTime: new Date(guardrailsWindowEndMs).toISOString(),
      ...(guardrailFilters.outcome === null ? {} : { outcome: guardrailFilters.outcome }),
      ...(guardrailFilters.guardrail === null ? {} : { guardrail: guardrailFilters.guardrail }),
      ...(guardrailFilters.userId === null ? {} : { userId: guardrailFilters.userId }),
    },
    allowed && guardrailsEnabled && effectiveTab === 'guardrails'
  );

  const refreshLogs = logs.refetch;
  const refreshEnkrypt = enkrypt.refetch;
  const refetchActive = useCallback(async (): Promise<{ isError: boolean }> => {
    const result =
      effectiveTab === 'guardrails' && guardrailsEnabled
        ? await refreshEnkrypt()
        : await refreshLogs();
    return { isError: result.isError };
  }, [effectiveTab, guardrailsEnabled, refreshEnkrypt, refreshLogs]);
  // The active tab's read can be pulled in place, and a failed pull is
  // announced: the inert reduced-motion indicator cannot say it.
  const [refreshing, onRefresh] = useManualRefresh(refetchActive, t('common.couldNotRefresh'));

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={t('organization.settingsOnWeb.requestLogs')}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }

  if (!allowed) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={t('organization.settingsOnWeb.requestLogs')}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <PermissionDenied
          description={t('organization.requestLogs.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  return (
    <OrganizationRequestLogsView
      activeTab={effectiveTab}
      guardrailsEnabled={guardrailsEnabled}
      onTabChange={setActiveTab}
      members={membership.data?.members ?? EMPTY_MEMBERS}
      requests={{
        windowEndMs: requestsWindowEndMs,
        canStepOlder: canStepOlderTo(requestsWindowEndMs - WINDOW_MS, anchorMs),
        canStepNewer: requestsWindowEndMs < anchorMs,
        onStepOlder: () => {
          setRequestsWindowEndMs(current => current - WINDOW_MS);
        },
        onStepNewer: () => {
          setRequestsWindowEndMs(current => Math.min(current + WINDOW_MS, anchorMs));
        },
        data: logs.data,
        error: logs.error,
        isFetching: logs.isFetching,
        onRetry: () => {
          void logs.refetch();
        },
        refreshing: effectiveTab === 'requests' && refreshing,
        onRefresh: () => {
          if (effectiveTab === 'requests') {
            onRefresh();
          }
        },
      }}
      guardrails={{
        windowEndMs: guardrailsWindowEndMs,
        canStepOlder: canStepOlderTo(guardrailsWindowEndMs - ENKRYPT_WINDOW_MS, anchorMs),
        canStepNewer: guardrailsWindowEndMs < anchorMs,
        onStepOlder: () => {
          setGuardrailsWindowEndMs(current => current - ENKRYPT_WINDOW_MS);
        },
        onStepNewer: () => {
          setGuardrailsWindowEndMs(current => Math.min(current + ENKRYPT_WINDOW_MS, anchorMs));
        },
        data: enkrypt.data,
        error: enkrypt.error,
        isFetching: enkrypt.isFetching,
        onRetry: () => {
          void enkrypt.refetch();
        },
        refreshing: effectiveTab === 'guardrails' && refreshing,
        onRefresh: () => {
          if (effectiveTab === 'guardrails') {
            onRefresh();
          }
        },
        filters: guardrailFilters,
        onFiltersChange: setGuardrailFilters,
      }}
    />
  );
}
