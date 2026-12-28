import { Redirect, useLocalSearchParams } from 'expo-router';

import { SessionComputeFixture } from '@/components/agents/session-compute-fixture';

export default function SessionComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <SessionComputeFixture key={state ?? 'charged'} state={state} />;
}
