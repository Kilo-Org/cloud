import { Redirect, useLocalSearchParams } from 'expo-router';

import { EnvironmentBuildRecoveryFixture } from '@/components/agents/environment-build-recovery-fixture';

export default function EnvironmentBuildRecoveryFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <EnvironmentBuildRecoveryFixture key={state ?? 'action'} state={state} />;
}
