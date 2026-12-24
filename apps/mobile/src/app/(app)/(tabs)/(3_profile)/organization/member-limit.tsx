import { type Href, useLocalSearchParams } from 'expo-router';

import { InvalidRouteState } from '@/components/invalid-route-state';
import { MemberLimitSheet } from '@/components/organization/member-limit-sheet';
import { useLeaveStaleOrganizationScope } from '@/lib/hooks/use-leave-stale-organization-scope';
import { parseParam } from '@/lib/route-params';

export default function MemberLimitRoute() {
  const { memberId: rawMemberId, period: rawPeriod } = useLocalSearchParams<{
    memberId: string;
    period?: string;
  }>();
  const memberId = parseParam(rawMemberId);
  const period = rawPeriod === undefined ? 'daily' : parseParam(rawPeriod, ['daily', 'monthly']);
  // The member and their limit belong to the account the sheet was opened
  // under; a switch elsewhere closes it.
  const stale = useLeaveStaleOrganizationScope();

  if (!memberId || period === null) {
    return <InvalidRouteState backTo={'/(app)/(tabs)/(3_profile)/organization' as Href} />;
  }

  if (stale) {
    return null;
  }

  return <MemberLimitSheet memberId={memberId} period={period} />;
}
