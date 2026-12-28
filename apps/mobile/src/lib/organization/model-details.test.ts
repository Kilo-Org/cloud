import { describe, expect, it } from 'vitest';

import { type AvailableModel } from '@/lib/organization/model-access';
import { buildModelDetails, type ModelsByProviderResult } from '@/lib/organization/model-details';

function availableModel(
  id: string,
  overrides: {
    contextLength?: number;
    description?: string;
    inputModalities?: readonly string[];
    outputModalities?: readonly string[];
  } = {}
): AvailableModel {
  return {
    id,
    name: id,
    created: 0,
    description: overrides.description ?? '',
    architecture: {
      input_modalities: [...(overrides.inputModalities ?? ['text'])],
      output_modalities: [...(overrides.outputModalities ?? ['text'])],
      tokenizer: 'test',
    },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: overrides.contextLength ?? 0,
    inference_provider_ids: [],
  } satisfies AvailableModel;
}

type ProviderOffering = ModelsByProviderResult['providers'][number]['models'][number];

function offering(overrides: Partial<ProviderOffering> = {}): ProviderOffering {
  return {
    modelId: 'vendor/model',
    variantId: 'vendor/model',
    modelName: 'Model',
    description: 'Offering description',
    author: 'vendor',
    inputModalities: ['text'],
    outputModalities: ['text'],
    promptPrice: '$1.00/1M',
    completionPrice: '$2.00/1M',
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    openRouterRequired: false,
    inferenceRegions: ['eu'],
    ...overrides,
  };
}

function provider(
  slug: string,
  displayName: string,
  options: {
    models: readonly ProviderOffering[];
    overrides?: Partial<ModelsByProviderResult['providers'][number]>;
  }
): ModelsByProviderResult['providers'][number] {
  return {
    slug,
    displayName,
    byokOnly: false,
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    models: [...options.models],
    ...options.overrides,
  };
}

function build(
  modelId: string,
  availableModels: readonly AvailableModel[],
  providerDetails?: ModelsByProviderResult
) {
  return buildModelDetails({
    model: { id: modelId },
    availableModels,
    providerDetails,
  });
}

describe('buildModelDetails context length', () => {
  it('prefers the bare model id over any variant context length', () => {
    const details = build('vendor/model', [
      availableModel('vendor/model:free', { contextLength: 32_000 }),
      availableModel('vendor/model', { contextLength: 128_000 }),
      availableModel('vendor/model:exacto', { contextLength: 64_000 }),
    ]);

    expect(details.contextLength).toBe(128_000);
  });

  it('uses a shared variant context length only when every positive variant agrees', () => {
    const shared = build('vendor/model', [
      availableModel('vendor/model:free', { contextLength: 64_000 }),
      availableModel('vendor/model:exacto', { contextLength: 64_000 }),
      availableModel('vendor/model:zero', { contextLength: 0 }),
    ]);
    const conflicting = build('vendor/model', [
      availableModel('vendor/model:free', { contextLength: 32_000 }),
      availableModel('vendor/model:exacto', { contextLength: 64_000 }),
    ]);

    expect(shared.contextLength).toBe(64_000);
    expect(conflicting.contextLength).toBeNull();
  });

  it('returns no context length for a model absent from the available catalog', () => {
    const details = build('vendor/missing', [], {
      providers: [
        provider('alpha', 'Alpha', {
          models: [offering({ modelId: 'vendor/missing' })],
        }),
      ],
    });

    expect(details.contextLength).toBeNull();
  });
});

describe('buildModelDetails provider offerings', () => {
  it('matches offerings by normalized model id and sorts by display name', () => {
    const details = build('vendor/model', [], {
      providers: [
        provider('zeta', 'Zeta', {
          models: [
            offering({
              modelId: 'vendor/other',
              promptPrice: '$9.00/1M',
            }),
            offering({
              modelId: 'vendor/model:exacto',
              promptPrice: '$4.00/1M',
              completionPrice: '$8.00/1M',
              noTraining: false,
              zdr: false,
              openRouterRequired: true,
              inferenceRegions: ['jp'],
            }),
          ],
        }),
        provider('alpha', 'Alpha', {
          models: [
            offering({
              modelId: 'vendor/model:free',
              promptPrice: '$1.00/1M',
              completionPrice: '$2.00/1M',
            }),
          ],
          overrides: { byokOnly: true },
        }),
      ],
    });

    expect(details.offerings.map(item => item.providerDisplayName)).toEqual(['Alpha', 'Zeta']);
    expect(details.offerings.map(item => item.providerSlug)).toEqual(['alpha', 'zeta']);
    expect(details.offerings[0]).toMatchObject({
      promptPrice: '$1.00/1M',
      completionPrice: '$2.00/1M',
      byokOnly: true,
    });
    expect(details.offerings[1]).toMatchObject({
      promptPrice: '$4.00/1M',
      completionPrice: '$8.00/1M',
      noTraining: false,
      zdr: false,
      openRouterRequired: true,
      inferenceRegions: ['jp'],
    });
  });
});

describe('buildModelDetails metadata fallback', () => {
  it('prefers the available catalog entry for description and modalities', () => {
    const details = build(
      'vendor/model',
      [
        availableModel('vendor/model', {
          description: 'Catalog description',
          inputModalities: ['text', 'image'],
          outputModalities: ['text'],
        }),
      ],
      {
        providers: [
          provider('alpha', 'Alpha', {
            models: [
              offering({
                description: 'Offering description',
                author: 'vendor-author',
                inputModalities: ['text'],
                outputModalities: ['audio'],
              }),
            ],
          }),
        ],
      }
    );

    expect(details.description).toBe('Catalog description');
    expect(details.inputModalities).toEqual(['text', 'image']);
    expect(details.outputModalities).toEqual(['text']);
    expect(details.author).toBe('vendor-author');
  });

  it('falls back to a provider offering so denied models still show details', () => {
    const details = build('vendor/model', [], {
      providers: [
        provider('alpha', 'Alpha', {
          models: [
            offering({
              description: 'Offering description',
              author: 'vendor-author',
              inputModalities: ['text', 'image'],
              outputModalities: ['text'],
            }),
          ],
        }),
      ],
    });

    expect(details.description).toBe('Offering description');
    expect(details.inputModalities).toEqual(['text', 'image']);
    expect(details.outputModalities).toEqual(['text']);
    expect(details.author).toBe('vendor-author');
  });

  it('prefers the bare available entry when variants also exist', () => {
    const details = build('vendor/model', [
      availableModel('vendor/model:free', {
        description: 'Variant description',
        inputModalities: ['text'],
      }),
      availableModel('vendor/model', {
        description: 'Bare description',
        inputModalities: ['text', 'image'],
      }),
    ]);

    expect(details.description).toBe('Bare description');
    expect(details.inputModalities).toEqual(['text', 'image']);
  });
});
