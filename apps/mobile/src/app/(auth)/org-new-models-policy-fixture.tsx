import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { GatewaySettingsSectionView } from '@/components/organization/providers-gateways-section';
import { ScreenHeader } from '@/components/screen-header';
import { type OrgGatewaySettings } from '@/lib/hooks/use-org-settings-queries';

const FIXTURE_STATES = [
  'enabled',
  'disabled',
  'read-only',
  'loading',
  'error',
  'unavailable',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const AVAILABLE_SETTINGS: OrgGatewaySettings = {
  available: true,
  disable_openrouter: false,
  data_region: null,
  disable_new_models: false,
};

const UNAVAILABLE_SETTINGS: OrgGatewaySettings = {
  ...AVAILABLE_SETTINGS,
  available: false,
};

function settingsFor(state: FixtureState): OrgGatewaySettings | undefined {
  if (state === 'loading' || state === 'error') {
    return undefined;
  }
  if (state === 'unavailable') {
    return UNAVAILABLE_SETTINGS;
  }
  return { ...AVAILABLE_SETTINGS, disable_new_models: state === 'disabled' };
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: the organization's new-models
 * default policy in its enabled, disabled, read-only, loading, error and
 * unavailable states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright.
 */
export default function OrgNewModelsPolicyFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'enabled';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.providersAndModels')} />
      <GatewaySettingsSectionView
        settings={settingsFor(fixtureState)}
        isError={fixtureState === 'error'}
        isFetching={false}
        canEdit={fixtureState !== 'read-only'}
        onRetry={noop}
        onToggleNewModels={noop}
        onToggleOpenRouter={noop}
        onSelectRegion={noop}
      />
    </View>
  );
}
