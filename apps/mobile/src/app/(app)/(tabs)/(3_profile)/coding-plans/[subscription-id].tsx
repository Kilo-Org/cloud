import { useLocalSearchParams } from 'expo-router';

import { CodingPlanDetailScreen } from '@/components/coding-plans/coding-plan-detail-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';
import { parseParam } from '@/lib/route-params';

export default function CodingPlanDetailRoute() {
  const { 'subscription-id': subscriptionId } = useLocalSearchParams<{
    'subscription-id'?: string | string[];
  }>();
  const id = parseParam(subscriptionId);
  if (id === null) {
    return <InvalidRouteState backTo={CODING_PLANS_HREF} />;
  }
  return <CodingPlanDetailScreen subscriptionId={id} />;
}
