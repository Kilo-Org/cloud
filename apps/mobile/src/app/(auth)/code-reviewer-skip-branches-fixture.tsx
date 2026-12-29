import { Redirect, useLocalSearchParams } from 'expo-router';
import { View } from 'react-native';

import { RepositorySkipBranchesSheet } from '@/components/code-reviewer/repository-skip-branches-sheet';
import { SkipBranchesScreenView } from '@/components/code-reviewer/skip-branches-screen';

const FIXTURE_STATES = ['empty', 'populated', 'error', 'loading', 'repo-sheet'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: the owner-wide Skip branches
 * screen in its empty, populated, error and loading states, plus the
 * per-repository skip-branches sheet. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the
 * path outright.
 */
export default function CodeReviewerSkipBranchesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isFixtureState(state) ? state : 'empty';

  if (fixtureState === 'repo-sheet') {
    return (
      <View className="flex-1 bg-background">
        <RepositorySkipBranchesSheet
          visible
          repository={{ id: 1, fullName: 'acme/api' }}
          branches={['develop']}
          repositoryEntryCount={1}
          disabled={false}
          onAddBranch={noop}
          onRemoveBranch={noop}
          onClose={noop}
        />
      </View>
    );
  }

  return (
    <SkipBranchesScreenView
      branches={fixtureState === 'populated' ? ['develop', 'release/1.0'] : []}
      loading={fixtureState === 'loading'}
      failure={
        fixtureState === 'error' ? { variant: 'server', onRetry: noop, isRetrying: false } : null
      }
      repositoryEntryCount={fixtureState === 'populated' ? 2 : 0}
      onAdd={noop}
      onRemove={noop}
    />
  );
}
