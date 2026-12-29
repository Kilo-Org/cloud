import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  IntegrationsGitHubIdentityFixture,
  isIntegrationsGitHubIdentityFixtureState,
} from '@/components/integrations/integrations-github-identity-fixture';

export default function IntegrationsGitHubIdentityFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState = isIntegrationsGitHubIdentityFixtureState(state) ? state : 'connected';
  return <IntegrationsGitHubIdentityFixture state={fixtureState} />;
}
