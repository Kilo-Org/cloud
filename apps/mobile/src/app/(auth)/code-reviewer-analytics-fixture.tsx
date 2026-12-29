import { type ComponentProps } from 'react';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AnalyticsTables } from '@/components/code-reviewer/analytics-tables';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

type AnalyticsTablesProps = ComponentProps<typeof AnalyticsTables>;
type RepositoryRow = AnalyticsTablesProps['repositories'][number];
type ContributorRow = AnalyticsTablesProps['contributors']['rows'][number];

const FIXTURE_STATES = ['github', 'github-empty', 'gitlab'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const REPOSITORY_ROWS: RepositoryRow[] = [
  {
    repository: 'acme/payments-api',
    trackedPrsOrMrs: 14,
    estimatedImpactPoints: 86,
    highImpactChanges: 4,
    criticalFindings: 2,
    warningFindings: 6,
    suggestionFindings: 9,
  },
  {
    repository: 'acme/storefront',
    trackedPrsOrMrs: 9,
    estimatedImpactPoints: 42,
    highImpactChanges: 2,
    criticalFindings: 1,
    warningFindings: 3,
    suggestionFindings: 5,
  },
];

const CONTRIBUTOR_ROWS: ContributorRow[] = [
  {
    contributorKey: 'author:acme:alice',
    displayName: 'Alice Nguyen',
    limitedIdentity: false,
    limitedData: false,
    trackedPrs: 8,
    estimatedImpactPoints: 64,
    highImpactPrs: 3,
    criticalFindings: 1,
    warningFindings: 4,
    suggestionFindings: 5,
    prsWithoutCriticalFindings: 7,
  },
  {
    contributorKey: 'author:acme:empty-name',
    displayName: '',
    limitedIdentity: true,
    limitedData: true,
    trackedPrs: 3,
    estimatedImpactPoints: 28,
    highImpactPrs: 1,
    criticalFindings: 0,
    warningFindings: 2,
    suggestionFindings: 4,
    prsWithoutCriticalFindings: 3,
  },
];

function fixturePlatform(state: FixtureState): AnalyticsTablesProps['platform'] {
  return state === 'gitlab' ? 'gitlab' : 'github';
}

function fixtureContributors(state: FixtureState): AnalyticsTablesProps['contributors'] {
  if (state === 'gitlab') {
    return { capability: 'stable_gitlab_author_attribution_unavailable', rows: [] };
  }
  return {
    capability: 'available',
    rows: state === 'github-empty' ? [] : CONTRIBUTOR_ROWS,
  };
}

/**
 * Development-only route for the design gate: the Code Reviewer analytics
 * tables on GitHub with contributors, GitHub with no contributors, and GitLab
 * where author attribution is unavailable. The development fixture path in
 * `design-gate-fixture-route.ts` maps to it, and a release build refuses the
 * path outright.
 */
export default function CodeReviewerAnalyticsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'github';

  return (
    <View key={fixtureState} className="flex-1 bg-background">
      <ScreenHeader title={t('codeReviewer.analytics.title')} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <AnalyticsTables
          platform={fixturePlatform(fixtureState)}
          repositories={REPOSITORY_ROWS}
          contributors={fixtureContributors(fixtureState)}
        />
      </TabScreenScrollView>
    </View>
  );
}
