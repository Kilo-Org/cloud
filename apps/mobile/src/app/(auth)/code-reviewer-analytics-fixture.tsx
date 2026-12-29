/* eslint-disable max-lines -- the fixture keeps every design-gate state's fixed dashboard payload together. */
import {
  type CodeReviewAnalyticsPeriodDays,
  type CodeReviewAnalyticsPlatform,
  parseCodeReviewAnalyticsPeriodDays,
} from '@kilocode/app-shared/code-review';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AnalyticsDashboardView } from '@/components/code-reviewer/analytics-dashboard-view';
import { PERIOD_OPTIONS, PLATFORM_OPTIONS } from '@/components/code-reviewer/analytics-chrome';
import { type CodeReviewAnalyticsDashboard } from '@/components/code-reviewer/analytics-helpers';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { Section } from '@/components/ui/section';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['happy', 'gitlab', 'empty', 'loading', 'error', 'off'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

const HAPPY_DASHBOARD: CodeReviewAnalyticsDashboard = {
  settings: { enabled: true, canManage: true, platform: 'github' },
  coverage: {
    enrolledCompletedReviews: 42,
    captured: 40,
    missing: 1,
    invalid: 1,
    omitted: 0,
    capturePercentage: 95.2,
  },
  summary: {
    trackedReviews: 40,
    trackedPrsOrMrs: 28,
    totalFindings: 96,
    criticalFindings: 12,
    warningFindings: 34,
    highImpactChanges: 9,
    estimatedImpactPoints: 64,
  },
  repositoryOptions: ['acme/checkout', 'acme/payments'],
  impactBreakdown: {
    impact: { low: 8, medium: 14, high: 9, unclassified: 3 },
    complexity: [
      { value: 'low', count: 11, lowConfidenceCount: 1 },
      { value: 'medium', count: 14, lowConfidenceCount: 2 },
      { value: 'high', count: 9, lowConfidenceCount: 0 },
    ],
    changeTypes: [
      { value: 'bug_fix', count: 12, lowConfidenceCount: 1 },
      { value: 'feature', count: 9, lowConfidenceCount: 0 },
      { value: 'refactor', count: 5, lowConfidenceCount: 2 },
      { value: 'maintenance', count: 2, lowConfidenceCount: 0 },
    ],
  },
  modelBreakdown: [
    {
      model: 'anthropic/claude-sonnet-4',
      trackedReviews: 24,
      totalFindings: 58,
      criticalFindings: 8,
      warningFindings: 21,
      suggestionFindings: 29,
    },
    {
      model: 'openai/gpt-5',
      trackedReviews: 16,
      totalFindings: 38,
      criticalFindings: 4,
      warningFindings: 13,
      suggestionFindings: 21,
    },
  ],
  findingBreakdown: [
    { value: 'correctness', total: 30, critical: 7, warning: 14, suggestion: 9 },
    { value: 'security', total: 18, critical: 5, warning: 8, suggestion: 5 },
    { value: 'maintainability', total: 22, critical: 0, warning: 6, suggestion: 16 },
    { value: 'performance', total: 26, critical: 0, warning: 6, suggestion: 20 },
  ],
  securityBreakdown: [
    { value: 'auth_access', total: 8, critical: 3, warning: 3, suggestion: 2 },
    { value: 'injection', total: 6, critical: 2, warning: 3, suggestion: 1 },
    { value: 'data_protection', total: 4, critical: 0, warning: 2, suggestion: 2 },
  ],
  repositories: [
    {
      repository: 'acme/checkout',
      trackedPrsOrMrs: 18,
      estimatedImpactPoints: 42,
      highImpactChanges: 6,
      criticalFindings: 8,
      warningFindings: 20,
      suggestionFindings: 24,
    },
    {
      repository: 'acme/payments',
      trackedPrsOrMrs: 10,
      estimatedImpactPoints: 22,
      highImpactChanges: 3,
      criticalFindings: 4,
      warningFindings: 14,
      suggestionFindings: 12,
    },
  ],
  contributors: {
    capability: 'available',
    rows: [
      {
        contributorKey: 'ada',
        displayName: 'Ada Lovelace',
        limitedIdentity: false,
        limitedData: false,
        trackedPrs: 16,
        estimatedImpactPoints: 38,
        highImpactPrs: 6,
        criticalFindings: 5,
        warningFindings: 12,
        suggestionFindings: 20,
        prsWithoutCriticalFindings: 13,
      },
      {
        contributorKey: 'grace',
        displayName: '',
        limitedIdentity: true,
        limitedData: false,
        trackedPrs: 12,
        estimatedImpactPoints: 26,
        highImpactPrs: 3,
        criticalFindings: 7,
        warningFindings: 8,
        suggestionFindings: 6,
        prsWithoutCriticalFindings: 7,
      },
      {
        contributorKey: 'limited',
        displayName: 'Unknown contributor',
        limitedIdentity: false,
        limitedData: true,
        trackedPrs: 1,
        estimatedImpactPoints: 99,
        highImpactPrs: 1,
        criticalFindings: 0,
        warningFindings: 0,
        suggestionFindings: 0,
        prsWithoutCriticalFindings: 1,
      },
    ],
  },
};

const GITLAB_DASHBOARD: CodeReviewAnalyticsDashboard = {
  ...HAPPY_DASHBOARD,
  settings: { enabled: true, canManage: true, platform: 'gitlab' },
  contributors: {
    capability: 'stable_gitlab_author_attribution_unavailable',
    rows: [],
  },
};

const EMPTY_DASHBOARD: CodeReviewAnalyticsDashboard = {
  ...HAPPY_DASHBOARD,
  coverage: {
    enrolledCompletedReviews: 2,
    captured: 2,
    missing: 0,
    invalid: 0,
    omitted: 0,
    capturePercentage: 100,
  },
  summary: {
    trackedReviews: 2,
    trackedPrsOrMrs: 0,
    totalFindings: 0,
    criticalFindings: 0,
    warningFindings: 0,
    highImpactChanges: 0,
    estimatedImpactPoints: 0,
  },
  repositoryOptions: [],
  impactBreakdown: {
    impact: { low: 0, medium: 0, high: 0, unclassified: 0 },
    complexity: [
      { value: 'low', count: 0, lowConfidenceCount: 0 },
      { value: 'medium', count: 0, lowConfidenceCount: 0 },
      { value: 'high', count: 0, lowConfidenceCount: 0 },
    ],
    changeTypes: [],
  },
  modelBreakdown: [],
  findingBreakdown: [],
  securityBreakdown: [],
  repositories: [],
  contributors: { capability: 'available', rows: [] },
};

const OFF_DASHBOARD: CodeReviewAnalyticsDashboard = {
  ...HAPPY_DASHBOARD,
  settings: { enabled: false, canManage: true, platform: 'github' },
};

/**
 * Development-only route for the design gate: each link opens one fixed
 * analytics dashboard state without touching a backend. A release build
 * refuses the path outright.
 */
export default function CodeReviewerAnalyticsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const [period, setPeriod] = useState<CodeReviewAnalyticsPeriodDays>(30);
  const initialPlatform: CodeReviewAnalyticsPlatform = state === 'gitlab' ? 'gitlab' : 'github';
  const [platform, setPlatform] = useState<CodeReviewAnalyticsPlatform>(initialPlatform);
  const [repository, setRepository] = useState<string | undefined>(undefined);

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';
  const fixtureDashboards = {
    happy: HAPPY_DASHBOARD,
    gitlab: GITLAB_DASHBOARD,
    empty: EMPTY_DASHBOARD,
    loading: undefined,
    error: undefined,
    off: OFF_DASHBOARD,
  } satisfies Record<FixtureState, CodeReviewAnalyticsDashboard | undefined>;
  const dashboard = fixtureDashboards[fixtureState];
  const errorContent =
    fixtureState === 'error' ? (
      <QueryError
        variant="server"
        title={t('codeReviewer.analytics.couldNotLoad')}
        onRetry={noop}
      />
    ) : undefined;
  const periodOptions = PERIOD_OPTIONS.map(option => ({
    value: option.value,
    label: t(option.labelKey),
  }));

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('codeReviewer.analytics.title')} subtitle={t('common.organization')} />
      <TabScreenScrollView className="flex-1" contentContainerClassName={SCREEN_BODY_CLASS}>
        <Section label={t('common.platform')}>
          <SegmentedControl
            options={PLATFORM_OPTIONS}
            value={platform}
            accessibilityLabel={t('common.platform')}
            onChange={setPlatform}
          />
        </Section>
        <Section label={t('usage.rangePicker')}>
          <SegmentedControl
            options={periodOptions}
            value={String(period)}
            accessibilityLabel={t('usage.rangePicker')}
            onChange={value => {
              const next = parseCodeReviewAnalyticsPeriodDays(value);
              if (next !== undefined) {
                setPeriod(next);
              }
            }}
          />
        </Section>
        <AnalyticsDashboardView
          dashboard={dashboard}
          error={errorContent}
          isLoading={fixtureState === 'loading'}
          platform={platform}
          repository={repository}
          onRepositoryChange={setRepository}
        />
      </TabScreenScrollView>
    </View>
  );
}
