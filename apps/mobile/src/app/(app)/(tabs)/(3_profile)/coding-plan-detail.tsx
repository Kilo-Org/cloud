import { useLocalSearchParams } from 'expo-router';

import { CodingPlanDetailScreen } from '@/components/coding-plans/coding-plan-detail-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { parseCodingPlanDetailSubscriptionId } from '@/lib/billing/coding-plans';
import { CODING_PLANS_HREF } from '@/lib/profile-navigation';

export default function CodingPlanDetailRoute() {
  const params = useLocalSearchParams<{ subscriptionId?: string | string[] }>();
  const subscriptionId = parseCodingPlanDetailSubscriptionId(params);
  if (subscriptionId === null) {
    return <InvalidRouteState backTo={CODING_PLANS_HREF} />;
  }
  return <CodingPlanDetailScreen subscriptionId={subscriptionId} />;
}
