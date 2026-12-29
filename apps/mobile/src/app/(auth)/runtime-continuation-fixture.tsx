import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isRuntimeContinuationFixtureState,
  RuntimeContinuationFixture,
  type RuntimeContinuationFixtureState,
} from '@/components/agents/runtime-continuation-fixture';

/**
 * Development-only route for the design gate: the automatic runtime
 * continuation status card in its interrupted, restarted, or output-limit
 * state. A release build refuses the path outright so the fixture is never
 * reachable while signed out.
 */
export default function RuntimeContinuationFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: RuntimeContinuationFixtureState = isRuntimeContinuationFixtureState(state)
    ? state
    : 'interrupted';
  return <RuntimeContinuationFixture state={fixtureState} />;
}
