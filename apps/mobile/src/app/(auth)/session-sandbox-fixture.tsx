import { Redirect, useLocalSearchParams } from 'expo-router';

import { SessionSandboxFixture } from '@/components/agents/session-sandbox-fixture';

export default function SessionSandboxFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <SessionSandboxFixture key={state ?? 'active-full'} state={state} />;
}
