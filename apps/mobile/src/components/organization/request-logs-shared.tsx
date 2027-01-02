import { REQUEST_LOGS_LIMIT } from '@kilocode/app-shared/organizations';
import { FlashList, type ListRenderItemInfo } from '@shopify/flash-list';
import { type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { Button } from '@/components/ui/button';
import {
  DirectionalArrowLeft,
  DirectionalArrowRight,
  DirectionalLogs,
} from '@/components/ui/directional-icons';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { isolateBidiText } from '@/lib/bidi';
import { formatClockTime, formatDate } from '@/lib/format';
import { useMutedDisabledInk, useThemeColors } from '@/lib/hooks/use-theme-colors';
import { classifyReadFailureKind, type ReadFailureKind } from '@/lib/query/read-failure-variant';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { cn } from '@/lib/utils';

/**
 * The server caps one window at `REQUEST_LOGS_LIMIT` rows over the shared
 * `REQUEST_LOGS_WINDOW_HOURS` window. A full window therefore means older rows
 * inside it exist and the window is the only way to reach them.
 */

// The cards carry the page gutter themselves. The tab bar's own bottom padding
// rides on the footer, which `gap` would not cover, and the body's top pad sits
// on a header component because a FlashList cannot take a class on its content
// container.
const listStyle = { flex: 1 } satisfies ViewStyle;

const ListTopPad = () => <View className="pt-3" />;

const WINDOW_DATE = { weekday: 'short', month: 'short', day: 'numeric' } as const;

const RowSeparator = () => <View className="h-3" />;

type RequestLogsEntry = Readonly<{ id: string }>;

/**
 * The body one window paints. A window keeps the rows it already holds while a
 * refetch runs, so only a window with no data at all reads as loading or as a
 * failure; every outcome that leaves no rows to show names its own recovery.
 */
export type RequestLogsBody<Entry extends RequestLogsEntry> =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'list'; rows: readonly Entry[]; truncated: boolean }>
  | Readonly<{ kind: 'empty' }>
  | Readonly<{ kind: 'failure'; failure: ReadFailureKind }>;

export function classifyRequestLogsBody<Entry extends RequestLogsEntry>(
  rows: readonly Entry[] | undefined,
  error: unknown
): RequestLogsBody<Entry> {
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

export function RequestLogsEmptyState({ canStepOlder }: Readonly<{ canStepOlder: boolean }>) {
  const { t } = useTranslation();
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
        canStepOlder
          ? t('organization.requestLogs.emptyDescription')
          : t('organization.requestLogs.emptyBoundDescription')
      }
    />
  );
}

export function RequestLogsWindowHeader({
  windowStart,
  windowEnd,
  canStepOlder,
  canStepNewer,
  onOlder,
  onNewer,
}: Readonly<{
  windowStart: Date;
  windowEnd: Date;
  canStepOlder: boolean;
  canStepNewer: boolean;
  onOlder: () => void;
  onNewer: () => void;
}>) {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();
  const colors = useThemeColors();
  const mutedDisabledInk = useMutedDisabledInk();

  return (
    <View style={sideInsetStyle}>
      <View className="gap-2 px-4 pt-3">
        <View className="gap-0.5">
          <Text className="text-sm font-medium text-foreground">
            {formatDate(windowStart, i18n.language, WINDOW_DATE)}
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
        {/* A step with no further hour is still readable: it takes the muted
            fill and ink at full strength, where the outline variant would halve
            both into the page. */}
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
  );
}

export function RequestLogsList<Entry extends RequestLogsEntry>({
  rows,
  renderItem,
  truncated,
  paddingBottom,
  refreshControl,
}: Readonly<{
  rows: readonly Entry[];
  renderItem: (info: ListRenderItemInfo<Entry>) => ReactElement;
  truncated: boolean;
  paddingBottom: number;
  refreshControl: ReactElement;
}>) {
  const { t } = useTranslation();
  return (
    <FlashList
      style={listStyle}
      data={rows}
      keyExtractor={item => item.id}
      renderItem={renderItem}
      getItemType={() => 'requestLog'}
      ItemSeparatorComponent={RowSeparator}
      ListHeaderComponent={<ListTopPad />}
      refreshControl={refreshControl}
      ListFooterComponent={
        <View className="pt-3">
          {truncated ? (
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
