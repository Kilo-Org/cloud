import { Redirect, useLocalSearchParams } from 'expo-router';

import { UsageRankingsFixture } from '@/components/usage/usage-rankings-fixture';

export default function UsageRankingsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <UsageRankingsFixture key={state ?? 'happy'} state={state} />;
}
