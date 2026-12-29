import { Redirect } from 'expo-router';

import { AccountSettingsFixture } from '@/components/account-settings-fixture';

/**
 * Development-only route for the design gate: the Account settings screen with
 * the Signed-in apps and devices row visible. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function SignedInDevicesFixtureRoute() {
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <AccountSettingsFixture settingsTarget="account.signed-in-devices" />;
}
