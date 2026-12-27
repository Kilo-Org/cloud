import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, useWindowDimensions, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { selectableRowA11y } from '@/lib/a11y/selectable-row';
import { FilterChip } from '@/components/ui/filter-chip';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Sheet } from '@/components/ui/sheet';
import { selectionHaptic } from '@/lib/haptics';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

import {
  USAGE_METRICS,
  type UsageGranularity,
  usageGranularityLabelKey,
  type UsageMetric,
  usageMetricLabelKey,
  type UsageSplitBy,
  usageSplitByLabelKey,
} from './usage-report-controls.ts';

type UsageReportControlKind = 'metric' | 'granularity' | 'splitBy';

type UsageReportControlsProps = Readonly<{
  metric: UsageMetric;
  onMetricChange: (metric: UsageMetric) => void;
  granularity: UsageGranularity;
  granularityOptions: readonly UsageGranularity[];
  onGranularityChange: (granularity: UsageGranularity) => void;
  splitBy: UsageSplitBy;
  splitByOptions: readonly UsageSplitBy[];
  onSplitByChange: (splitBy: UsageSplitBy) => void;
  /** Development fixtures open one picker on mount. */
  defaultOpen?: UsageReportControlKind;
}>;

const CONTROL_TITLE_KEYS = {
  metric: 'usage.metricPicker',
  granularity: 'usage.report.granularity',
  splitBy: 'usage.breakdown.groupBy',
} as const;

const CONTROL_LIST_MAX_WINDOW_FRACTION = 0.5;
const OPTION_ROW_HEIGHT = 48;
const OPTION_ROW_SEPARATOR = 0.5;

function optionListHeight(optionCount: number, maxWindowHeight: number): number {
  if (optionCount <= 0) {
    return 0;
  }
  const contentHeight = Math.ceil(
    optionCount * OPTION_ROW_HEIGHT + (optionCount - 1) * OPTION_ROW_SEPARATOR
  );
  return Math.min(contentHeight, maxWindowHeight);
}

/**
 * Metric, granularity and split-by controls for the usage trends chart. Each
 * trigger opens a native sheet picker with a checked row for the active option;
 * the screen owns the selections and range-aware option lists.
 */
export function UsageReportControls({
  metric,
  onMetricChange,
  granularity,
  granularityOptions,
  onGranularityChange,
  splitBy,
  splitByOptions,
  onSplitByChange,
  defaultOpen,
}: UsageReportControlsProps) {
  const { t } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const [open, setOpen] = useState<UsageReportControlKind | null>(defaultOpen ?? null);
  const activeKind = open ?? 'metric';
  const sheetTitle = t(CONTROL_TITLE_KEYS[activeKind]);
  const metricLabel = t(usageMetricLabelKey(metric));
  const granularityLabel = t(usageGranularityLabelKey(granularity));
  const splitByLabel = t(usageSplitByLabelKey(splitBy));
  const metricChipLabel = `${t('usage.metricPicker')}: ${metricLabel}`;
  const granularityChipLabel = `${t('usage.report.granularity')}: ${granularityLabel}`;
  const splitByChipLabel = `${t('usage.breakdown.groupBy')}: ${splitByLabel}`;
  const maxListHeight = Math.round(windowHeight * CONTROL_LIST_MAX_WINDOW_FRACTION);

  const options: {
    value: string;
    label: string;
    selected: boolean;
    onSelect: () => void;
  }[] = [];
  if (open === 'metric') {
    for (const value of USAGE_METRICS) {
      options.push({
        value,
        label: t(usageMetricLabelKey(value)),
        selected: value === metric,
        onSelect: () => {
          onMetricChange(value);
        },
      });
    }
  } else if (open === 'granularity') {
    for (const value of granularityOptions) {
      options.push({
        value,
        label: t(usageGranularityLabelKey(value)),
        selected: value === granularity,
        onSelect: () => {
          onGranularityChange(value);
        },
      });
    }
  } else if (open === 'splitBy') {
    for (const value of splitByOptions) {
      options.push({
        value,
        label: t(usageSplitByLabelKey(value)),
        selected: value === splitBy,
        onSelect: () => {
          onSplitByChange(value);
        },
      });
    }
  }

  const listHeight = optionListHeight(options.length, maxListHeight);

  const close = () => {
    setOpen(null);
  };

  return (
    <View className="gap-2">
      <View className="flex-row flex-wrap gap-2">
        <FilterChip
          selected={false}
          accessibilityState={{ expanded: open === 'metric' }}
          label={metricChipLabel}
          accessibilityLabel={metricChipLabel}
          testID="usage-report-metric"
          onPress={() => {
            setOpen('metric');
          }}
        />
        <FilterChip
          selected={false}
          accessibilityState={{ expanded: open === 'granularity' }}
          label={granularityChipLabel}
          accessibilityLabel={granularityChipLabel}
          testID="usage-report-granularity"
          onPress={() => {
            setOpen('granularity');
          }}
        />
        <FilterChip
          selected={false}
          accessibilityState={{ expanded: open === 'splitBy' }}
          label={splitByChipLabel}
          accessibilityLabel={splitByChipLabel}
          testID="usage-report-split-by"
          onPress={() => {
            setOpen('splitBy');
          }}
        />
      </View>
      <Sheet visible={open !== null} onClose={close} dismissGestures={false}>
        <SheetHeader
          title={sheetTitle}
          onDone={close}
          variant="close"
          topInset="never"
          underHandle
          surfaceClassName="bg-card"
        />
        {open === null ? null : (
          <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>
            <ScrollView style={{ height: listHeight }} showsVerticalScrollIndicator={false}>
              <RowGroup>
                {options.map(option => (
                  <RowFrame
                    key={`${open}:${option.value}`}
                    title={option.label}
                    trailing={{ kind: 'check', selected: option.selected }}
                    {...selectableRowA11y({ multi: false, selected: option.selected })}
                    testID={`usage-report-${open}-option-${option.value}`}
                    onPress={() => {
                      if (!option.selected) {
                        selectionHaptic();
                        option.onSelect();
                      }
                      setOpen(null);
                    }}
                  />
                ))}
              </RowGroup>
            </ScrollView>
          </View>
        )}
      </Sheet>
    </View>
  );
}
