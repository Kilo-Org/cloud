import { Redirect, useLocalSearchParams } from 'expo-router';

import { LoginMethodsFixture } from '@/components/account/login-methods-fixture';

/**
 * Development-only route for the design gate: the Sign-in methods screen in
 * its `happy` and `empty` states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the
 * path outright so the fixture is never reachable while signed out.
 */
export default function LoginMethodsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <LoginMethodsFixture state={state === 'empty' ? 'empty' : 'happy'} />;
}
