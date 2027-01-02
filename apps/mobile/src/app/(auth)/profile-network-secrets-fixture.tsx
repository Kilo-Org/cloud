/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { DetailScreenScrollView } from '@/components/detail-screen';
import {
  type NetworkSecretEditor,
  ProfileNetworkSecretsSection,
} from '@/components/profiles/profile-network-secrets-section';
import { type ProfileVarSource } from '@/components/profiles/profile-variables-model';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['happy', 'empty', 'add', 'replace', 'readonly'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_SECRETS: readonly ProfileVarSource[] = [
  {
    key: 'NPM_TOKEN',
    value: '***',
    isSecret: true,
    delivery: 'network',
    allowedHosts: ['registry.npmjs.org'],
  },
  {
    key: 'SENTRY_AUTH_TOKEN',
    value: '***',
    isSecret: true,
    delivery: 'network',
    allowedHosts: ['sentry.io', 'us.sentry.io'],
  },
];

function fixtureVars(state: FixtureState): readonly ProfileVarSource[] {
  return state === 'empty' ? [] : FIXTURE_SECRETS;
}

const save = () => Promise.resolve(true);
const remove = () => Promise.resolve(true);

/**
 * Development-only route for the design gate: profile network secrets in
 * happy, empty, add, replace and read-only states. The development fixture path
 * in `src/app/+native-intent.tsx` maps to it, and a release build refuses the
 * path outright.
 */
export default function ProfileNetworkSecretsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'happy';
  let initialEditor: NetworkSecretEditor | null = null;
  if (fixtureState === 'add') {
    initialEditor = { mode: 'add' };
  } else if (fixtureState === 'replace') {
    initialEditor = { mode: 'replace', key: 'NPM_TOKEN' };
  }

  return (
    <View className="flex-1 bg-background" style={{ paddingBottom: insets.bottom }}>
      <ScreenHeader title={t('profiles.networkSecrets.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ProfileNetworkSecretsSection
          profileId={`fixture-${fixtureState}`}
          vars={fixtureVars(fixtureState)}
          permission={fixtureState === 'readonly' ? 'read-only' : 'allowed'}
          isSaving={false}
          isDeleting={false}
          initialEditor={initialEditor}
          onSave={save}
          onDelete={remove}
        />
      </DetailScreenScrollView>
    </View>
  );
}
