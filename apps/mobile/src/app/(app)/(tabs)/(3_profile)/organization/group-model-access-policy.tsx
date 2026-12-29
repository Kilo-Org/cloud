import { type Href, useLocalSearchParams } from 'expo-router';

import { GroupModelAccessPolicyScreen } from '@/components/organization/group-model-access-policy-screen';
import { useRepairOrganizationRouteStack } from '@/lib/hooks/use-repair-organization-route-stack';
import { parseParam } from '@/lib/route-params';

const POLICY_PATH = '/(app)/(tabs)/(3_profile)/organization/group-model-access-policy';

export default function OrganizationGroupModelAccessPolicyRoute() {
  const { groupId } = useLocalSearchParams<{ groupId?: string | string[] }>();
  const groupIdParam = parseParam(groupId);
  const self: Href =
    groupIdParam !== null
      ? `${POLICY_PATH}?groupId=${encodeURIComponent(groupIdParam)}`
      : POLICY_PATH;
  useRepairOrganizationRouteStack({ self });
  return <GroupModelAccessPolicyScreen groupId={groupIdParam} />;
}
