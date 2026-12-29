import { describe, expect, it } from 'vitest';

import {
  defaultModelOptions,
  isOrganizationAutoModelId,
  projectModelDetails,
} from './model-details';

type FixtureRegion = 'us' | 'eu' | 'au' | 'jp';

const regionsUsEu: FixtureRegion[] = ['us', 'eu'];

type FixtureOfferingModel = {
  modelId: string;
  variantId: string;
  modelName: string;
  description: string;
  author: string;
  inputModalities: string[];
  outputModalities: string[];
  promptPrice: string;
  completionPrice: string;
  noTraining: boolean;
  zdr: boolean;
  safetyRetention: boolean;
  openRouterRequired: boolean;
  inferenceRegions: FixtureRegion[];
};

function offeringModel(overrides: Partial<FixtureOfferingModel> = {}): FixtureOfferingModel {
  return {
    modelId: overrides.modelId ?? 'anthropic/claude-sonnet-4',
    variantId: overrides.variantId ?? 'anthropic/claude-sonnet-4',
    modelName: overrides.modelName ?? 'Claude Sonnet 4',
    description: overrides.description ?? 'A model description',
    author: overrides.author ?? 'Anthropic',
    inputModalities: overrides.inputModalities ?? ['text', 'image'],
    outputModalities: overrides.outputModalities ?? ['text'],
    promptPrice: overrides.promptPrice ?? '$3 / 1M',
    completionPrice: overrides.completionPrice ?? '$15 / 1M',
    noTraining: overrides.noTraining ?? true,
    zdr: overrides.zdr ?? true,
    safetyRetention: overrides.safetyRetention ?? false,
    openRouterRequired: overrides.openRouterRequired ?? false,
    inferenceRegions: overrides.inferenceRegions ?? regionsUsEu,
  };
}

describe('defaultModelOptions', () => {
  it('excludes the organization auto route from selectable models', () => {
    const options = defaultModelOptions([
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
      { id: 'kilo-auto/org', name: 'Organization Auto' },
      { id: 'openai/gpt-4.1', name: 'GPT-4.1', retires_on: '2026-12-01' },
    ]);

    expect(options).toEqual([
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
      { id: 'openai/gpt-4.1', name: 'GPT-4.1', retiresOn: '2026-12-01' },
    ]);
    expect(isOrganizationAutoModelId('kilo-auto/org')).toBe(true);
    expect(isOrganizationAutoModelId('kilo-auto/org:exacto')).toBe(true);
    expect(isOrganizationAutoModelId('anthropic/claude-sonnet-4')).toBe(false);
  });

  it('falls back to the id when a selectable model has no name', () => {
    expect(defaultModelOptions([{ id: 'vendor/model', name: '   ' }])).toEqual([
      { id: 'vendor/model', name: 'vendor/model' },
    ]);
  });
});

describe('projectModelDetails', () => {
  it('projects metadata and matching provider offerings with catalog context length', () => {
    const details = projectModelDetails({
      modelId: 'anthropic/claude-sonnet-4',
      providerDetails: {
        providers: [
          {
            slug: 'zeta',
            displayName: 'Zeta Provider',
            byokOnly: false,
            noTraining: true,
            zdr: true,
            safetyRetention: false,
            models: [
              offeringModel({ openRouterRequired: true }),
              offeringModel({
                modelId: 'openai/gpt-4.1',
                variantId: 'openai/gpt-4.1',
                modelName: 'GPT-4.1',
              }),
            ],
          },
          {
            slug: 'alpha',
            displayName: 'Alpha Provider',
            byokOnly: true,
            noTraining: true,
            zdr: true,
            safetyRetention: true,
            models: [
              offeringModel({
                variantId: 'anthropic/claude-sonnet-4:bedrock',
                promptPrice: '$0 / 1M',
                completionPrice: '$0 / 1M',
                safetyRetention: true,
                inferenceRegions: ['us'],
              }),
            ],
          },
        ],
      },
      availableModels: [
        { id: 'anthropic/claude-sonnet-4:free', context_length: 200_000 },
        { id: 'anthropic/claude-sonnet-4', context_length: 200_000 },
      ],
    });

    expect(details.metadata).toEqual({
      description: 'A model description',
      contextLength: 200_000,
      author: 'Anthropic',
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
    });
    expect(details.offerings).toEqual([
      {
        providerSlug: 'alpha',
        providerDisplayName: 'Alpha Provider',
        byokOnly: true,
        openRouterRequired: false,
        promptPrice: '$0 / 1M',
        completionPrice: '$0 / 1M',
        noTraining: true,
        zdr: true,
        safetyRetention: true,
        inferenceRegions: ['us'],
      },
      {
        providerSlug: 'zeta',
        providerDisplayName: 'Zeta Provider',
        byokOnly: false,
        openRouterRequired: true,
        promptPrice: '$3 / 1M',
        completionPrice: '$15 / 1M',
        noTraining: true,
        zdr: true,
        safetyRetention: false,
        inferenceRegions: ['us', 'eu'],
      },
    ]);
  });

  it('returns no metadata or offerings when no provider serves the model', () => {
    const details = projectModelDetails({
      modelId: 'vendor/missing',
      providerDetails: {
        providers: [
          {
            slug: 'alpha',
            displayName: 'Alpha Provider',
            byokOnly: false,
            noTraining: true,
            zdr: true,
            safetyRetention: false,
            models: [offeringModel()],
          },
        ],
      },
      availableModels: [{ id: 'vendor/missing', context_length: 100_000 }],
    });

    expect(details).toEqual({ metadata: null, offerings: [] });
  });

  it('keeps metadata with a null context length when the catalog has no usable window', () => {
    const details = projectModelDetails({
      modelId: 'anthropic/claude-sonnet-4',
      providerDetails: {
        providers: [
          {
            slug: 'alpha',
            displayName: 'Alpha Provider',
            byokOnly: false,
            noTraining: true,
            zdr: true,
            safetyRetention: false,
            models: [offeringModel()],
          },
        ],
      },
      availableModels: [{ id: 'anthropic/claude-sonnet-4', context_length: 0 }],
    });

    expect(details.metadata?.contextLength).toBeNull();
    expect(details.offerings).toHaveLength(1);
  });
});
