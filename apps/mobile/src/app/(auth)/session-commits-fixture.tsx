import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isSessionCommitsFixtureState,
  SessionCommitsFixture,
  type SessionCommitsFixtureState,
} from '@/components/agents/session-commits-fixture';

export default function SessionCommitsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: SessionCommitsFixtureState = isSessionCommitsFixtureState(state)
    ? state
    : 'inline';
  return <SessionCommitsFixture key={fixtureState} state={fixtureState} />;
}
