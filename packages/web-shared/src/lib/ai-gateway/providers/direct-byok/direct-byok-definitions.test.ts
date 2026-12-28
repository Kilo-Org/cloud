import { describe, expect, test } from '@jest/globals';
import DIRECT_BYOK_PROVIDERS, {
  directByokProviderList,
  directByokRegistry,
  resolveDirectByokModelsUrl,
} from './direct-byok-definitions';
import { DIRECT_BYOK_PROVIDERS_META } from './direct-byok-meta';
import { formatDirectByokModelId } from './index';
import { isCachedDirectByokModelList } from './model-list';
import type { DirectByokModel } from './types';

function model(id: string): DirectByokModel {
  return { id, name: id, context_length: 4096, max_completion_tokens: 1024 };
}

describe('direct BYOK provider registry', () => {
  test('registers each provider id once', () => {
    const ids = DIRECT_BYOK_PROVIDERS.map(provider => provider.id);

    expect(new Set(ids).size).toBe(ids.length);
  });

  test('names exactly the registered providers in the shared metadata', () => {
    expect(DIRECT_BYOK_PROVIDERS.map(provider => provider.id).sort()).toEqual(
      Object.keys(DIRECT_BYOK_PROVIDERS_META).sort()
    );
  });

  test.each(DIRECT_BYOK_PROVIDERS.map(provider => [provider.id, provider] as const))(
    'formats %s model ids as its lowercase id prefix',
    (providerId, provider) => {
      const formatted = formatDirectByokModelId(provider, model('Vendor/Model-ID'));

      expect(formatted).toBe(`${providerId}/vendor/model-id`);
      expect(formatted).toBe(formatted.toLowerCase());
      expect(formatted.startsWith(`${providerId}/`)).toBe(true);
    }
  );

  test('gives the same model id to only one provider', () => {
    const formatted = DIRECT_BYOK_PROVIDERS.map(provider =>
      formatDirectByokModelId(provider, model('shared-model'))
    );

    expect(new Set(formatted).size).toBe(formatted.length);
  });

  test('keeps the default and named provider lists on one value', () => {
    expect(DIRECT_BYOK_PROVIDERS).toBe(directByokProviderList);
  });
});

describe('direct BYOK model sync registry', () => {
  const entries = Object.entries(directByokRegistry);

  test.each(entries)(
    '%s declares a sync source matching its model list',
    (_providerId, { provider, modelSync }) => {
      expect(modelSync.source !== 'static').toBe(isCachedDirectByokModelList(provider.models));
    }
  );

  test.each(entries.filter(([, { modelSync }]) => modelSync.source === 'models-dev'))(
    '%s declares its models.dev id',
    (_providerId, { provider }) => {
      const modelsDevId = 'models_dev_id' in provider ? provider.models_dev_id : undefined;
      expect(modelsDevId).toBeTruthy();
    }
  );

  test.each(
    entries.flatMap(([, { provider, modelSync }]) =>
      modelSync.source === 'static' ? [] : [[provider.id, provider, modelSync] as const]
    )
  )(
    '%s resolves its models URL from its upstream unless overridden',
    (_providerId, provider, modelSync) => {
      const modelsUrl = 'modelsUrl' in modelSync ? modelSync.modelsUrl : undefined;
      expect(resolveDirectByokModelsUrl(provider, modelSync)).toBe(
        modelsUrl ?? `${provider.apiUrl}/models`
      );
    }
  );

  test('keeps morph-byok on its custom models JSON endpoint', () => {
    const { provider, modelSync } = directByokRegistry['morph-byok'];

    expect(resolveDirectByokModelsUrl(provider, modelSync)).toBe(
      'https://www.morphllm.com/api/models/json'
    );
  });
});
