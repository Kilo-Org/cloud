import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isSessionComputeFixtureState,
  SessionComputeFixture,
  type SessionComputeFixtureState,
} from '@/components/agents/session-compute-fixture';

/**
 * Development-only route for the design gate: the session compute section
 * against fixed compute states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function SessionComputeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: SessionComputeFixtureState = isSessionComputeFixtureState(state)
    ? state
    : 'charged';
  return <SessionComputeFixture key={fixtureState} state={fixtureState} />;
}
