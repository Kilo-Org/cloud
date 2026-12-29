import { Redirect, useLocalSearchParams } from 'expo-router';

import { AIAdoptionFixture } from '@/components/usage/ai-adoption-fixture';

export default function AIAdoptionFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <AIAdoptionFixture key={state ?? 'timeline'} state={state} />;
}
