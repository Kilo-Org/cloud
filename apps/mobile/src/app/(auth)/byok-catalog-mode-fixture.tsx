import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { type ProviderKey, ProviderKeyRow } from '@/components/account/provider-key-row';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'off',
  'on',
  'org-off',
  'org-on',
  'read-only',
  'pending',
  'unsupported',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function isOrganizationFixture(state: FixtureState): boolean {
  return state === 'org-off' || state === 'org-on' || state === 'read-only';
}

function fixtureProviderKey(state: FixtureState): ProviderKey {
  const servesCatalog =
    state === 'on' || state === 'org-on' || state === 'read-only' || state === 'pending';
  const supportsCatalog = state !== 'unsupported';
  return {
    id: '00000000-0000-4000-8000-000000000001',
    provider_id: 'openai',
    provider_name: 'OpenAI API',
    management_source: 'user',
    is_enabled: true,
    serve_catalog_models: servesCatalog,
    supports_catalog_mode: supportsCatalog,
    can_change_catalog_mode: state !== 'read-only' && state !== 'unsupported',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    created_by: '00000000-0000-4000-8000-000000000002',
    private_provider: null,
  };
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: the BYOK catalog-mode control
 * in its personal, organization, read-only and pending states, plus a key
 * whose provider has no catalog mode. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the
 * path outright.
 */
export default function ByokCatalogModeFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'off';
  const providerKey = fixtureProviderKey(fixtureState);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profile.providerKeys.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <ProviderKeyRow
          providerKey={providerKey}
          testing={false}
          toggling={false}
          deleting={false}
          catalogModePending={fixtureState === 'pending'}
          canEdit
          isOrganization={isOrganizationFixture(fixtureState)}
          onTest={noop}
          onToggle={noop}
          onToggleCatalogMode={noop}
          onEdit={noop}
          onDelete={noop}
        />
      </DetailScreenScrollView>
    </View>
  );
}
