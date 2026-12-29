import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isProfileNetworkSecretsFixtureState,
  ProfileNetworkSecretsFixture,
  type ProfileNetworkSecretsFixtureState,
} from '@/components/profiles/profile-network-secrets-fixture';

/**
 * Development-only route for the design gate: the profile Variables screen's
 * Network secrets section in each state. A release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function ProfileNetworkSecretsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: ProfileNetworkSecretsFixtureState = isProfileNetworkSecretsFixtureState(state)
    ? state
    : 'happy';
  return <ProfileNetworkSecretsFixture state={fixtureState} />;
}
