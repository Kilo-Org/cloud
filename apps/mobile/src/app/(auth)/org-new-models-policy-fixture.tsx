import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { GatewaySettingsSectionView } from '@/components/organization/providers-gateways-section';
import { ScreenHeader } from '@/components/screen-header';

const FIXTURE_STATES = ['loading', 'empty', 'error', 'enabled', 'disabled', 'read-only'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: the Providers & Models Gateways
 * tab's Enable new models by default policy in its loading, empty, error,
 * enabled, disabled and read-only states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the
 * path outright.
 */
export default function OrgNewModelsPolicyFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'enabled';
  const settings =
    fixtureState === 'loading' || fixtureState === 'error'
      ? undefined
      : {
          available: fixtureState !== 'empty',
          disable_openrouter: false,
          data_region: null,
          disable_new_models: fixtureState === 'disabled',
        };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organizationModelAccess.tabGateways')} />
      <GatewaySettingsSectionView
        settings={settings}
        isError={fixtureState === 'error'}
        isFetching={fixtureState === 'loading'}
        canEdit={fixtureState !== 'read-only'}
        onRetry={noop}
        onToggleNewModels={noop}
        onToggleOpenRouter={noop}
        onSelectRegion={noop}
      />
    </View>
  );
}
