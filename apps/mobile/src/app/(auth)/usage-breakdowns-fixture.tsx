import { Redirect, useLocalSearchParams } from 'expo-router';

import { UsageBreakdownsFixture } from '@/components/usage/usage-breakdowns-fixture';

export default function UsageBreakdownsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <UsageBreakdownsFixture key={state ?? 'happy'} state={state} />;
}
