import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { type ProviderKey, ProviderKeyRow } from '@/components/account/provider-key-row';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['personal', 'org-read-only', 'org-billing-manager', 'single'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_KEY_IDS = [
  '00000000-0000-4000-8000-000000000001',
  '00000000-0000-4000-8000-000000000002',
] as const;
const FIXTURE_USER_ID = '00000000-0000-4000-8000-000000000003';

function fixtureProviderKeys(fixtureState: FixtureState): ProviderKey[] {
  const providers =
    fixtureState === 'single'
      ? [{ id: FIXTURE_KEY_IDS[0], provider_id: 'anthropic', provider_name: 'Anthropic' }]
      : [
          { id: FIXTURE_KEY_IDS[0], provider_id: 'anthropic', provider_name: 'Anthropic' },
          { id: FIXTURE_KEY_IDS[1], provider_id: 'groq', provider_name: 'Groq' },
        ];
  const canChangeCatalogMode = fixtureState === 'personal' || fixtureState === 'single';
  return providers.map(provider => ({
    id: provider.id,
    provider_id: provider.provider_id,
    provider_name: provider.provider_name,
    management_source: 'user',
    is_enabled: true,
    serve_catalog_models: false,
    supports_catalog_mode: true,
    can_change_catalog_mode: canChangeCatalogMode,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    created_by: FIXTURE_USER_ID,
    private_provider: null,
  }));
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: provider key priority controls in
 * personal, organization read-only and single-key states. The development
 * fixture path in `+native-intent.tsx` maps to it, and a release build refuses
 * the path outright.
 */
export default function ByokPriorityFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'personal';
  const canEdit = fixtureState !== 'org-read-only';
  const canReorder = fixtureState === 'personal' || fixtureState === 'single';
  const providerKeys = fixtureProviderKeys(fixtureState);

  return (
    <View className="flex-1 bg-background" style={{ paddingBottom: insets.bottom }}>
      <ScreenHeader title={t('profile.providerKeys.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {canEdit ? null : <Text variant="muted">{t('profile.providerKeys.viewOnly')}</Text>}
        <View className="gap-3">
          {providerKeys.map((providerKey, index) => (
            <ProviderKeyRow
              key={providerKey.id}
              providerKey={providerKey}
              testing={false}
              toggling={false}
              deleting={false}
              changingCatalogMode={false}
              canEdit={canEdit}
              canReorder={canReorder}
              priorityPosition={index + 1}
              priorityCount={providerKeys.length}
              onTest={noop}
              onToggle={noop}
              onEdit={noop}
              onDelete={noop}
              onSetCatalogMode={noop}
              onMoveUp={noop}
              onMoveDown={noop}
            />
          ))}
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
