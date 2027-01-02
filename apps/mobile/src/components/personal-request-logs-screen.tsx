/* eslint-disable max-lines -- one personal screen owns its hourly window, body states and detail sheet */
import { REQUEST_LOGS_LIMIT } from '@kilocode/app-shared/organizations';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, ScrollView, useWindowDimensions, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EmptyState } from '@/components/empty-state';
import { canStepOlderTo, WINDOW_MS } from '@/components/organization/request-log-window';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { RequestLogRow } from '@/components/organization/request-log-row';
import { RequestLogsSkeleton } from '@/components/organization/request-logs-skeleton';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { SheetHeader } from '@/components/sheet-header';
import { TabScreenScrollView, useTabBarBottomPadding } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import {
  DirectionalArrowLeft,
  DirectionalArrowRight,
  DirectionalLogs,
} from '@/components/ui/directional-icons';
import { KvRow } from '@/components/ui/kv-row';
import { RefreshControl } from '@/components/ui/refresh-control';
import { RowGroup } from '@/components/ui/row-group';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateBidiText } from '@/lib/bidi';
import {
  formatClockTime,
  formatDate,
  formatNumber,
  formatPrefixedUsd,
  UNMEASURED_VALUE,
} from '@/lib/format';
import { useManualRefresh } from '@/lib/hooks/use-manual-refresh';
import {
  type PersonalRequestLogEntry,
  usePersonalRequestLogs,
} from '@/lib/hooks/use-personal-request-logs';
import { useMutedDisabledInk, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import {
  classifyReadFailureKind,
  type ReadFailureKind,
  readFailureKindIsRetryable,
  readFailureKindVariant,
} from '@/lib/query/read-failure-variant';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { cn, parseTimestamp } from '@/lib/utils';

const listStyle = { flex: 1 } satisfies ViewStyle;

const ListTopPad = () => <View className="pt-3" />;

const WINDOW_DATE = { weekday: 'short', month: 'short', day: 'numeric' } as const;

const DETAIL_DATE = { month: 'short', day: 'numeric', year: 'numeric' } as const;

const RowSeparator = () => <View className="h-3" />;

/** Header, drag handle and divider allowance for the detail sheet. */
const DETAIL_SHEET_CHROME_HEIGHT = 112;
/** Clearance kept between the sheet and the status bar. */
const DETAIL_SHEET_EDGE_GAP = 24;

type PersonalRequestLogsBody =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{
      kind: 'list';
      rows: readonly PersonalRequestLogEntry[];
      truncated: boolean;
    }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'permission' }>
  | Readonly<{ kind: 'failure'; failure: ReadFailureKind }>;

function personalRequestLogsBody(
  rows: readonly PersonalRequestLogEntry[] | undefined,
  error: unknown
): PersonalRequestLogsBody {
  if (rows !== undefined) {
    return rows.length === 0
      ? { kind: 'empty' }
      : { kind: 'list', rows, truncated: rows.length >= REQUEST_LOGS_LIMIT };
  }
  if (error === null || error === undefined) {
    return { kind: 'loading' };
  }
  const failure = classifyReadFailureKind({
    errors: [error],
    isPaused: false,
    connectivity: 'unknown',
  });
  if (failure === 'permission') {
    return { kind: 'permission' };
  }
  return { kind: 'failure', failure };
}

function formatRequestLogDuration(milliseconds: number | null, locale: string): string {
  if (milliseconds === null) {
    return UNMEASURED_VALUE;
  }
  if (milliseconds < 1000) {
    return `${formatNumber(Math.round(milliseconds), locale)} ms`;
  }
  return `${formatNumber(milliseconds / 1000, locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} s`;
}

function formatRequestLogTimestamp(createdAt: string, locale: string): string {
  const date = parseTimestamp(createdAt);
  if (Number.isNaN(date.getTime())) {
    return UNMEASURED_VALUE;
  }
  return `${formatDate(date, locale, DETAIL_DATE)} · ${formatClockTime(date, locale)}`;
}

function PersonalRequestLogsDetailSheet({
  entry,
  onClose,
}: Readonly<{ entry: PersonalRequestLogEntry | null; onClose: () => void }>) {
  const { t } = useTranslation();
  const { top, bottom } = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();

  if (entry === null) {
    return null;
  }
  // Keep the sheet clear of the status bar on compact screens and leave room
  // for the gesture pill under the last row.
  const contentBottomInset = Math.max(bottom, 16) + (Platform.OS === 'android' ? 16 : 0);
  const scrollMaxHeight = Math.max(
    160,
    windowHeight - top - contentBottomInset - DETAIL_SHEET_CHROME_HEIGHT - DETAIL_SHEET_EDGE_GAP
  );

  const locale = i18n.language;
  const cost = formatPrefixedUsd(fromMicrodollars(entry.cost_microdollars), locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
  const yes = t('securityAgent.analysis.yes');
  const no = t('securityAgent.analysis.no');
  let byok = UNMEASURED_VALUE;
  if (entry.is_user_byok !== null) {
    byok = entry.is_user_byok ? yes : no;
  }

  return (
    <Sheet visible onClose={onClose} dismissGestures={false}>
      <View className="bg-background" style={{ paddingBottom: contentBottomInset }}>
        <SheetHeader
          title={t('personalRequestLogs.detailTitle')}
          variant="close"
          topInset="never"
          underHandle
          onDone={onClose}
          surfaceClassName="bg-background"
        />
        <ScrollView
          className="bg-background"
          style={{ maxHeight: scrollMaxHeight }}
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <RowGroup>
            <KvRow label={t('common.model')} value={entry.model ?? UNMEASURED_VALUE} />
            <KvRow
              label={t('agentChat.contextUsage.provider')}
              value={entry.provider ?? UNMEASURED_VALUE}
              valueFace="text"
            />
            <KvRow label={t('common.cost')} value={cost} valueFace="numeric" />
            <KvRow label={t('organization.requestLogs.byok')} value={byok} valueFace="text" />
            <KvRow
              label={t('organization.usageStats.inputTokens')}
              value={formatNumber(entry.input_tokens, locale)}
              valueFace="numeric"
            />
            <KvRow
              label={t('organization.usageStats.outputTokens')}
              value={formatNumber(entry.output_tokens, locale)}
              valueFace="numeric"
            />
            <KvRow
              label={t('personalRequestLogs.detail.cacheHitTokens')}
              value={formatNumber(entry.cache_hit_tokens, locale)}
              valueFace="numeric"
            />
            <KvRow
              label={t('personalRequestLogs.detail.latency')}
              value={formatRequestLogDuration(entry.latency_ms, locale)}
              valueFace="numeric"
            />
            <KvRow
              label={t('personalRequestLogs.detail.generationTime')}
              value={formatRequestLogDuration(entry.generation_time_ms, locale)}
              valueFace="numeric"
            />
            <KvRow
              label={t('agentChat.partDetail.diagnosticError')}
              value={entry.has_error ? yes : no}
              valueFace="text"
            />
            <KvRow
              label={t('usage.filters.dimensions.feature')}
              value={entry.feature ?? UNMEASURED_VALUE}
              valueFace="text"
            />
            <KvRow
              label={t('agentChat.sessionFilter.project')}
              value={entry.project_id ?? UNMEASURED_VALUE}
              valueFace="text"
            />
            <KvRow
              label={t('personalRequestLogs.detail.userAgent')}
              value={entry.user_agent_name}
              valueFace="text"
            />
            <KvRow
              label={t('personalRequestLogs.detail.timestamp')}
              value={formatRequestLogTimestamp(entry.created_at, locale)}
              valueFace="text"
            />
            <KvRow
              label={t('personalRequestLogs.detail.requestId')}
              value={entry.id}
              valueEllipsizeMode="middle"
            />
          </RowGroup>
        </ScrollView>
      </View>
    </Sheet>
  );
}

type PersonalRequestLogsViewProps = Readonly<{
  windowEndMs: number;
  anchorMs: number;
  onOlder: () => void;
  onNewer: () => void;
  rows: readonly PersonalRequestLogEntry[] | undefined;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  refreshing: boolean;
  onRefresh: () => void;
  selectedEntry: PersonalRequestLogEntry | null;
  onSelectEntry: (entry: PersonalRequestLogEntry | null) => void;
}>;

export function PersonalRequestLogsView({
  windowEndMs,
  anchorMs,
  onOlder,
  onNewer,
  rows,
  error,
  isFetching,
  onRetry,
  refreshing,
  onRefresh,
  selectedEntry,
  onSelectEntry,
}: PersonalRequestLogsViewProps) {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();
  const colors = useThemeColors();
  const mutedDisabledInk = useMutedDisabledInk();
  const paddingBottom = useTabBarBottomPadding();
  const body = personalRequestLogsBody(rows, error);
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<PersonalRequestLogEntry>) => (
      <RequestLogRow
        entry={item}
        showUser={false}
        onPress={() => {
          onSelectEntry(item);
        }}
      />
    ),
    [onSelectEntry]
  );

  const windowStart = new Date(windowEndMs - WINDOW_MS);
  const windowEnd = new Date(windowEndMs);
  const canStepOlder = canStepOlderTo(windowEndMs - WINDOW_MS, anchorMs);
  const canStepNewer = windowEndMs < anchorMs;
  const refreshControl = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />;

  const renderBody = (current: PersonalRequestLogsBody): ReactNode => {
    switch (current.kind) {
      case 'loading': {
        return <RequestLogsSkeleton showUser={false} />;
      }
      case 'permission': {
        return (
          <PermissionDenied
            description={t('personalRequestLogs.permissionDenied')}
            showBack={false}
          />
        );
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
                ? t('personalRequestLogs.loadErrorTitle')
                : undefined
            }
            message={
              failure === 'retryable' || failure === 'terminal'
                ? t('personalRequestLogs.loadErrorMessage')
                : undefined
            }
            onRetry={readFailureKindIsRetryable(failure) ? onRetry : undefined}
            isRetrying={isFetching}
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
            description={
              canStepOlder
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
            renderItem={renderItem}
            getItemType={() => 'requestLog'}
            ItemSeparatorComponent={RowSeparator}
            ListHeaderComponent={<ListTopPad />}
            refreshControl={refreshControl}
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

  const bodyPulls = body.kind === 'empty' || body.kind === 'failure';
  const bodyContent = renderBody(body);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('organization.settingsOnWeb.requestLogs')}
        backFallback={PROFILE_TAB_HREF}
      />
      {body.kind === 'permission' ? null : (
        <View style={sideInsetStyle}>
          <View className="gap-2 px-4 pt-3">
            <View className="gap-0.5">
              <Text className="text-sm font-medium text-foreground">
                {formatDate(windowStart, i18n.language, WINDOW_DATE)}
              </Text>
              <Text variant="caption" className="tabular-nums">
                {t('common.timeRange', {
                  start: isolateBidiText(formatClockTime(windowStart, i18n.language)),
                  end: isolateBidiText(formatClockTime(windowEnd, i18n.language)),
                })}
              </Text>
            </View>
            <View className="flex-row gap-2">
              <Button
                variant="outline"
                size="sm"
                className={cn('flex-1', !canStepOlder && 'bg-muted opacity-100')}
                disabled={!canStepOlder}
                onPress={onOlder}
                accessibilityLabel={t('organization.requestLogs.older')}
              >
                <DirectionalArrowLeft
                  size={16}
                  color={canStepOlder ? colors.foreground : mutedDisabledInk}
                />
                <Text className={canStepOlder ? undefined : 'text-muted-foreground'}>
                  {t('organization.requestLogs.older')}
                </Text>
              </Button>
              <Button
                variant="outline"
                size="sm"
                className={cn('flex-1', !canStepNewer && 'bg-muted opacity-100')}
                disabled={!canStepNewer}
                onPress={onNewer}
                accessibilityLabel={t('organization.requestLogs.newer')}
              >
                <Text className={canStepNewer ? undefined : 'text-muted-foreground'}>
                  {t('organization.requestLogs.newer')}
                </Text>
                <DirectionalArrowRight
                  size={16}
                  color={canStepNewer ? colors.foreground : mutedDisabledInk}
                />
              </Button>
            </View>
          </View>
        </View>
      )}
      {bodyPulls ? (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName="flex-grow"
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
        >
          {bodyContent}
        </TabScreenScrollView>
      ) : (
        <View className="flex-1" style={sideInsetStyle}>
          {bodyContent}
        </View>
      )}
      <PersonalRequestLogsDetailSheet
        entry={selectedEntry}
        onClose={() => {
          onSelectEntry(null);
        }}
      />
    </View>
  );
}

export function PersonalRequestLogsScreen() {
  const { t } = useTranslation();
  const [anchorMs, setAnchorMs] = useState(() => Date.now());
  const [windowEndMs, setWindowEndMs] = useState(anchorMs);
  const [selectedEntry, setSelectedEntry] = useState<PersonalRequestLogEntry | null>(null);
  const atNewest = windowEndMs === anchorMs;
  const logs = usePersonalRequestLogs(atNewest ? undefined : new Date(windowEndMs).toISOString());
  const { refetch, dataUpdatedAt } = logs;

  // The newest read omits `startTime`, so the server answers for its own NOW().
  // Re-anchor the header and Older paging to the response time whenever that
  // read succeeds; a failed refetch leaves `dataUpdatedAt` on the earlier
  // response, so the window keeps matching the rows still shown.
  useEffect(() => {
    if (!atNewest || dataUpdatedAt <= 0) {
      return;
    }
    setAnchorMs(dataUpdatedAt);
    setWindowEndMs(dataUpdatedAt);
  }, [atNewest, dataUpdatedAt]);

  const [refreshing, onRefresh] = useManualRefresh(refetch, t('common.couldNotRefresh'));

  return (
    <PersonalRequestLogsView
      windowEndMs={windowEndMs}
      anchorMs={anchorMs}
      onOlder={() => {
        setWindowEndMs(current => current - WINDOW_MS);
      }}
      onNewer={() => {
        setWindowEndMs(current => Math.min(current + WINDOW_MS, anchorMs));
      }}
      rows={logs.data}
      error={logs.error}
      isFetching={logs.isFetching}
      onRetry={() => {
        void logs.refetch();
      }}
      refreshing={refreshing}
      onRefresh={onRefresh}
      selectedEntry={selectedEntry}
      onSelectEntry={setSelectedEntry}
    />
  );
}
