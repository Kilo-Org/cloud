/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AnalyticsRepositoryPickerSheet } from '@/components/code-reviewer/analytics-repository-picker-sheet';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ConfigureRow } from '@/components/ui/configure-row';
import { GitPullRequest } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['all', 'filtered', 'sheet', 'empty'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const REPOSITORY_OPTIONS = ['acme/web', 'acme/api', 'acme/design-system'] as const;
const SELECTED_REPOSITORY = 'acme/web';

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function CodeReviewerAnalyticsRepoFilterFixture({ state }: Readonly<{ state: FixtureState }>) {
  const { t } = useTranslation();
  const [repository, setRepository] = useState<string | undefined>(
    state === 'filtered' || state === 'sheet' ? SELECTED_REPOSITORY : undefined
  );
  const [pickerOpen, setPickerOpen] = useState(state === 'sheet' || state === 'empty');
  const repositoryOptions = state === 'empty' ? [] : REPOSITORY_OPTIONS;

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('codeReviewer.analytics.title')} subtitle="Drain Labs" />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section label={t('common.repository')}>
          <RowGroup>
            <ConfigureRow
              icon={GitPullRequest}
              title={repository ?? t('common.allRepositories')}
              onPress={() => {
                setPickerOpen(true);
              }}
              testID="analytics-repository-filter"
            />
          </RowGroup>
        </Section>
      </DetailScreenScrollView>
      <AnalyticsRepositoryPickerSheet
        visible={pickerOpen}
        repositoryOptions={repositoryOptions}
        selected={repository}
        onSelect={setRepository}
        onClose={() => {
          setPickerOpen(false);
        }}
      />
    </View>
  );
}

/**
 * Development-only route for the design gate: the Code Review analytics
 * repository filter in its all-repositories, filtered, open-sheet and empty
 * picker states. The development fixture path in `design-gate-fixture-route.ts`
 * maps to it, and a release build refuses the path outright.
 */
export default function CodeReviewerAnalyticsRepoFilterFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState = isFixtureState(state) ? state : 'all';
  return <CodeReviewerAnalyticsRepoFilterFixture key={fixtureState} state={fixtureState} />;
}
