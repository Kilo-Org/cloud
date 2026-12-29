import { type ComponentRef, type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  I18nManager,
  type LayoutChangeEvent,
  Platform,
  ScrollView,
  type ViewStyle,
} from 'react-native';

import { FilterChip } from '@/components/ui/filter-chip';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { tabEntryA11y } from '@/lib/a11y/tab-entry';
import { SCREEN_GUTTER_DP } from '@/lib/layout';
import {
  granularityOptionsForRange,
  USAGE_RANGE_OPTIONS,
  type UsageGranularity,
  type UsageRange,
} from '@/lib/hooks/usage-window';

const GRANULARITY_LABEL_KEYS = {
  hour: 'usage.breakdown.columnHour',
  day: 'usage.granularityDay',
  week: 'usage.breakdown.columnWeek',
  month: 'usage.breakdown.columnMonth',
} satisfies Record<UsageGranularity, string>;

type ChipRegion = {
  x: number;
  width: number;
};

/** Keeps this much of the row's gutter visible beside a scrolled chip. */
const CHIP_EDGE_GUTTER = 16;

/**
 * The row's frame bleeds past the page gutter through explicit margins rather
 * than utility classes, so the horizontal scroller reaches both viewport edges
 * and the padding lives inside the scrollable content. Without the bleed the
 * scroller clips mid-chip at the parent's padding edge.
 */
const CHIP_ROW_STYLE = {
  flexGrow: 0,
  marginHorizontal: -SCREEN_GUTTER_DP,
} satisfies ViewStyle;

const CHIP_ROW_CONTENT_STYLE = {
  alignItems: 'center',
  gap: SCREEN_GUTTER_DP / 2,
  paddingHorizontal: SCREEN_GUTTER_DP,
} satisfies ViewStyle;

/**
 * One horizontal row of chips. The row bleeds past the body's gutter and paints
 * that gutter inside its content so the first chip starts on the gutter and
 * the last can reach the screen edge; it never wraps to a second line, which on
 * a compact phone would push the table body and its error state off-screen.
 * iOS anchors a horizontal scroller's content to the physical left edge, so in
 * RTL the row moves itself to the interface's start edge once it has measured.
 * A caller that names a focus region (the selected period chip) keeps that
 * chip scrolled into view on mount and whenever the selection changes.
 */
export function UsageChipScroller({
  children,
  accessibilityRole,
  accessibilityLabel,
  focusRegion,
}: Readonly<{
  children: ReactNode;
  accessibilityRole?: 'tablist';
  accessibilityLabel?: string;
  focusRegion?: ChipRegion;
}>) {
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const scrollX = useRef(0);
  const [viewport, setViewport] = useState({ row: 0, content: 0 });
  useEffect(() => {
    const { row, content } = viewport;
    if (row <= 0 || content <= 0 || content <= row) {
      return;
    }
    const maxOffset = content - row;
    let desired: number | undefined = undefined;
    if (focusRegion !== undefined) {
      // Android's RTL horizontal scroller anchors its content to the start
      // (right) edge, so its offset runs from the physical right; iOS and LTR
      // measure content positions from the physical left edge.
      const mirrored = I18nManager.isRTL && Platform.OS !== 'ios';
      const start = mirrored ? content - (focusRegion.x + focusRegion.width) : focusRegion.x;
      const end = start + focusRegion.width;
      if (start < scrollX.current) {
        desired = start - CHIP_EDGE_GUTTER;
      } else if (end > scrollX.current + row) {
        desired = end - row + CHIP_EDGE_GUTTER;
      }
    } else if (Platform.OS === 'ios' && I18nManager.isRTL) {
      desired = maxOffset;
    }
    if (desired === undefined) {
      return;
    }
    const target = Math.min(Math.max(desired, 0), maxOffset);
    if (Math.abs(target - scrollX.current) < 0.5) {
      return;
    }
    scrollX.current = target;
    scroller.current?.scrollTo({ x: target, animated: false });
  }, [focusRegion, viewport]);
  return (
    <ScrollView
      ref={scroller}
      horizontal
      showsHorizontalScrollIndicator={false}
      style={CHIP_ROW_STYLE}
      contentContainerStyle={CHIP_ROW_CONTENT_STYLE}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      onScroll={event => {
        scrollX.current = event.nativeEvent.contentOffset.x;
      }}
      scrollEventThrottle={16}
      onLayout={event => {
        const row = event.nativeEvent.layout.width;
        setViewport(current => (current.row === row ? current : { ...current, row }));
      }}
      onContentSizeChange={content => {
        setViewport(current => (current.content === content ? current : { ...current, content }));
      }}
    >
      {children}
    </ScrollView>
  );
}

/** The six usage periods as a scrollable chip row, so labels never crush. */
export function UsagePeriodPicker({
  range,
  onChange,
}: Readonly<{
  range: UsageRange;
  onChange: (range: UsageRange) => void;
}>) {
  const { t } = useTranslation();
  const [layouts, setLayouts] = useState<Partial<Record<UsageRange, ChipRegion>>>({});
  const measure = (value: UsageRange, event: LayoutChangeEvent) => {
    const { x, width } = event.nativeEvent.layout;
    setLayouts(current => {
      const existing = current[value];
      if (existing?.x === x && existing.width === width) {
        return current;
      }
      return { ...current, [value]: { x, width } };
    });
  };
  const selected = layouts[range];
  return (
    <UsageChipScroller
      accessibilityRole="tablist"
      accessibilityLabel={t('usage.rangePicker')}
      focusRegion={selected}
    >
      {USAGE_RANGE_OPTIONS.map(option => (
        <FilterChip
          key={option.value}
          {...tabEntryA11y({ selected: range === option.value })}
          selected={range === option.value}
          label={t(option.labelKey)}
          testID={`usage-range-${option.value}`}
          onLayout={event => {
            measure(option.value, event);
          }}
          onPress={() => {
            onChange(option.value);
          }}
        />
      ))}
    </UsageChipScroller>
  );
}

/** The valid bucket widths for the chosen usage period. */
export function UsageGranularityPicker({
  range,
  granularity,
  onChange,
}: Readonly<{
  range: UsageRange;
  granularity: UsageGranularity;
  onChange: (granularity: UsageGranularity) => void;
}>) {
  const { t } = useTranslation();
  const options = granularityOptionsForRange(range).map(value => ({
    value,
    label: t(GRANULARITY_LABEL_KEYS[value]),
  }));
  return (
    <SegmentedControl
      options={options}
      value={granularity}
      onChange={onChange}
      accessibilityLabel={t('usage.granularityPicker')}
    />
  );
}
