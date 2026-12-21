import { describe, expect, test } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type {
  NormalizedOpenRouterResponse,
  NormalizedProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import {
  computeModelAllowList,
  getCatalogModelIds,
  modelAccessListsForUpdate,
  modelDenyListForUpdateWithoutCatalog,
  preserveModelAccessOnCatalogChange,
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

describe('preserveModelAccessOnCatalogChange', () => {
  async function catalogChangeQuery(
    previous: string[] | null,
    current: string[]
  ): Promise<string | undefined> {
    const executed: unknown[] = [];
    const tx = {
      execute: async (query: unknown) => {
        executed.push(query);
      },
    } as unknown as Parameters<typeof preserveModelAccessOnCatalogChange>[0];

    await preserveModelAccessOnCatalogChange(
      tx,
      previous ? new Set(previous) : null,
      new Set(current)
    );

    const dialect = new PgDialect();
    return executed
      .map(query => dialect.sqlToQuery(query as SQL).sql)
      .find(statement => statement.includes('UPDATE organizations'));
  }

  test('skips the forgotten-model subquery when the catalog only adds models', async () => {
    const query = await catalogChangeQuery(
      ['a/model', 'b/model'],
      ['a/model', 'b/model', 'c/model']
    );
    expect(query).toContain('EXCEPT');
    expect(query).not.toContain('LEFT JOIN LATERAL');
    expect(query).not.toContain('removed_catalog');
    // Baseline initialization and the explicit deny-all check only.
    expect(query?.match(/split_part\(/g) ?? []).toHaveLength(2);
    expect(query?.match(/jsonb_agg\(/g) ?? []).toHaveLength(1);
  });

  test('computes forgotten models once with a set difference', async () => {
    const query = await catalogChangeQuery(
      ['a/model', 'b/model', 'c/model'],
      ['a/model', 'b/model']
    );
    expect(query).toContain('LEFT JOIN LATERAL');
    expect(query).toContain('EXCEPT');
    expect(query?.match(/params\.removed_catalog/g) ?? []).toHaveLength(1);
    // Baseline, forgotten, and the explicit deny-all check only.
    expect(query?.match(/split_part\(/g) ?? []).toHaveLength(3);
    expect(query?.match(/jsonb_agg\(/g) ?? []).toHaveLength(2);
  });

  test('returns without executing SQL when the catalog is unchanged', async () => {
    const executed: unknown[] = [];
    const tx = {
      execute: async (query: unknown) => {
        executed.push(query);
      },
    } as unknown as Parameters<typeof preserveModelAccessOnCatalogChange>[0];

    await preserveModelAccessOnCatalogChange(tx, new Set(['a/model']), new Set(['a/model']));

    expect(executed).toHaveLength(0);
  });
});
