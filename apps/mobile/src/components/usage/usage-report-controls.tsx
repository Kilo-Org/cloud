import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { joinAccessibleName } from '../../lib/a11y/accessible-name';
import { SCREEN_BODY_CLASS } from '../../lib/layout';
import { cn } from '../../lib/utils';
import { SheetHeader } from '../sheet-header';
import { ChoiceRow } from '../ui/choice-row';
import { RowChevron } from '../ui/row-chevron';
import { RowFrame } from '../ui/row-frame';
import { RowGroup } from '../ui/row-group';
import { RowValue } from '../ui/row-value';
import { Sheet } from '../ui/sheet';

import { usageDimensionLabelKey } from './usage-filters';
import {
  GRANULARITY_LABEL_KEYS,
  groupByOptionsFor,
  METRIC_OPTIONS,
  type UsageGranularity,
  type UsageMetric,
  usageMetricLabelKey,
  type UsageSplitBy,
} from './usage-report-controls.ts';

export type UsageReportControlSheet = 'metric' | 'granularity' | 'group' | null;

type UsageReportControlsProps = {
  metric: UsageMetric;
  onMetricChange: (metric: UsageMetric) => void;
  granularity: UsageGranularity;
  onGranularityChange: (granularity: UsageGranularity) => void;
  granularityOptions: readonly UsageGranularity[];
  splitBy: UsageSplitBy;
  onSplitByChange: (splitBy: UsageSplitBy) => void;
  canGroupByUser: boolean;
};

type UsageReportControlsRowsProps = Pick<
  UsageReportControlsProps,
  'metric' | 'granularity' | 'splitBy'
> & {
  onOpenSheetChange: (sheet: NonNullable<UsageReportControlSheet>) => void;
};

type UsageReportControlsSheetProps = UsageReportControlsProps & {
  openSheet: UsageReportControlSheet;
  onOpenSheetChange: (sheet: UsageReportControlSheet) => void;
};

type UsageReportControlsViewProps = UsageReportControlsProps & {
  openSheet: UsageReportControlSheet;
  onOpenSheetChange: (sheet: UsageReportControlSheet) => void;
};

type SheetOption = {
  key: string;
  label: string;
  selected: boolean;
  testID: string;
  handlePress: () => void;
};

/** A selector row's current value beside the disclosure chevron that marks it as interactive. */
function SelectorTrailing({ value }: Readonly<{ value: string }>) {
  return (
    <View className="min-w-0 shrink flex-row items-center gap-2">
      <RowValue text={value} />
      <RowChevron />
    </View>
  );
}

/**
 * The three report selectors as compact rows; each row opens one native sheet
 * of options. The sheet is a separate export so a scrolling screen keeps the
 * rows inside its body while presenting the sheet outside the scroll view.
 */
export function UsageReportControlsRows({
  metric,
  granularity,
  splitBy,
  onOpenSheetChange,
}: Readonly<UsageReportControlsRowsProps>) {
  const { t } = useTranslation();
  const metricLabel = t(usageMetricLabelKey(metric));
  const granularityLabel = t(GRANULARITY_LABEL_KEYS[granularity]);
  const splitByValueLabel =
    splitBy === 'none' ? t('usage.breakdown.groupByNone') : t(usageDimensionLabelKey(splitBy));
  const metricRowLabel = t('usage.metricPicker');
  const granularityRowLabel = t('usage.report.granularity');
  const groupRowLabel = t('usage.breakdown.groupBy');

  return (
    <RowGroup>
      <RowFrame
        title={metricRowLabel}
        trailing={{ kind: 'node', node: <SelectorTrailing value={metricLabel} /> }}
        accessibilityLabel={joinAccessibleName([metricRowLabel, metricLabel])}
        testID="usage-report-metric"
        onPress={() => {
          onOpenSheetChange('metric');
        }}
      />
      <RowFrame
        title={granularityRowLabel}
        trailing={{ kind: 'node', node: <SelectorTrailing value={granularityLabel} /> }}
        accessibilityLabel={joinAccessibleName([granularityRowLabel, granularityLabel])}
        testID="usage-report-granularity"
        onPress={() => {
          onOpenSheetChange('granularity');
        }}
      />
      <RowFrame
        title={groupRowLabel}
        trailing={{ kind: 'node', node: <SelectorTrailing value={splitByValueLabel} /> }}
        accessibilityLabel={joinAccessibleName([groupRowLabel, splitByValueLabel])}
        testID="usage-report-group"
        onPress={() => {
          onOpenSheetChange('group');
        }}
      />
    </RowGroup>
  );
}

/**
 * The native option sheet shared by the three report selectors. It stays
 * mounted through dismissal so the presentation serves every selector and a
 * design-gate fixture can open any of them in a fixed state.
 */
export function UsageReportControlsSheet({
  metric,
  onMetricChange,
  granularity,
  onGranularityChange,
  granularityOptions,
  splitBy,
  onSplitByChange,
  canGroupByUser,
  openSheet,
  onOpenSheetChange,
}: Readonly<UsageReportControlsSheetProps>) {
  const { t } = useTranslation();
  const [presentedSheet, setPresentedSheet] = useState<UsageReportControlSheet>(openSheet);
  useEffect(() => {
    if (openSheet !== null) {
      setPresentedSheet(openSheet);
    }
  }, [openSheet]);
  const activeSheet = openSheet ?? presentedSheet;
  const groupByOptions = groupByOptionsFor(canGroupByUser);
  const splitByLabel = (option: UsageSplitBy) =>
    option === 'none' ? t('usage.breakdown.groupByNone') : t(usageDimensionLabelKey(option));
  const closeSheet = () => {
    onOpenSheetChange(null);
  };

  let sheetTitle: string | null = null;
  let sheetOptions: readonly SheetOption[] = [];
  if (activeSheet === 'metric') {
    sheetTitle = t('usage.metricPicker');
    sheetOptions = METRIC_OPTIONS.map(option => ({
      key: option.value,
      label: t(option.labelKey),
      selected: metric === option.value,
      testID: `usage-report-metric-${option.value}`,
      handlePress: () => {
        onMetricChange(option.value);
        closeSheet();
      },
    }));
  } else if (activeSheet === 'granularity') {
    sheetTitle = t('usage.report.granularity');
    sheetOptions = granularityOptions.map(option => ({
      key: option,
      label: t(GRANULARITY_LABEL_KEYS[option]),
      selected: granularity === option,
      testID: `usage-report-granularity-${option}`,
      handlePress: () => {
        onGranularityChange(option);
        closeSheet();
      },
    }));
  } else if (activeSheet === 'group') {
    sheetTitle = t('usage.breakdown.groupBy');
    sheetOptions = groupByOptions.map(option => ({
      key: option,
      label: splitByLabel(option),
      selected: splitBy === option,
      testID: `usage-report-group-${option}`,
      handlePress: () => {
        onSplitByChange(option);
        closeSheet();
      },
    }));
  }

  return (
    <Sheet
      visible={openSheet !== null}
      onClose={closeSheet}
      onDismiss={() => {
        setPresentedSheet(null);
      }}
      dismissGestures={false}
    >
      {activeSheet !== null && sheetTitle !== null ? (
        <>
          <SheetHeader
            title={sheetTitle}
            onDone={closeSheet}
            variant="close"
            topInset="never"
            underHandle
            surfaceClassName="bg-card"
          />
          <View className={cn(SCREEN_BODY_CLASS, 'pb-6')}>
            {/* The metric list has twelve rows and must stay reachable on compact
                windows without pushing the sheet past the native frame. */}
            <ScrollView
              className="max-h-96"
              nestedScrollEnabled
              showsVerticalScrollIndicator={false}
            >
              <RowGroup>
                {sheetOptions.map(option => (
                  <ChoiceRow
                    key={option.key}
                    label={option.label}
                    selected={option.selected}
                    testID={option.testID}
                    onPress={option.handlePress}
                  />
                ))}
              </RowGroup>
            </ScrollView>
          </View>
        </>
      ) : null}
    </Sheet>
  );
}

function UsageReportControlsView({
  openSheet,
  onOpenSheetChange,
  ...controls
}: Readonly<UsageReportControlsViewProps>) {
  return (
    <View className="gap-2">
      <UsageReportControlsRows
        metric={controls.metric}
        granularity={controls.granularity}
        splitBy={controls.splitBy}
        onOpenSheetChange={onOpenSheetChange}
      />
      <UsageReportControlsSheet
        {...controls}
        openSheet={openSheet}
        onOpenSheetChange={onOpenSheetChange}
      />
    </View>
  );
}

export function UsageReportControls(props: Readonly<UsageReportControlsProps>) {
  const [openSheet, setOpenSheet] = useState<UsageReportControlSheet>(null);
  return (
    <UsageReportControlsView {...props} openSheet={openSheet} onOpenSheetChange={setOpenSheet} />
  );
}
