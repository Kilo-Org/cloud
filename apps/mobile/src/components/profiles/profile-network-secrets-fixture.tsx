import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ProfileNetworkSecretsSection } from '@/components/profiles/profile-network-secrets-section';
import { type ProfileVarSource } from '@/components/profiles/profile-variables-model';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const PROFILE_NETWORK_SECRETS_FIXTURE_STATES = [
  'empty',
  'happy',
  'adding',
  'editing',
  'readonly',
] as const;

export type ProfileNetworkSecretsFixtureState =
  (typeof PROFILE_NETWORK_SECRETS_FIXTURE_STATES)[number];

export function isProfileNetworkSecretsFixtureState(
  value: string | undefined
): value is ProfileNetworkSecretsFixtureState {
  return (
    value !== undefined && PROFILE_NETWORK_SECRETS_FIXTURE_STATES.some(state => state === value)
  );
}

const FIXTURE_PROFILE_IDS = {
  empty: '00000000-0000-4000-8000-000000000001',
  happy: '00000000-0000-4000-8000-000000000002',
  adding: '00000000-0000-4000-8000-000000000003',
  editing: '00000000-0000-4000-8000-000000000004',
  readonly: '00000000-0000-4000-8000-000000000005',
} as const satisfies Record<ProfileNetworkSecretsFixtureState, string>;

const SENTRY_KEY = 'SENTRY_AUTH_TOKEN';

function fixtureEditingKey(state: ProfileNetworkSecretsFixtureState): string | null {
  if (state === 'adding') {
    return '';
  }
  if (state === 'editing') {
    return SENTRY_KEY;
  }
  return null;
}

const HAPPY_VARS: readonly ProfileVarSource[] = [
  {
    key: SENTRY_KEY,
    value: '***',
    isSecret: true,
    delivery: 'network',
    allowedHosts: ['sentry.io', 'us.sentry.io'],
  },
  {
    key: 'NPM_TOKEN',
    value: '***',
    isSecret: true,
    delivery: 'network',
    allowedHosts: ['registry.npmjs.org'],
  },
];

/**
 * The saved rows each state demonstrates. The add state starts with no rows and
 * the edit state keeps only the row being replaced so the form fits a compact
 * viewport without scrolling past the fold.
 */
function fixtureVars(state: ProfileNetworkSecretsFixtureState): readonly ProfileVarSource[] {
  if (state === 'empty' || state === 'adding') {
    return [];
  }
  if (state === 'editing') {
    return HAPPY_VARS.slice(0, 1);
  }
  return HAPPY_VARS;
}

const fixtureSetVar = () => Promise.resolve({ success: true });
const fixtureDeleteVar = () => Promise.resolve({ success: true });

/**
 * Development-only renderer for the profile Variables screen's Network secrets
 * section in each design-gate state, against fixed rows and no backend.
 */
export function ProfileNetworkSecretsFixture({
  state,
}: Readonly<{ state: ProfileNetworkSecretsFixtureState }>) {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profiles.variablesTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ProfileNetworkSecretsSection
          profileId={FIXTURE_PROFILE_IDS[state]}
          vars={fixtureVars(state)}
          permission={state === 'readonly' ? 'read-only' : 'allowed'}
          setVar={{ mutateAsync: fixtureSetVar, isPending: false }}
          deleteVar={{ mutateAsync: fixtureDeleteVar, isPending: false }}
          initialEditingKey={fixtureEditingKey(state)}
        />
      </DetailScreenScrollView>
    </View>
  );
}
