/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';

import { type ProfileEditPhase, ProfileEditView } from '@/components/account/profile-edit-screen';

const FIXTURE_STATES = ['happy', 'empty', 'loading', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

function fixturePhase(state: FixtureState): ProfileEditPhase {
  if (state === 'loading') {
    return { kind: 'loading' };
  }
  if (state === 'error') {
    return { kind: 'error', isRetrying: false, onRetry: noop };
  }
  if (state === 'empty') {
    return {
      kind: 'form',
      displayName: '',
      linkedinUrl: null,
      githubUrl: null,
      onDone: noop,
    };
  }
  return {
    kind: 'form',
    displayName: 'Ada Lovelace',
    linkedinUrl: 'https://www.linkedin.com/in/ada',
    githubUrl: 'https://github.com/ada',
    onDone: noop,
  };
}

/**
 * Development-only route for the design gate: the Edit profile screen against
 * fixed states without auth or network calls. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function ProfileEditFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: FixtureState = isFixtureState(state) ? state : 'happy';
  return <ProfileEditView key={fixtureState} phase={fixturePhase(fixtureState)} onBack={noop} />;
}
