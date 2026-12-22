import { Redirect, useLocalSearchParams } from 'expo-router';

import { UsageFiltersFixture } from '@/components/usage/usage-filters-fixture';

export default function UsageFiltersFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <UsageFiltersFixture key={state ?? 'filtered'} state={state} />;
}
