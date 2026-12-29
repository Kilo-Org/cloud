import { type Href } from 'expo-router';

import { GuidelineSourcesScreen } from '@/components/code-reviewer/guideline-sources-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { useReviewerRouteParams } from '@/lib/hooks/use-reviewer-route-params';

export default function GuidelineSourcesRoute() {
  const params = useReviewerRouteParams();
  if (!params) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  if (params.platform !== 'github') {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return (
    <GuidelineSourcesScreen
      key={`${params.scope}:${params.platform}`}
      scope={params.scope}
      platform={params.platform}
    />
  );
}
