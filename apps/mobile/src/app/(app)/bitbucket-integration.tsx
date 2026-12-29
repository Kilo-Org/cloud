import { useLocalSearchParams } from 'expo-router';

import { BitbucketIntegrationDetailsScreen } from '@/components/integrations/bitbucket-integration-details-screen';

export default function BitbucketIntegrationRoute() {
  const { scope } = useLocalSearchParams<{ scope?: string | string[] }>();
  // The param can be string | string[] depending on how the route was opened.
  const organizationId = Array.isArray(scope) ? scope[0] : scope;
  return (
    <BitbucketIntegrationDetailsScreen
      organizationId={organizationId === '' ? undefined : organizationId}
    />
  );
}
