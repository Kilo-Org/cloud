import { type Href } from 'expo-router';

import { ReviewComputeScreen } from '@/components/code-reviewer/review-compute-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';

export default function ReviewComputeRoute() {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <ReviewComputeScreen scope={params.scope} platform={params.platform} />;
}
