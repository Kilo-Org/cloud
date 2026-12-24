import { Redirect, useLocalSearchParams } from 'expo-router';

import { ServiceAccountsFixture } from '@/components/organization/service-accounts-fixture';

export default function ServiceAccountsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <ServiceAccountsFixture key={state ?? 'happy'} state={state} />;
}
