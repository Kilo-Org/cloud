import { Redirect } from 'expo-router';

import { AccountHandoffFixture } from '@/components/account-handoff-fixture';

/**
 * Development-only route for the design gate: the two app-shell handoff rows
 * on Account settings against fixed copy. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function AccountHandoffFixtureRoute() {
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <AccountHandoffFixture />;
}
