import { Redirect, useLocalSearchParams } from 'expo-router';

import { PersonalRequestLogsFixture } from '@/components/usage/personal-request-logs-fixture';

export default function RequestLogsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <PersonalRequestLogsFixture key={state ?? 'happy'} state={state} />;
}
