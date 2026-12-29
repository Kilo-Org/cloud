import { Redirect, useLocalSearchParams } from 'expo-router';

import { NewSessionEligibilityFixture } from '@/components/agents/new-session-eligibility-fixture';

export default function NewSessionEligibilityFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <NewSessionEligibilityFixture key={state ?? 'limited'} state={state} />;
}
