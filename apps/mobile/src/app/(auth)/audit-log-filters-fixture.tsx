import { Redirect, useLocalSearchParams } from 'expo-router';

import { AuditLogFiltersFixture } from '@/components/organization/audit-log-filters-fixture';

export default function AuditLogFiltersFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <AuditLogFiltersFixture key={state ?? 'happy'} state={state} />;
}
