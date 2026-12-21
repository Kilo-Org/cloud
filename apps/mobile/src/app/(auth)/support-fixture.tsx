import { Redirect } from 'expo-router';

import { SupportScreen } from '@/components/support/support-screen';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';

/**
 * Development-only route for the design gate: the Support and install options
 * screen with no account or backend. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function SupportFixtureRoute() {
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return (
    <TabBarLabelContext value={null}>
      <SupportScreen />
    </TabBarLabelContext>
  );
}
