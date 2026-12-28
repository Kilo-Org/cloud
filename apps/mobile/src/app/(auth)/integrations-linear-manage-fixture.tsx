import { Redirect } from 'expo-router';

import { IntegrationsLinearManageFixture } from '@/components/integrations/integrations-linear-manage-fixture';

export default function IntegrationsLinearManageFixtureRoute() {
  return __DEV__ ? <IntegrationsLinearManageFixture /> : <Redirect href="/(auth)/login" />;
}
