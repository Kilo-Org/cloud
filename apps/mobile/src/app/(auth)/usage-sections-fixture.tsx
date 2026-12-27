import { Redirect, useLocalSearchParams } from 'expo-router';

import { UsageSectionsFixture } from '@/components/usage/usage-sections-fixture';

export default function UsageSectionsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <UsageSectionsFixture key={state ?? 'happy'} state={state} />;
}
