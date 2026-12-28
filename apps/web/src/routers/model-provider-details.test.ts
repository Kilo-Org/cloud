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
      // Aggregated from the offerings, not the provider policy: Zeta's only
      // routable model trains (offering override), so the provider does not
      // report no-training even though its own policy guarantees it.
      noTraining: false,
      zdr: true,
      safetyRetention: true,
    });
    // The endpoint-less model cannot be routed to, so it has no offering.
    expect(zeta?.models).toEqual([
      {
        modelId: 'zeta/big-model',
        variantId: 'zeta/big-model:free',
        modelName: 'Zeta: Big Model',
        description: 'A big model.',
        author: 'zeta',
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
    expect(alpha).toMatchObject({
      byokOnly: true,
      noTraining: false,
      zdr: false,
      safetyRetention: false,
    });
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

  test('reports no protections for the virtual router provider placeholder policy', () => {
    const result = modelProviderDetails({
      total_providers: 1,
      total_models: 1,
      generated_at: '2026-12-28T00:00:00.000Z',
      providers: [
        {
          name: 'Kilo Auto',
          displayName: 'Kilo Auto',
          slug: 'virtual',
          // The placeholder policy claims both guarantees; routers pick a
          // provider per request, so neither can be advertised.
          dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
          models: [
            {
              slug: 'kilo/auto',
              name: 'Kilo Auto',
              author: 'kilo',
              description: 'Auto-routed.',
              context_length: 200_000,
              input_modalities: ['text'],
              output_modalities: ['text'],
              group: 'kilo',
              updated_at: null,
              endpoint: {
                provider_display_name: 'Kilo Auto',
                is_free: false,
                pricing: { prompt: '-1', completion: '-1' },
              },
            },
          ],
        },
      ],
    });

    expect(result.providers).toEqual([
      expect.objectContaining({ noTraining: false, zdr: false, safetyRetention: false }),
    ]);
    expect(result.providers[0]?.models).toEqual([
      expect.objectContaining({ noTraining: false, zdr: false, safetyRetention: false }),
    ]);
  });

  test('aggregates a mixed provider: one training model clears noTraining, one safety model sets safetyRetention', () => {
    const model = (
      slug: string,
      dataPolicy?: { training?: boolean; safetyRetention?: boolean }
    ) => ({
      slug,
      name: slug,
      author: 'mixed',
      description: '',
      context_length: 1_000,
      input_modalities: ['text'],
      output_modalities: ['text'],
      group: 'mixed',
      updated_at: null,
      endpoint: {
        provider_display_name: 'Mixed',
        is_free: false,
        pricing: { prompt: '0.000001', completion: '0.000001' },
        ...(dataPolicy !== undefined && { data_policy: dataPolicy }),
      },
    });
    const result = modelProviderDetails({
      total_providers: 1,
      total_models: 2,
      generated_at: '2026-12-28T00:00:00.000Z',
      providers: [
        {
          name: 'Mixed',
          displayName: 'Mixed',
          slug: 'mixed',
          dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
          models: [
            model('mixed/clean'),
            model('mixed/trainer', { training: true, safetyRetention: true }),
          ],
        },
      ],
    });

    expect(result.providers[0]).toMatchObject({
      noTraining: false,
      // Neither offering retains prompts, so ZDR still holds for all.
      zdr: true,
      safetyRetention: true,
    });
  });

  test('omits a provider with no routable offering', () => {
    const result = modelProviderDetails({
      total_providers: 1,
      total_models: 1,
      generated_at: '2026-12-28T00:00:00.000Z',
      providers: [
        {
          name: 'Empty',
          displayName: 'Empty',
          slug: 'empty',
          dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
          models: [
            {
              slug: 'empty/none',
              name: 'None',
              author: 'empty',
              description: '',
              context_length: 1_000,
              input_modalities: ['text'],
              output_modalities: ['text'],
              group: 'empty',
              updated_at: null,
              endpoint: null,
            },
          ],
        },
      ],
    });

    expect(result).toEqual({ providers: [] });
  });

  test('orders providers by normalized slug regardless of snapshot order', () => {
    expect(modelProviderDetails(SNAPSHOT).providers.map(provider => provider.slug)).toEqual([
      'alpha-byok',
      'zeta-ai',
    ]);
  });
});
