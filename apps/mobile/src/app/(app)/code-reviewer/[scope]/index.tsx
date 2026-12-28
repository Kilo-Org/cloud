import { type Href, useLocalSearchParams } from 'expo-router';

import { PlatformListScreen } from '@/components/code-reviewer/platform-list-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { parseReviewerScope } from '@/lib/code-reviewer-config';

export default function CodeReviewerScopeRoute() {
  const { scope: rawScope } = useLocalSearchParams<{ scope: string }>();
  const scope = parseReviewerScope(rawScope);

  if (!scope) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }

  return <PlatformListScreen scope={scope} />;
}
