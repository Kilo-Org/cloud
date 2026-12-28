import { Redirect, useLocalSearchParams } from 'expo-router';

import { UsageBreakdownFixture } from '@/components/usage/usage-breakdown-fixture';

export default function UsageBreakdownFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <UsageBreakdownFixture key={state ?? 'happy'} state={state} />;
}
