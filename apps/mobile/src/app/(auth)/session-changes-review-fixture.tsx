import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isSessionChangesReviewFixtureState,
  SessionChangesReviewFixture,
  type SessionChangesReviewFixtureState,
} from '@/components/session-changes/session-changes-review-fixture';

export default function SessionChangesReviewFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: SessionChangesReviewFixtureState = isSessionChangesReviewFixtureState(state)
    ? state
    : 'happy';
  return <SessionChangesReviewFixture key={fixtureState} state={fixtureState} />;
}
