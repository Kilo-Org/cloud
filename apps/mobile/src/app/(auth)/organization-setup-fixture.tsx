import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  OrganizationSetupFixture,
  type OrganizationSetupFixtureState,
  organizationSetupFixtureState,
} from '@/components/organization/organization-setup-fixture';

/** Development-only route for the design gate's organization setup states. */
export default function OrganizationSetupFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: OrganizationSetupFixtureState = organizationSetupFixtureState(state);
  return <OrganizationSetupFixture state={fixtureState} />;
}
