import { type Href } from 'expo-router';

import { ComputeScreen } from '@/components/code-reviewer/compute-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';

export default function CodeReviewerComputeRoute() {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <ComputeScreen scope={params.scope} platform={params.platform} />;
}
