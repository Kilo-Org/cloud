import { Redirect } from 'expo-router';

import { SupportScreen } from '@/components/support/support-screen';

/**
 * Development-only route for the design gate: the Support and install options
 * screen without a signed-in account. A release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function SupportFixtureRoute() {
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <SupportScreen />;
}
