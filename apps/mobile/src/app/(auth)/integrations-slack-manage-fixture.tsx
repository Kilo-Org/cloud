import { Redirect } from 'expo-router';

import { IntegrationsSlackManageFixture } from '@/components/integrations/integrations-slack-manage-fixture';

export default function IntegrationsSlackManageFixtureRoute() {
  return __DEV__ ? <IntegrationsSlackManageFixture /> : <Redirect href="/(auth)/login" />;
}
