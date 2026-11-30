import { describe, expect, test } from '@jest/globals';
import type {
  NormalizedOpenRouterResponse,
  NormalizedProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import {
  computeModelAllowList,
  getCatalogModelIds,
  modelAllowListAfterSync,
  modelAllowListsEqual,
  readModelAllowList,
  updateModelAllowListForCatalogChange,
  withModelAllowList,
} from '@/lib/organizations/model-allow-list';

function buildSnapshot(
  providers: Array<{ slug: string; models: string[]; byokOnly?: boolean }>
): NormalizedOpenRouterResponse {
  const mapped: NormalizedProvider[] = providers.map(({ slug, models, byokOnly }) => ({
    name: slug,
    displayName: slug,
    slug,
    ...(byokOnly ? { byokOnly } : {}),
    dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
    models: models.map(modelSlug => ({
      slug: modelSlug,
      name: modelSlug,
      author: slug,
      description: '',
      context_length: 0,
      input_modalities: [],
      output_modalities: [],
      group: 'other',
      updated_at: '',
      endpoint: {
        provider_display_name: slug,
        is_free: false,
        pricing: { prompt: '0', completion: '0' },
      },
    })),
  }));
  return {
    providers: mapped,
    total_providers: mapped.length,
    total_models: mapped.reduce((sum, p) => sum + p.models.length, 0),
    generated_at: '2026-01-01T00:00:00Z',
  };
}

describe('getCatalogModelIds', () => {
  test('collects normalized model ids across Kilo-route providers only', () => {
    const snapshot = buildSnapshot([
      { slug: 'openai', models: ['openai/gpt-4o', 'openai/gpt-4o:free'] },
      { slug: 'azure', models: ['openai/gpt-4o'] },
      { slug: 'byok-only', models: ['byok/only-model'], byokOnly: true },
    ]);

    expect([...getCatalogModelIds(snapshot)]).toEqual(['openai/gpt-4o']);
  });
});

describe('computeModelAllowList', () => {
  test('is the catalog minus the normalized deny list, sorted', () => {
    expect(
      computeModelAllowList(
        ['z-ai/glm-5', 'openai/gpt-4o', 'anthropic/claude-4.5'],
        ['openai/gpt-4o:free', 'not/in-catalog']
      )
    ).toEqual(['anthropic/claude-4.5', 'z-ai/glm-5']);
  });

  test('allows the whole catalog without a deny list', () => {
    expect(computeModelAllowList(new Set(['b/model', 'a/model']), undefined)).toEqual([
      'a/model',
      'b/model',
    ]);
  });
});

describe('updateModelAllowListForCatalogChange', () => {
  const previousCatalog = new Set(['a/model', 'b/model', 'c/model']);
  const currentCatalog = new Set(['a/model', 'b/model', 'd/model', 'e/model']);

  test('adds models new to the catalog and drops models that left it', () => {
    expect(
      updateModelAllowListForCatalogChange({
        modelAllowList: ['a/model', 'c/model'],
        modelDenyList: ['b/model'],
        previousCatalog,
        currentCatalog,
      })
    ).toEqual(['a/model', 'd/model', 'e/model']);
  });

  test('leaves denied models out, including ones new to the catalog', () => {
    expect(
      updateModelAllowListForCatalogChange({
        modelAllowList: ['a/model', 'b/model', 'c/model'],
        modelDenyList: ['d/model', 'a/model:free'],
        previousCatalog,
        currentCatalog,
      })
    ).toEqual(['b/model', 'e/model']);
  });

  test('does not re-add a model the organization left off while it stays in the catalog', () => {
    expect(
      updateModelAllowListForCatalogChange({
        modelAllowList: ['b/model'],
        modelDenyList: [],
        previousCatalog,
        currentCatalog,
      })
    ).toEqual(['b/model', 'd/model', 'e/model']);
  });

  test('initializes an absent list from the current catalog and deny list', () => {
    expect(
      updateModelAllowListForCatalogChange({
        modelAllowList: undefined,
        modelDenyList: ['e/model'],
        previousCatalog,
        currentCatalog,
      })
    ).toEqual(['a/model', 'b/model', 'd/model']);
  });
});

describe('modelAllowListAfterSync', () => {
  const previousCatalog = new Set(['a/model', 'b/model', 'c/model']);
  const currentCatalog = new Set(['a/model', 'b/model', 'd/model']);

  test('recomputes the list for an org without the policy, repairing a missed model', () => {
    expect(
      modelAllowListAfterSync({
        modelAllowList: ['a/model', 'c/model'],
        modelDenyList: ['d/model'],
        disablesNewModels: false,
        superseded: false,
        previousCatalog,
        currentCatalog,
      })
    ).toEqual(['a/model', 'b/model']);
  });

  test('only applies the catalog change for an org with the policy', () => {
    expect(
      modelAllowListAfterSync({
        modelAllowList: ['a/model', 'c/model'],
        modelDenyList: [],
        disablesNewModels: true,
        superseded: false,
        previousCatalog,
        currentCatalog,
      })
    ).toEqual(['a/model', 'd/model']);
  });

  test('only removes denied models when a newer snapshot was published', () => {
    const params = {
      modelDenyList: ['b/model'],
      superseded: true,
      previousCatalog,
      currentCatalog,
    };
    expect(
      modelAllowListAfterSync({
        ...params,
        modelAllowList: ['a/model', 'b/model', 'c/model'],
        disablesNewModels: false,
      })
    ).toEqual(['a/model', 'c/model']);
    expect(
      modelAllowListAfterSync({ ...params, modelAllowList: undefined, disablesNewModels: true })
    ).toBeUndefined();
  });
});

describe('modelAllowListsEqual', () => {
  test('compares element by element and treats an absent list as different', () => {
    expect(modelAllowListsEqual(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(modelAllowListsEqual(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(modelAllowListsEqual(['a'], ['a', 'b'])).toBe(false);
    expect(modelAllowListsEqual(undefined, [])).toBe(false);
  });
});

describe('readModelAllowList', () => {
  test('trusts the list only when its marker is set', () => {
    expect(readModelAllowList({ model_allow_list: ['a'], model_allow_list_version: 1 })).toEqual([
      'a',
    ]);
    expect(readModelAllowList({ model_allow_list: ['legacy'] })).toBeUndefined();
    expect(readModelAllowList({})).toBeUndefined();
  });
});

describe('withModelAllowList', () => {
  test('writes the list with its marker, or clears both', () => {
    expect(withModelAllowList({ model_allow_list: ['legacy'], default_model: 'm' }, ['a'])).toEqual(
      { model_allow_list: ['a'], model_allow_list_version: 1, default_model: 'm' }
    );
    expect(
      withModelAllowList({ model_allow_list: ['a'], model_allow_list_version: 1 }, undefined)
    ).toEqual({ model_allow_list: undefined, model_allow_list_version: undefined });
  });
});
