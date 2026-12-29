import { Redirect, useLocalSearchParams } from 'expo-router';

import { SessionCommitFixture } from '@/components/agents/session-commit-fixture';

export default function SessionCommitFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <SessionCommitFixture key={state ?? 'rows'} state={state} />;
}
