import { describe, expect, test } from '@jest/globals';
import {
  applyFreeEndpointDataPolicy,
  getOpenRouterFreeEndpoints,
} from '@/lib/providers/openrouter/free-endpoint-data-policy';
import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-pricing-config', () => ({
  getCustomPricingConfig: async () => ({ free_models: ['example/promo'] }),
}));

function offering(slug: string, isFree = false): OpenRouterModel {
  return {
    slug,
    name: slug,
    author: 'test',
    description: '',
    context_length: 1,
    input_modalities: ['text'],
    output_modalities: ['text'],
    group: 'test',
    updated_at: '2026-07-27T00:00:00.000Z',
    endpoint: {
      provider_display_name: 'Test',
      is_free: isFree,
      pricing: { prompt: '0.1', completion: '0.2' },
      data_policy: { training: false, retainsPrompts: false },
    },
  };
}

const noUnavailableModels: ReadonlySet<string> = new Set();

describe('applyFreeEndpointDataPolicy', () => {
  test('uses the exact variant alias pin instead of its standard sibling', async () => {
    const alias = '~example/latest';
    const variant = `${alias}:free`;
    const model = offering(alias, true);
    if (!model.endpoint) throw new Error('expected endpoint');
    model.endpoint.variant = 'free';
    await applyFreeEndpointDataPolicy({
      providerModelData: [{ provider: { slug: 'novita' }, models: [model] }],
      openRouterFreeEndpoints: [],
      storedModels: {
        [alias]: {
          id: alias,
          name: 'Latest',
          endpoints: [],
          alias_target: { slug: 'example/standard' },
        },
        [variant]: {
          id: variant,
          name: 'Free',
          endpoints: [],
          alias_target: { slug: 'example/model:free' },
        },
      },
      unavailableModelIds: noUnavailableModels,
    });
    expect(model.endpoint.data_policy).toEqual({ training: true, retainsPrompts: true });
  });

  test.each(['example/Promo', 'stealth/test', '~example/promo-latest'])(
    'Kilo-free %s has no guarantees even on a paid safety-only route',
    async id => {
      const model = offering(id);
      if (!model.endpoint) throw new Error('expected endpoint');
      model.endpoint.data_policy = {
        training: false,
        retainsPrompts: false,
        safetyRetention: true,
      };
      await applyFreeEndpointDataPolicy({
        providerModelData: [{ provider: { slug: 'novita' }, models: [model] }],
        openRouterFreeEndpoints: [],
        storedModels: {
          '~example/promo-latest': {
            id: '~example/promo-latest',
            name: 'Promo',
            endpoints: [],
            alias_target: { slug: 'example/promo' },
          },
        },
        unavailableModelIds: noUnavailableModels,
      });
      expect(model.endpoint.data_policy).toEqual({ training: true, retainsPrompts: true });
    }
  );

  test('applies free OpenRouter endpoint policy by normalized model and provider', async () => {
    const freeVariant = offering('example/model:free', true);
    const matching = offering('example/model');
    const otherProvider = offering('example/model');
    const providerModelData = [
      { provider: { slug: 'novita' }, models: [freeVariant, matching] },
      { provider: { slug: 'deepinfra' }, models: [otherProvider] },
    ];
    const openRouterFreeEndpoints = getOpenRouterFreeEndpoints(
      providerModelData,
      noUnavailableModels
    );

    await applyFreeEndpointDataPolicy({
      storedModels: {},
      unavailableModelIds: noUnavailableModels,
      providerModelData,
      openRouterFreeEndpoints,
    });

    expect(freeVariant.endpoint?.data_policy).toEqual({ training: true, retainsPrompts: true });
    expect(matching.endpoint?.data_policy).toEqual({ training: true, retainsPrompts: true });
    expect(otherProvider.endpoint?.data_policy).toEqual({
      training: false,
      retainsPrompts: false,
    });
  });

  test('does not infer free status from zero token prices', async () => {
    const model = offering('example/model');
    if (!model.endpoint) throw new Error('expected endpoint');
    model.endpoint.pricing = { prompt: '0', completion: '0' };

    await applyFreeEndpointDataPolicy({
      storedModels: {},
      unavailableModelIds: noUnavailableModels,
      providerModelData: [{ provider: { slug: 'novita' }, models: [model] }],
      openRouterFreeEndpoints: getOpenRouterFreeEndpoints(
        [{ provider: { slug: 'novita' }, models: [model] }],
        noUnavailableModels
      ),
    });

    expect(model.endpoint?.data_policy).toEqual({ training: false, retainsPrompts: false });
  });

  test('ignores unavailable OpenRouter free models', async () => {
    const freeVariant = offering('google/gemma-4-31b-it:free', true);
    const model = offering('google/gemma-4-31b-it');
    const providerModelData = [{ provider: { slug: 'darkbloom' }, models: [freeVariant, model] }];
    const unavailableModelIds = new Set(['google/gemma-4-31b-it:free']);

    await applyFreeEndpointDataPolicy({
      storedModels: {},
      unavailableModelIds,
      providerModelData,
      openRouterFreeEndpoints: getOpenRouterFreeEndpoints(providerModelData, unavailableModelIds),
    });

    expect(freeVariant.endpoint?.data_policy).toEqual({ training: false, retainsPrompts: false });
    expect(model.endpoint?.data_policy).toEqual({ training: false, retainsPrompts: false });
  });

  test('gates a family free endpoint when a bare unavailable entry covers it', async () => {
    const freeVariant = offering('example/region-restricted:free', true);
    const model = offering('example/region-restricted');
    const providerModelData = [{ provider: { slug: 'darkbloom' }, models: [freeVariant, model] }];
    const unavailableModelIds = new Set(['example/region-restricted']);

    await applyFreeEndpointDataPolicy({
      storedModels: {},
      unavailableModelIds,
      providerModelData,
      openRouterFreeEndpoints: getOpenRouterFreeEndpoints(providerModelData, unavailableModelIds),
    });

    expect(getOpenRouterFreeEndpoints(providerModelData, unavailableModelIds)).toEqual([]);
    expect(freeVariant.endpoint?.data_policy).toEqual({ training: false, retainsPrompts: false });
    expect(model.endpoint?.data_policy).toEqual({ training: false, retainsPrompts: false });
  });

  test('does not collect free keys from offerings injected later', async () => {
    const model = offering('example/model');
    const providerModelData = [{ provider: { slug: 'novita' }, models: [model] }];
    const openRouterFreeEndpoints = getOpenRouterFreeEndpoints(
      providerModelData,
      noUnavailableModels
    );
    providerModelData[0].models.push(offering('example/model:free', true));

    await applyFreeEndpointDataPolicy({
      storedModels: {},
      unavailableModelIds: noUnavailableModels,
      providerModelData,
      openRouterFreeEndpoints,
    });

    expect(model.endpoint?.data_policy).toEqual({ training: false, retainsPrompts: false });
  });
});
