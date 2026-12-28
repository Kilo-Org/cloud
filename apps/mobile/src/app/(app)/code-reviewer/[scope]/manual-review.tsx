import { type Href, useLocalSearchParams } from 'expo-router';

import { ManualReviewScreen } from '@/components/code-reviewer/manual-review-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { parseReviewerScope } from '@/lib/code-reviewer-config';

export default function CodeReviewerManualReviewRoute() {
  const { scope: rawScope } = useLocalSearchParams<{ scope: string }>();
  const scope = parseReviewerScope(rawScope);

  if (!scope) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }

  return <ManualReviewScreen scope={scope} />;
}
