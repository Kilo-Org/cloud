import { Redirect, useLocalSearchParams } from 'expo-router';

import { UsageReportControlsFixture } from '@/components/usage/usage-report-controls-fixture';

export default function UsageReportControlsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <UsageReportControlsFixture key={state ?? 'happy'} state={state} />;
}
