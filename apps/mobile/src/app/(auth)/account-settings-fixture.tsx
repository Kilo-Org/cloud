import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  type AccountSettingsFixtureState,
  AccountSettingsView,
  isAccountSettingsFixtureState,
} from '@/components/account-settings-fixture';

/**
 * Development-only route for the design gate: the Account settings screen
 * against fixed answers. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function AccountSettingsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: AccountSettingsFixtureState = isAccountSettingsFixtureState(state)
    ? state
    : 'happy';
  return <AccountSettingsView key={fixtureState} state={fixtureState} />;
}
