import { useLocalSearchParams } from 'expo-router';

import { CodingPlanDetailScreen } from '@/components/coding-plans/coding-plan-detail-screen';
import { parseParam } from '@/lib/route-params';

export default function CodingPlanDetailRoute() {
  const { 'subscription-id': rawSubscriptionId } = useLocalSearchParams<{
    'subscription-id': string;
  }>();
  const subscriptionId = parseParam(rawSubscriptionId);
  return <CodingPlanDetailScreen subscriptionId={subscriptionId} />;
}
