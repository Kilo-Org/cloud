import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isSessionChangesReviewFixtureState,
  SessionChangesReviewFixture,
  type SessionChangesReviewFixtureState,
} from '@/components/session-changes/session-changes-review-fixture';

/**
 * Development-only route for the design gate: the Session Changes review sheet
 * in its settled, verifying, unapplied, and unverified states. The development
 * fixture path in `src/app/+native-intent.tsx` maps to it, and a release build
 * redirects away.
 */
export default function SessionChangesReviewFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: SessionChangesReviewFixtureState = isSessionChangesReviewFixtureState(state)
    ? state
    : 'happy';
  return <SessionChangesReviewFixture state={fixtureState} />;
}
