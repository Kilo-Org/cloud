import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ProviderDetailsSheet } from '@/components/organization/provider-details-sheet';
import { ScreenHeader } from '@/components/screen-header';
import { type CatalogModel, type ModelRow } from '@/lib/organization/model-access';
import { type ProviderDetailsPayload } from '@/lib/organization/provider-details';

const FIXTURE_STATES = ['happy', 'byok-only', 'loading', 'empty', 'error'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_PROVIDER = {
  slug: 'anthropic',
  displayName: 'Anthropic',
  headquarters: 'US',
  byokOnly: false,
  noTraining: true,
  zdr: true,
  safetyRetention: false,
  models: [
    {
      modelId: 'anthropic/claude',
      variantId: 'anthropic/claude',
      modelName: 'Claude',
      description: '',
      author: 'Anthropic',
      inputModalities: ['text'],
      outputModalities: ['text'],
      promptPrice: '0',
      completionPrice: '0',
      noTraining: true,
      zdr: true,
      safetyRetention: false,
      openRouterRequired: false,
      inferenceRegions: ['us', 'eu'],
    },
  ],
} satisfies ProviderDetailsPayload['providers'][number];

const FIXTURE_CATALOG: readonly CatalogModel[] = [
  { id: 'anthropic/claude', name: 'Claude', inference_provider_ids: ['anthropic'] },
];

const FIXTURE_ROWS: readonly ModelRow[] = [{ id: 'anthropic/claude', name: 'Claude' }];

const FIXTURE_DRAFT = {
  providerAllowList: ['anthropic'],
  modelAllowList: ['anthropic/claude'],
};

const noop = () => undefined;

/**
 * Development-only route for the design gate: the provider details sheet in
 * its happy, BYOK-only, loading, empty and error states. The development
 * fixture path in `src/lib/design-gate-fixture-route.ts` maps to it, and a
 * release build refuses the path outright so the fixture is never reachable
 * while signed out.
 */
export default function OrgProviderDetailsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'happy';
  const provider = {
    ...FIXTURE_PROVIDER,
    byokOnly: fixtureState === 'byok-only',
    models: fixtureState === 'empty' ? [] : [...FIXTURE_PROVIDER.models],
  };
  const details: ProviderDetailsPayload | undefined =
    fixtureState === 'loading' || fixtureState === 'error' ? undefined : { providers: [provider] };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.providersAndModels')} />
      <ProviderDetailsSheet
        visible
        providerSlug="anthropic"
        providerName="Anthropic"
        details={details}
        catalog={fixtureState === 'empty' ? [] : FIXTURE_CATALOG}
        modelRows={fixtureState === 'empty' ? [] : FIXTURE_ROWS}
        draft={FIXTURE_DRAFT}
        onChange={noop}
        disabled={false}
        isPending={fixtureState === 'loading'}
        isError={fixtureState === 'error'}
        isFetching={fixtureState === 'loading'}
        onRetry={noop}
        onClose={noop}
      />
    </View>
  );
}
