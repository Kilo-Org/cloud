import { Redirect, useLocalSearchParams } from 'expo-router';

import { ToolPartDetailFixture } from '@/components/agents/tool-part-detail-fixture';

export default function ToolPartDetailFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <ToolPartDetailFixture key={state ?? 'loading'} state={state} />;
}
