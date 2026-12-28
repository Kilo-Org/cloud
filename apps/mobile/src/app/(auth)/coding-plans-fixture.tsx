import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  CodingPlansFixture,
  type CodingPlansFixtureState,
  isCodingPlansFixtureState,
} from '@/components/coding-plans/coding-plans-fixture';

/**
 * Development-only route for the design gate: the Coding Plans subscription
 * list against fixed answers. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function CodingPlansFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: CodingPlansFixtureState = isCodingPlansFixtureState(state) ? state : 'happy';
  return <CodingPlansFixture state={fixtureState} />;
}
