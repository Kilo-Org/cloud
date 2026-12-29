import { describe, expect, it } from 'vitest';

import { type ModelAccessDraft } from '@/lib/organization/model-access';
import {
  deriveProviderDetailsPhase,
  findProviderDetails,
  isExemptProviderModel,
  PROVIDER_REGION_KEYS,
  providerDescriptionKey,
  type ProviderDetailsEntry,
  type ProviderDetailsModel,
  type ProviderDetailsSnapshot,
  providerIsEnabled,
  providerModelBulkState,
  providerPolicySummary,
  selectableProviderModelIds,
} from './provider-details';

function model(overrides: Partial<ProviderDetailsModel> = {}): ProviderDetailsModel {
  return {
    modelId: 'anthropic/claude',
    variantId: 'anthropic/claude',
    modelName: 'Claude',
    description: '',
    author: 'Anthropic',
    inputModalities: ['text'],
    outputModalities: ['text'],
    promptPrice: '$1 / 1M',
    completionPrice: '$2 / 1M',
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    openRouterRequired: false,
    inferenceRegions: ['us'],
    ...overrides,
  };
}

function provider(overrides: Partial<ProviderDetailsEntry> = {}): ProviderDetailsEntry {
  return {
    slug: 'anthropic',
    displayName: 'Anthropic',
    headquarters: 'US',
    byokOnly: false,
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    models: [model()],
    ...overrides,
  };
}

function draft(overrides: Partial<ModelAccessDraft> = {}): ModelAccessDraft {
  return {
    providerAllowList: ['anthropic'],
    modelAllowList: ['anthropic/claude'],
    ...overrides,
  };
}

describe('findProviderDetails', () => {
  it('matches a slug after normalization and returns null when absent', () => {
    const snapshot: ProviderDetailsSnapshot = { providers: [provider()] };

    expect(findProviderDetails(snapshot, ' Anthropic/turbo ')).toEqual(provider());
    expect(findProviderDetails(snapshot, 'openai')).toBeNull();
    expect(findProviderDetails(snapshot, '  ')).toBeNull();
  });
});

describe('deriveProviderDetailsPhase', () => {
  const snapshot: ProviderDetailsSnapshot = { providers: [provider()] };

  it('returns loading before data arrives and error when the query fails without data', () => {
    expect(
      deriveProviderDetailsPhase({
        isPending: true,
        isError: false,
        data: undefined,
        providerSlug: 'anthropic',
      })
    ).toEqual({ kind: 'loading' });
    expect(
      deriveProviderDetailsPhase({
        isPending: false,
        isError: true,
        data: undefined,
        providerSlug: 'anthropic',
      })
    ).toEqual({ kind: 'error' });
  });

  it('returns empty for a missing provider and for a provider without models', () => {
    expect(
      deriveProviderDetailsPhase({
        isPending: false,
        isError: false,
        data: snapshot,
        providerSlug: 'openai',
      })
    ).toEqual({ kind: 'empty', reason: 'provider' });
    expect(
      deriveProviderDetailsPhase({
        isPending: false,
        isError: false,
        data: { providers: [provider({ models: [] })] },
        providerSlug: 'anthropic',
      })
    ).toEqual({ kind: 'empty', reason: 'models' });
  });

  it('returns ready with the matching provider', () => {
    expect(
      deriveProviderDetailsPhase({
        isPending: false,
        isError: false,
        data: snapshot,
        providerSlug: 'Anthropic',
      })
    ).toEqual({ kind: 'ready', provider: provider() });
  });
});

describe('providerPolicySummary', () => {
  it('aggregates protections across enabled and pending-auto-enable models', () => {
    const entry = provider({
      models: [
        model({
          modelId: 'anthropic/good',
          variantId: 'anthropic/good',
          noTraining: true,
          zdr: true,
          safetyRetention: false,
        }),
        model({
          modelId: 'anthropic/other',
          variantId: 'anthropic/other',
          noTraining: false,
          zdr: true,
          safetyRetention: true,
        }),
      ],
    });

    expect(
      providerPolicySummary(
        entry,
        draft({
          modelAllowList: ['anthropic/good'],
          pendingAutoEnable: ['anthropic/other'],
        })
      )
    ).toEqual({ noTraining: false, zdr: true, safetyRetention: true });
    expect(providerPolicySummary(entry, draft({ modelAllowList: ['anthropic/good'] }))).toEqual({
      noTraining: true,
      zdr: true,
      safetyRetention: false,
    });
  });

  it('reports no protection when no model is enabled', () => {
    expect(
      providerPolicySummary(provider(), draft({ modelAllowList: [], pendingAutoEnable: [] }))
    ).toEqual({ noTraining: false, zdr: false, safetyRetention: false });
  });
});

describe('providerModelBulkState', () => {
  it('deduplicates variants, excludes exempt virtual routers, and tracks pending auto-enable', () => {
    const entry = provider({
      models: [
        model({ modelId: 'anthropic/one', variantId: 'anthropic/one' }),
        model({ modelId: 'anthropic/one', variantId: 'anthropic/one:free' }),
        model({ modelId: 'anthropic/two', variantId: 'anthropic/two' }),
        model({ modelId: 'kilo-auto/free', variantId: 'kilo-auto/free' }),
      ],
    });

    expect(selectableProviderModelIds(entry)).toEqual(['anthropic/one', 'anthropic/two']);
    expect(
      providerModelBulkState(
        entry,
        draft({
          modelAllowList: ['anthropic/one'],
          pendingAutoEnable: ['anthropic/two'],
        })
      )
    ).toEqual({
      selectableIds: ['anthropic/one', 'anthropic/two'],
      hasModels: true,
      allAllowed: false,
      noModelsAllowed: false,
    });
    expect(
      providerModelBulkState(
        entry,
        draft({ modelAllowList: ['anthropic/one', 'anthropic/two'], pendingAutoEnable: [] })
      )
    ).toMatchObject({ allAllowed: true });
    expect(
      providerModelBulkState(entry, draft({ modelAllowList: [], pendingAutoEnable: [] }))
    ).toMatchObject({ allAllowed: false, noModelsAllowed: true });
  });
});

describe('provider helpers', () => {
  it('normalizes provider switches and identifies exempt models', () => {
    expect(providerIsEnabled(draft({ providerAllowList: ['Anthropic/turbo'] }), 'anthropic')).toBe(
      true
    );
    expect(isExemptProviderModel('kilo-auto/free')).toBe(true);
    expect(isExemptProviderModel('anthropic/claude')).toBe(false);
  });

  it('maps descriptions and region labels for the entries that have them', () => {
    expect(providerDescriptionKey('stealth')).toBe(
      'organizationModelAccess.providerDetails.descriptionStealth'
    );
    expect(providerDescriptionKey('Kilo-Auto')).toBe(
      'organizationModelAccess.providerDetails.descriptionRouter'
    );
    expect(providerDescriptionKey('virtual')).toBe(
      'organizationModelAccess.providerDetails.descriptionRouter'
    );
    expect(providerDescriptionKey('anthropic')).toBeUndefined();
    expect(PROVIDER_REGION_KEYS.us).toBe('organizationModelAccess.region.us');
  });
});
