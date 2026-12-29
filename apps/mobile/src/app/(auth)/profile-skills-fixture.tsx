import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  isProfileSkillsFixtureState,
  ProfileSkillsFixture,
  type ProfileSkillsFixtureState,
} from '@/components/profiles/profile-skills-fixture';

/**
 * Development-only route for the design gate: the Profile Skills body in its
 * loading, empty, happy, error, importing, import-error, and read-only states.
 * The development fixture path in `src/app/+native-intent.tsx` maps to it, and
 * a release build refuses the path outright.
 */
export default function ProfileSkillsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: ProfileSkillsFixtureState = isProfileSkillsFixtureState(state)
    ? state
    : 'happy';
  return <ProfileSkillsFixture state={fixtureState} />;
}
