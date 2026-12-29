import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { type AnalyticsBreakdownData } from '@/components/code-reviewer/analytics-breakdown-model';
import { AnalyticsBreakdowns } from '@/components/code-reviewer/analytics-breakdowns';
import { AnalyticsBreakdownsSkeleton } from '@/components/code-reviewer/analytics-chrome';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['happy', 'single-model', 'empty', 'loading'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const HAPPY: AnalyticsBreakdownData = {
  impactBreakdown: {
    impact: { low: 2, medium: 5, high: 3, unclassified: 1 },
    complexity: [
      { value: 'low', count: 4, lowConfidenceCount: 1 },
      { value: 'medium', count: 6, lowConfidenceCount: 0 },
    ],
    changeTypes: [
      { value: 'bug_fix', count: 5, lowConfidenceCount: 0 },
      { value: 'feature', count: 8, lowConfidenceCount: 1 },
      { value: 'documentation', count: 2, lowConfidenceCount: 0 },
      { value: 'refactor', count: 3, lowConfidenceCount: 0 },
    ],
  },
  modelBreakdown: [
    {
      model: 'anthropic/claude-sonnet-4',
      trackedReviews: 8,
      totalFindings: 12,
      criticalFindings: 3,
      warningFindings: 5,
      suggestionFindings: 4,
    },
    {
      model: 'openai/gpt-5',
      trackedReviews: 1,
      totalFindings: 2,
      criticalFindings: 0,
      warningFindings: 1,
      suggestionFindings: 1,
    },
  ],
  findingBreakdown: [
    { value: 'security', total: 6, critical: 2, warning: 2, suggestion: 2 },
    { value: 'performance', total: 4, critical: 0, warning: 1, suggestion: 3 },
    { value: 'correctness', total: 3, critical: 1, warning: 2, suggestion: 0 },
  ],
  securityBreakdown: [
    { value: 'auth_access', total: 4, critical: 1, warning: 2, suggestion: 1 },
    { value: 'data_protection', total: 2, critical: 1, warning: 0, suggestion: 1 },
  ],
};

const SINGLE_MODEL: AnalyticsBreakdownData = {
  ...HAPPY,
  modelBreakdown: [
    {
      model: 'anthropic/claude-sonnet-4',
      trackedReviews: 8,
      totalFindings: 12,
      criticalFindings: 3,
      warningFindings: 5,
      suggestionFindings: 4,
    },
  ],
};

const EMPTY: AnalyticsBreakdownData = {
  impactBreakdown: {
    impact: { low: 0, medium: 0, high: 0, unclassified: 0 },
    complexity: [],
    changeTypes: [],
  },
  modelBreakdown: [],
  findingBreakdown: [],
  securityBreakdown: [],
};

/**
 * Development-only route for the design gate: the Code Review analytics
 * breakdown cards in their multi-model, single-model, empty and loading states.
 * The development fixture path in `design-gate-fixture-route.ts` maps to it, and
 * a release build refuses the path outright.
 */
export default function CodeReviewerAnalyticsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';
  let data = HAPPY;
  if (fixtureState === 'empty') {
    data = EMPTY;
  }

  let content = <AnalyticsBreakdowns {...data} />;
  if (fixtureState === 'loading') {
    content = <AnalyticsBreakdownsSkeleton />;
  } else if (fixtureState === 'single-model') {
    content = <AnalyticsBreakdowns {...SINGLE_MODEL} />;
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('codeReviewer.analytics.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {content}
      </DetailScreenScrollView>
    </View>
  );
}
