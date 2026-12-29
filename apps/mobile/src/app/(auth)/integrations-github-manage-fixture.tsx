import { Redirect } from 'expo-router';

import { IntegrationsGitHubManageFixture } from '@/components/integrations/integrations-github-manage-fixture';

export default function IntegrationsGitHubManageFixtureRoute() {
  return __DEV__ ? <IntegrationsGitHubManageFixture /> : <Redirect href="/(auth)/login" />;
}
