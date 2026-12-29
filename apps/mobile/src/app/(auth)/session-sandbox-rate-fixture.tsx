import { Redirect, useLocalSearchParams } from 'expo-router';

import { SessionSandboxRateFixture } from '@/components/agents/session-sandbox-rate-fixture';

export default function SessionSandboxRateFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <SessionSandboxRateFixture key={state ?? 'paid'} state={state} />;
}
