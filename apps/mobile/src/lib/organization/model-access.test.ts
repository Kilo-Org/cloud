/* eslint-disable max-lines -- one module's suite: the catalog derivation, the provider rows, the deny list, the toggles, the save refusals and the form-draft guard share one draft fixture */
import { describe, expect, it } from 'vitest';
import { type TFunction } from 'i18next';

import { i18n } from '@/i18n';
import {
  type CatalogModel,
  catalogProviderSlugs,
  denyListModels,
  denyListRowNote,
  draftsEqual,
  initialDraft,
  isModelAccessFormDraft,
  matchesSearch,
  modelAccessSave,
  normalizeModelId,
  providerRows,
  setModelsAllowed,
  setProvidersAllowed,
  toggleModel,
  toggleProvider,
  usableModelIds,
} from '@/lib/organization/model-access';

function model(id: string, providers: readonly string[]): CatalogModel {
  // Only the fields the module reads: a real catalog entry carries the rest of
  // the gateway's model descriptor, which these helpers never open.
  return { id, name: id, inference_provider_ids: [...providers] } satisfies CatalogModel;
}

const MODELS = [
  model('anthropic/claude', ['anthropic']),
  model('openai/gpt:free', ['openai', 'azure']),
  model('meta/llama', ['amazon-bedrock']),
];

describe('normalizeModelId', () => {
  it('drops the variant suffix', () => {
    expect(normalizeModelId('openai/gpt:free')).toBe('openai/gpt');
    expect(normalizeModelId('openai/gpt')).toBe('openai/gpt');
  });
});

describe('catalog derivation', () => {
  it('lists the provider slugs every catalog model points at, sorted and unique', () => {
    expect(catalogProviderSlugs(MODELS)).toEqual([
      'amazon-bedrock',
      'anthropic',
      'azure',
      'openai',
    ]);
  });
});

describe('providerRows', () => {
  // The organization's own catalog carries only the models its policy admits,
  // so with `anthropic` off it has none of that provider's models at all.
  const AVAILABLE_WITHOUT_ANTHROPIC = [model('openai/gpt', ['openai'])];

  it('keeps a provider the organization policy filtered out, so it can be turned back on', () => {
    expect(
      providerRows({
        catalog: MODELS,
        available: AVAILABLE_WITHOUT_ANTHROPIC,
        savedAllowList: ['azure', 'openai'],
      })
    ).toEqual(['amazon-bedrock', 'anthropic', 'azure', 'openai']);
  });

  it('adds a saved provider no catalog model serves any more, so it stays removable', () => {
    expect(
      providerRows({ catalog: [], available: [], savedAllowList: ['retired-provider'] })
    ).toEqual(['retired-provider']);
  });

  it('expands an absent allow list to every provider of the whole catalog', () => {
    const draft = initialDraft(
      {},
      providerRows({ catalog: MODELS, available: AVAILABLE_WITHOUT_ANTHROPIC, savedAllowList: [] })
    );
    expect(draft.providerAllowList).toEqual(['amazon-bedrock', 'anthropic', 'azure', 'openai']);
  });
});

describe('denyListModels', () => {
  it('keeps a denied model on the list from the unfiltered catalog, one row per bare id', () => {
    const rows = denyListModels({
      catalog: [
        { id: 'openai/gpt', name: 'GPT' },
        { id: 'openai/gpt:free', name: 'GPT (free)' },
        { id: 'meta/llama', name: 'Llama' },
      ],
      available: [{ id: 'anthropic/claude', name: 'Claude' }],
      denyList: ['meta/llama', 'gone/model'],
    });
    expect(rows).toEqual([
      { id: 'anthropic/claude', name: 'Claude' },
      { id: 'gone/model', name: 'gone/model' },
      { id: 'meta/llama', name: 'Llama' },
      { id: 'openai/gpt', name: 'GPT' },
    ]);
  });

  it('carries a retirement date from the first catalog entry naming one', () => {
    const rows = denyListModels({
      catalog: [{ id: 'openai/gpt', name: 'GPT', retires_on: '2026-11-20' }],
      available: [],
      denyList: [],
    });
    expect(rows).toEqual([{ id: 'openai/gpt', name: 'GPT', retiresOn: '2026-11-20' }]);
  });

  it('leaves retiresOn absent when no entry dates the model', () => {
    const rows = denyListModels({
      catalog: [{ id: 'openai/gpt', name: 'GPT' }],
      available: [{ id: 'openai/gpt:free', name: 'GPT (free)' }],
      denyList: [],
    });
    expect(rows).toEqual([{ id: 'openai/gpt', name: 'GPT' }]);
  });
});

describe('denyListRowNote', () => {
  const t = ((key: string, values?: { date?: string }) =>
    key === 'common.modelRetires'
      ? i18n.t('common.modelRetires', { date: values?.date })
      : key) as never as TFunction;

  it('states the English note alone, with the UTC short date', async () => {
    await i18n.changeLanguage('en');
    expect(denyListRowNote({ id: 'z-ai/glm', name: 'Z.ai: GLM', retiresOn: '2026-11-22' }, t)).toBe(
      'Retires Nov 22'
    );
  });

  it('words the note in the catalog language, from the same date', async () => {
    await i18n.changeLanguage('hi');
    try {
      expect(
        denyListRowNote({ id: 'z-ai/glm', name: 'Z.ai: GLM', retiresOn: '2026-11-22' }, t)
      ).toBe('22 नव॰ को बंद हो जाएगा');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('has no note when the entry carries no date', () => {
    expect(denyListRowNote({ id: 'openai/gpt', name: 'GPT' }, t)).toBeUndefined();
  });
});

describe('initialDraft', () => {
  it('treats an absent provider allow list as every catalog provider', () => {
    const draft = initialDraft({ model_deny_list: ['openai/gpt:free'] }, ['openai', 'anthropic']);
    expect(draft.providerAllowList).toEqual(['anthropic', 'openai']);
    expect(draft.modelDenyList).toEqual(['openai/gpt']);
  });

  it('keeps a saved allow list rather than expanding it', () => {
    const draft = initialDraft({ provider_allow_list: ['anthropic'], model_deny_list: [] }, [
      'openai',
      'anthropic',
    ]);
    expect(draft.providerAllowList).toEqual(['anthropic']);
    expect(draft.modelDenyList).toEqual([]);
  });
});

describe('toggles', () => {
  it('adds and removes a provider, canonicalizing a restored legacy slug', () => {
    const allowed = toggleProvider(
      { providerAllowList: ['OpenAI'], modelDenyList: [] },
      'anthropic',
      true
    );
    expect(allowed.providerAllowList).toEqual(['anthropic', 'openai']);
    const removed = toggleProvider(allowed, 'openai', false);
    expect(removed.providerAllowList).toEqual(['anthropic']);
  });

  it('denies a model by its bare id and allows it again', () => {
    const denied = toggleModel(
      { providerAllowList: [], modelDenyList: [] },
      'openai/gpt:free',
      false
    );
    expect(denied.modelDenyList).toEqual(['openai/gpt']);
    expect(toggleModel(denied, 'openai/gpt', true).modelDenyList).toEqual([]);
  });

  it('applies one decision to every listed entry, as the bulk actions do', () => {
    const providers = setProvidersAllowed(
      { providerAllowList: ['OpenAI'], modelDenyList: [] },
      ['openai', 'anthropic'],
      false
    );
    expect(providers.providerAllowList).toEqual([]);

    const models = setModelsAllowed(
      { providerAllowList: [], modelDenyList: ['meta/llama'] },
      ['openai/gpt:free', 'meta/llama'],
      false
    );
    expect(models.modelDenyList).toEqual(['meta/llama', 'openai/gpt']);
  });
});

describe('draftsEqual', () => {
  it('compares both lists in order', () => {
    const draft = { providerAllowList: ['a', 'b'], modelDenyList: [] };
    expect(draftsEqual(draft, { providerAllowList: ['a', 'b'], modelDenyList: [] })).toBe(true);
    expect(draftsEqual(draft, { providerAllowList: ['b', 'a'], modelDenyList: [] })).toBe(false);
    expect(draftsEqual(draft, { providerAllowList: ['a', 'b'], modelDenyList: ['x'] })).toBe(false);
  });
});

describe('usableModelIds', () => {
  it('drops denied models and models whose every provider the draft turned off', () => {
    expect(
      usableModelIds({
        models: MODELS,
        draft: { providerAllowList: ['anthropic', 'azure'], modelDenyList: ['openai/gpt'] },
      })
    ).toEqual(['anthropic/claude']);
  });

  it('keeps a model that names no provider, since the allow list only gates providers', () => {
    expect(
      usableModelIds({
        models: [{ id: 'auto', name: 'Auto' }],
        draft: { providerAllowList: [], modelDenyList: [] },
      })
    ).toEqual(['auto']);
  });
});

describe('modelAccessSave', () => {
  const everyModelDenied = MODELS.map(entry => normalizeModelId(entry.id)).sort();
  const everyProvider = ['amazon-bedrock', 'anthropic', 'azure', 'openai'];
  type SaveParams = Parameters<typeof modelAccessSave>[0];
  /** A save with the catalog loaded, the list untouched and every model known. */
  const save = (params: Partial<SaveParams> & Pick<SaveParams, 'baseline' | 'draft'>) =>
    modelAccessSave({
      savedAllowList: undefined,
      providerCatalogLoaded: true,
      providerListEdited: false,
      models: MODELS,
      ...params,
    });

  it('keeps an already empty saved list writable, since the list itself did not change', () => {
    expect(
      save({
        savedAllowList: [],
        baseline: { providerAllowList: [], modelDenyList: [] },
        draft: { providerAllowList: [], modelDenyList: ['openai/gpt'] },
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: [],
      modelDenyList: ['openai/gpt'],
      modelChanges: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('writes only the models the draft turned off, whatever the provider list says', () => {
    expect(
      save({
        savedAllowList: ['anthropic'],
        baseline: { providerAllowList: ['anthropic'], modelDenyList: [] },
        // `meta/llama` is served only by `amazon-bedrock`, which the provider list
        // excludes, and `openai/gpt:free` is denied through its normalized id.
        draft: { providerAllowList: ['anthropic'], modelDenyList: ['openai/gpt'] },
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: ['anthropic'],
      modelDenyList: ['openai/gpt'],
      modelChanges: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('lists each changed id once, sorted', () => {
    const result = save({
      baseline: { providerAllowList: everyProvider, modelDenyList: ['openai/gpt', 'meta/llama'] },
      draft: {
        providerAllowList: everyProvider,
        modelDenyList: ['openai/gpt', 'x/z', 'a/b', 'x/z'],
      },
    });

    expect(result).toMatchObject({
      modelChanges: { enable: ['meta/llama'], disable: ['a/b', 'x/z'] },
    });
  });

  it('compares ids by their bare form', () => {
    expect(
      save({
        baseline: { providerAllowList: everyProvider, modelDenyList: ['x/y:free', 'q/r'] },
        draft: { providerAllowList: everyProvider, modelDenyList: ['x/y', 'q/r:free', 'n/m:free'] },
      })
    ).toMatchObject({ modelChanges: { enable: [], disable: ['n/m'] } });
  });

  it('allows a model the draft stopped denying while the catalog is unavailable', () => {
    expect(
      save({
        baseline: { providerAllowList: ['anthropic'], modelDenyList: ['meta/llama', 'openai/gpt'] },
        draft: { providerAllowList: ['anthropic'], modelDenyList: ['openai/gpt'] },
        models: [],
      })
    ).toMatchObject({
      modelDenyList: ['openai/gpt'],
      modelChanges: { enable: ['meta/llama'], disable: [] },
    });
  });

  it('writes no model changes when only the provider list moved', () => {
    expect(
      save({
        savedAllowList: ['anthropic'],
        baseline: { providerAllowList: ['anthropic', 'openai'], modelDenyList: ['meta/llama'] },
        draft: { providerAllowList: ['anthropic'], modelDenyList: ['meta/llama'] },
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: ['anthropic'],
      modelDenyList: ['meta/llama'],
      modelChanges: undefined,
    });
  });

  it('refuses to empty a provider list that still had providers', () => {
    expect(
      save({
        savedAllowList: ['anthropic'],
        baseline: { providerAllowList: ['anthropic'], modelDenyList: [] },
        draft: { providerAllowList: [], modelDenyList: [] },
      })
    ).toEqual({ kind: 'empty-provider-list' });
  });

  it('refuses a deny list that would leave no model any member could use', () => {
    expect(
      save({
        baseline: { providerAllowList: everyProvider, modelDenyList: [] },
        draft: { providerAllowList: everyProvider, modelDenyList: everyModelDenied },
      })
    ).toEqual({ kind: 'empty-model-list' });
  });

  it('keeps a policy that already denied every model writable, since the draft does not empty it', () => {
    expect(
      save({
        baseline: { providerAllowList: everyProvider, modelDenyList: everyModelDenied },
        draft: { providerAllowList: everyProvider, modelDenyList: everyModelDenied },
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: undefined,
      modelDenyList: everyModelDenied,
      modelChanges: undefined,
    });
  });

  it('leaves the model guard inert while the catalog is unavailable', () => {
    expect(
      save({
        baseline: { providerAllowList: ['anthropic'], modelDenyList: [] },
        draft: { providerAllowList: ['anthropic'], modelDenyList: ['meta/llama'] },
        models: [],
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: undefined,
      modelDenyList: ['meta/llama'],
      modelChanges: { enable: [], disable: ['meta/llama'] },
    });
  });

  it('leaves the provider list alone while the catalog is unavailable and the list did not move', () => {
    expect(
      save({
        baseline: { providerAllowList: ['anthropic'], modelDenyList: [] },
        draft: { providerAllowList: ['anthropic'], modelDenyList: ['openai/gpt'] },
        providerCatalogLoaded: false,
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: undefined,
      modelDenyList: ['openai/gpt'],
      modelChanges: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('refuses a moved provider list while the catalog is unavailable', () => {
    expect(
      save({
        baseline: { providerAllowList: ['anthropic'], modelDenyList: [] },
        draft: { providerAllowList: ['openai'], modelDenyList: [] },
        providerCatalogLoaded: false,
        providerListEdited: true,
      })
    ).toEqual({ kind: 'provider-catalog-unavailable' });
  });
});

describe('matchesSearch', () => {
  it('matches any field case-insensitively, and everything for an empty query', () => {
    expect(matchesSearch(['OpenAI: GPT-5', 'openai/gpt-5'], 'gpt')).toBe(true);
    expect(matchesSearch(['OpenAI: GPT-5', 'openai/gpt-5'], 'anthropic')).toBe(false);
    expect(matchesSearch(['anything'], '  ')).toBe(true);
    expect(matchesSearch([undefined, 'openai/gpt'], 'GPT')).toBe(true);
  });

  it('folds diacritics so an unaccented query keeps an accented name', () => {
    expect(matchesSearch(['Mistrál Large'], 'mistral')).toBe(true);
    expect(matchesSearch(['Mistrál Large'], 'MISTRAL LARGE')).toBe(true);
    expect(matchesSearch([undefined, 'Mistrál Large'], 'minstral')).toBe(false);
  });
});

describe('isModelAccessFormDraft', () => {
  it('accepts the draft the form starts from', () => {
    expect(
      isModelAccessFormDraft(initialDraft({ model_deny_list: ['openai/gpt:free'] }, ['anthropic']))
    ).toBe(true);
  });

  it('rejects a foreign shape: a string list, a nested list, and a missing list', () => {
    const stringList = { providerAllowList: 'anthropic', modelDenyList: [] };
    expect(isModelAccessFormDraft('anthropic')).toBe(false);
    expect(isModelAccessFormDraft(stringList)).toBe(false);
    expect(isModelAccessFormDraft({ providerAllowList: [], modelDenyList: [7] })).toBe(false);
    expect(isModelAccessFormDraft({ providerAllowList: [] })).toBe(false);
  });
});
