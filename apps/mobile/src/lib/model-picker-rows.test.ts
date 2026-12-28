/* eslint-disable max-lines -- Favorite-id helpers cover every representation. */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  canonicalFavoriteId,
  favoriteKeysForOption,
  favoriteToggleAction,
  isFavoriteOption,
} from '@kilocode/app-shared/model-variants';
import { i18n } from '@/i18n';
import type * as FoldForSearch from '@/i18n/fold-for-search';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

import { buildModelPickerRows, prepareModelPickerCatalog } from './model-picker-rows';

const workCount = vi.hoisted(() => ({ foldForSearch: 0 }));

vi.mock('@/i18n/fold-for-search', async importOriginal => {
  const actual = await importOriginal<typeof FoldForSearch>();
  return {
    ...actual,
    foldForSearch: (value: string) => {
      workCount.foldForSearch += 1;
      return actual.foldForSearch(value);
    },
  };
});

afterEach(async () => {
  await i18n.changeLanguage('en');
});

const noFavorites = new Set<string>();

const gatewayClaude: SessionModelOption = {
  id: 'anthropic/claude-sonnet-4',
  name: 'Claude Sonnet 4',
  displayId: 'anthropic/claude-sonnet-4',
  variants: ['low'],
  isPreferred: true,
  showGatewayMetadata: true,
};

const gatewayGpt5: SessionModelOption = {
  id: 'openai/gpt-5',
  name: 'GPT-5',
  displayId: 'openai/gpt-5',
  variants: ['medium'],
  isPreferred: false,
  showGatewayMetadata: true,
};

const gatewayModels: SessionModelOption[] = [gatewayClaude, gatewayGpt5];

const remoteWorkspaceClaude: SessionModelOption = {
  id: 'remote-model-0',
  name: 'Workspace Claude',
  displayId: 'shared/model.id',
  variants: ['low', 'high'],
  isPreferred: false,
  provider: { id: 'anthropic-local', name: 'Anthropic Local' },
  modelRef: { providerID: 'anthropic-local', modelID: 'shared/model.id' },
  overrideSource: 'cli-catalog',
  showGatewayMetadata: false,
};

const remoteInternalDeployment: SessionModelOption = {
  id: 'remote-model-1',
  name: 'Internal Deployment',
  displayId: 'shared/model.id',
  variants: [],
  isPreferred: false,
  provider: { id: 'custom-openai', name: 'Custom OpenAI' },
  modelRef: { providerID: 'custom-openai', modelID: 'shared/model.id' },
  overrideSource: 'cli-catalog',
  showGatewayMetadata: false,
};

const remoteKiloClaude: SessionModelOption = {
  id: 'remote-model-kilo',
  name: 'Claude Sonnet 4',
  displayId: 'anthropic/claude-sonnet-4',
  variants: [],
  isPreferred: false,
  provider: { id: 'kilo', name: 'Kilo' },
  modelRef: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
  overrideSource: 'cli-catalog',
  showGatewayMetadata: false,
};

const remoteModels: SessionModelOption[] = [remoteWorkspaceClaude, remoteInternalDeployment];

describe('buildModelPickerRows', () => {
  it('preserves Recommended and All groups for Gateway models', () => {
    expect(
      buildModelPickerRows({ models: gatewayModels, search: '', favoriteIds: noFavorites })
    ).toEqual([
      { key: 'recommended', title: 'Recommended', type: 'header' },
      {
        key: 'model:anthropic/claude-sonnet-4',
        model: gatewayModels[0],
        isFavorite: false,
        showsProvider: true,
        type: 'model',
      },
      { key: 'all', title: 'All models', type: 'header' },
      {
        key: 'model:openai/gpt-5',
        model: gatewayModels[1],
        isFavorite: false,
        showsProvider: true,
        type: 'model',
      },
    ]);
  });

  it('filters Gateway models by display name and id', () => {
    expect(
      buildModelPickerRows({ models: gatewayModels, search: 'Sonnet 4', favoriteIds: noFavorites })
    ).toEqual([
      { key: 'recommended', title: 'Recommended', type: 'header' },
      {
        key: 'model:anthropic/claude-sonnet-4',
        model: gatewayModels[0],
        isFavorite: false,
        showsProvider: true,
        type: 'model',
      },
    ]);
    expect(
      buildModelPickerRows({ models: gatewayModels, search: 'openai/', favoriteIds: noFavorites })
    ).toEqual([
      { key: 'all', title: 'All models', type: 'header' },
      {
        key: 'model:openai/gpt-5',
        model: gatewayModels[1],
        isFavorite: false,
        showsProvider: true,
        type: 'model',
      },
    ]);
  });

  it('matches an auto model by the translated name its row renders', async () => {
    // The row renders `models.auto.efficient` ("Auto Efficiente" in
    // Italian) instead of the gateway's English "Auto Efficient", so the
    // search must match the translated name the user can see.
    await i18n.changeLanguage('it');
    const autoEfficient: SessionModelOption = {
      id: 'kilo-auto/efficient',
      name: 'Auto Efficient',
      displayId: 'kilo-auto/efficient',
      variants: [],
      isPreferred: true,
      showGatewayMetadata: true,
    };

    const rows = buildModelPickerRows({
      models: [autoEfficient],
      search: 'Efficiente',
      favoriteIds: noFavorites,
    });

    expect(rows).toEqual([
      { key: 'recommended', title: i18n.t('common.recommended'), type: 'header' },
      {
        key: 'model:kilo-auto/efficient',
        model: autoEfficient,
        isFavorite: false,
        showsProvider: true,
        type: 'model',
      },
    ]);
  });

  it.each([
    ['frontier', 'frontier'],
    ['balanced', 'balanced'],
    ['efficient', 'efficient'],
    ['small', 'small'],
    ['free', 'free'],
    ['org', 'organization'],
  ])('finds the %s Auto tier by its visible Arabic label', async (tier, key) => {
    await i18n.changeLanguage('ar');
    const search = i18n.t(`models.auto.${key}`);
    for (const prefix of ['', 'kilocode/']) {
      const model: SessionModelOption = {
        ...remoteKiloClaude,
        name: `Auto ${tier}`,
        displayId: `${prefix}kilo-auto/${tier}`,
        modelRef: { providerID: 'kilo', modelID: `${prefix}kilo-auto/${tier}` },
      };
      expect(search).not.toBe(model.name);
      expect(
        buildModelPickerRows({
          models: [model, gatewayGpt5],
          search,
          favoriteIds: noFavorites,
        }).filter(row => row.type === 'model')
      ).toEqual([
        {
          key: `model:${model.id}`,
          model,
          isFavorite: false,
          showsProvider: false,
          type: 'model',
        },
      ]);
    }
  });

  it('keeps the catalog name, id, provider and favorite identity searchable in Arabic', async () => {
    await i18n.changeLanguage('ar');
    const model: SessionModelOption = {
      ...remoteKiloClaude,
      name: 'Auto Efficient',
      displayId: 'kilo-auto/efficient',
      modelRef: { providerID: 'kilo', modelID: 'kilo-auto/efficient' },
      provider: { id: 'kilo', name: 'Kilo Gateway' },
    };
    const favoriteIds = new Set(['kilo-auto/efficient']);
    for (const search of [
      i18n.t('models.auto.efficient'),
      '  AUTO EFFICIENT  ',
      'kilo-auto/efficient',
      'Kilo Gateway',
      'kilo',
    ]) {
      expect(buildModelPickerRows({ models: [model], search, favoriteIds })).toEqual([
        { key: 'favorites', title: i18n.t('agentChat.modelPicker.favorites'), type: 'header' },
        {
          key: `model:${model.id}`,
          model,
          isFavorite: true,
          showsProvider: true,
          type: 'model',
        },
      ]);
    }
  });

  it('keeps no matches empty and restores the catalog when the query is cleared', () => {
    expect(
      buildModelPickerRows({ models: gatewayModels, search: 'no-match', favoriteIds: noFavorites })
    ).toEqual([]);
    expect(
      buildModelPickerRows({ models: gatewayModels, search: '   ', favoriteIds: noFavorites })
        .filter(row => row.type === 'model')
        .map(row => row.model)
    ).toEqual(gatewayModels);
    expect(buildModelPickerRows({ models: [], search: '', favoriteIds: noFavorites })).toEqual([]);
  });

  it('pulls a favorited model into its own FAVORITES group ahead of everything else', () => {
    const favoriteIds = new Set(['openai/gpt-5']);
    expect(buildModelPickerRows({ models: gatewayModels, search: '', favoriteIds })).toEqual([
      { key: 'favorites', title: 'Favorites', type: 'header' },
      {
        key: 'model:openai/gpt-5',
        model: gatewayModels[1],
        isFavorite: true,
        showsProvider: true,
        type: 'model',
      },
      { key: 'recommended', title: 'Recommended', type: 'header' },
      {
        key: 'model:anthropic/claude-sonnet-4',
        model: gatewayModels[0],
        isFavorite: false,
        showsProvider: true,
        type: 'model',
      },
    ]);
  });

  it('groups CLI models by provider and searches provider/model display data, never opaque keys', () => {
    expect(
      buildModelPickerRows({ models: remoteModels, search: '', favoriteIds: noFavorites })
    ).toEqual([
      { key: 'provider:anthropic-local', title: 'ANTHROPIC LOCAL', type: 'header' },
      {
        key: 'model:remote-model-0',
        model: remoteModels[0],
        isFavorite: false,
        showsProvider: false,
        type: 'model',
      },
      { key: 'provider:custom-openai', title: 'CUSTOM OPENAI', type: 'header' },
      {
        key: 'model:remote-model-1',
        model: remoteModels[1],
        isFavorite: false,
        showsProvider: false,
        type: 'model',
      },
    ]);
    expect(
      buildModelPickerRows({
        models: remoteModels,
        search: 'custom-openai',
        favoriteIds: noFavorites,
      })
    ).toEqual([
      { key: 'provider:custom-openai', title: 'CUSTOM OPENAI', type: 'header' },
      {
        key: 'model:remote-model-1',
        model: remoteModels[1],
        isFavorite: false,
        showsProvider: false,
        type: 'model',
      },
    ]);
    expect(
      buildModelPickerRows({
        models: remoteModels,
        search: 'shared/model.id',
        favoriteIds: noFavorites,
      })
    ).toHaveLength(4);
    expect(
      buildModelPickerRows({
        models: remoteModels,
        search: 'remote-model-0',
        favoriteIds: noFavorites,
      })
    ).toEqual([]);
  });

  it('folds diacritics so an unaccented query keeps an accented provider row', () => {
    const mistralModel: SessionModelOption = {
      ...remoteWorkspaceClaude,
      id: 'remote-model-2',
      name: 'Codestral',
      displayId: 'codestral',
      // The provider id carries no part of the query, so only folding the
      // accented display name can keep this row: the pre-fold filter matched the
      // lowercased text and missed `mistral` here.
      provider: { id: 'acme-llm', name: 'Mistrál Labs' },
      modelRef: { providerID: 'acme-llm', modelID: 'codestral' },
    };
    expect(
      buildModelPickerRows({ models: [mistralModel], search: 'mistral', favoriteIds: noFavorites })
    ).toEqual([
      { key: 'provider:acme-llm', title: 'MISTRÁL LABS', type: 'header' },
      {
        key: 'model:remote-model-2',
        model: mistralModel,
        isFavorite: false,
        showsProvider: false,
        type: 'model',
      },
    ]);
  });

  it('keeps a favorited remote model out of its provider group', () => {
    const favoriteIds = new Set(['remote:custom-openai:shared/model.id']);
    expect(buildModelPickerRows({ models: remoteModels, search: '', favoriteIds })).toEqual([
      { key: 'favorites', title: 'Favorites', type: 'header' },
      {
        key: 'model:remote-model-1',
        model: remoteModels[1],
        isFavorite: true,
        showsProvider: true,
        type: 'model',
      },
      { key: 'provider:anthropic-local', title: 'ANTHROPIC LOCAL', type: 'header' },
      {
        key: 'model:remote-model-0',
        model: remoteModels[0],
        isFavorite: false,
        showsProvider: false,
        type: 'model',
      },
    ]);
  });

  it('matches remote favorites by CLI identity even when catalog order changes', () => {
    const favoriteIds = new Set(['remote:custom-openai:shared/model.id']);
    // Same catalog, reordered: the favorited model now sits at index 0 and
    // its order-based id changed, but the favorite must follow the model.
    const reordered: SessionModelOption[] = [
      { ...remoteInternalDeployment, id: 'remote-model-0' },
      { ...remoteWorkspaceClaude, id: 'remote-model-1' },
    ];
    expect(buildModelPickerRows({ models: reordered, search: '', favoriteIds })).toEqual([
      { key: 'favorites', title: 'Favorites', type: 'header' },
      {
        key: 'model:remote-model-0',
        model: reordered[0],
        isFavorite: true,
        showsProvider: true,
        type: 'model',
      },
      { key: 'provider:anthropic-local', title: 'ANTHROPIC LOCAL', type: 'header' },
      {
        key: 'model:remote-model-1',
        model: reordered[1],
        isFavorite: false,
        showsProvider: false,
        type: 'model',
      },
    ]);
  });

  it('uppercases a provider group title with the active locale (Turkish i → İ)', async () => {
    await i18n.changeLanguage('tr');
    const model: SessionModelOption = {
      ...remoteWorkspaceClaude,
      provider: { id: 'kilo-instance', name: 'Kilo instance' },
    };
    expect(buildModelPickerRows({ models: [model], search: '', favoriteIds: noFavorites })).toEqual(
      [
        { key: 'provider:kilo-instance', title: 'KİLO İNSTANCE', type: 'header' },
        {
          key: 'model:remote-model-0',
          model,
          isFavorite: false,
          showsProvider: false,
          type: 'model',
        },
      ]
    );
  });
});

describe('prepareModelPickerCatalog', () => {
  it('matches uncached rows across searches, favorites, and providers', () => {
    const favoriteIds = new Set([
      'anthropic/claude-sonnet-4',
      'remote:custom-openai:shared/model.id',
    ]);
    const models = [...gatewayModels, ...remoteModels];
    const preparedCatalog = prepareModelPickerCatalog(models, i18n.language);

    for (const search of ['', 'Sonnet', 'openai/', 'shared/model.id', 'custom-openai']) {
      expect(buildModelPickerRows({ models, search, favoriteIds, preparedCatalog })).toEqual(
        buildModelPickerRows({ models, search, favoriteIds })
      );
    }
  });

  it('ignores a catalog prepared for a stale language', async () => {
    await i18n.changeLanguage('en');
    const model: SessionModelOption = {
      ...remoteWorkspaceClaude,
      provider: { id: 'kilo-instance', name: 'Kilo instance' },
    };
    const preparedCatalog = prepareModelPickerCatalog([model], 'en');

    await i18n.changeLanguage('tr');
    expect(
      buildModelPickerRows({
        models: [model],
        search: '',
        favoriteIds: noFavorites,
        preparedCatalog,
      })
    ).toEqual(
      buildModelPickerRows({
        models: [model],
        search: '',
        favoriteIds: noFavorites,
      })
    );
    expect(
      buildModelPickerRows({
        models: [model],
        search: '',
        favoriteIds: noFavorites,
        preparedCatalog,
      })[0]
    ).toEqual({ key: 'provider:kilo-instance', title: 'KİLO İNSTANCE', type: 'header' });
  });

  it('keeps every title and auto-model search text in an explicitly prepared language', async () => {
    await i18n.changeLanguage('en');
    await i18n.loadLanguages('tr');
    const autoModel: SessionModelOption = {
      id: 'kilo-auto/efficient',
      name: 'Auto Efficient',
      displayId: 'kilo-auto/efficient',
      variants: [],
      isPreferred: true,
      showGatewayMetadata: true,
    };
    const models = [autoModel, gatewayGpt5, remoteWorkspaceClaude];
    const favoriteIds = new Set([canonicalFavoriteId(remoteWorkspaceClaude)]);
    // Prepare for Turkish while the active i18n language is still English,
    // then switch to Turkish. Every string in the prepared catalog must
    // already match the language it was prepared for.
    const preparedCatalog = prepareModelPickerCatalog(models, 'tr');

    await i18n.changeLanguage('tr');

    expect(buildModelPickerRows({ models, search: '', favoriteIds, preparedCatalog })).toEqual([
      { key: 'favorites', title: 'Favoriler', type: 'header' },
      {
        key: 'model:remote-model-0',
        model: remoteWorkspaceClaude,
        isFavorite: true,
        showsProvider: true,
        type: 'model',
      },
      { key: 'recommended', title: 'Önerilenler', type: 'header' },
      {
        key: 'model:kilo-auto/efficient',
        model: autoModel,
        isFavorite: false,
        showsProvider: true,
        type: 'model',
      },
      { key: 'all', title: 'Tüm modeller', type: 'header' },
      {
        key: 'model:openai/gpt-5',
        model: gatewayGpt5,
        isFavorite: false,
        showsProvider: true,
        type: 'model',
      },
    ]);
    expect(
      buildModelPickerRows({
        models,
        search: 'otomatik verimli',
        favoriteIds: noFavorites,
        preparedCatalog,
      })
    ).toEqual([
      { key: 'recommended', title: 'Önerilenler', type: 'header' },
      {
        key: 'model:kilo-auto/efficient',
        model: autoModel,
        isFavorite: false,
        showsProvider: true,
        type: 'model',
      },
    ]);
  });

  it('recomputes localized titles and auto-model search text after a language switch', async () => {
    await i18n.changeLanguage('en');
    const autoModel: SessionModelOption = {
      id: 'kilo-auto/efficient',
      name: 'Auto Efficient',
      displayId: 'kilo-auto/efficient',
      variants: [],
      isPreferred: true,
      showGatewayMetadata: true,
    };
    const models = [autoModel, remoteWorkspaceClaude];
    const favoriteIds = new Set([canonicalFavoriteId(remoteWorkspaceClaude)]);
    const preparedCatalog = prepareModelPickerCatalog(models, 'en');

    await i18n.changeLanguage('tr');

    expect(
      buildModelPickerRows({
        models,
        search: '',
        favoriteIds,
        preparedCatalog,
      })
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'favorites', title: 'Favoriler', type: 'header' }),
        expect.objectContaining({ key: 'recommended', title: 'Önerilenler', type: 'header' }),
      ])
    );
    expect(
      buildModelPickerRows({
        models,
        search: 'verimli',
        favoriteIds,
        preparedCatalog,
      })
    ).toEqual([
      { key: 'recommended', title: 'Önerilenler', type: 'header' },
      {
        key: 'model:kilo-auto/efficient',
        model: autoModel,
        isFavorite: false,
        showsProvider: true,
        type: 'model',
      },
    ]);
  });

  it('does not repeat per-model folding, uppercasing, or translation while searching', () => {
    const models = [...gatewayModels, ...remoteModels];
    const preparedCatalog = prepareModelPickerCatalog(models, i18n.language);
    const favoriteIds = new Set(['anthropic/claude-sonnet-4']);
    workCount.foldForSearch = 0;
    const translate = vi.spyOn(i18n, 't');
    const upperCase = vi.spyOn(String.prototype, 'toLocaleUpperCase');

    try {
      buildModelPickerRows({
        models,
        search: 'sonnet',
        favoriteIds,
        preparedCatalog,
      });
      buildModelPickerRows({
        models,
        search: 'custom',
        favoriteIds,
        preparedCatalog,
      });

      // One fold for each search query; none for the models themselves.
      expect(workCount.foldForSearch).toBe(2);
      expect(translate).not.toHaveBeenCalled();
      expect(upperCase).not.toHaveBeenCalled();
    } finally {
      translate.mockRestore();
      upperCase.mockRestore();
    }
  });
});

describe('canonicalFavoriteId', () => {
  it('keys CLI catalog options by provider and model identity, not the opaque id', () => {
    expect(canonicalFavoriteId(remoteWorkspaceClaude)).toBe(
      'remote:anthropic-local:shared/model.id'
    );
    expect(canonicalFavoriteId(remoteInternalDeployment)).toBe(
      'remote:custom-openai:shared/model.id'
    );
  });

  it('keys Gateway options by their Gateway model id', () => {
    const gatewayOption: SessionModelOption = {
      id: 'anthropic/claude-sonnet-4',
      name: 'Claude Sonnet 4',
      displayId: 'anthropic/claude-sonnet-4',
      variants: [],
      isPreferred: false,
      showGatewayMetadata: true,
    };
    expect(canonicalFavoriteId(gatewayOption)).toBe('anthropic/claude-sonnet-4');
  });

  it('keeps legacy Gateway options on the Gateway model id shared with Gateway favorites', () => {
    const legacyOption: SessionModelOption = {
      id: 'anthropic/claude-sonnet-4',
      name: 'Claude Sonnet 4',
      displayId: 'anthropic/claude-sonnet-4',
      variants: [],
      isPreferred: false,
      modelRef: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
      overrideSource: 'legacy-gateway',
      showGatewayMetadata: true,
    };
    expect(canonicalFavoriteId(legacyOption)).toBe('anthropic/claude-sonnet-4');
  });

  it('keys a Gateway option by its Gateway model id', () => {
    expect(canonicalFavoriteId(gatewayGpt5)).toBe('openai/gpt-5');
  });

  it('keys a kilo CLI option by its Gateway model id, not remote:kilo', () => {
    expect(canonicalFavoriteId(remoteKiloClaude)).toBe('anthropic/claude-sonnet-4');
  });
});

describe('isFavoriteOption', () => {
  it('matches a kilo CLI option by its Gateway id', () => {
    expect(isFavoriteOption(remoteKiloClaude, new Set(['anthropic/claude-sonnet-4']))).toBe(true);
  });

  it('matches a kilo CLI option by its remote:kilo alias', () => {
    expect(
      isFavoriteOption(remoteKiloClaude, new Set(['remote:kilo:anthropic/claude-sonnet-4']))
    ).toBe(true);
  });

  it('matches a Gateway option by its Gateway id', () => {
    expect(isFavoriteOption(gatewayClaude, new Set(['anthropic/claude-sonnet-4']))).toBe(true);
  });

  it('matches a Gateway option by its remote:kilo alias', () => {
    expect(
      isFavoriteOption(gatewayClaude, new Set(['remote:kilo:anthropic/claude-sonnet-4']))
    ).toBe(true);
  });

  it('does not match a Gateway option by an unrelated remote key', () => {
    expect(isFavoriteOption(gatewayGpt5, new Set(['remote:custom-openai:shared/model.id']))).toBe(
      false
    );
  });
});

describe('favoriteKeysForOption', () => {
  it('includes both the Gateway id and the remote:kilo alias for a kilo CLI option', () => {
    expect(favoriteKeysForOption(remoteKiloClaude).toSorted()).toEqual([
      'anthropic/claude-sonnet-4',
      'remote:kilo:anthropic/claude-sonnet-4',
    ]);
  });

  it('includes both the Gateway id and the remote:kilo alias for a Gateway option', () => {
    expect(favoriteKeysForOption(gatewayClaude).toSorted()).toEqual([
      'anthropic/claude-sonnet-4',
      'remote:kilo:anthropic/claude-sonnet-4',
    ]);
  });
});

describe('favoriteToggleAction', () => {
  it('removes only the stored remote:kilo alias', () => {
    expect(favoriteToggleAction(gatewayClaude, ['remote:kilo:anthropic/claude-sonnet-4'])).toEqual({
      type: 'remove',
      models: ['remote:kilo:anthropic/claude-sonnet-4'],
    });
  });

  it('removes both stored keys in any order', () => {
    const action = favoriteToggleAction(gatewayClaude, [
      'anthropic/claude-sonnet-4',
      'remote:kilo:anthropic/claude-sonnet-4',
    ]);
    expect(action.type).toBe('remove');
    if (action.type === 'remove') {
      expect(action.models.toSorted()).toEqual([
        'anthropic/claude-sonnet-4',
        'remote:kilo:anthropic/claude-sonnet-4',
      ]);
    }
  });

  it('adds the canonical id for an unstarred kilo CLI option', () => {
    expect(favoriteToggleAction(remoteKiloClaude, [])).toEqual({
      type: 'add',
      model: 'anthropic/claude-sonnet-4',
    });
  });

  it('removes a stored non-kilo remote key', () => {
    expect(
      favoriteToggleAction(remoteInternalDeployment, ['remote:custom-openai:shared/model.id'])
    ).toEqual({
      type: 'remove',
      models: ['remote:custom-openai:shared/model.id'],
    });
  });
});

describe('favorite grouping across representations', () => {
  it('puts only the Gateway Claude in FAVORITES for a Gateway-only list', () => {
    const favoriteIds = new Set([
      'anthropic/claude-sonnet-4',
      'remote:custom-openai:shared/model.id',
    ]);
    const rows = buildModelPickerRows({ models: gatewayModels, search: '', favoriteIds });
    const favoriteRows = rows.filter(row => row.type === 'model' && row.isFavorite);
    expect(favoriteRows.map(row => (row.type === 'model' ? row.model.id : ''))).toEqual([
      'anthropic/claude-sonnet-4',
    ]);
  });

  it('puts both the kilo CLI and custom CLI rows in FAVORITES for a CLI list', () => {
    const favoriteIds = new Set([
      'anthropic/claude-sonnet-4',
      'remote:custom-openai:shared/model.id',
    ]);
    const rows = buildModelPickerRows({
      models: [remoteKiloClaude, remoteInternalDeployment],
      search: '',
      favoriteIds,
    });
    const favoriteRows = rows.filter(row => row.type === 'model' && row.isFavorite);
    expect(favoriteRows.map(row => (row.type === 'model' ? row.model.id : ''))).toEqual([
      'remote-model-kilo',
      'remote-model-1',
    ]);
  });

  it('keeps the write id unchanged when BYOK is available on a Gateway option', () => {
    const byokGateway: SessionModelOption = {
      ...gatewayClaude,
      hasUserByokAvailable: true,
    };
    expect(canonicalFavoriteId(byokGateway)).toBe('anthropic/claude-sonnet-4');
  });

  it('keeps the write id unchanged when BYOK is available on a custom CLI option', () => {
    const byokCustom: SessionModelOption = {
      ...remoteInternalDeployment,
      hasUserByokAvailable: true,
    };
    expect(canonicalFavoriteId(byokCustom)).toBe('remote:custom-openai:shared/model.id');
  });
});
