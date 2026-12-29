import { Redirect, useLocalSearchParams } from 'expo-router';

import { BitbucketIntegrationFixture } from '@/components/integrations/bitbucket-integration-fixture';

export default function BitbucketIntegrationFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <BitbucketIntegrationFixture key={state ?? 'happy'} state={state} />;
}
