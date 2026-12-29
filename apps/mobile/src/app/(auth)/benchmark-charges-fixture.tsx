import { Redirect, useLocalSearchParams } from 'expo-router';

import { BenchmarkChargesFixture } from '@/components/usage/benchmark-charges-fixture';

export default function BenchmarkChargesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <BenchmarkChargesFixture key={state ?? 'happy'} state={state} />;
}
