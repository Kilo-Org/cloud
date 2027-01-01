import { describe, expect, it } from 'vitest';

import {
  findProviderDetails,
  type ProviderDetailsPayload,
  providerInferenceRegions,
  providerModelRows,
  providerModelSelectionState,
} from '@/lib/organization/provider-details';

type ProviderDetails = ProviderDetailsPayload['providers'][number];
type Offering = ProviderDetails['models'][number];

function offering(overrides: Partial<Offering> = {}): Offering {
  return {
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
    zdr: false,
    safetyRetention: false,
    openRouterRequired: false,
    inferenceRegions: ['us'],
    ...overrides,
  };
}

function provider(overrides: Partial<ProviderDetails> = {}): ProviderDetails {
  return {
    slug: 'anthropic',
    displayName: 'Anthropic',
    headquarters: 'US',
    byokOnly: false,
    noTraining: true,
    zdr: false,
    safetyRetention: false,
    models: [offering()],
    ...overrides,
  };
}

describe('providerInferenceRegions', () => {
  it('deduplicates regions across offerings in first-seen order', () => {
    const details = provider({
      models: [
        offering({ inferenceRegions: ['us', 'eu'] }),
        offering({ modelId: 'anthropic/claude-2', inferenceRegions: ['eu', 'jp'] }),
      ],
    });

    expect(providerInferenceRegions(details)).toEqual(['us', 'eu', 'jp']);
  });
});

describe('findProviderDetails', () => {
  it('matches a provider by its normalized slug', () => {
    const payload: ProviderDetailsPayload = { providers: [provider()] };

    expect(findProviderDetails(payload, 'Anthropic/turbo')).toEqual(provider());
    expect(findProviderDetails(payload, 'DeepInfra')).toBeUndefined();
    expect(findProviderDetails(undefined, 'anthropic')).toBeUndefined();
  });
});

describe('providerModelRows', () => {
  it('joins catalog model-provider relationships with normalized provider offerings', () => {
    const details = provider({
      models: [
        offering({
          modelId: 'anthropic/claude:free',
          variantId: 'anthropic/claude:free',
          modelName: 'Claude Free',
        }),
      ],
    });
    const rows = providerModelRows({
      providerSlug: 'Anthropic/turbo',
      catalog: [
        {
          id: 'anthropic/claude:free',
          name: 'Claude',
          inference_provider_ids: ['Anthropic/turbo'],
        },
        { id: 'openai/gpt', name: 'GPT', inference_provider_ids: ['openai'] },
      ],
      rows: [
        { id: 'anthropic/claude', name: 'Claude', retiresOn: '2026-11-20' },
        { id: 'openai/gpt', name: 'GPT' },
        { id: 'kilo-auto/free', name: 'Auto', exempt: true },
      ],
      details,
      pendingAutoEnable: ['anthropic/claude:free'],
    });

    expect(rows).toEqual([
      {
        id: 'anthropic/claude',
        name: 'Claude',
        variantId: 'anthropic/claude:free',
        retiresOn: '2026-11-20',
        exempt: false,
        pendingAutoEnable: true,
      },
    ]);
  });

  it('renders provider offerings when the gateway catalog has not settled', () => {
    const rows = providerModelRows({
      providerSlug: 'anthropic',
      catalog: [],
      rows: [{ id: 'anthropic/claude', name: 'Claude Catalog Name' }],
      details: provider({
        models: [
          offering({ modelId: 'anthropic/claude', variantId: 'anthropic/claude:free' }),
          offering({
            modelId: 'anthropic/denied',
            variantId: 'anthropic/denied',
            modelName: 'Denied',
          }),
        ],
      }),
      pendingAutoEnable: ['anthropic/denied'],
    });

    expect(rows).toEqual([
      {
        id: 'anthropic/claude',
        name: 'Claude Catalog Name',
        variantId: 'anthropic/claude:free',
        exempt: false,
        pendingAutoEnable: false,
      },
      {
        id: 'anthropic/denied',
        name: 'Denied',
        variantId: 'anthropic/denied',
        exempt: false,
        pendingAutoEnable: true,
      },
    ]);
  });

  it('keeps exempt route rows and omits models the provider does not serve', () => {
    const rows = providerModelRows({
      providerSlug: 'anthropic',
      catalog: [
        { id: 'kilo-auto/free', name: 'Auto', inference_provider_ids: ['anthropic'] },
        { id: 'openai/gpt', name: 'GPT', inference_provider_ids: ['openai'] },
      ],
      rows: [
        { id: 'kilo-auto/free', name: 'Auto', exempt: true },
        { id: 'openai/gpt', name: 'GPT' },
      ],
      details: undefined,
    });

    expect(rows).toEqual([
      {
        id: 'kilo-auto/free',
        name: 'Auto',
        exempt: true,
        pendingAutoEnable: false,
      },
    ]);
  });
});

describe('providerModelSelectionState', () => {
  const rows = [
    { id: 'anthropic/a', name: 'A', exempt: false, pendingAutoEnable: false },
    { id: 'anthropic/b', name: 'B', exempt: false, pendingAutoEnable: true },
    { id: 'kilo-auto/free', name: 'Auto', exempt: true, pendingAutoEnable: false },
  ];

  it('excludes exempt rows from bulk decisions', () => {
    expect(providerModelSelectionState(rows, { modelAllowList: [] })).toEqual({
      editableIds: ['anthropic/a', 'anthropic/b'],
      allEnabled: false,
      noneEnabled: true,
    });
  });

  it('keeps Deselect all enabled when a pending auto-enable model is off now', () => {
    expect(
      providerModelSelectionState(rows, {
        modelAllowList: [],
        pendingAutoEnable: ['anthropic/b'],
      })
    ).toEqual({
      editableIds: ['anthropic/a', 'anthropic/b'],
      allEnabled: false,
      noneEnabled: false,
    });
  });

  it('reports all enabled once every editable row is allowed', () => {
    expect(
      providerModelSelectionState(rows, {
        modelAllowList: ['anthropic/a:free', 'anthropic/b'],
      })
    ).toEqual({
      editableIds: ['anthropic/a', 'anthropic/b'],
      allEnabled: true,
      noneEnabled: false,
    });
  });

  it('reports both bulk actions disabled when only exempt rows remain', () => {
    expect(
      providerModelSelectionState(
        [{ id: 'kilo-auto/free', name: 'Auto', exempt: true, pendingAutoEnable: false }],
        { modelAllowList: ['anthropic/a'] }
      )
    ).toEqual({
      editableIds: [],
      allEnabled: false,
      noneEnabled: true,
    });
  });
});
