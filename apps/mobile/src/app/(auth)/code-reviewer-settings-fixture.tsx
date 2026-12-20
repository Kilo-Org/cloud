import { Redirect, useLocalSearchParams } from 'expo-router';

import { CodeReviewerSettingsFixture } from '@/components/code-reviewer/code-reviewer-settings-fixture';

export default function CodeReviewerSettingsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <CodeReviewerSettingsFixture key={state ?? 'overview'} state={state} />;
}
