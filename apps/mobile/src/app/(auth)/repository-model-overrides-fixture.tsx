import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isRepositoryModelOverridesFixtureState,
  RepositoryModelOverridesFixture,
  type RepositoryModelOverridesFixtureState,
} from '@/components/code-reviewer/repository-model-overrides-fixture';

export default function RepositoryModelOverridesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: RepositoryModelOverridesFixtureState = isRepositoryModelOverridesFixtureState(
    state
  )
    ? state
    : 'happy';
  return <RepositoryModelOverridesFixture key={fixtureState} state={fixtureState} />;
}
