import { type Href, useLocalSearchParams } from 'expo-router';

import { ReviewListScreen } from '@/components/code-reviewer/review-list-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { parseReviewerScope } from '@/lib/code-reviewer-config';

export default function CodeReviewerReviewListRoute() {
  const { scope: rawScope } = useLocalSearchParams<{ scope: string }>();
  const scope = parseReviewerScope(rawScope);

  if (!scope) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }

  return <ReviewListScreen scope={scope} />;
}
