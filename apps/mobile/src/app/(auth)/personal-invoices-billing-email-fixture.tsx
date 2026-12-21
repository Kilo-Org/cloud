import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  PersonalInvoicesFixture,
  personalInvoicesFixtureState,
} from '@/components/personal-invoices-fixture';

/**
 * Development-only route for the design gate: the personal invoices screen,
 * including its billing email row, against fixed answers. The development
 * fixture path in `src/app/+native-intent.tsx` maps to it, and a release build
 * refuses the path outright so the fixture is never reachable while signed out.
 */
export default function PersonalInvoicesBillingEmailFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <PersonalInvoicesFixture state={personalInvoicesFixtureState(state)} />;
}
