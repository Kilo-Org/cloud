import { Redirect, useLocalSearchParams } from 'expo-router';

import { RequestLogsFiltersFixture } from '@/components/organization/request-logs-filters-fixture';

export default function RequestLogsFiltersFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <RequestLogsFiltersFixture key={state ?? 'filtered'} state={state} />;
}
