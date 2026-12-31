import { type Href, Stack } from 'expo-router';

import { InvalidRouteState } from '@/components/invalid-route-state';
import { PrReviewScreen } from '@/components/pr-review/pr-review-screen';
import { providerPrTriple, useProviderPrScopeOrNull } from '@/lib/pr-review/provider-pr-ref';

/**
 * The provider PR/MR detail screen. The layout above already validated the
 * route and published the scope, so the screen renders through the same tree
 * GitHub uses; the triple it takes is the GitHub-shaped identity its stores
 * are keyed on, while its queries follow the ref from the scope.
 */
export default function ProviderPrReviewIndexRoute() {
  const scope = useProviderPrScopeOrNull();

  if (!scope) {
    return <InvalidRouteState backTo={'/(app)/pr-review' as Href} />;
  }

  const { owner, repo, number } = providerPrTriple(scope.ref);

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <PrReviewScreen owner={owner} repo={repo} number={number} />
    </>
  );
}
