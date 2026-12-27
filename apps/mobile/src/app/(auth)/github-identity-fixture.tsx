import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  GitHubIdentityFixture,
  type GitHubIdentityFixtureState,
  isGitHubIdentityFixtureState,
} from '@/components/integrations/github-identity-fixture';

/**
 * Development-only route for the design gate: the personal GitHub identity
 * screen against fixed answers. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function GitHubIdentityFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: GitHubIdentityFixtureState = isGitHubIdentityFixtureState(state)
    ? state
    : 'connected';
  return <GitHubIdentityFixture state={fixtureState} />;
}
