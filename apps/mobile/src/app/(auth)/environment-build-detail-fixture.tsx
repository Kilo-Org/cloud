import { Redirect, useLocalSearchParams } from 'expo-router';

import { EnvironmentBuildDetailFixture } from '@/components/agents/environment-build-detail-fixture';

export default function EnvironmentBuildDetailFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <EnvironmentBuildDetailFixture key={state ?? 'happy'} state={state} />;
}
