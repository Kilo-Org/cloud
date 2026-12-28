import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isOrgKiloPassDetailFixtureState,
  OrgKiloPassDetailFixture,
  type OrgKiloPassDetailFixtureState,
} from '@/components/organization/org-kilo-pass-detail-fixture';

/**
 * Development-only route for the design gate: the organization Kilo Pass
 * detail screen against fixed answers. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function OrgKiloPassFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: OrgKiloPassDetailFixtureState = isOrgKiloPassDetailFixtureState(state)
    ? state
    : 'active';
  return <OrgKiloPassDetailFixture state={fixtureState} />;
}
