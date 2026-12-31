/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  ProviderFilterSheet,
  type ProviderFilterSheetDataState,
} from '@/components/organization/provider-filter-sheet';
import { ProviderAllowListView } from '@/components/organization/model-access-lists';
import { ProviderDataNotice } from '@/components/organization/provider-data-notice';
import { ScreenHeader } from '@/components/screen-header';
import {
  headquartersOptions,
  type ModelProviderDetails,
  NO_PROVIDER_FILTERS,
  type ProviderFiltersState,
} from '@/lib/organization/provider-filters';
import { type ModelAccessDraft } from '@/lib/organization/model-access';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';

const FIXTURE_STATES = [
  'happy',
  'filtered',
  'sheet-happy',
  'sheet-loading',
  'sheet-error',
  'empty',
] as const;

type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_PROVIDERS = ['alpha', 'beta', 'gamma'] as const;
const FIXTURE_NAMES = {
  alpha: 'Alpha Provider',
  beta: 'Beta Provider',
  gamma: 'Gamma Provider',
} satisfies Record<(typeof FIXTURE_PROVIDERS)[number], string>;

const FIXTURE_DRAFT: ModelAccessDraft = {
  providerAllowList: ['alpha', 'beta'],
  modelAllowList: ['alpha/one', 'alpha/two', 'beta/one', 'gamma/one'],
};

type FixtureProviderModel = ModelProviderDetails['providers'][number]['models'][number];

function fixtureModel(
  modelId: string,
  policy: { noTraining: boolean; zdr: boolean }
): FixtureProviderModel {
  return {
    modelId,
    variantId: modelId,
    modelName: modelId,
    description: '',
    author: 'fixture',
    inputModalities: ['text'],
    outputModalities: ['text'],
    promptPrice: '0',
    completionPrice: '0',
    noTraining: policy.noTraining,
    zdr: policy.zdr,
    safetyRetention: false,
    openRouterRequired: false,
    inferenceRegions: [],
  };
}

const FIXTURE_DETAILS: ModelProviderDetails = {
  providers: [
    {
      slug: 'alpha',
      displayName: 'Alpha Provider',
      headquarters: 'US',
      byokOnly: false,
      noTraining: true,
      zdr: true,
      safetyRetention: false,
      models: [
        fixtureModel('alpha/one', { noTraining: true, zdr: true }),
        fixtureModel('alpha/two', { noTraining: true, zdr: true }),
      ],
    },
    {
      slug: 'beta',
      displayName: 'Beta Provider',
      headquarters: 'DE',
      byokOnly: false,
      noTraining: false,
      zdr: false,
      safetyRetention: false,
      models: [fixtureModel('beta/one', { noTraining: false, zdr: false })],
    },
    {
      slug: 'gamma',
      displayName: 'Gamma Provider',
      headquarters: 'US',
      byokOnly: false,
      noTraining: true,
      zdr: true,
      safetyRetention: false,
      models: [fixtureModel('gamma/one', { noTraining: true, zdr: true })],
    },
  ],
};

const FILTERED_STATE: ProviderFiltersState = {
  enabledOnly: true,
  noTraining: 'yes',
  zdr: 'yes',
  headquarters: ['US'],
};

/**
 * Development-only route for the design gate: the organization Providers tab
 * list and filter sheet in their happy, filtered, loading, error and empty
 * states. A release build refuses the path outright.
 */
export default function OrgProviderFiltersFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'happy';
  return <OrgProviderFiltersFixture key={fixtureState} fixtureState={fixtureState} />;
}

function OrgProviderFiltersFixture({ fixtureState }: Readonly<{ fixtureState: FixtureState }>) {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();
  const [draft, setDraft] = useState<ModelAccessDraft>(FIXTURE_DRAFT);
  const [filters, setFilters] = useState<ProviderFiltersState>(() =>
    fixtureState === 'filtered' || fixtureState === 'sheet-happy'
      ? FILTERED_STATE
      : NO_PROVIDER_FILTERS
  );
  const noop = () => undefined;
  const title = t('organization.settingsOnWeb.providersAndModels');

  if (
    fixtureState === 'sheet-happy' ||
    fixtureState === 'sheet-loading' ||
    fixtureState === 'sheet-error'
  ) {
    const sheetState: ProviderFilterSheetDataState = (() => {
      if (fixtureState === 'sheet-loading') {
        return { status: 'loading' };
      }
      if (fixtureState === 'sheet-error') {
        return { status: 'error', isFetching: false, onRetry: noop };
      }
      return {
        status: 'ready',
        headquartersOptions: headquartersOptions(FIXTURE_DETAILS),
      };
    })();
    return (
      <TabBarLabelContext value={null}>
        <View className="flex-1 bg-background">
          <ScreenHeader title={title} />
          <ProviderFilterSheet
            visible
            onClose={noop}
            filters={filters}
            onFiltersChange={setFilters}
            state={sheetState}
          />
        </View>
      </TabBarLabelContext>
    );
  }

  if (fixtureState === 'empty') {
    return (
      <TabBarLabelContext value={null}>
        <View className="flex-1 bg-background">
          <ScreenHeader title={title} />
          <View style={sideInsetStyle}>
            <View className="px-4 pt-3">
              <ProviderDataNotice
                message={t('organizationModelAccess.providersUnavailable')}
                retrying={false}
                onRetry={noop}
              />
            </View>
          </View>
        </View>
      </TabBarLabelContext>
    );
  }

  return (
    <TabBarLabelContext value={null}>
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} />
        <View className="flex-1">
          <ProviderAllowListView
            providers={FIXTURE_PROVIDERS}
            names={FIXTURE_NAMES}
            draft={draft}
            onChange={setDraft}
            disabled={false}
            providerDetails={FIXTURE_DETAILS}
            filters={filters}
            onFiltersChange={setFilters}
          />
        </View>
      </View>
    </TabBarLabelContext>
  );
}
