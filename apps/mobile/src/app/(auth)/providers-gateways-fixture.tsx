import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { GatewaySettingsSectionView } from '@/components/organization/providers-gateways-section';
import { ScreenHeader } from '@/components/screen-header';
import { type OrgGatewaySettings } from '@/lib/hooks/use-org-settings-queries';

const FIXTURE_STATES = [
  'enabled',
  'disabled',
  'saving',
  'read-only',
  'loading',
  'error',
  'unavailable',
] as const;

type ProvidersGatewaysFixtureState = (typeof FIXTURE_STATES)[number];

function isProvidersGatewaysFixtureState(
  value: string | undefined
): value is ProvidersGatewaysFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const AVAILABLE_SETTINGS: OrgGatewaySettings = {
  available: true,
  disable_openrouter: false,
  data_region: null,
  disable_new_models: false,
};

function fixtureSettings(state: ProvidersGatewaysFixtureState): OrgGatewaySettings | undefined {
  if (state === 'loading' || state === 'error') {
    return undefined;
  }
  if (state === 'unavailable') {
    return { ...AVAILABLE_SETTINGS, available: false };
  }
  if (state === 'disabled' || state === 'saving') {
    return { ...AVAILABLE_SETTINGS, disable_new_models: true };
  }
  return AVAILABLE_SETTINGS;
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: the organization Gateways tab
 * with the new-models policy switch in each state. The development fixture path
 * in `design-gate-fixture-route.ts` maps to it, and a release build refuses the
 * path outright.
 */
export default function ProvidersGatewaysFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: ProvidersGatewaysFixtureState = isProvidersGatewaysFixtureState(state)
    ? state
    : 'enabled';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.providersAndModels')} />
      <GatewaySettingsSectionView
        settings={fixtureSettings(fixtureState)}
        isError={fixtureState === 'error'}
        isFetching={false}
        canEdit={fixtureState !== 'read-only'}
        onRetry={noop}
        savingGatewaySettings={false}
        savingNewModels={fixtureState === 'saving'}
        onOpenRouterChange={noop}
        onNewModelsChange={noop}
        onDataRegionChange={noop}
      />
    </View>
  );
}
