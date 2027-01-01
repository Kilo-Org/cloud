import { describe, expect, test } from '@jest/globals';
import {
  computeModelAllowList,
  getCatalogModelIds,
  modelAccessListsForUpdate,
  modelDenyListForUpdateWithoutCatalog,
  preserveModelAccessOnCatalogChange,
} from '@/lib/organizations/model-allow-list';
import { getEffectiveModelRestrictions } from '@/lib/organizations/model-restrictions';
import type { Organization } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  MODEL_RESTRICTIONS_PLAN,
  getEnforcedModelAllowList,
  hasEnforcedModelRestrictions,
  readModelAllowList,
} from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';
import { buildOpenRouterSnapshot as buildSnapshot } from '@/tests/helpers/openrouter-snapshot.helper';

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

describe('modelAccessListsForUpdate', () => {
  const catalog = new Set(['a/model', 'b/model', 'c/model', 'new/model']);
  // new/model joined the catalog after the lists were last written.
  const stored = {
    model_allow_list: ['a/model', 'b/model'],
    model_deny_list: ['c/model', 'off/catalog'],
  };
  const bothPolicyStates = [false, true].map(disable_new_models => ({
    ...stored,
    disable_new_models,
  }));

  describe('changes', () => {
    test('enables and disables exactly the models it names, in both policy states', () => {
      for (const settings of bothPolicyStates) {
        expect(
          modelAccessListsForUpdate({
            settings,
            catalog,
            request: { kind: 'changes', enable: ['c/model:free'], disable: ['a/model'] },
          })
        ).toEqual({
          modelAllowList: settings.disable_new_models
            ? ['b/model', 'c/model']
            : ['b/model', 'c/model', 'new/model'],
          modelDenyList: settings.disable_new_models ? ['off/catalog'] : ['off/catalog', 'a/model'],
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
            model_allow_list: ['a/model'],
          },
          catalog,
          request: { kind: 'changes', enable: [], disable: [] },
        })
      ).toEqual({
        modelAllowList: ['a/model'],
        modelDenyList: ['off/catalog'],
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
        modelDenyList: [],
      });
    });
  });

  describe('allow', () => {
    test('explicitly approves named catalog models, never unknown ids', () => {
      for (const settings of bothPolicyStates) {
        expect(
          modelAccessListsForUpdate({
            settings,
            catalog,
            request: { kind: 'allow', modelAllowList: ['c/model', 'off/catalog', 'new/model'] },
          })
        ).toEqual({
          modelAllowList: ['c/model', 'new/model'],
          modelDenyList: settings.disable_new_models ? ['off/catalog'] : ['a/model', 'b/model'],
        });
      }
    });

    test('denies catalog models absent from both stored lists when omitted', () => {
      expect(
        modelAccessListsForUpdate({
          settings: { disable_new_models: false, model_allow_list: ['a/model'] },
          catalog,
          request: { kind: 'allow', modelAllowList: ['a/model'] },
        })
      ).toEqual({
        modelAllowList: ['a/model'],
        modelDenyList: ['b/model', 'c/model', 'new/model'],
      });
    });

    test('keeps deny-all when the replacement names only off-catalog models', () => {
      expect(
        modelAccessListsForUpdate({
          settings: { disable_new_models: false, model_allow_list: ['a/model'] },
          catalog,
          request: { kind: 'allow', modelAllowList: ['off/catalog'] },
        })
      ).toEqual({
        modelAllowList: [],
        modelDenyList: ['a/model', 'b/model', 'c/model', 'new/model'],
      });
    });

    test('keeps denying omitted retired models previously in the allow list', () => {
      expect(
        modelAccessListsForUpdate({
          settings: { disable_new_models: false, model_allow_list: ['a/model', 'retired/model'] },
          catalog,
          request: { kind: 'allow', modelAllowList: ['a/model'] },
        })
      ).toEqual({
        modelAllowList: ['a/model'],
        modelDenyList: ['b/model', 'c/model', 'new/model', 'retired/model'],
      });
    });

    test('does not deny variant-suffixed stored approvals matching requested base ids', () => {
      expect(
        modelAccessListsForUpdate({
          settings: {
            disable_new_models: false,
            model_allow_list: ['a/model:free', 'b/model'],
            model_deny_list: [],
          },
          catalog,
          request: {
            kind: 'allow',
            modelAllowList: ['a/model', 'b/model', 'c/model', 'new/model'],
          },
        })
      ).toEqual({
        modelAllowList: ['a/model', 'b/model', 'c/model', 'new/model'],
        modelDenyList: [],
      });
    });
  });

  describe('deny', () => {
    test('replaces inherited denials but can only revoke pinned approvals', () => {
      for (const settings of bothPolicyStates) {
        expect(
          modelAccessListsForUpdate({
            settings,
            catalog,
            request: { kind: 'deny', modelDenyList: ['b/model:free', 'b/model'] },
          })
        ).toEqual({
          modelAllowList: settings.disable_new_models
            ? ['a/model']
            : ['a/model', 'c/model', 'new/model'],
          modelDenyList: settings.disable_new_models ? ['off/catalog'] : ['b/model'],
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

describe('readModelAllowList', () => {
  test('distinguishes an empty list from a missing list', () => {
    expect(readModelAllowList({ model_allow_list: [] })).toEqual([]);
    expect(readModelAllowList({})).toBeUndefined();
  });
});

describe('getEnforcedModelAllowList', () => {
  test('applies to enterprise organizations with an initialized list only', () => {
    const settings = {
      model_allow_list: ['a/model:free', 'b/model'],
    };
    expect(getEnforcedModelAllowList({ plan: 'enterprise', settings })).toEqual(
      new Set(['a/model', 'b/model'])
    );
    expect(getEnforcedModelAllowList({ plan: 'teams', settings })).toBeUndefined();
    expect(getEnforcedModelAllowList({ plan: 'enterprise', settings: {} })).toBeUndefined();
  });
});

describe('hasEnforcedModelRestrictions', () => {
  test('is true only for the canonical model-restrictions plan', () => {
    expect(MODEL_RESTRICTIONS_PLAN).toBe('enterprise');
    expect(hasEnforcedModelRestrictions({ plan: MODEL_RESTRICTIONS_PLAN })).toBe(true);
    expect(hasEnforcedModelRestrictions({ plan: 'enterprise' })).toBe(true);
    expect(hasEnforcedModelRestrictions({ plan: 'teams' })).toBe(false);
    expect(
      hasEnforcedModelRestrictions({ plan: 'free' } as unknown as Pick<Organization, 'plan'>)
    ).toBe(false);
  });
});

describe('getEffectiveModelRestrictions', () => {
  function organizationWithPlan(plan: Organization['plan']): Organization {
    return {
      id: '00000000-0000-4000-8000-000000000001',
      plan,
      settings: {
        provider_allow_list: ['openai'],
        model_deny_list: ['a/model'],
        model_allow_list: ['b/model'],
      },
    } as unknown as Organization;
  }

  test('enforces restrictions for the canonical plan and returns defaults for others', () => {
    expect(getEffectiveModelRestrictions(organizationWithPlan('enterprise'))).toEqual({
      requireModelInCurrentSnapshot: true,
      providerAllowList: ['openai'],
      modelDenyList: ['a/model'],
      modelAllowList: new Set(['b/model']),
      customLlmGrantee: {
        organizationId: '00000000-0000-4000-8000-000000000001',
        groupIds: [],
      },
    });
    expect(getEffectiveModelRestrictions(organizationWithPlan('teams'))).toEqual({
      requireModelInCurrentSnapshot: false,
      modelDenyList: [],
    });
  });
});

describe('preserveModelAccessOnCatalogChange', () => {
  function sqlParameters(value: unknown): unknown[] {
    if (Array.isArray(value)) return value.flatMap(sqlParameters);
    if (value === null || typeof value !== 'object') return [value];
    if ('queryChunks' in value && Array.isArray(value.queryChunks)) {
      return value.queryChunks.flatMap(sqlParameters);
    }
    if ('encoder' in value && 'value' in value) return [value.value];
    return [];
  }

  test('parameterizes the enforced plan in catalog change SQL', async () => {
    const executed: unknown[] = [];
    const tx = {
      execute: async (query: unknown) => {
        executed.push(query);
      },
    } as unknown as DrizzleTransaction;

    await preserveModelAccessOnCatalogChange(
      tx,
      new Set(['a/model', 'b/model']),
      new Set(['a/model'])
    );

    const parameters = executed.flatMap(sqlParameters);
    expect(parameters).toContain('enterprise');
  });
});
