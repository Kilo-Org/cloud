import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ByokKiloCreditsFallbackCardView } from '@/components/account/byok-kilo-credits-fallback-card';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'loading',
  'error',
  'enabled',
  'disabled',
  'read-only',
  'personal-enabled',
  'personal-disabled',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function resolveEnabled(fixtureState: FixtureState): boolean | undefined {
  if (
    fixtureState === 'enabled' ||
    fixtureState === 'read-only' ||
    fixtureState === 'personal-enabled'
  ) {
    return true;
  }
  if (fixtureState === 'disabled' || fixtureState === 'personal-disabled') {
    return false;
  }
  return undefined;
}

function isPersonal(fixtureState: FixtureState): boolean {
  return fixtureState === 'personal-enabled' || fixtureState === 'personal-disabled';
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: the BYOK fall-back-to-Kilo-credits
 * card in its loading, error, enabled, disabled, read-only and personal states.
 * The development fixture path in `src/app/+native-intent.tsx` maps to it, and
 * a release build refuses the path outright.
 */
export default function ByokKiloCreditsFallbackFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'enabled';
  const enabled = resolveEnabled(fixtureState);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profile.providerKeys.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ByokKiloCreditsFallbackCardView
          enabled={enabled}
          canEdit={fixtureState !== 'read-only'}
          isOrganization={!isPersonal(fixtureState)}
          loadFailed={fixtureState === 'error'}
          onRetry={fixtureState === 'error' ? noop : undefined}
          onChange={noop}
        />
      </DetailScreenScrollView>
    </View>
  );
}
