import { LinearGradient } from 'expo-linear-gradient';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { Card } from '@/components/ui/card';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';
import { resolveAlphaColor } from '@/lib/theme-color';
import { cn } from '@/lib/utils';

import { AIAdoptionMetricChart } from './ai-adoption-charts';
import { type AIAdoptionDay, type AIAdoptionMetric } from './ai-adoption-data';

type MetricCopy = Readonly<{
  labelKey: string;
  titleKey: string;
  improvementTitleKey: string;
  goalKey: string;
  tips: readonly { titleKey: string; bodyKey: string }[];
}>;

const METRIC_COPY = {
  frequency: {
    labelKey: 'usage.aiAdoption.frequency',
    titleKey: 'usage.aiAdoption.metric.frequency.title',
    improvementTitleKey: 'usage.aiAdoption.metric.frequency.improvementTitle',
    goalKey: 'usage.aiAdoption.metric.frequency.goal',
    tips: [
      {
        titleKey: 'usage.aiAdoption.metric.frequency.tip1Title',
        bodyKey: 'usage.aiAdoption.metric.frequency.tip1Description',
      },
      {
        titleKey: 'usage.aiAdoption.metric.frequency.tip2Title',
        bodyKey: 'usage.aiAdoption.metric.frequency.tip2Description',
      },
    ],
  },
  depth: {
    labelKey: 'usage.aiAdoption.depth',
    titleKey: 'usage.aiAdoption.metric.depth.title',
    improvementTitleKey: 'usage.aiAdoption.metric.depth.improvementTitle',
    goalKey: 'usage.aiAdoption.metric.depth.goal',
    tips: [
      {
        titleKey: 'usage.aiAdoption.metric.depth.tip1Title',
        bodyKey: 'usage.aiAdoption.metric.depth.tip1Description',
      },
      {
        titleKey: 'usage.aiAdoption.metric.depth.tip2Title',
        bodyKey: 'usage.aiAdoption.metric.depth.tip2Description',
      },
    ],
  },
  coverage: {
    labelKey: 'usage.aiAdoption.coverage',
    titleKey: 'usage.aiAdoption.metric.coverage.title',
    improvementTitleKey: 'usage.aiAdoption.metric.coverage.improvementTitle',
    goalKey: 'usage.aiAdoption.metric.coverage.goal',
    tips: [
      {
        titleKey: 'usage.aiAdoption.metric.coverage.tip1Title',
        bodyKey: 'usage.aiAdoption.metric.coverage.tip1Description',
      },
      {
        titleKey: 'usage.aiAdoption.metric.coverage.tip2Title',
        bodyKey: 'usage.aiAdoption.metric.coverage.tip2Description',
      },
      {
        titleKey: 'usage.aiAdoption.metric.coverage.tip3Title',
        bodyKey: 'usage.aiAdoption.metric.coverage.tip3Description',
      },
    ],
  },
} satisfies Readonly<Record<AIAdoptionMetric, MetricCopy>>;

type AIAdoptionMetricSheetProps = Readonly<{
  metric: AIAdoptionMetric | null;
  days: readonly AIAdoptionDay[];
  onClose: () => void;
}>;

const FADE_OVERLAY_CLASS = 'absolute inset-x-0 bottom-0 h-6';
const GRADIENT_FILL = { flex: 1 } as const;

/** Detail sheet for one adoption metric, with its trend and improvement guidance. */
export function AIAdoptionMetricSheet({ metric, days, onClose }: AIAdoptionMetricSheetProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const bottomPadding = useDetailScreenBottomPadding();
  const [frameHeight, setFrameHeight] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  // Keep the last metric through the native dismiss animation; clearing it on
  // the close edge would blank the sheet while its window is still on screen.
  const [shownMetric, setShownMetric] = useState<AIAdoptionMetric | null>(metric);
  useEffect(() => {
    if (metric !== null) {
      setShownMetric(metric);
    }
  }, [metric]);
  const copy = shownMetric === null ? null : METRIC_COPY[shownMetric];
  const overflowing = contentHeight > frameHeight + 1;
  return (
    <Sheet
      visible={metric !== null}
      onClose={onClose}
      onDismiss={() => {
        setShownMetric(null);
      }}
      dismissGestures={false}
    >
      {shownMetric === null || copy === null ? null : (
        <>
          <SheetHeader
            title={t(copy.titleKey)}
            eyebrow={t('usage.aiAdoption.metricDetailSubtitle')}
            variant="close"
            topInset="never"
            underHandle
            surfaceClassName="bg-card"
            onDone={onClose}
          />
          <View className="shrink">
            <ScrollView
              className="max-h-96 shrink"
              contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
              showsVerticalScrollIndicator={false}
              onLayout={event => {
                setFrameHeight(event.nativeEvent.layout.height);
              }}
              onContentSizeChange={(_width, height) => {
                setContentHeight(height);
              }}
            >
              <Section label={t('usage.aiAdoption.trendOverTime')}>
                <AIAdoptionMetricChart
                  days={days}
                  metric={shownMetric}
                  accessibilityLabel={t('usage.aiAdoption.metricTrendA11y', {
                    metric: t(copy.labelKey),
                  })}
                />
              </Section>
              <Section label={t(copy.improvementTitleKey)}>
                <Text variant="muted">{t(copy.goalKey)}</Text>
                <View className="gap-3">
                  {copy.tips.map(tip => (
                    <Card key={tip.titleKey}>
                      <Text variant="heading">{t(tip.titleKey)}</Text>
                      <Text variant="muted">{t(tip.bodyKey)}</Text>
                    </Card>
                  ))}
                </View>
              </Section>
              <View style={{ height: bottomPadding }} pointerEvents="none" />
            </ScrollView>
            {overflowing && (
              <View className={FADE_OVERLAY_CLASS} pointerEvents="none">
                <LinearGradient
                  colors={[resolveAlphaColor(colors.card, 0), colors.card]}
                  start={{ x: 0.5, y: 0 }}
                  end={{ x: 0.5, y: 1 }}
                  style={GRADIENT_FILL}
                />
              </View>
            )}
          </View>
        </>
      )}
    </Sheet>
  );
}
