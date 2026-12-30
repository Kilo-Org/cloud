import { Redirect, useLocalSearchParams } from 'expo-router';

import { SandboxComputeRateFixture } from '@/components/agents/sandbox-compute-rate-fixture';

export default function SandboxComputeRateFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <SandboxComputeRateFixture key={state ?? 'paid'} state={state} />;
}
