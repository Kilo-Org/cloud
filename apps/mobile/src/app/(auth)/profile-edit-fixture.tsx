import { Asset } from 'expo-asset';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';

import fixtureAvatar from '@/../assets/images/logo-mark.png';
import { ProfileEditView } from '@/components/account/profile-edit-screen';

const FIXTURE_AVATAR_URI = Asset.fromModule(fixtureAvatar).uri;

const FIXTURE_STATES = ['loading', 'happy', 'uploaded', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function resolveFixtureState(value: string | undefined): FixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'happy';
}

const noop = () => undefined;

const LOADED_LINKS = {
  status: 'ready',
  linkedinUrl: 'https://www.linkedin.com/in/ada',
  githubUrl: 'https://github.com/ada',
} as const;

const LOADING_LINKS = { status: 'loading' } as const;

/**
 * Development-only route for the design gate: the Edit profile screen in its
 * loading, happy, uploaded-photo and upload-error states. The development
 * fixture path in design-gate-fixture-route.ts maps to it, and a release build
 * refuses the path outright.
 */
export default function ProfileEditFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = resolveFixtureState(state);
  const loading = fixtureState === 'loading';
  const uploaded = fixtureState === 'uploaded';
  const failed = fixtureState === 'error';

  return (
    <ProfileEditView
      links={loading ? LOADING_LINKS : LOADED_LINKS}
      avatar={{
        url: uploaded ? FIXTURE_AVATAR_URI : null,
        error: failed ? t('profile.editProfile.photoUploadFailed') : null,
        activity: null,
      }}
      isRetrying={false}
      onRetry={noop}
      onDone={noop}
      onBack={noop}
      onUploadPhoto={noop}
      onRemovePhoto={noop}
    />
  );
}
