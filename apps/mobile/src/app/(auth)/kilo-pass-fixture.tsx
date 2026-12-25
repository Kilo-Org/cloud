import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isKiloPassFixtureState,
  KiloPassFixture,
  type KiloPassFixtureState,
} from '@/components/kilo-pass/kilo-pass-fixture';

/**
 * Development-only route for the design gate: the Kilo Pass subscription screen
 * against fixed answers. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function KiloPassFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: KiloPassFixtureState = isKiloPassFixtureState(state) ? state : 'active';
  return <KiloPassFixture state={fixtureState} />;
}
