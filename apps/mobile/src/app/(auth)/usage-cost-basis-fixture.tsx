import { Redirect, useLocalSearchParams } from 'expo-router';

import { UsageCostBasisFixture } from '@/components/usage/usage-cost-basis-fixture';

export default function UsageCostBasisFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <UsageCostBasisFixture key={state ?? 'billed'} state={state} />;
}
