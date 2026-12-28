import { type Href, useLocalSearchParams } from 'expo-router';

import { ReviewMemoryScreen } from '@/components/code-reviewer/review-memory-screen';
import { InvalidRouteState } from '@/components/invalid-route-state';
import { parseReviewerScope } from '@/lib/code-reviewer-config';

export default function CodeReviewerReviewMemoryRoute() {
  const { scope: rawScope } = useLocalSearchParams<{ scope: string }>();
  const scope = parseReviewerScope(rawScope);
  if (!scope) {
    return <InvalidRouteState backTo={'/(app)/code-reviewer' as Href} />;
  }
  return <ReviewMemoryScreen scope={scope} />;
}
