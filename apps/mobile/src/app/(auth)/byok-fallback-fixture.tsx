import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { ByokKiloCreditsFallbackCardView } from '@/components/account/byok-kilo-credits-fallback-card';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['enabled', 'disabled', 'read-only', 'loading', 'error'] as const;

type ByokFallbackFixtureState = (typeof FIXTURE_STATES)[number];

function isByokFallbackFixtureState(value: string | undefined): value is ByokFallbackFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function fixtureEnabled(state: ByokFallbackFixtureState): boolean | undefined {
  if (state === 'enabled' || state === 'read-only') {
    return true;
  }
  if (state === 'disabled') {
    return false;
  }
  return undefined;
}

/**
 * Development-only route for the design gate: the organization
 * fallback-to-Kilo-credits card in its enabled, disabled, read-only, loading
 * and error states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function ByokFallbackFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState = isByokFallbackFixtureState(state) ? state : 'enabled';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profile.providerKeys.title')} />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ByokKiloCreditsFallbackCardView
          enabled={fixtureEnabled(fixtureState)}
          canEdit={fixtureState !== 'read-only'}
          loadFailed={fixtureState === 'error'}
          isPending={fixtureState === 'loading'}
          onRetry={() => undefined}
        />
      </ScrollView>
    </View>
  );
}
