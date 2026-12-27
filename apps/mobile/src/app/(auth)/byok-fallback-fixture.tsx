import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  ByokFallbackFixture,
  isByokFallbackFixtureState,
} from '@/components/account/byok-fallback-fixture';

/**
 * Development-only route for the design gate: the organization BYOK fallback
 * card against fixed states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function ByokFallbackFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState = isByokFallbackFixtureState(state) ? state : 'enabled';
  return <ByokFallbackFixture key={fixtureState} state={fixtureState} />;
}
