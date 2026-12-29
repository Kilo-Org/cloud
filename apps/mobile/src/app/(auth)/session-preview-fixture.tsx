import { Redirect, useLocalSearchParams } from 'expo-router';

import { SessionPreviewFixture } from '@/components/agents/session-preview-fixture';

export default function SessionPreviewFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <SessionPreviewFixture key={state ?? 'services'} state={state} />;
}
