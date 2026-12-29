import { Redirect, useLocalSearchParams } from 'expo-router';

import { UsagePeriodFixture } from '@/components/usage/usage-period-fixture';

export default function UsagePeriodFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <UsagePeriodFixture key={state ?? 'happy-hour'} state={state} />;
}
