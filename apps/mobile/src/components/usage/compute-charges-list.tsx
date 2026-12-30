import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type ViewStyle } from 'react-native';

import { RowFrame } from '@/components/ui/row-frame';
import { RowGroupItem, rowGroupPosition } from '@/components/ui/row-group';
import { useLiveFontScale } from '@/lib/font-scale/system-font-scale-context';
import { formatCalendarDate, formatDurationIncludingZero } from '@/lib/format';
import { type ComputeCharges, type ComputeChargesGroupBy } from '@/lib/hooks/use-compute-charges';

import { formatComputeAmount, formatComputeHourlyRate } from './usage-format';

export const COMPUTE_LIST_MAX_HEIGHT = 420;

const EMPTY_ROW_HEIGHTS: ReadonlyMap<string, number> = new Map();

// A compute row is a `RowFrame` in a `RowGroupItem`: the frame's `min-h-[48px]`,
// or its `py-3` (10.5pt a side at NativeWind's 14pt rem) around a `text-sm`
// title line (17.5pt) and one `text-xs` (14pt) line per subtitle with the
// `mt-0.5` (1.75pt) gap above each, plus the group's 0.5pt hairline on every
// cell but the last. Text lines scale with Dynamic Type; wrapped rows are
// measured from their layout for short lists.
const ROW_MIN_HEIGHT = 48;
const ROW_VERTICAL_PADDING = 21;
const ROW_TITLE_LINE_HEIGHT = 17.5;
const ROW_SUBTITLE_LINE_HEIGHT = 14;
const ROW_SUBTITLE_GAP = 1.75;
const ROW_SEPARATOR_HEIGHT = 0.5;

type ComputeCharge = ComputeCharges['rows'][number];

function normalizedScale(fontScale: number): number {
  return Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1;
}

function computeRowHeight(hasSecondSubtitle: boolean, fontScale: number): number {
  const scale = normalizedScale(fontScale);
  const subtitleLines = hasSecondSubtitle ? 2 : 1;
  return Math.max(
    ROW_MIN_HEIGHT,
    ROW_VERTICAL_PADDING +
      ROW_TITLE_LINE_HEIGHT * scale +
      subtitleLines * (ROW_SUBTITLE_GAP + ROW_SUBTITLE_LINE_HEIGHT * scale)
  );
}

function estimatedContentHeight(
  count: number,
  hasSecondSubtitle: boolean,
  fontScale: number
): number {
  if (count <= 0) {
    return 0;
  }
  return (
    count * computeRowHeight(hasSecondSubtitle, fontScale) + (count - 1) * ROW_SEPARATOR_HEIGHT
  );
}

function computeRowKey(row: ComputeCharge, index: number): string {
  return `${row.day}-${row.skuId}-${row.sessionId ?? ''}-${row.memberId ?? ''}-${index}`;
}

function computeListStyle(height: number): ViewStyle {
  return { flex: 0, height: Math.min(COMPUTE_LIST_MAX_HEIGHT, height) };
}

type ComputeChargeRowProps = Readonly<{
  row: ComputeCharge;
  groupBy: ComputeChargesGroupBy;
  showMember: boolean;
}>;

const ComputeChargeRow = memo(function ComputeChargeRow({
  row,
  groupBy,
  showMember,
}: ComputeChargeRowProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const date = formatCalendarDate(row.day, locale);
  const duration = formatDurationIncludingZero(row.seconds, locale);
  const rate = t('cloudAgent.compute.perHour', {
    rate: formatComputeHourlyRate(row.rateCentsPerSecond, locale),
  });

  const context: string[] = [];
  if (groupBy === 'session') {
    context.push(row.sessionId ?? t('usage.compute.sharedSession'));
  }
  if (showMember) {
    context.push(row.memberName ?? row.memberId ?? t('usage.compute.unassignedMember'));
  }

  return (
    <RowFrame
      title={row.skuName}
      subtitle={{ text: `${date} · ${duration} × ${rate}` }}
      secondSubtitle={
        context.length === 0
          ? undefined
          : { text: context.join(' · '), face: groupBy === 'session' ? 'mono' : 'default' }
      }
      trailing={{
        kind: 'value',
        text: formatComputeAmount(row.amountMicrodollars, locale),
        face: 'numeric',
      }}
    />
  );
});

type ComputeChargesListProps = Readonly<{
  rows: ComputeCharges['rows'];
  groupBy: ComputeChargesGroupBy;
  showMember: boolean;
  scrollResetKey: string;
}>;

/**
 * The populated compute charges page. A page holds up to 100 rows inside
 * `DetailScreenScrollView`, so the list is virtualized and formats only the
 * cells the viewport renders. Short lists are measured so wrapped cells are
 * never clipped; once the estimate reaches the cap, measurements stop so the
 * height cache stays bounded to a viewport's worth of rows.
 */
export function ComputeChargesList({
  rows,
  groupBy,
  showMember,
  scrollResetKey,
}: ComputeChargesListProps) {
  const listRef = useRef<FlashListRef<ComputeCharge>>(null);
  const fontScale = useLiveFontScale();
  const [measuredRowHeights, setMeasuredRowHeights] =
    useState<ReadonlyMap<string, number>>(EMPTY_ROW_HEIGHTS);
  const hasSecondSubtitle = groupBy === 'session' || showMember;

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [scrollResetKey]);

  const needsRowMeasurement =
    estimatedContentHeight(rows.length, hasSecondSubtitle, fontScale) < COMPUTE_LIST_MAX_HEIGHT;

  useEffect(() => {
    if (!needsRowMeasurement) {
      setMeasuredRowHeights(current => (current.size === 0 ? current : EMPTY_ROW_HEIGHTS));
      return;
    }
    const liveKeys = new Set(rows.map((row, index) => computeRowKey(row, index)));
    setMeasuredRowHeights(current => {
      let next: Map<string, number> | null = null;
      for (const key of current.keys()) {
        if (!liveKeys.has(key)) {
          next ??= new Map(current);
          next.delete(key);
        }
      }
      return next ?? current;
    });
  }, [needsRowMeasurement, rows]);

  const handleRowLayout = useCallback((key: string, height: number) => {
    if (!Number.isFinite(height) || height <= 0) {
      return;
    }
    setMeasuredRowHeights(current => {
      const previous = current.get(key);
      if (previous !== undefined && Math.abs(previous - height) < 0.5) {
        return current;
      }
      return new Map([...current.entries(), [key, height] as const]);
    });
  }, []);

  const listStyle = useMemo(() => {
    const estimated = estimatedContentHeight(rows.length, hasSecondSubtitle, fontScale);
    if (estimated >= COMPUTE_LIST_MAX_HEIGHT) {
      return computeListStyle(COMPUTE_LIST_MAX_HEIGHT);
    }
    const rowHeight = computeRowHeight(hasSecondSubtitle, fontScale);
    let height = 0;
    for (const [index, row] of rows.entries()) {
      const measured = measuredRowHeights.get(computeRowKey(row, index));
      height += measured ?? rowHeight + (index === rows.length - 1 ? 0 : ROW_SEPARATOR_HEIGHT);
    }
    return computeListStyle(height);
  }, [fontScale, hasSecondSubtitle, measuredRowHeights, rows]);

  const renderItem = useCallback(
    ({ item, index }: { item: ComputeCharge | undefined; index: number }) => {
      if (item === undefined) {
        return null;
      }
      const key = computeRowKey(item, index);
      return (
        <RowGroupItem
          position={rowGroupPosition({ first: index === 0, last: index === rows.length - 1 })}
          onLayout={
            needsRowMeasurement
              ? event => {
                  handleRowLayout(key, event.nativeEvent.layout.height);
                }
              : undefined
          }
        >
          <ComputeChargeRow row={item} groupBy={groupBy} showMember={showMember} />
        </RowGroupItem>
      );
    },
    [groupBy, handleRowLayout, needsRowMeasurement, rows.length, showMember]
  );

  const keyExtractor = useCallback(
    (item: ComputeCharge | undefined, index: number) =>
      item === undefined ? String(index) : computeRowKey(item, index),
    []
  );

  const getItemType = useCallback(
    (item: ComputeCharge | undefined) => {
      if (item === undefined) {
        return 'computeChargeUnknown';
      }
      return hasSecondSubtitle ? 'computeChargeThreeLine' : 'computeChargeTwoLine';
    },
    [hasSecondSubtitle]
  );

  const extraData = useMemo(
    () => ({ groupBy, showMember, rowCount: rows.length }),
    [groupBy, rows.length, showMember]
  );

  return (
    <FlashList<ComputeCharge>
      ref={listRef}
      data={rows}
      keyExtractor={keyExtractor}
      renderItem={renderItem}
      getItemType={getItemType}
      extraData={extraData}
      nestedScrollEnabled
      maintainVisibleContentPosition={{ disabled: true }}
      style={listStyle}
    />
  );
}
