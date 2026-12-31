import { describe, expect, it } from 'vitest';

import {
  activeProviderFilterCount,
  countryLabel,
  hasActiveProviderFilters,
  headquartersOptions,
  matchesProviderFilters,
  type ModelProviderDetails,
  NO_PROVIDER_FILTERS,
  providerFilterRow,
  providerPolicySummaries,
} from './provider-filters';

type Provider = ModelProviderDetails['providers'][number];
type ProviderModel = Provider['models'][number];

function model(modelId: string, policy: { noTraining: boolean; zdr: boolean }): ProviderModel {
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

function provider(slug: string, models: readonly ProviderModel[], headquarters?: string): Provider {
  return {
    slug,
    displayName: slug,
    ...(headquarters === undefined ? {} : { headquarters }),
    byokOnly: false,
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    models: [...models],
  };
}

const DETAILS: ModelProviderDetails = {
  providers: [
    provider(
      'alpha',
      [
        model('alpha/one', { noTraining: true, zdr: true }),
        model('alpha/two:free', { noTraining: false, zdr: true }),
      ],
      'us'
    ),
    provider('beta', [model('beta/one', { noTraining: false, zdr: false })], 'DE'),
    provider('gamma', [], 'US'),
  ],
};

describe('providerPolicySummaries', () => {
  it('narrows the policy to the organization enabled model ids', () => {
    const summaries = providerPolicySummaries(DETAILS, ['alpha/one', 'beta/one']);

    expect(summaries.get('alpha')).toEqual({
      noTraining: true,
      zdr: true,
      headquarters: 'US',
    });
    // Only beta/one is enabled, so its false protections win even though the
    // server-level provider summary covers every offering.
    expect(summaries.get('beta')).toEqual({
      noTraining: false,
      zdr: false,
      headquarters: 'DE',
    });
    // No covered offering reports no protection, matching web buildProviderRows.
    expect(summaries.get('gamma')).toEqual({ noTraining: false, zdr: false, headquarters: 'US' });
  });

  it('requires every covered offering to report the protection', () => {
    const summaries = providerPolicySummaries(DETAILS, ['alpha/one', 'alpha/two']);

    expect(summaries.get('alpha')).toMatchObject({ noTraining: false, zdr: true });
  });

  it('normalizes variant suffixes in both the enabled list and the catalog ids', () => {
    const summaries = providerPolicySummaries(DETAILS, ['alpha/two:free']);

    expect(summaries.get('alpha')).toMatchObject({ noTraining: false, zdr: true });
  });

  it('omits every provider when the snapshot is unavailable', () => {
    expect(providerPolicySummaries(undefined, ['alpha/one']).size).toBe(0);
  });
});

describe('matchesProviderFilters', () => {
  const enabledRow = providerFilterRow({
    enabled: true,
    summary: { noTraining: true, zdr: false, headquarters: 'US' },
  });
  const unknownRow = providerFilterRow({ enabled: true });

  it('keeps unknown policy and location values matching only all', () => {
    expect(matchesProviderFilters(unknownRow, NO_PROVIDER_FILTERS)).toBe(true);
    expect(matchesProviderFilters(unknownRow, { ...NO_PROVIDER_FILTERS, noTraining: 'yes' })).toBe(
      false
    );
    expect(matchesProviderFilters(unknownRow, { ...NO_PROVIDER_FILTERS, noTraining: 'no' })).toBe(
      false
    );
    expect(matchesProviderFilters(unknownRow, { ...NO_PROVIDER_FILTERS, zdr: 'yes' })).toBe(false);
    expect(matchesProviderFilters(unknownRow, { ...NO_PROVIDER_FILTERS, zdr: 'no' })).toBe(false);
    expect(
      matchesProviderFilters(unknownRow, { ...NO_PROVIDER_FILTERS, headquarters: ['US'] })
    ).toBe(false);
  });

  it('matches reported and not-guaranteed policies on known values', () => {
    expect(matchesProviderFilters(enabledRow, { ...NO_PROVIDER_FILTERS, noTraining: 'yes' })).toBe(
      true
    );
    expect(matchesProviderFilters(enabledRow, { ...NO_PROVIDER_FILTERS, noTraining: 'no' })).toBe(
      false
    );
    expect(matchesProviderFilters(enabledRow, { ...NO_PROVIDER_FILTERS, zdr: 'no' })).toBe(true);
    expect(matchesProviderFilters(enabledRow, { ...NO_PROVIDER_FILTERS, zdr: 'yes' })).toBe(false);
  });

  it('matches headquarters by normalized country code', () => {
    expect(
      matchesProviderFilters(enabledRow, { ...NO_PROVIDER_FILTERS, headquarters: ['us'] })
    ).toBe(true);
    expect(
      matchesProviderFilters(enabledRow, { ...NO_PROVIDER_FILTERS, headquarters: ['DE'] })
    ).toBe(false);
  });

  it('filters enabled-only strictly on the draft provider list', () => {
    const disabledRow = providerFilterRow({
      enabled: false,
      summary: { noTraining: true, zdr: true },
    });
    const filters = { ...NO_PROVIDER_FILTERS, enabledOnly: true };

    expect(matchesProviderFilters(enabledRow, filters)).toBe(true);
    expect(matchesProviderFilters(disabledRow, filters)).toBe(false);
  });
});

describe('headquartersOptions', () => {
  it('collects normalized unique country codes sorted by display name', () => {
    expect(headquartersOptions(DETAILS)).toEqual(['DE', 'US']);
  });

  it('is empty when the snapshot is unavailable', () => {
    expect(headquartersOptions(undefined)).toEqual([]);
  });

  it('keeps unknown headquarters values verbatim', () => {
    const details: ModelProviderDetails = {
      providers: [provider('alpha', [], 'Unknown'), provider('beta', [], 'us')],
    };

    expect(headquartersOptions(details)).toEqual(['US', 'Unknown']);
    expect(providerPolicySummaries(details, []).get('alpha')).toEqual({
      noTraining: false,
      zdr: false,
      headquarters: 'Unknown',
    });
  });
});

describe('filter activity', () => {
  it('counts each active filter criterion and selected location', () => {
    expect(activeProviderFilterCount(NO_PROVIDER_FILTERS)).toBe(0);
    expect(hasActiveProviderFilters(NO_PROVIDER_FILTERS)).toBe(false);
    const filters = {
      enabledOnly: true,
      noTraining: 'yes' as const,
      zdr: 'no' as const,
      headquarters: ['US', 'DE'],
    };
    expect(activeProviderFilterCount(filters)).toBe(5);
    expect(hasActiveProviderFilters(filters)).toBe(true);
  });
});

describe('country formatting', () => {
  it('normalizes country codes and formats regional-indicator flags', () => {
    expect(countryLabel(' us ')).toBe('\u{1F1FA}\u{1F1F8} United States');
    expect(countryLabel('USA')).toBe('USA');
  });

  it('preserves unknown locations verbatim without a flag', () => {
    expect(countryLabel('Unknown')).toBe('Unknown');
    expect(countryLabel('ZZ')).toBe('ZZ');
    expect(countryLabel('DE')).toBe('\u{1F1E9}\u{1F1EA} Germany');
  });
});
