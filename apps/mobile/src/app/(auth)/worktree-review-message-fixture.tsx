import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isWorktreeReviewMessageFixtureState,
  WorktreeReviewMessageFixture,
  type WorktreeReviewMessageFixtureState,
} from '@/components/agents/worktree-review-message-fixture';

export default function WorktreeReviewMessageFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: WorktreeReviewMessageFixtureState = isWorktreeReviewMessageFixtureState(state)
    ? state
    : 'card';
  return <WorktreeReviewMessageFixture key={fixtureState} state={fixtureState} />;
}
