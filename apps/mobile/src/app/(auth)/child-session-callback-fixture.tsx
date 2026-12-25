import { Redirect, useLocalSearchParams } from 'expo-router';

import { ChildSessionCallbackFixture } from '@/components/agents/child-session-callback-fixture';

export default function ChildSessionCallbackFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  return __DEV__ ? (
    <ChildSessionCallbackFixture state={state} />
  ) : (
    <Redirect href="/(auth)/login" />
  );
}
