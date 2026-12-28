import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isPartDetailFullOutputFixtureState,
  PartDetailFullOutputFixture,
  type PartDetailFullOutputFixtureState,
} from '@/components/agents/part-detail-full-output-fixture';

/**
 * Development-only route for the design gate: the Part Detail sheet in each
 * full-output state. The development fixture path in `src/app/+native-intent.tsx`
 * maps to it, and a release build refuses the path outright.
 */
export default function PartDetailFullOutputFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: PartDetailFullOutputFixtureState = isPartDetailFullOutputFixtureState(state)
    ? state
    : 'complete';
  return <PartDetailFullOutputFixture state={fixtureState} />;
}
