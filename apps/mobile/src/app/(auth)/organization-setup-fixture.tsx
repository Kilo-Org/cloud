import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  OrganizationSetupFixture,
  parseOrganizationSetupFixtureState,
} from '@/components/organization/organization-setup-fixture';

/**
 * Development-only route for the design gate: the organization setup checklist
 * in its loading, error, empty, in-progress, complete and summary-error states.
 * The development fixture path in `src/lib/design-gate-fixture-route.ts` maps to
 * it, and a release build refuses the path outright so the fixture is never
 * reachable while signed out.
 */
export default function OrganizationSetupFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return (
    <OrganizationSetupFixture
      key={state ?? 'in-progress'}
      state={parseOrganizationSetupFixtureState(state)}
    />
  );
}
