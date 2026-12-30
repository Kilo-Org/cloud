import { Redirect, useLocalSearchParams } from 'expo-router';

import { BitbucketOAuthFixture } from '@/components/code-reviewer/bitbucket-oauth-fixture';

export default function BitbucketOAuthFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <BitbucketOAuthFixture state={state} />;
}
