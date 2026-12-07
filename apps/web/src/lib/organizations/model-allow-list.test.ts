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
  modelDenyListForUpdateWithoutCatalog,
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
  // new/model joined the catalog after the lists were last written.
  const stored = {
    model_allow_list: ['a/model', 'b/model'],
    model_allow_list_version: 1 as const,
    model_deny_list: ['c/model', 'off/catalog'],
  };
  const bothPolicyStates = [false, true].map(disable_new_models => ({
    settings: { ...stored, disable_new_models },
    unseen: disable_new_models
      ? { modelAllowList: [], modelDenyList: ['new/model'] }
      : { modelAllowList: ['new/model'], modelDenyList: [] },
  }));

  describe('changes', () => {
    test('enables and disables exactly the models it names, in both policy states', () => {
      for (const { settings, unseen } of bothPolicyStates) {
        expect(
          modelAccessListsForUpdate({
            settings,
            catalog,
            request: { kind: 'changes', enable: ['c/model:free'], disable: ['a/model'] },
          })
        ).toEqual({
          modelAllowList: ['b/model', 'c/model', ...unseen.modelAllowList].toSorted(),
          modelDenyList: ['off/catalog', 'a/model', ...unseen.modelDenyList],
        });
      }
    });

    test('leaves models it does not name alone, whatever a stale form shows', () => {
      // The form was loaded before new/model and before another admin disabled b/model.
      expect(
        modelAccessListsForUpdate({
          settings: {
            ...stored,
            disable_new_models: true,
            model_deny_list: ['b/model', 'c/model'],
          },
          catalog,
          request: { kind: 'changes', enable: [], disable: [] },
        })
      ).toEqual({
        modelAllowList: ['a/model'],
        modelDenyList: ['b/model', 'c/model', 'new/model'],
      });
    });

    test('lets a disable win over an enable of the same model', () => {
      expect(
        modelAccessListsForUpdate({
          settings: stored,
          catalog,
          request: { kind: 'changes', enable: ['c/model'], disable: ['c/model'] },
        }).modelAllowList
      ).toEqual(['a/model', 'b/model', 'new/model']);
    });

    test('starts an uninitialized list from the catalog minus the stored deny list', () => {
      expect(
        modelAccessListsForUpdate({
          settings: { disable_new_models: true, model_deny_list: ['c/model'] },
          catalog,
          request: { kind: 'changes', enable: [], disable: ['a/model'] },
        })
      ).toEqual({
        modelAllowList: ['b/model', 'new/model'],
        modelDenyList: ['c/model', 'a/model'],
      });
    });
  });

  describe('allow', () => {
    test('is the complete list among seen models; unseen ones follow the policy', () => {
      for (const { settings, unseen } of bothPolicyStates) {
        expect(
          modelAccessListsForUpdate({
            settings,
            catalog,
            request: { kind: 'allow', modelAllowList: ['c/model', 'off/catalog', 'new/model'] },
          })
        ).toEqual({
          modelAllowList: ['c/model', ...unseen.modelAllowList],
          modelDenyList: ['a/model', 'b/model', ...unseen.modelDenyList],
        });
      }
    });
  });

  describe('deny', () => {
    test('enables the stored-denied models it no longer lists; unseen ones follow the policy', () => {
      for (const { settings, unseen } of bothPolicyStates) {
        expect(
          modelAccessListsForUpdate({
            settings,
            catalog,
            request: { kind: 'deny', modelDenyList: ['b/model:free', 'b/model'] },
          })
        ).toEqual({
          modelAllowList: ['a/model', 'c/model', ...unseen.modelAllowList],
          modelDenyList: ['b/model', ...unseen.modelDenyList],
        });
      }
    });
  });
});

describe('modelDenyListForUpdateWithoutCatalog', () => {
  test('applies changes and deny lists to the stored deny list, and needs a catalog for allow', () => {
    const settings = { model_deny_list: ['a/model', 'b/model'] };
    expect(
      modelDenyListForUpdateWithoutCatalog(settings, {
        kind: 'changes',
        enable: ['a/model'],
        disable: ['c/model'],
      })
    ).toEqual(['b/model', 'c/model']);
    expect(
      modelDenyListForUpdateWithoutCatalog(settings, { kind: 'deny', modelDenyList: ['d/model'] })
    ).toEqual(['d/model']);
    expect(
      modelDenyListForUpdateWithoutCatalog(settings, { kind: 'allow', modelAllowList: [] })
    ).toBeUndefined();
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
