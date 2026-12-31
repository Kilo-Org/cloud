import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isKiloPassReferralsFixtureState,
  KiloPassReferralsFixture,
  type KiloPassReferralsFixtureState,
} from '@/components/kilo-pass/kilo-pass-referrals-fixture';

/**
 * Development-only route for the design gate: the Kilo Pass referral rewards
 * screen against fixed answers. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function KiloPassReferralsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: KiloPassReferralsFixtureState = isKiloPassReferralsFixtureState(state)
    ? state
    : 'happy';
  return <KiloPassReferralsFixture state={fixtureState} />;
}
