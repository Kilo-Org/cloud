import { describe, expect, test } from '@jest/globals';
import type { StoredModelsByProvider } from '@kilocode/db/schema-types';
import { modelProviderDetails } from './model-provider-details';

const SNAPSHOT: StoredModelsByProvider = {
  total_providers: 2,
  total_models: 3,
  generated_at: '2026-12-28T00:00:00.000Z',
  providers: [
    {
      name: 'Zeta',
      displayName: 'Zeta AI',
      slug: 'Zeta-AI',
      headquarters: 'US',
      dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
      models: [
        {
          slug: 'zeta/big-model',
          name: 'Zeta: Big Model',
          author: 'zeta',
          description: 'A big model.',
          context_length: 200_000,
          input_modalities: ['text', 'image'],
          output_modalities: ['text'],
          group: 'zeta',
          updated_at: '2026-12-01T00:00:00.000Z',
          endpoint: {
            provider_display_name: 'Zeta AI',
            variant: 'free',
            is_free: true,
            pricing: { prompt: '0.000001', completion: '0.000005' },
            data_policy: { training: true, retainsPrompts: false, safetyRetention: true },
            vercel_inference_regions: ['us', 'eu'],
            openrouter_required: true,
          },
        },
        {
          slug: 'zeta/unlisted',
          name: 'Zeta: Unlisted',
          author: 'zeta',
          description: 'No endpoint yet.',
          context_length: 8_192,
          input_modalities: ['text'],
          output_modalities: ['text'],
          group: 'zeta',
          updated_at: null,
          endpoint: null,
        },
      ],
    },
    {
      name: 'Alpha BYOK',
      displayName: 'Alpha BYOK',
      slug: 'alpha-byok',
      byokOnly: true,
      dataPolicy: { training: true, retainsPrompts: true, canPublish: true },
      models: [
        {
          slug: 'alpha/small',
          name: 'Alpha: Small',
          author: 'alpha',
          description: 'A small model.',
          context_length: 32_768,
          input_modalities: ['text'],
          output_modalities: ['text'],
          group: 'alpha',
          updated_at: '2026-11-01T00:00:00.000Z',
          endpoint: {
            provider_display_name: 'Alpha BYOK',
            is_free: false,
            pricing: { prompt: '0', completion: '0' },
          },
        },
      ],
    },
  ],
};

describe('modelProviderDetails', () => {
  test('projects no providers when no snapshot is stored yet', () => {
    expect(modelProviderDetails(null)).toEqual({ providers: [] });
  });

  test('converts stored catalog policies into guarantees and formats offering prices', () => {
    const result = modelProviderDetails(SNAPSHOT);

    const zeta = result.providers.find(provider => provider.slug === 'zeta-ai');
    expect(zeta).toMatchObject({
      displayName: 'Zeta AI',
      headquarters: 'US',
      byokOnly: false,
      // Stored `training: false` / `retainsPrompts: false` are the guarantees.
      noTraining: true,
      zdr: true,
    });
    // The endpoint-less model cannot be routed to, so it has no offering.
    expect(zeta?.models).toEqual([
      {
        modelId: 'zeta/big-model',
        variantId: 'zeta/big-model:free',
        modelName: 'Zeta: Big Model',
        description: 'A big model.',
        author: 'zeta',
        contextLength: 200_000,
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        promptPrice: '$1.00/1M',
        completionPrice: '$5.00/1M',
        // The offering's own `training: true` overrides the provider guarantee.
        noTraining: false,
        zdr: true,
        safetyRetention: true,
        openRouterRequired: true,
        inferenceRegions: ['us', 'eu'],
      },
    ]);
  });

  test('keeps BYOK-only providers and falls back to the provider policy per offering', () => {
    const result = modelProviderDetails(SNAPSHOT);

    const alpha = result.providers.find(provider => provider.slug === 'alpha-byok');
    expect(alpha).toMatchObject({ byokOnly: true, noTraining: false, zdr: false });
    expect(alpha?.models).toEqual([
      expect.objectContaining({
        modelId: 'alpha/small',
        variantId: 'alpha/small',
        // No offering policy of its own: the provider's (absent) guarantees apply.
        noTraining: false,
        zdr: false,
        safetyRetention: false,
        openRouterRequired: false,
        inferenceRegions: [],
      }),
    ]);
  });

  test('orders providers by normalized slug regardless of snapshot order', () => {
    expect(modelProviderDetails(SNAPSHOT).providers.map(provider => provider.slug)).toEqual([
      'alpha-byok',
      'zeta-ai',
    ]);
  });
});
