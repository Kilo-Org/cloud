import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { type ProviderKey, ProviderKeyRow } from '@/components/account/provider-key-row';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['off', 'on', 'org-off', 'org-on', 'org-read-only'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_KEY_ID = '00000000-0000-4000-8000-000000000001';
const FIXTURE_USER_ID = '00000000-0000-4000-8000-000000000002';

function fixtureProviderKey(fixtureState: FixtureState): ProviderKey {
  const serveCatalogModels = fixtureState === 'on' || fixtureState === 'org-on';
  const canChangeCatalogMode = fixtureState !== 'org-read-only';
  return {
    id: FIXTURE_KEY_ID,
    provider_id: 'anthropic',
    provider_name: 'Anthropic',
    management_source: 'user',
    is_enabled: true,
    serve_catalog_models: serveCatalogModels,
    supports_catalog_mode: true,
    can_change_catalog_mode: canChangeCatalogMode,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    created_by: FIXTURE_USER_ID,
    private_provider: null,
  };
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: one provider key row in each
 * catalog mode state (personal off/on, organization off/on and organization
 * read-only). The development fixture path in `design-gate-fixture-route.ts`
 * maps to it, and a release build refuses the path outright.
 */
export default function ByokCatalogModeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'off';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profile.providerKeys.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ProviderKeyRow
          providerKey={fixtureProviderKey(fixtureState)}
          testing={false}
          toggling={false}
          deleting={false}
          changingCatalogMode={false}
          canEdit
          canReorder
          onTest={noop}
          onToggle={noop}
          onEdit={noop}
          onDelete={noop}
          onSetCatalogMode={noop}
        />
      </DetailScreenScrollView>
    </View>
  );
}
