import { Redirect, useLocalSearchParams } from 'expo-router';

import { StackedWorkspaceFixture } from '@/components/agents/stacked-workspace-fixture';

export default function StackedWorkspaceFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <StackedWorkspaceFixture key={state ?? 'ready'} state={state} />;
}
