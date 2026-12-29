import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isSessionChangesHeaderFixtureState,
  SessionChangesHeaderFixture,
  type SessionChangesHeaderFixtureState,
} from '@/components/session-changes/session-changes-header-fixture';

export default function SessionChangesHeaderFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: SessionChangesHeaderFixtureState = isSessionChangesHeaderFixtureState(state)
    ? state
    : 'base-branch';
  return <SessionChangesHeaderFixture key={fixtureState} state={fixtureState} />;
}
