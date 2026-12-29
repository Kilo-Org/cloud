import { Redirect, useLocalSearchParams } from 'expo-router';

import { StackedSessionFixture } from '@/components/agents/stacked-session-fixture';

export default function StackedSessionFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <StackedSessionFixture key={state ?? 'happy'} state={state} />;
}
