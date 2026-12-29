import { Redirect, useLocalSearchParams } from 'expo-router';

import { ProfileEditFixture } from '@/components/profile-edit-fixture';

/**
 * Development-only route for the Edit profile photo states: the fixture link in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable.
 */
export default function ProfileEditFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <ProfileEditFixture state={state} />;
}
