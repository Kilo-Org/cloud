import { type Href } from 'expo-router';

import { SkipBranchesScreen } from '@/components/code-reviewer/skip-branches-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';

export default function SkipBranchesRoute() {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return (
    <SkipBranchesScreen
      key={`${params.scope}:${params.platform}`}
      scope={params.scope}
      platform={params.platform}
    />
  );
}
