import { describe, expect, test } from '@jest/globals';
import type {
  NormalizedOpenRouterResponse,
  NormalizedProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import {
  classifyModelAccessLists,
  computeModelAllowList,
  getCatalogModelIds,
  modelAccessListsAfterSync,
  modelAccessListsForUpdate,
  modelIdListsEqual,
  withModelAllowList,
} from '@/lib/organizations/model-allow-list';
import {
  getEnforcedModelAllowList,
  readModelAllowList,
} from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';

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

describe('classifyModelAccessLists', () => {
  const catalog = new Set(['a/model', 'b/model', 'c/model', 'd/model']);
  const lists = {
    modelAllowList: ['c/model', 'a/model:free', 'gone/model', 'b/model'],
    modelDenyList: ['b/model:free', 'other/model'],
    catalog,
  };

  test('keeps catalog models that are not denied and disables unseen ones with the policy', () => {
    expect(classifyModelAccessLists({ ...lists, disablesNewModels: true })).toEqual({
      modelAllowList: ['a/model', 'c/model'],
      modelDenyList: ['b/model:free', 'other/model', 'd/model'],
    });
  });

  test('enables unseen models without the policy, but not models the deny list holds', () => {
    expect(classifyModelAccessLists({ ...lists, disablesNewModels: false })).toEqual({
      modelAllowList: ['a/model', 'c/model', 'd/model'],
      modelDenyList: ['b/model:free', 'other/model'],
    });
  });

  test('leaves lists that cover the catalog unchanged in both policy states', () => {
    for (const disablesNewModels of [false, true]) {
      expect(
        classifyModelAccessLists({
          modelAllowList: ['a/model', 'b/model'],
          modelDenyList: ['d/model', 'c/model'],
          catalog,
          disablesNewModels,
        })
      ).toEqual({ modelAllowList: ['a/model', 'b/model'], modelDenyList: ['d/model', 'c/model'] });
    }
  });
});

describe('modelAccessListsAfterSync', () => {
  const previousCatalog = new Set(['a/model', 'b/model', 'c/model']);
  const currentCatalog = new Set(['a/model', 'b/model', 'd/model']);

  test('recomputes the list for an org without the policy, repairing a missed model', () => {
    expect(
      modelAccessListsAfterSync({
        modelAllowList: ['a/model', 'c/model'],
        modelDenyList: ['d/model'],
        disablesNewModels: false,
        superseded: false,
        previousCatalog,
        currentCatalog,
      })
    ).toEqual({ modelAllowList: ['a/model', 'b/model'], modelDenyList: ['d/model'] });
  });

  test('never adds new models for an org with the policy, and puts them on the deny list', () => {
    expect(
      modelAccessListsAfterSync({
        modelAllowList: ['a/model', 'c/model'],
        modelDenyList: ['b/model'],
        disablesNewModels: true,
        superseded: false,
        previousCatalog,
        currentCatalog,
      })
    ).toEqual({ modelAllowList: ['a/model'], modelDenyList: ['b/model', 'd/model'] });
  });

  test('does not repair a model an earlier sync missed for an org with the policy', () => {
    expect(
      modelAccessListsAfterSync({
        modelAllowList: ['a/model'],
        modelDenyList: [],
        disablesNewModels: true,
        superseded: false,
        previousCatalog: currentCatalog,
        currentCatalog,
      })
    ).toEqual({ modelAllowList: ['a/model'], modelDenyList: ['b/model', 'd/model'] });
  });

  test('initializes an uninitialized policy list without the models new this cycle', () => {
    expect(
      modelAccessListsAfterSync({
        modelAllowList: undefined,
        modelDenyList: ['a/model'],
        disablesNewModels: true,
        superseded: false,
        previousCatalog,
        currentCatalog,
      })
    ).toEqual({ modelAllowList: ['b/model'], modelDenyList: ['a/model', 'd/model'] });
  });

  test('only removes denied models when a newer snapshot was published', () => {
    const params = {
      modelDenyList: ['b/model'],
      superseded: true,
      previousCatalog,
      currentCatalog,
    };
    expect(
      modelAccessListsAfterSync({
        ...params,
        modelAllowList: ['a/model', 'b/model', 'c/model'],
        disablesNewModels: true,
      })
    ).toEqual({ modelAllowList: ['a/model', 'c/model'], modelDenyList: ['b/model'] });
    expect(
      modelAccessListsAfterSync({ ...params, modelAllowList: undefined, disablesNewModels: true })
    ).toEqual({ modelAllowList: undefined, modelDenyList: ['b/model'] });
  });
});

describe('modelAccessListsForUpdate', () => {
  const catalog = new Set(['a/model', 'b/model', 'c/model', 'new/model']);

  test('keeps a stored-denied model the client lists in neither list disabled in both policy states', () => {
    for (const disable_new_models of [false, true]) {
      expect(
        modelAccessListsForUpdate({
          settings: {
            disable_new_models,
            model_allow_list: ['a/model', 'b/model', 'new/model'],
            model_allow_list_version: 1,
            model_deny_list: ['c/model'],
          },
          catalog,
          modelDenyList: [],
          modelAllowList: ['a/model', 'b/model'],
        })
      ).toEqual({
        modelAllowList: ['a/model', 'b/model', 'new/model'],
        modelDenyList: ['c/model'],
      });
    }
  });

  describe('without disable_new_models', () => {
    test('applies the changes the client made, starting from the fallback for an unmarked list', () => {
      expect(
        modelAccessListsForUpdate({
          settings: { model_deny_list: ['a/model'] },
          catalog,
          modelDenyList: ['b/model:free', 'b/model', 'off/catalog'],
          modelAllowList: ['a/model', 'c/model'],
        })
      ).toEqual({
        modelAllowList: ['a/model', 'c/model', 'new/model'],
        modelDenyList: ['b/model', 'off/catalog'],
      });
    });

    test('enables a model the organization has not seen unless the client disables it', () => {
      expect(
        modelAccessListsForUpdate({
          settings: {
            model_allow_list: ['a/model', 'b/model'],
            model_allow_list_version: 1,
            model_deny_list: ['c/model'],
          },
          catalog,
          modelDenyList: ['c/model', 'new/model'],
          modelAllowList: ['b/model'],
        })
      ).toEqual({
        modelAllowList: ['a/model', 'b/model'],
        modelDenyList: ['c/model', 'new/model'],
      });
      expect(
        modelAccessListsForUpdate({
          settings: {
            model_allow_list: ['a/model', 'b/model'],
            model_allow_list_version: 1,
            model_deny_list: ['c/model'],
          },
          catalog,
          modelDenyList: ['c/model'],
          modelAllowList: ['a/model', 'b/model'],
        })
      ).toEqual({
        modelAllowList: ['a/model', 'b/model', 'new/model'],
        modelDenyList: ['c/model'],
      });
    });

    test('enables an unseen model on a deny-only save from an older client', () => {
      expect(
        modelAccessListsForUpdate({
          settings: {
            model_allow_list: ['a/model', 'b/model'],
            model_allow_list_version: 1,
            model_deny_list: ['c/model'],
          },
          catalog,
          modelDenyList: ['b/model'],
          modelAllowList: undefined,
        })
      ).toEqual({
        modelAllowList: ['a/model', 'c/model', 'new/model'],
        modelDenyList: ['b/model'],
      });
    });

    test('derives the deny list from an allow list sent alone', () => {
      expect(
        modelAccessListsForUpdate({
          settings: { model_deny_list: ['off/catalog', 'gone/model', 'a/model'] },
          catalog,
          modelDenyList: undefined,
          modelAllowList: ['a/model', 'gone/model'],
        })
      ).toEqual({
        modelAllowList: ['a/model'],
        modelDenyList: ['off/catalog', 'b/model', 'c/model', 'new/model'],
      });
    });
  });

  describe('with disable_new_models', () => {
    const settings = {
      disable_new_models: true,
      model_allow_list: ['a/model', 'b/model'],
      model_allow_list_version: 1 as const,
      model_deny_list: ['c/model', 'new/model'],
    };

    test('keeps a model the client listed in neither list in its current state', () => {
      expect(
        modelAccessListsForUpdate({
          settings: { ...settings, model_deny_list: ['c/model'] },
          catalog,
          modelDenyList: ['a/model'],
          modelAllowList: ['b/model', 'c/model'],
        })
      ).toEqual({
        modelAllowList: ['b/model', 'c/model'],
        modelDenyList: ['a/model', 'new/model'],
      });
    });

    test('does not enable a catalog model the organization has not classified yet', () => {
      // What the forms send for a model new since they loaded: it is not on the loaded deny list,
      // so it is listed as allowed.
      expect(
        modelAccessListsForUpdate({
          settings: { ...settings, model_deny_list: ['c/model'] },
          catalog,
          modelDenyList: ['c/model'],
          modelAllowList: ['a/model', 'b/model', 'new/model'],
        })
      ).toEqual({
        modelAllowList: ['a/model', 'b/model'],
        modelDenyList: ['c/model', 'new/model'],
      });
    });

    test('treats an allow list sent alone as the complete list', () => {
      expect(
        modelAccessListsForUpdate({
          settings,
          catalog,
          modelDenyList: undefined,
          modelAllowList: ['c/model'],
        })
      ).toEqual({
        modelAllowList: ['c/model'],
        modelDenyList: ['new/model', 'a/model', 'b/model'],
      });
    });

    test('enables only the models a deny list sent alone no longer denies', () => {
      expect(
        modelAccessListsForUpdate({
          settings,
          catalog,
          modelDenyList: ['new/model', 'b/model'],
          modelAllowList: undefined,
        })
      ).toEqual({
        modelAllowList: ['a/model', 'c/model'],
        modelDenyList: ['new/model', 'b/model'],
      });
    });

    test('starts an uninitialized list from the catalog minus the stored deny list', () => {
      expect(
        modelAccessListsForUpdate({
          settings: { disable_new_models: true, model_deny_list: ['c/model'] },
          catalog,
          modelDenyList: ['c/model', 'a/model'],
          modelAllowList: ['b/model'],
        })
      ).toEqual({
        modelAllowList: ['b/model', 'new/model'],
        modelDenyList: ['c/model', 'a/model'],
      });
    });
  });
});

describe('modelIdListsEqual', () => {
  test('compares element by element and treats an absent list as different', () => {
    expect(modelIdListsEqual(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(modelIdListsEqual(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(modelIdListsEqual(['a'], ['a', 'b'])).toBe(false);
    expect(modelIdListsEqual(undefined, [])).toBe(false);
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

describe('getEnforcedModelAllowList', () => {
  test('applies to enterprise organizations with a marked list only', () => {
    const settings = {
      model_allow_list: ['a/model:free', 'b/model'],
      model_allow_list_version: 1 as const,
    };
    expect(getEnforcedModelAllowList({ plan: 'enterprise', settings })).toEqual(
      new Set(['a/model', 'b/model'])
    );
    expect(getEnforcedModelAllowList({ plan: 'teams', settings })).toBeUndefined();
    expect(
      getEnforcedModelAllowList({ plan: 'enterprise', settings: { model_allow_list: ['a/model'] } })
    ).toBeUndefined();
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
