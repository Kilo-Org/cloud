/* eslint-disable max-lines -- policy aggregation, filter matching and badge helpers share one pure suite */
import { describe, expect, it } from 'vitest';

import {
  activeProviderFilterCount,
  availableHeadquartersOptions,
  buildProviderMetadata,
  clearProviderFilters,
  countryDisplayName,
  hasActiveProviderFilters,
  matchesProviderFilters,
  narrowProviderMetadata,
  NO_PROVIDER_FILTERS,
  type ProviderDetail,
  providerPolicyBadgeLabelKey,
  providerPolicyBadges,
  toggleHeadquartersFilter,
} from '@/lib/organization/provider-filters';

type OfferingInput = Readonly<{
  modelId: string;
  noTraining?: boolean;
  zdr?: boolean;
  safetyRetention?: boolean;
}>;

function offering({
  modelId,
  noTraining = true,
  zdr = true,
  safetyRetention = false,
}: OfferingInput): ProviderDetail['models'][number] {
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
    noTraining,
    zdr,
    safetyRetention,
    openRouterRequired: false,
    inferenceRegions: [],
  };
}

function provider(overrides: Partial<ProviderDetail> & { slug: string }): ProviderDetail {
  return {
    slug: overrides.slug,
    displayName: overrides.displayName ?? overrides.slug,
    ...(overrides.headquarters === undefined ? {} : { headquarters: overrides.headquarters }),
    byokOnly: overrides.byokOnly ?? false,
    noTraining: overrides.noTraining ?? true,
    zdr: overrides.zdr ?? true,
    safetyRetention: overrides.safetyRetention ?? false,
    models: overrides.models ?? [offering({ modelId: `${overrides.slug}/model` })],
  };
}

describe('buildProviderMetadata', () => {
  const anthropic = provider({
    slug: 'Anthropic',
    headquarters: ' us ',
    byokOnly: true,
    models: [
      offering({
        modelId: 'anthropic/claude',
        noTraining: true,
        zdr: true,
        safetyRetention: false,
      }),
      offering({
        modelId: 'anthropic/opus',
        noTraining: false,
        zdr: true,
        safetyRetention: true,
      }),
    ],
  });

  it('aggregates every offering when no enabled model set narrows the provider', () => {
    const summary = buildProviderMetadata([anthropic]).get('anthropic');

    expect(summary).toEqual({
      noTraining: false,
      zdr: true,
      safetyRetention: true,
      headquarters: 'US',
      byokOnly: true,
    });
  });

  it('requires every covered offering for no-training and ZDR, and any for safety retention', () => {
    expect(
      buildProviderMetadata([anthropic], new Set(['anthropic/claude'])).get('anthropic')
    ).toMatchObject({
      noTraining: true,
      zdr: true,
      safetyRetention: false,
    });
    expect(
      buildProviderMetadata([anthropic], new Set(['anthropic/opus'])).get('anthropic')
    ).toMatchObject({
      noTraining: false,
      zdr: true,
      safetyRetention: true,
    });
  });

  it('reports no protection when the enabled set covers none of the provider offerings', () => {
    expect(
      buildProviderMetadata([anthropic], new Set(['openai/gpt'])).get('anthropic')
    ).toMatchObject({
      noTraining: false,
      zdr: false,
      safetyRetention: false,
    });
  });

  it('normalizes variant model ids in the enabled set before matching', () => {
    expect(
      buildProviderMetadata([anthropic], new Set(['anthropic/opus:free'])).get('anthropic')
    ).toMatchObject({
      noTraining: false,
      safetyRetention: true,
    });
  });
});

describe('narrowProviderMetadata', () => {
  const detail = provider({ slug: 'openai', headquarters: 'US' });

  it('keeps loading and error states as they are', () => {
    expect(narrowProviderMetadata({ status: 'loading' })).toEqual({ status: 'loading' });
    expect(narrowProviderMetadata({ status: 'error' })).toEqual({ status: 'error' });
  });

  it('builds the slug map for a ready state', () => {
    const state = narrowProviderMetadata({ status: 'ready', providers: [detail] });

    expect(state.status).toBe('ready');
    if (state.status === 'ready') {
      expect(state.bySlug.get('openai')).toMatchObject({
        noTraining: true,
        zdr: true,
        headquarters: 'US',
      });
    }
  });
});

describe('matchesProviderFilters', () => {
  const usProvider = {
    noTraining: true,
    zdr: false,
    headquarters: 'US',
  };
  const germanyProvider = {
    noTraining: false,
    zdr: true,
    headquarters: 'DE',
  };
  const unknownProvider = {
    noTraining: false,
    zdr: false,
    headquarters: undefined,
  };

  it('matches missing metadata only when every filter is unfiltered', () => {
    expect(matchesProviderFilters(undefined, NO_PROVIDER_FILTERS, [])).toBe(true);
    expect(
      matchesProviderFilters(undefined, { ...NO_PROVIDER_FILTERS, noTraining: 'yes' }, [])
    ).toBe(false);
    expect(matchesProviderFilters(undefined, { ...NO_PROVIDER_FILTERS, zdr: 'no' }, [])).toBe(
      false
    );
    expect(matchesProviderFilters(undefined, NO_PROVIDER_FILTERS, ['US'])).toBe(false);
  });

  it('matches known policy values against all, yes and no filters', () => {
    expect(matchesProviderFilters(usProvider, NO_PROVIDER_FILTERS, [])).toBe(true);
    expect(matchesProviderFilters(usProvider, { noTraining: 'yes', zdr: 'all' }, [])).toBe(true);
    expect(matchesProviderFilters(usProvider, { noTraining: 'no', zdr: 'all' }, [])).toBe(false);
    expect(matchesProviderFilters(usProvider, { noTraining: 'all', zdr: 'no' }, [])).toBe(true);
    expect(matchesProviderFilters(germanyProvider, { noTraining: 'all', zdr: 'yes' }, [])).toBe(
      true
    );
  });

  it('requires a known headquarters for a non-empty location selection', () => {
    expect(matchesProviderFilters(usProvider, NO_PROVIDER_FILTERS, ['US'])).toBe(true);
    expect(matchesProviderFilters(usProvider, NO_PROVIDER_FILTERS, ['us'])).toBe(true);
    expect(matchesProviderFilters(usProvider, NO_PROVIDER_FILTERS, ['DE'])).toBe(false);
    expect(matchesProviderFilters(unknownProvider, NO_PROVIDER_FILTERS, ['US'])).toBe(false);
    expect(matchesProviderFilters(unknownProvider, NO_PROVIDER_FILTERS, [])).toBe(true);
  });

  it('matches a provider only when policy and location both agree', () => {
    expect(matchesProviderFilters(usProvider, { noTraining: 'yes', zdr: 'no' }, ['US'])).toBe(true);
    expect(matchesProviderFilters(usProvider, { noTraining: 'yes', zdr: 'no' }, ['DE'])).toBe(
      false
    );
    expect(matchesProviderFilters(usProvider, { noTraining: 'yes', zdr: 'yes' }, ['US'])).toBe(
      false
    );
  });
});

describe('provider filter state helpers', () => {
  it('looks up static country names and falls back to the code', () => {
    expect(countryDisplayName('US')).toBe('United States');
    expect(countryDisplayName('de')).toBe('Germany');
    expect(countryDisplayName('ZZ')).toBe('ZZ');
  });

  it('localizes known country names in the requested language', () => {
    expect(countryDisplayName('US', 'de')).toBe('Vereinigte Staaten');
  });

  it('lists distinct headquarters options sorted by display name', () => {
    const options = availableHeadquartersOptions([
      { headquarters: 'US' },
      { headquarters: 'DE' },
      { headquarters: 'us' },
      { headquarters: 'JP' },
      undefined,
      {},
    ]);

    expect(options).toEqual(['DE', 'JP', 'US']);
  });

  it('toggles locations without duplicates and normalizes the code', () => {
    expect(toggleHeadquartersFilter([], 'us')).toEqual(['US']);
    expect(toggleHeadquartersFilter(['US'], 'DE')).toEqual(['US', 'DE']);
    expect(toggleHeadquartersFilter(['US', 'DE'], 'us')).toEqual(['DE']);
  });

  it('tracks active filters and clears both policies and locations', () => {
    expect(hasActiveProviderFilters(NO_PROVIDER_FILTERS, [])).toBe(false);
    expect(activeProviderFilterCount(NO_PROVIDER_FILTERS, [])).toBe(0);
    expect(activeProviderFilterCount({ noTraining: 'yes', zdr: 'no' }, ['US', 'DE'])).toBe(4);
    expect(hasActiveProviderFilters({ noTraining: 'yes', zdr: 'all' }, [])).toBe(true);
    expect(hasActiveProviderFilters(NO_PROVIDER_FILTERS, ['US'])).toBe(true);
    expect(clearProviderFilters()).toEqual({
      filters: NO_PROVIDER_FILTERS,
      headquarters: [],
    });
  });
});

describe('providerPolicyBadges', () => {
  it('returns no badges for missing or unhelpful metadata', () => {
    expect(providerPolicyBadges(undefined)).toEqual([]);
    expect(
      providerPolicyBadges({
        noTraining: false,
        zdr: false,
        safetyRetention: false,
        byokOnly: false,
      })
    ).toEqual([]);
  });

  it('omits No training when ZDR or Safety only is shown', () => {
    expect(
      providerPolicyBadges({
        noTraining: true,
        zdr: true,
        safetyRetention: false,
        byokOnly: false,
      })
    ).toEqual(['zdr']);
    expect(
      providerPolicyBadges({
        noTraining: true,
        zdr: true,
        safetyRetention: true,
        byokOnly: false,
      })
    ).toEqual(['safetyOnly']);
    expect(
      providerPolicyBadges({
        noTraining: true,
        zdr: false,
        safetyRetention: true,
        byokOnly: false,
      })
    ).toEqual(['noTraining']);
  });

  it('adds the BYOK badge and exposes each badge copy key', () => {
    expect(
      providerPolicyBadges({
        noTraining: true,
        zdr: false,
        safetyRetention: false,
        byokOnly: true,
      })
    ).toEqual(['noTraining', 'byokRequired']);
    expect(providerPolicyBadgeLabelKey('safetyOnly')).toBe(
      'organizationModelAccess.providerBadgeSafetyOnly'
    );
    expect(providerPolicyBadgeLabelKey('byokRequired')).toBe(
      'organizationModelAccess.providerBadgeByokRequired'
    );
  });
});
