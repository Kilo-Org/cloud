import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  ChildSessionCallbackFixture,
  type ChildSessionCallbackFixtureState,
  isChildSessionCallbackFixtureState,
} from '@/components/agents/child-session-callback-fixture';

/**
 * Development-only route for the design gate: the subagent completion callback
 * card in its completed, failed, or interrupted state. A release build refuses
 * the path outright so the fixture is never reachable while signed out.
 */
export default function ChildSessionCallbackFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: ChildSessionCallbackFixtureState = isChildSessionCallbackFixtureState(state)
    ? state
    : 'completed';
  return <ChildSessionCallbackFixture state={fixtureState} />;
}
