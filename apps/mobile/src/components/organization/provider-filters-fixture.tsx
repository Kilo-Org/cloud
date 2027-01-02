/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ProviderAllowList } from '@/components/organization/model-access-lists';
import { ScreenHeader } from '@/components/screen-header';
import { type ModelAccessDraft } from '@/lib/organization/model-access';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';
import {
  NO_PROVIDER_FILTERS,
  type ProviderFilters,
  type ProviderMetadataState,
  type ProviderPolicySummary,
} from '@/lib/organization/provider-filters';

const STATES = ['happy', 'empty', 'sheet-happy', 'sheet-loading', 'sheet-error'] as const;
type FixtureState = (typeof STATES)[number];

const PROVIDERS = ['anthropic', 'openrouter', 'byok-provider'] as const;
const PROVIDER_NAMES = {
  anthropic: 'Anthropic',
  openrouter: 'OpenRouter Gateway',
  'byok-provider': 'BYOK Provider',
} satisfies Record<string, string>;
const INITIAL_DRAFT: ModelAccessDraft = {
  providerAllowList: [...PROVIDERS],
  modelAllowList: [],
};
const METADATA_BY_SLUG: ReadonlyMap<string, ProviderPolicySummary> = new Map([
  [
    'anthropic',
    {
      noTraining: true,
      zdr: true,
      safetyRetention: false,
      headquarters: 'US',
      byokOnly: false,
    },
  ],
  [
    'openrouter',
    {
      noTraining: true,
      zdr: false,
      safetyRetention: false,
      headquarters: 'DE',
      byokOnly: false,
    },
  ],
  [
    'byok-provider',
    {
      noTraining: false,
      zdr: false,
      safetyRetention: false,
      headquarters: 'CH',
      byokOnly: true,
    },
  ],
]);
const READY_METADATA: ProviderMetadataState = {
  status: 'ready',
  bySlug: METADATA_BY_SLUG,
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureMetadata(active: FixtureState): ProviderMetadataState {
  if (active === 'sheet-loading') {
    return { status: 'loading' };
  }
  if (active === 'sheet-error') {
    return { status: 'error' };
  }
  return READY_METADATA;
}

function fixtureFilters(active: FixtureState): ProviderFilters {
  if (active === 'empty') {
    return { ...NO_PROVIDER_FILTERS, noTraining: 'yes' };
  }
  if (active === 'happy' || active === 'sheet-happy') {
    return { ...NO_PROVIDER_FILTERS, noTraining: 'yes' };
  }
  return NO_PROVIDER_FILTERS;
}

function fixtureHeadquarters(active: FixtureState): readonly string[] {
  if (active === 'empty') {
    return ['JP'];
  }
  if (active === 'happy' || active === 'sheet-happy') {
    return ['US'];
  }
  return [];
}

/**
 * Development-only renderer for the organization Providers allow-list filters.
 * Each design-gate link selects one static state (`happy`, `empty`,
 * `sheet-happy`, `sheet-loading`, `sheet-error`) without touching a backend.
 */
export function ProviderFiltersFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const [draft, setDraft] = useState<ModelAccessDraft>(INITIAL_DRAFT);
  const metadata = fixtureMetadata(active);
  return (
    <TabBarLabelContext.Provider value={null}>
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('organization.settingsOnWeb.providersAndModels')} />
        <ProviderAllowList
          providers={PROVIDERS}
          names={PROVIDER_NAMES}
          draft={draft}
          onChange={setDraft}
          disabled={false}
          metadata={metadata}
          metadataIsFetching={active === 'sheet-loading'}
          onRetryMetadata={() => undefined}
          initialFilters={fixtureFilters(active)}
          initialHeadquarters={fixtureHeadquarters(active)}
          initialFilterSheetVisible={active.startsWith('sheet-')}
        />
      </View>
    </TabBarLabelContext.Provider>
  );
}
