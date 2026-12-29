import { Redirect, useLocalSearchParams } from 'expo-router';

import { UsageTrendsFixture } from '@/components/usage/usage-trends-fixture';

export default function UsageTrendsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <UsageTrendsFixture key={state ?? 'happy'} state={state} />;
}
