import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { RepositoryExcludedBranchesBody } from '@/components/code-reviewer/repository-excluded-branches-sheet';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['loading', 'empty', 'happy', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;
const SAMPLE_REPOSITORY = 'acme/platform';
const SAMPLE_BRANCHES = ['release', 'production'];

/**
 * Development-only route for the design gate: the per-repository skipped base
 * branches editor in its loading, empty, happy, and error states. The
 * development fixture path in `src/app/+native-intent.tsx` maps to it, and a
 * release build refuses the path outright.
 */
export default function CodeReviewerRepoExcludedBranchesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'happy';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('codeReviewer.repoExcludedBranches.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <RepositoryExcludedBranchesBody
          repositoryName={SAMPLE_REPOSITORY}
          branches={fixtureState === 'empty' ? [] : SAMPLE_BRANCHES}
          loading={fixtureState === 'loading'}
          error={fixtureState === 'error'}
          onRetry={noop}
          onAdd={noop}
          onRemove={noop}
        />
      </DetailScreenScrollView>
    </View>
  );
}
