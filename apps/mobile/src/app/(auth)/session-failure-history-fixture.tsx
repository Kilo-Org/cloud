import { Redirect, useLocalSearchParams } from 'expo-router';

import { SessionFailureHistoryFixture } from '@/components/agents/session-failure-history-fixture';

export default function SessionFailureHistoryFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <SessionFailureHistoryFixture key={state ?? 'happy'} state={state} />;
}
