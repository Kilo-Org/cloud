import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  ExcludedBranchesEditor,
  ExcludedBranchesSkeleton,
} from '@/components/code-reviewer/excluded-branches-editor';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['loading', 'empty', 'happy', 'error', 'read-only'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;
const SAMPLE_BRANCHES = ['release', 'production'];

/**
 * Development-only route for the design gate: the Code Reviewer skipped base
 * branches editor in its loading, empty, happy, error, and read-only states.
 * The development fixture path in `src/app/+native-intent.tsx` maps to it, and
 * a release build refuses the path outright.
 */
export default function CodeReviewerExcludedBranchesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('codeReviewer.excludedBranches.title')} />
      {fixtureState === 'error' ? (
        <QueryError variant="server" onRetry={noop} />
      ) : (
        <DetailScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {fixtureState === 'loading' ? (
            <ExcludedBranchesSkeleton />
          ) : (
            <ExcludedBranchesEditor
              branches={fixtureState === 'empty' ? [] : SAMPLE_BRANCHES}
              disabled={fixtureState === 'read-only'}
              onAdd={noop}
              onRemove={noop}
            />
          )}
        </DetailScreenScrollView>
      )}
    </View>
  );
}
