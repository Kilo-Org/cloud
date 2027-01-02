import { Redirect, useLocalSearchParams } from 'expo-router';

import { LoginScreen } from '@/components/login-screen';
import { isLoginFixtureState } from '@/lib/login-fixture';

/**
 * Development-only route that mounts the real `LoginScreen` for one of the
 * fixture states (`src/lib/login-fixture.ts`). `LoginScreen` restores only
 * email/SSO drafts via `restoreLoginDrafts` and starts browser sign-in through
 * `useAuth().signInWithUts`; the route just validates the state and renders
 * the screen.
 *
 * Link: `kiloapp:///dev/login-fixture/<pending|denied|expired|error>`, mapped in
 * `src/app/+native-intent.tsx`. A release build redirects away.
 */
export default function LoginFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__ || state === undefined || !isLoginFixtureState(state)) {
    return <Redirect href="/(auth)/login" />;
  }
  return <LoginScreen key={state} />;
}
