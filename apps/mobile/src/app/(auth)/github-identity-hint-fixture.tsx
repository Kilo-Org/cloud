import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  GitHubIdentityHintFixture,
  isGitHubIdentityHintFixtureState,
} from '@/components/agents/github-identity-hint-fixture';

export default function GitHubIdentityHintFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return (
    <GitHubIdentityHintFixture state={isGitHubIdentityHintFixtureState(state) ? state : 'happy'} />
  );
}
