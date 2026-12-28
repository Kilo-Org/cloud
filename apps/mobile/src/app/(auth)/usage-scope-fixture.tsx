import { Redirect, useLocalSearchParams } from 'expo-router';

import { UsageScopeFixture } from '@/components/usage/usage-scope-fixture';

export default function UsageScopeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <UsageScopeFixture key={state ?? 'personal'} state={state} />;
}
