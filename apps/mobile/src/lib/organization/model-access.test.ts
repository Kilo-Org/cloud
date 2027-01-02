/* eslint-disable max-lines -- the catalog, toggles, save refusals and form-draft guard share one draft fixture */
import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import { describe, expect, it, vi } from 'vitest';
import { type TFunction } from 'i18next';

import { i18n } from '@/i18n';
import {
  type CatalogModel,
  catalogProviderSlugs,
  draftsEqual,
  hasCatalogProviders,
  hasUsableModel,
  initialDraft,
  matchesPreparedSearch,
  matchesSearch,
  modelAccessSave,
  modelRowNote,
  modelRows,
  prepareSearchFields,
  prepareSearchQuery,
  prepareUsableModels,
  providerRows,
  setModelsAllowed,
  setProvidersAllowed,
  toggleModel,
  toggleProvider,
  usableModelIds,
} from '@/lib/organization/model-access';
import { formEdits, isModelAccessFormDraft } from '@/lib/organization/model-access-form-state';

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

describe('hasCatalogProviders', () => {
  it('matches whether catalogProviderSlugs finds any provider', () => {
    const cases: CatalogModel[][] = [
      [],
      [{ id: 'no-providers', name: 'No providers' }],
      [model('blank', ['  ', ''])],
      [model('mixed-case', ['OpenAI'])],
      [model('model-shaped', ['openai/gpt-4o'])],
    ];
    for (const catalog of cases) {
      expect(hasCatalogProviders(catalog)).toBe(catalogProviderSlugs(catalog).length > 0);
    }
  });

  it('exits on the first valid normalized provider without reading later models or sorting', () => {
    let reads = 0;
    const catalog: CatalogModel[] = [
      { id: 'blank', name: 'Blank', inference_provider_ids: ['  ', ''] },
      {
        name: 'first',
        get id() {
          return 'first';
        },
        get inference_provider_ids() {
          reads += 1;
          return ['OpenAI'];
        },
      },
      {
        name: 'later',
        get id() {
          return 'later';
        },
        get inference_provider_ids() {
          reads += 1;
          return ['anthropic'];
        },
      },
    ];
    const localeCompare = vi.spyOn(String.prototype, 'localeCompare');
    try {
      expect(hasCatalogProviders(catalog)).toBe(true);
      expect(reads).toBe(1);
      expect(localeCompare).not.toHaveBeenCalled();
    } finally {
      localeCompare.mockRestore();
    }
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
      providerRows({ catalog: MODELS, available: AVAILABLE_WITHOUT_ANTHROPIC, savedAllowList: [] }),
      []
    );
    expect(draft.providerAllowList).toEqual(['amazon-bedrock', 'anthropic', 'azure', 'openai']);
  });
});

describe('modelRows', () => {
  it('keeps dedicated routes exempt without the gateway catalog, even for configured variants', () => {
    const rows = modelRows({
      catalog: [],
      available: [
        { id: 'private/one:free', name: 'Private', isCustomLlm: true },
        { id: 'direct/one:exacto', name: 'Direct', hasUserByokAvailable: true },
        { id: 'ordinary/one', name: 'Ordinary' },
      ],
      configuredIds: ['direct/one', 'private/one'],
    });
    expect(rows).toEqual([
      { id: 'direct/one', name: 'Direct', exempt: true },
      { id: 'ordinary/one', name: 'Ordinary' },
      { id: 'private/one', name: 'Private', exempt: true },
    ]);
  });

  it('keeps public custom and BYOK-capable rows in policy and exempts dedicated entries', () => {
    const rows = modelRows({
      catalog: [
        { id: 'public/one:free', name: 'One', isCustomLlm: true },
        { id: 'public/two', name: 'Two', hasUserByokAvailable: true },
        { id: 'kilo-auto/free', name: 'Auto' },
      ],
      available: [
        { id: 'private/one', name: 'Private One', isCustomLlm: true },
        { id: 'direct/one', name: 'Direct One', hasUserByokAvailable: true },
        { id: 'public/one', name: 'One', isCustomLlm: true },
        { id: 'public/two:exacto', name: 'Two', hasUserByokAvailable: true },
      ],
      configuredIds: [],
    });
    expect(rows.filter(row => row.exempt).map(row => row.id)).toEqual([
      'direct/one',
      'kilo-auto/free',
      'private/one',
    ]);
  });

  it('keeps a denied model on the list from the unfiltered catalog, one row per bare id', () => {
    const rows = modelRows({
      catalog: [
        { id: 'openai/gpt', name: 'GPT' },
        { id: 'openai/gpt:free', name: 'GPT (free)' },
        { id: 'meta/llama', name: 'Llama' },
      ],
      available: [{ id: 'anthropic/claude', name: 'Claude' }],
      configuredIds: ['meta/llama', 'gone/model'],
    });
    expect(rows).toEqual([
      { id: 'anthropic/claude', name: 'Claude' },
      { id: 'gone/model', name: 'gone/model' },
      { id: 'meta/llama', name: 'Llama' },
      { id: 'openai/gpt', name: 'GPT' },
    ]);
  });

  it('carries a retirement date from the first catalog entry naming one', () => {
    const rows = modelRows({
      catalog: [{ id: 'openai/gpt', name: 'GPT', retires_on: '2026-11-20' }],
      available: [],
      configuredIds: [],
    });
    expect(rows).toEqual([{ id: 'openai/gpt', name: 'GPT', retiresOn: '2026-11-20' }]);
  });

  it('leaves retiresOn absent when no entry dates the model', () => {
    const rows = modelRows({
      catalog: [{ id: 'openai/gpt', name: 'GPT' }],
      available: [{ id: 'openai/gpt:free', name: 'GPT (free)' }],
      configuredIds: [],
    });
    expect(rows).toEqual([{ id: 'openai/gpt', name: 'GPT' }]);
  });
});

describe('modelRowNote', () => {
  const t = ((key: string, values?: { date?: string }) =>
    key === 'common.modelRetires'
      ? i18n.t('common.modelRetires', { date: values?.date })
      : key) as never as TFunction;

  it('states the English note alone, with the UTC short date', async () => {
    await i18n.changeLanguage('en');
    expect(modelRowNote({ id: 'z-ai/glm', name: 'Z.ai: GLM', retiresOn: '2026-11-22' }, t)).toBe(
      'Retires Nov 22'
    );
  });

  it('words the note in the catalog language, from the same date', async () => {
    await i18n.changeLanguage('hi');
    try {
      expect(modelRowNote({ id: 'z-ai/glm', name: 'Z.ai: GLM', retiresOn: '2026-11-22' }, t)).toBe(
        '22 नव॰ को बंद हो जाएगा'
      );
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('has no note when the entry carries no date', () => {
    expect(modelRowNote({ id: 'openai/gpt', name: 'GPT' }, t)).toBeUndefined();
  });
});

describe('initialDraft', () => {
  it('uses the normalized catalog minus denied ids only when uninitialized', () => {
    const draft = initialDraft(
      { model_deny_list: ['openai/gpt:free'] },
      ['openai', 'anthropic'],
      ['openai/gpt', 'anthropic/claude:free', 'anthropic/claude']
    );
    expect(draft.providerAllowList).toEqual(['anthropic', 'openai']);
    expect(draft.modelAllowList).toEqual(['anthropic/claude']);
  });

  it('keeps normalized saved ids even off catalog, ignoring conflicting deny data', () => {
    const draft = initialDraft(
      {
        provider_allow_list: ['anthropic'],
        model_allow_list: ['other/model', 'openai/gpt:free', 'openai/gpt'],
        model_deny_list: ['openai/gpt'],
      },
      ['openai', 'anthropic'],
      ['openai/gpt', 'anthropic/claude']
    );
    expect(draft).toEqual({
      providerAllowList: ['anthropic'],
      modelAllowList: ['openai/gpt', 'other/model'],
      pendingAutoEnable: ['anthropic/claude'],
    });
  });

  it('treats an empty list as initialized', () => {
    expect(initialDraft({ model_allow_list: [] }, [], ['openai/gpt']).modelAllowList).toEqual([]);
  });
});

describe('toggles', () => {
  it('adds and removes a provider, canonicalizing a restored legacy slug', () => {
    const allowed = toggleProvider(
      { providerAllowList: ['OpenAI'], modelAllowList: [] },
      'anthropic',
      true
    );
    expect(allowed.providerAllowList).toEqual(['anthropic', 'openai']);
    const removed = toggleProvider(allowed, 'openai', false);
    expect(removed.providerAllowList).toEqual(['anthropic']);
  });

  it('denies a model by its bare id and allows it again', () => {
    const denied = toggleModel(
      { providerAllowList: [], modelAllowList: ['openai/gpt'] },
      'openai/gpt:free',
      false
    );
    expect(denied.modelAllowList).toEqual([]);
    expect(toggleModel(denied, 'openai/gpt', true).modelAllowList).toEqual(['openai/gpt']);
  });

  it('applies one decision to every listed entry, as the bulk actions do', () => {
    const providers = setProvidersAllowed(
      { providerAllowList: ['OpenAI'], modelAllowList: [] },
      ['openai', 'anthropic'],
      false
    );
    expect(providers.providerAllowList).toEqual([]);

    const models = setModelsAllowed(
      { providerAllowList: [], modelAllowList: ['meta/llama'] },
      ['openai/gpt:free', 'meta/llama'],
      true
    );
    expect(models.modelAllowList).toEqual(['meta/llama', 'openai/gpt']);
  });
});

describe('draftsEqual', () => {
  it('compares both lists in order', () => {
    const draft = { providerAllowList: ['a', 'b'], modelAllowList: [] };
    expect(draftsEqual(draft, { providerAllowList: ['a', 'b'], modelAllowList: [] })).toBe(true);
    expect(draftsEqual(draft, { providerAllowList: ['b', 'a'], modelAllowList: [] })).toBe(false);
    expect(draftsEqual(draft, { providerAllowList: ['a', 'b'], modelAllowList: ['x'] })).toBe(
      false
    );
  });
});

describe('usableModelIds', () => {
  it('drops denied models and models whose every provider the draft turned off', () => {
    expect(
      usableModelIds({
        models: MODELS,
        draft: {
          providerAllowList: ['anthropic', 'azure'],
          modelAllowList: ['anthropic/claude', 'meta/llama'],
        },
      })
    ).toEqual(['anthropic/claude']);
  });

  it('keeps a model that names no provider, since the allow list only gates providers', () => {
    expect(
      usableModelIds({
        models: [{ id: 'auto', name: 'Auto' }],
        draft: { providerAllowList: [], modelAllowList: ['auto'] },
      })
    ).toEqual(['auto']);
  });
});

describe('hasUsableModel', () => {
  it('agrees with usableModelIds on virtual routers, exemptions and provider rules', () => {
    const cases: Parameters<typeof usableModelIds>[0][] = [
      {
        models: MODELS,
        draft: {
          providerAllowList: ['anthropic', 'azure'],
          modelAllowList: ['anthropic/claude', 'meta/llama'],
        },
      },
      {
        models: [{ id: 'kilo-auto/free', name: 'Auto' }],
        draft: { providerAllowList: [], modelAllowList: ['kilo-auto/free'] },
      },
      {
        models: [{ id: 'kilo-auto/free', name: 'Auto' }],
        draft: { providerAllowList: [], modelAllowList: ['kilo-auto/free'] },
        exemptModelIds: new Set(['kilo-auto/free']),
      },
      {
        models: [model('openai/gpt:free', ['OpenAI'])],
        draft: { providerAllowList: ['openai'], modelAllowList: ['openai/gpt'] },
      },
      {
        models: [model('openai/gpt', ['openai/gpt-4o'])],
        draft: { providerAllowList: ['openai'], modelAllowList: ['openai/gpt'] },
      },
      {
        models: [model('auto', [])],
        draft: { providerAllowList: [], modelAllowList: ['auto'] },
      },
      {
        models: [model('private/one', ['openai'])],
        draft: { providerAllowList: [], modelAllowList: [] },
        exemptModelIds: new Set(['private/one']),
      },
      {
        models: [model('kilo-auto/private', ['openai'])],
        draft: { providerAllowList: [], modelAllowList: [] },
        exemptModelIds: new Set(['kilo-auto/private']),
      },
    ];
    for (const params of cases) {
      expect(hasUsableModel(params)).toBe(usableModelIds(params).length > 0);
      expect(
        hasUsableModel({
          draft: params.draft,
          preparedModels: prepareUsableModels(params.models, params.exemptModelIds),
        })
      ).toBe(hasUsableModel(params));
    }
  });
});

describe('prepareUsableModels', () => {
  it('drops virtual routers, canonicalizes provider slugs and captures exemptions', () => {
    expect(
      prepareUsableModels(
        [
          model('Kilo-Auto/free', ['OpenAI']),
          model('openai/gpt:free', ['OpenAI', 'openai/gpt-4o', ' ']),
        ],
        new Set(['openai/gpt'])
      )
    ).toEqual([{ id: 'openai/gpt', exempt: true, providerSlugs: ['openai'] }]);
  });
});

describe('modelAccessSave', () => {
  const everyModel = MODELS.map(entry => normalizeModelId(entry.id)).sort();
  const everyProvider = ['amazon-bedrock', 'anthropic', 'azure', 'openai'];
  type SaveParams = Parameters<typeof modelAccessSave>[0];
  /** A save with the catalog loaded, the list untouched and every model known. */
  const save = (params: Partial<SaveParams> & Pick<SaveParams, 'baseline' | 'draft'>) =>
    modelAccessSave({
      savedAllowList: undefined,
      providerCatalogLoaded: true,
      exemptModelIds: new Set(),
      models: MODELS,
      ...params,
    });

  it('keeps an already empty saved list writable, since the list itself did not change', () => {
    expect(
      save({
        savedAllowList: [],
        baseline: { providerAllowList: [], modelAllowList: ['openai/gpt'] },
        draft: { providerAllowList: [], modelAllowList: [] },
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: [],
      modelChanges: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('writes only the models the draft turned off, whatever the provider list says', () => {
    expect(
      save({
        savedAllowList: ['anthropic'],
        baseline: { providerAllowList: ['anthropic'], modelAllowList: everyModel },
        // `meta/llama` is served only by `amazon-bedrock`, which the provider list
        // excludes, and `openai/gpt:free` is denied through its normalized id.
        draft: {
          providerAllowList: ['anthropic'],
          modelAllowList: ['anthropic/claude', 'meta/llama'],
        },
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: ['anthropic'],
      modelChanges: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('lists each changed id once, sorted', () => {
    const result = save({
      baseline: { providerAllowList: everyProvider, modelAllowList: ['openai/gpt', 'meta/llama'] },
      draft: {
        providerAllowList: everyProvider,
        modelAllowList: ['openai/gpt', 'x/z', 'a/b', 'x/z'],
      },
    });

    expect(result).toMatchObject({
      modelChanges: { enable: ['a/b', 'x/z'], disable: ['meta/llama'] },
    });
  });

  it('compares ids by their bare form', () => {
    expect(
      save({
        baseline: { providerAllowList: everyProvider, modelAllowList: ['x/y:free', 'q/r'] },
        draft: {
          providerAllowList: everyProvider,
          modelAllowList: ['x/y', 'q/r:free', 'n/m:free'],
        },
      })
    ).toMatchObject({ modelChanges: { enable: ['n/m'], disable: [] } });
  });

  it('exits on the first usable model without sorting the catalog', () => {
    let reads = 0;
    const counted = (id: string): CatalogModel => ({
      name: id,
      inference_provider_ids: ['anthropic'],
      get id() {
        reads += 1;
        return id;
      },
    });
    const localeCompare = vi.spyOn(String.prototype, 'localeCompare');
    try {
      const allowList = ['anthropic/first', 'anthropic/second'];
      expect(
        save({
          baseline: { providerAllowList: ['anthropic'], modelAllowList: allowList },
          draft: { providerAllowList: ['anthropic'], modelAllowList: allowList },
          models: [counted('anthropic/first'), counted('anthropic/second')],
        })
      ).toMatchObject({ kind: 'ready' });
      expect(reads).toBe(1);
      expect(localeCompare).not.toHaveBeenCalled();
    } finally {
      localeCompare.mockRestore();
    }
  });

  it('produces the same decision from prepared models across policy edge cases', () => {
    const catalog = [
      model('kilo-auto/free', ['openai']),
      model('OpenAI/GPT:free', ['OpenAI', 'openai/gpt-4o']),
      model('novendor/model', []),
      model('private/model', ['openai']),
    ];
    const cases = [
      {
        exempt: new Set<string>(),
        baseline: { providerAllowList: [], modelAllowList: ['kilo-auto/free'] },
        draft: { providerAllowList: [], modelAllowList: [] },
      },
      {
        exempt: new Set<string>(),
        baseline: { providerAllowList: ['openai'], modelAllowList: ['openai/gpt'] },
        draft: { providerAllowList: ['openai'], modelAllowList: ['openai/gpt'] },
      },
      {
        exempt: new Set<string>(),
        baseline: { providerAllowList: ['openai'], modelAllowList: ['novendor/model'] },
        draft: { providerAllowList: ['openai'], modelAllowList: [] },
      },
      {
        exempt: new Set<string>(['private/model']),
        baseline: { providerAllowList: [], modelAllowList: [] },
        draft: { providerAllowList: [], modelAllowList: [] },
      },
      {
        exempt: new Set<string>(['private/model']),
        baseline: { providerAllowList: [], modelAllowList: ['private/model'] },
        draft: { providerAllowList: [], modelAllowList: [] },
      },
    ];
    for (const edge of cases) {
      const raw = modelAccessSave({
        savedAllowList: [],
        providerCatalogLoaded: true,
        models: catalog,
        exemptModelIds: edge.exempt,
        baseline: edge.baseline,
        draft: edge.draft,
      });
      const prepared = modelAccessSave({
        savedAllowList: [],
        providerCatalogLoaded: true,
        preparedModels: prepareUsableModels(catalog, edge.exempt),
        baseline: edge.baseline,
        draft: edge.draft,
      });
      expect(prepared).toEqual(raw);
    }
  });

  it('allows a model the draft stopped denying while the catalog is unavailable', () => {
    expect(
      save({
        baseline: { providerAllowList: ['anthropic'], modelAllowList: [] },
        draft: { providerAllowList: ['anthropic'], modelAllowList: ['meta/llama'] },
        models: [],
      })
    ).toMatchObject({
      modelChanges: { enable: ['meta/llama'], disable: [] },
    });
  });

  it('writes no model changes when only the provider list moved', () => {
    expect(
      save({
        savedAllowList: ['anthropic'],
        baseline: { providerAllowList: ['anthropic', 'openai'], modelAllowList: ['meta/llama'] },
        draft: { providerAllowList: ['anthropic'], modelAllowList: ['meta/llama'] },
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: ['anthropic'],
      modelChanges: undefined,
    });
  });

  it('refuses to empty a provider list that still had providers', () => {
    expect(
      save({
        savedAllowList: ['anthropic'],
        baseline: { providerAllowList: ['anthropic'], modelAllowList: [] },
        draft: { providerAllowList: [], modelAllowList: [] },
      })
    ).toEqual({ kind: 'empty-provider-list' });
  });

  it('refuses an edit that would leave no model any member could use', () => {
    expect(
      save({
        baseline: { providerAllowList: everyProvider, modelAllowList: everyModel },
        draft: { providerAllowList: everyProvider, modelAllowList: [] },
      })
    ).toEqual({ kind: 'empty-model-list' });
  });

  it('keeps a policy that already denied every model writable, since the draft does not empty it', () => {
    expect(
      save({
        baseline: { providerAllowList: everyProvider, modelAllowList: [] },
        draft: { providerAllowList: everyProvider, modelAllowList: [] },
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: undefined,
      modelChanges: undefined,
    });
  });

  it('leaves the model guard inert while the catalog is unavailable', () => {
    expect(
      save({
        baseline: { providerAllowList: ['anthropic'], modelAllowList: ['meta/llama'] },
        draft: { providerAllowList: ['anthropic'], modelAllowList: [] },
        models: [],
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: undefined,
      modelChanges: { enable: [], disable: ['meta/llama'] },
    });
  });

  it('leaves the provider list alone while the catalog is unavailable and the list did not move', () => {
    expect(
      save({
        baseline: { providerAllowList: ['anthropic'], modelAllowList: everyModel },
        draft: {
          providerAllowList: ['anthropic'],
          modelAllowList: ['anthropic/claude', 'meta/llama'],
        },
        providerCatalogLoaded: false,
      })
    ).toEqual({
      kind: 'ready',
      providerAllowList: undefined,
      modelChanges: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('refuses a moved provider list while the catalog is unavailable', () => {
    expect(
      save({
        baseline: { providerAllowList: ['anthropic'], modelAllowList: [] },
        draft: { providerAllowList: ['openai'], modelAllowList: [] },
        providerCatalogLoaded: false,
      })
    ).toEqual({ kind: 'provider-catalog-unavailable' });
  });
});

describe('matchesPreparedSearch', () => {
  it('preserves matchesSearch semantics for prepared queries and fields', () => {
    const cases: [readonly (string | undefined)[], string][] = [
      [['OpenAI: GPT-5', 'openai/gpt-5'], 'gpt'],
      [['OpenAI: GPT-5', 'openai/gpt-5'], 'anthropic'],
      [['anything'], '  '],
      [[undefined, 'openai/gpt'], 'GPT'],
      [['Mistrál Large'], 'mistral'],
      [['Mistrál Large'], 'MISTRAL LARGE'],
      [[undefined, 'Mistrál Large'], 'minstral'],
      [['anything'], '\u0301'],
    ];
    for (const [fields, query] of cases) {
      expect(matchesPreparedSearch(prepareSearchFields(fields), prepareSearchQuery(query))).toBe(
        matchesSearch(fields, query)
      );
    }
  });

  it('uses an explicit locale so stale memoized forms cannot survive a language switch', () => {
    expect(prepareSearchQuery('I', 'tr').normalized).toBe('\u0131');
    expect(prepareSearchFields(['\u0130stanbul'], 'tr')[0]?.lowered).toBe('istanbul');
    expect(matchesSearch(['\u0130stanbul'], 'i', 'tr')).toBe(true);
    expect(prepareSearchQuery('I', 'en').normalized).toBe('i');
  });

  it('skips undefined fields but still matches everything for a blank query', () => {
    expect(prepareSearchFields([undefined])).toEqual([]);
    expect(matchesPreparedSearch(prepareSearchFields([undefined]), prepareSearchQuery('   '))).toBe(
      true
    );
    expect(matchesPreparedSearch(prepareSearchFields([undefined]), prepareSearchQuery('x'))).toBe(
      false
    );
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
  it('accepts edits but never interprets an older deny-list snapshot as a choice', () => {
    const baseline = initialDraft({}, ['anthropic'], ['anthropic/claude']);
    expect(
      isModelAccessFormDraft(
        formEdits({ baseline, draft: toggleModel(baseline, 'anthropic/claude', false) })
      )
    ).toBe(true);
    expect(
      isModelAccessFormDraft({ providerAllowList: ['anthropic'], modelDenyList: ['openai/gpt'] })
    ).toBe(false);
  });

  it('rejects a foreign shape: a string list, a nested list, and a missing list', () => {
    const stringList = {
      providerAllowList: 'anthropic',
      modelChanges: { enable: [], disable: [] },
    };
    expect(isModelAccessFormDraft('anthropic')).toBe(false);
    expect(isModelAccessFormDraft(stringList)).toBe(false);
    expect(isModelAccessFormDraft({ modelChanges: { enable: [7], disable: [] } })).toBe(false);
    expect(isModelAccessFormDraft({ providerAllowList: [] })).toBe(false);
  });
});
