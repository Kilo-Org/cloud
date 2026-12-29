import { Redirect, useLocalSearchParams } from 'expo-router';

import { OrgRequestLogFiltersFixture } from '@/components/organization/request-log-filters-fixture';

export default function OrgRequestLogFiltersFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <OrgRequestLogFiltersFixture key={state ?? 'filtered'} state={state} />;
}
