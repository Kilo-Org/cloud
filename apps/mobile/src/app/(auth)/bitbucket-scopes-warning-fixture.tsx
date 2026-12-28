import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { BitbucketAdditionalPermissionsWarning } from '@/components/code-reviewer/bitbucket-additional-permissions-warning';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['manager', 'read-only'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const UNEXPECTED_SCOPES = ['pipeline:write', 'repository:admin'] as const;

/**
 * Development-only route for the design gate: the Bitbucket workspace token
 * warning in its manager and read-only states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright.
 */
export default function BitbucketScopesWarningFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'manager';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.repoPicker.platformBitbucket')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <BitbucketAdditionalPermissionsWarning
          scopes={UNEXPECTED_SCOPES}
          canManage={fixtureState === 'manager'}
          scope="org-fixture"
        />
      </DetailScreenScrollView>
    </View>
  );
}
