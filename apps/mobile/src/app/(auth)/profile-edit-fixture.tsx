import { Redirect, useLocalSearchParams } from 'expo-router';

import { ProfileEditFixture } from '@/components/profile-edit-fixture';

export default function ProfileEditFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <ProfileEditFixture key={state ?? 'happy'} state={state} />;
}
