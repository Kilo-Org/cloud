import { Redirect, useLocalSearchParams } from 'expo-router';

import { ComputeChargesFixture } from '@/components/usage/compute-charges-fixture';

export default function ComputeChargesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <ComputeChargesFixture key={state ?? 'happy'} state={state} />;
}
