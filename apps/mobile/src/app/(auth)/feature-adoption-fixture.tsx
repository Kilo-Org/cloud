import { Redirect, useLocalSearchParams } from 'expo-router';

import { FeatureAdoptionFixture } from '@/components/usage/feature-adoption-fixture';

export default function FeatureAdoptionFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <FeatureAdoptionFixture key={state ?? 'happy'} state={state} />;
}
