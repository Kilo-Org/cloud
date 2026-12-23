import { Redirect, useLocalSearchParams } from 'expo-router';

import { SessionChangesReviewFixture } from '@/components/session-changes/session-changes-review-fixture';

export default function SessionChangesReviewFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <SessionChangesReviewFixture key={state ?? 'happy'} state={state} />;
}
