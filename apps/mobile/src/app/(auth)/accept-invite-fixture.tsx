import { Redirect, useLocalSearchParams } from 'expo-router';

import { AcceptInviteFixture } from '@/components/organization/accept-invite-fixture';

/**
 * Development-only invitation acceptance states
 * (`kiloapp:///dev/accept-invite-fixture/<confirm|accepting|accepted|sso-required|invalid|error>`),
 * mapped in `src/app/+native-intent.tsx`. A release build redirects away.
 */
export default function AcceptInviteFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <AcceptInviteFixture key={state ?? 'confirm'} state={state} />;
}
