import { Redirect, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';

import { BootstrapLoadingSurface } from '@/components/bootstrap-loading-surface';
import { LoginScreen } from '@/components/login-screen';
import { useAuth } from '@/lib/auth/auth-context';
import { isLoginFixtureState, writeLoginFixture } from '@/lib/login-fixture';

/**
 * Development-only route that writes the legacy `pending-external-auth` record
 * for one device-auth state (`src/lib/login-fixture.ts`) and mounts
 * `LoginScreen` only after the write completes. `LoginScreen` no longer reads
 * that record or polls a device-auth endpoint: it restores only email/SSO
 * drafts via `restoreLoginDrafts` and starts browser sign-in through
 * `useAuth().signInWithUts`, so this route currently renders the standard
 * sign-in screen.
 *
 * It needs a signed-out app: the root layout sends a signed-in app out of
 * `(auth)`. The record is written only once the stored session has been read
 * and there is none, so a signed-in device never keeps an unused record.
 *
 * Link: `kiloapp:///dev/login-fixture/<pending|denied|expired|error>`, mapped in
 * `src/app/+native-intent.tsx`. A release build redirects away.
 */
export default function LoginFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { hasSession, isLoading } = useAuth();
  const signedOut = !isLoading && !hasSession;
  const [written, setWritten] = useState<string | null>(null);

  useEffect(() => {
    if (__DEV__ && signedOut && state !== undefined && isLoginFixtureState(state)) {
      const write = async () => {
        // The write never rejects: a refused store write is reported to Sentry
        // without rejecting, and the route still mounts LoginScreen.
        await writeLoginFixture(state);
        setWritten(state);
      };
      void write();
    }
  }, [signedOut, state]);

  if (!__DEV__ || state === undefined || !isLoginFixtureState(state)) {
    return <Redirect href="/(auth)/login" />;
  }
  if (written !== state) {
    return <BootstrapLoadingSurface />;
  }
  return <LoginScreen key={state} />;
}
