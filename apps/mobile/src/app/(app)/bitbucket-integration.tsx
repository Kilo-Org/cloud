import { useLocalSearchParams } from 'expo-router';

import { BitbucketIntegrationScreen } from '@/components/integrations/bitbucket-integration-screen';
import { parseParam } from '@/lib/route-params';

export default function BitbucketIntegrationRoute() {
  const { scope, org } = useLocalSearchParams<{
    scope?: string | string[];
    org?: string | string[];
  }>();
  const organizationId = parseParam(scope) ?? parseParam(org) ?? undefined;
  return <BitbucketIntegrationScreen organizationId={organizationId} />;
}
