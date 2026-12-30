import { Redirect, useLocalSearchParams } from 'expo-router';

import { BackgroundActivityFixture } from '@/components/agents/background-activity-fixture';

export default function BackgroundActivityFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <BackgroundActivityFixture key={state ?? 'happy'} state={state} />;
}
