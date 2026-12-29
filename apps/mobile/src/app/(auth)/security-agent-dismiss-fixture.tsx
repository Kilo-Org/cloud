import { Redirect, useLocalSearchParams } from 'expo-router';

import { DismissFindingFixture } from '@/components/security-agent/dismiss-finding-fixture';

export default function SecurityAgentDismissFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <DismissFindingFixture key={state ?? 'prefilled'} state={state} />;
}
