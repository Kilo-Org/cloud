import { type Href } from 'expo-router';

import { ComputeSelectionScreen } from '@/components/code-reviewer/compute-selection-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';

export default function ComputeSelectionRoute() {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <ComputeSelectionScreen scope={params.scope} platform={params.platform} />;
}
