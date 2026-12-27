import { useLocalSearchParams } from 'expo-router';

import { CodingPlanDetailScreen } from '@/components/coding-plans/coding-plan-detail-screen';
import { parseParam } from '@/lib/route-params';

export default function CodingPlanDetailRoute() {
  const { subscriptionId } = useLocalSearchParams<{ subscriptionId?: string | string[] }>();
  const id = parseParam(subscriptionId);
  return <CodingPlanDetailScreen subscriptionId={id ?? undefined} />;
}
