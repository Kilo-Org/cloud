import { Redirect, useLocalSearchParams } from 'expo-router';

import { SessionFeedbackFixture } from '@/components/agents/session-feedback-fixture';

export default function SessionFeedbackFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <SessionFeedbackFixture key={state ?? 'happy'} state={state} />;
}
