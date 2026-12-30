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
            // A training offering retains prompts to train on, so it has
            // neither guarantee (and no ZDR for safety retention to qualify).
            data_policy: { training: true, retainsPrompts: true },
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
      // routable model trains (offering override), so the provider reports
      // neither guarantee even though its own policy claims both.
      noTraining: false,
      zdr: false,
      safetyRetention: false,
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
        // The offering's own policy overrides the provider guarantees.
        noTraining: false,
        zdr: false,
        safetyRetention: false,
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

  test('aggregates a mixed provider: one training model clears both guarantees, one safety model sets safetyRetention', () => {
    const model = (
      slug: string,
      dataPolicy?: { training?: boolean; retainsPrompts?: boolean; safetyRetention?: boolean }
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
            // Safety retention qualifies a real ZDR offering: no training,
            // no routine retention, prompts kept only for abuse monitoring.
            model('mixed/clean', { training: false, retainsPrompts: false, safetyRetention: true }),
            model('mixed/trainer', { training: true, retainsPrompts: true }),
          ],
        },
      ],
    });

    expect(result.providers[0]).toMatchObject({
      noTraining: false,
      // The training offering retains prompts, so ZDR does not hold for all.
      zdr: false,
      safetyRetention: true,
    });
    expect(result.providers[0]?.models).toEqual([
      expect.objectContaining({
        modelId: 'mixed/clean',
        noTraining: true,
        zdr: true,
        safetyRetention: true,
      }),
      expect.objectContaining({
        modelId: 'mixed/trainer',
        noTraining: false,
        zdr: false,
        safetyRetention: false,
      }),
    ]);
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

  test('merges providers that normalize to one slug before aggregating', () => {
    const model = (slug: string, training: boolean) => ({
      slug,
      name: slug,
      author: 'deepinfra',
      description: '',
      context_length: 1_000,
      input_modalities: ['text'],
      output_modalities: ['text'],
      group: 'deepinfra',
      updated_at: null,
      endpoint: {
        provider_display_name: 'DeepInfra',
        is_free: false,
        pricing: { prompt: '0.000001', completion: '0.000001' },
        data_policy: { training, retainsPrompts: training },
      },
    });
    const result = modelProviderDetails({
      total_providers: 2,
      total_models: 2,
      generated_at: '2026-12-28T00:00:00.000Z',
      providers: [
        {
          name: 'DeepInfra',
          displayName: 'DeepInfra',
          slug: 'deepinfra',
          dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
          models: [model('deepinfra/clean', false)],
        },
        {
          name: 'DeepInfra Turbo',
          displayName: 'DeepInfra Turbo',
          slug: 'DeepInfra/turbo',
          headquarters: 'US',
          dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
          models: [model('deepinfra/trainer', true)],
        },
      ],
    });

    // One entry under the normalized slug, first display name kept, later
    // headquarters filled in, and the merged trainer clears the guarantees
    // the first provider's offerings alone would have reported.
    expect(result.providers).toHaveLength(1);
    expect(result.providers[0]).toMatchObject({
      slug: 'deepinfra',
      displayName: 'DeepInfra',
      headquarters: 'US',
      noTraining: false,
      zdr: false,
    });
    expect(result.providers[0]?.models.map(m => m.modelId)).toEqual([
      'deepinfra/clean',
      'deepinfra/trainer',
    ]);
  });

  test('normalizes icon URLs and drops untrusted ones', () => {
    const provider = (slug: string, icon?: { url: string; darkUrl?: string }) => ({
      name: slug,
      displayName: slug,
      slug,
      ...(icon !== undefined && { icon }),
      dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
      models: [
        {
          slug: `${slug}/model`,
          name: 'Model',
          author: slug,
          description: '',
          context_length: 1_000,
          input_modalities: ['text'],
          output_modalities: ['text'],
          group: slug,
          updated_at: null,
          endpoint: {
            provider_display_name: slug,
            is_free: false,
            pricing: { prompt: '0.000001', completion: '0.000001' },
          },
        },
      ],
    });
    const result = modelProviderDetails({
      total_providers: 4,
      total_models: 4,
      generated_at: '2026-12-28T00:00:00.000Z',
      providers: [
        provider('relative', { url: '/images/mono.svg', darkUrl: '/images/mono-dark.svg' }),
        provider('allowlisted', { url: 'https://openrouter.ai/images/icons/OpenAI.svg' }),
        provider('untrusted', { url: 'https://attacker.invalid/pixel.png' }),
        provider('insecure', {
          url: 'https://t0.gstatic.com/faviconV2?url=https://example.com',
          darkUrl: 'http://openrouter.ai/images/mono-dark.svg',
        }),
      ],
    });
    const bySlug = new Map(result.providers.map(p => [p.slug, p]));

    expect(bySlug.get('relative')?.icon).toEqual({
      url: 'https://openrouter.ai/images/mono.svg',
      darkUrl: 'https://openrouter.ai/images/mono-dark.svg',
    });
    expect(bySlug.get('allowlisted')?.icon).toEqual({
      url: 'https://openrouter.ai/images/icons/OpenAI.svg',
    });
    expect(bySlug.get('untrusted')).not.toHaveProperty('icon');
    // Only the rejected darkUrl drops; the allowlisted url stays.
    expect(bySlug.get('insecure')?.icon).toEqual({
      url: 'https://t0.gstatic.com/faviconV2?url=https://example.com',
    });
  });

  test('returns the same projection object for the same snapshot object', () => {
    expect(modelProviderDetails(SNAPSHOT)).toBe(modelProviderDetails(SNAPSHOT));
    // A different snapshot object (the next TTL refresh) projects afresh.
    expect(modelProviderDetails({ ...SNAPSHOT })).not.toBe(modelProviderDetails(SNAPSHOT));
  });

  test('orders providers by normalized slug regardless of snapshot order', () => {
    expect(modelProviderDetails(SNAPSHOT).providers.map(provider => provider.slug)).toEqual([
      'alpha-byok',
      'zeta-ai',
    ]);
  });
});
