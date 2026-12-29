import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  CodingPlanDetailFixture,
  type CodingPlanDetailFixtureState,
  isCodingPlanDetailFixtureState,
} from '@/components/coding-plans/coding-plan-detail-fixture';

/**
 * Development-only route for the design gate: the Coding Plan detail screen in
 * its loading, not-found, error, and happy states. The development fixture path
 * in `src/app/+native-intent.tsx` maps to it, and a release build refuses the
 * path outright so the fixture is never reachable while signed out.
 */
export default function CodingPlanDetailFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: CodingPlanDetailFixtureState = isCodingPlanDetailFixtureState(state)
    ? state
    : 'happy';
  return <CodingPlanDetailFixture state={fixtureState} />;
}
