import { Redirect, useLocalSearchParams } from 'expo-router';

import { ProviderFiltersFixture } from '@/components/organization/provider-filters-fixture';

export default function ProviderFiltersFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <ProviderFiltersFixture key={state ?? 'happy'} state={state} />;
}
