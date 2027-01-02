import { describe, expect, it } from '@jest/globals';
import type { ModelOption } from './ModelCombobox';
import {
  buildModelListLayout,
  computeVirtualWindowRange,
  createModelOptionGroupingIndex,
  createModelSearchIndex,
  filterModelSearchIndex,
  getModelOptionKeywords,
  groupIndexedModelOptions,
  MODEL_OPTION_HEADING_HEIGHT,
  MODEL_OPTION_OVERSCAN,
  MODEL_OPTION_ROW_HEIGHT,
  resolveModelListScrollWindow,
} from './model-combobox-options';
import { isFavoriteOption } from '@kilocode/app-shared/model-variants';
import { catalogModelToOption } from './model-option';

describe('model combobox options', () => {
  it('groups CLI options by provider and searches provider/model names and exact ids', () => {
    const options = [
      {
        id: 'remote-model-0',
        name: 'Workspace Claude',
        displayId: 'shared/model.id',
        providerGroup: { id: 'anthropic-local', label: 'Anthropic Local' },
        searchTerms: ['anthropic-local', 'Anthropic Local', 'shared/model.id'],
        showGatewayMetadata: false,
      },
      {
        id: 'remote-model-1',
        name: 'Internal Deployment',
        displayId: 'shared/model.id',
        providerGroup: { id: 'custom-openai', label: 'Custom OpenAI' },
        searchTerms: ['custom-openai', 'Custom OpenAI', 'shared/model.id'],
        showGatewayMetadata: false,
      },
    ] satisfies ModelOption[];

    expect(
      groupIndexedModelOptions(createModelSearchIndex(options), []).map(group => ({
        id: group.id,
        heading: group.heading,
        models: group.entries.map(entry => entry.model),
      }))
    ).toEqual([
      { id: 'provider:anthropic-local', heading: 'Anthropic Local', models: [options[0]] },
      { id: 'provider:custom-openai', heading: 'Custom OpenAI', models: [options[1]] },
    ]);
    expect(getModelOptionKeywords(options[0])).toEqual(
      expect.arrayContaining([
        'Workspace Claude',
        'shared/model.id',
        'anthropic-local',
        'Anthropic Local',
      ])
    );
    expect(getModelOptionKeywords(options[0])).not.toContain('remote-model-0');
  });

  it('keeps existing Gateway options in Recommended and All Models groups', () => {
    const preferred = { id: 'provider/preferred-model', name: 'Preferred Gateway model' };
    const secondPreferred = { id: 'provider/second-model', name: 'A second preferred model' };
    const other = { id: 'provider/other-model', name: 'Other Gateway model' };

    expect(
      groupIndexedModelOptions(createModelSearchIndex([other, secondPreferred, preferred]), [
        preferred.id,
        secondPreferred.id,
      ]).map(group => ({
        id: group.id,
        heading: group.heading,
        models: group.entries.map(entry => entry.model),
      }))
    ).toEqual([
      { id: 'recommended', heading: 'Recommended', models: [preferred, secondPreferred] },
      { id: 'all-models', heading: 'All Models', models: [other] },
    ]);
    expect(getModelOptionKeywords(other)).toContain('provider/other-model');
  });

  it('pulls favorited models into a leading Favorites group across providers', () => {
    const providerModel = {
      id: 'remote-model-0',
      name: 'Workspace Claude',
      providerGroup: { id: 'anthropic-local', label: 'Anthropic Local' },
      modelRef: { providerID: 'anthropic-local', modelID: 'shared/model.id' },
      overrideSource: 'cli-catalog',
    } satisfies ModelOption;
    const gatewayModel = { id: 'openai/gpt-5', name: 'GPT 5' };
    const otherGatewayModel = { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' };

    expect(
      groupIndexedModelOptions(
        createModelSearchIndex([gatewayModel, providerModel, otherGatewayModel]),
        [otherGatewayModel.id],
        new Set(['remote:anthropic-local:shared/model.id', 'openai/gpt-5'])
      ).map(group => ({
        id: group.id,
        heading: group.heading,
        models: group.entries.map(entry => entry.model),
      }))
    ).toEqual([
      { id: 'favorites', heading: 'Favorites', models: [gatewayModel, providerModel] },
      { id: 'recommended', heading: 'Recommended', models: [otherGatewayModel] },
    ]);
  });

  it('precomputes keywords once and filters multi-token queries case-insensitively', () => {
    let keywordReads = 0;
    const makeModel = (id: string, name: string): ModelOption => {
      const model = {
        id,
        name,
        providerGroup: { id: 'anthropic-local', label: 'Anthropic Local' },
        searchTerms: ['shared/model.id'],
      };
      const searchTerms = model.searchTerms;
      Object.defineProperty(model, 'searchTerms', {
        enumerable: true,
        get() {
          keywordReads += 1;
          return searchTerms;
        },
      });
      return model;
    };
    const workspaceModels = Array.from({ length: 25 }, (_, index) =>
      makeModel(`remote-workspace-${index}`, `Workspace Claude ${index}`)
    );
    const internalModels = Array.from({ length: 25 }, (_, index) =>
      makeModel(`remote-internal-${index}`, `Internal Model ${index}`)
    );
    const index = createModelSearchIndex([...workspaceModels, ...internalModels]);
    expect(keywordReads).toBe(50);

    const filtered = filterModelSearchIndex(index, '  WORKSPACE   claude  ');
    expect(filtered.map(entry => entry.model.id)).toEqual(workspaceModels.map(model => model.id));
    expect(keywordReads).toBe(50);

    const layout = buildModelListLayout(groupIndexedModelOptions(filtered, []));
    expect(layout.entries.filter(entry => entry.type === 'option')).toHaveLength(25);
    expect(keywordReads).toBe(50);

    const firstOption = layout.entries.find(entry => entry.type === 'option');
    expect(firstOption?.type === 'option' && firstOption.keywords).toEqual(
      expect.arrayContaining(['Workspace Claude 0', 'shared/model.id', 'Anthropic Local'])
    );
    expect(firstOption?.type === 'option' && firstOption.keywords).not.toContain(
      'remote-workspace-0'
    );
  });

  it('fuzzy-matches compact abbreviations and ignores separators', () => {
    const models = [
      { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
      { id: 'openai/gpt-5', name: 'GPT-5' },
      { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    ] satisfies ModelOption[];
    const index = createModelSearchIndex(models);
    const idsFor = (query: string) =>
      filterModelSearchIndex(index, query).map(entry => entry.model.id);

    expect(idsFor('cs4')).toEqual(['anthropic/claude-sonnet-4']);
    expect(idsFor('sonnet4')).toEqual(['anthropic/claude-sonnet-4']);
    expect(idsFor('gpt5')).toEqual(['openai/gpt-5']);
    expect(idsFor('gemini25')).toEqual(['google/gemini-2.5-pro']);
    expect(idsFor('claude.sonnet')).toEqual(['anthropic/claude-sonnet-4']);
    expect(idsFor('anthropic cs4')).toEqual(['anthropic/claude-sonnet-4']);
    expect(idsFor('cs4 gpt')).toEqual([]);
    expect(idsFor('not-a-model')).toEqual([]);
  });

  it('fuzzy-matches generic search entries without a precomputed normalized index', () => {
    expect(filterModelSearchIndex([{ searchText: 'claude sonnet 4' }], 'cs4')).toEqual([
      { searchText: 'claude sonnet 4' },
    ]);
  });

  it('derives favorite flags once during grouping without recomputing keywords', () => {
    let keywordReads = 0;
    const model = {
      id: 'remote-model-0',
      name: 'Claude Sonnet 4',
      providerGroup: { id: 'kilo', label: 'Kilo' },
      modelRef: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
      overrideSource: 'cli-catalog' as const,
      searchTerms: ['anthropic/claude-sonnet-4'],
    } satisfies ModelOption;
    Object.defineProperty(model, 'searchTerms', {
      enumerable: true,
      get() {
        keywordReads += 1;
        return ['anthropic/claude-sonnet-4'];
      },
    });
    const favoriteIds = new Set(['remote:kilo:anthropic/claude-sonnet-4']);
    const index = createModelSearchIndex([model]);
    expect(keywordReads).toBe(1);

    const groups = groupIndexedModelOptions(index, [], favoriteIds);
    expect(groups).toHaveLength(1);
    expect(groups[0].id).toBe('favorites');
    expect(groups[0].entries[0].isFavorite).toBe(isFavoriteOption(model, favoriteIds));
    expect(groups[0].entries[0].isFavorite).toBe(true);
    expect(keywordReads).toBe(1);
  });

  it('lays out headings and rows with cumulative offsets', () => {
    const models = [
      { id: 'openai/a', name: 'Model A' },
      { id: 'openai/b', name: 'Model B' },
    ] satisfies ModelOption[];
    const layout = buildModelListLayout(
      groupIndexedModelOptions(createModelSearchIndex(models), [])
    );

    expect(
      layout.entries.map(entry => ({ type: entry.type, top: entry.top, height: entry.height }))
    ).toEqual([
      { type: 'heading', top: 0, height: MODEL_OPTION_HEADING_HEIGHT },
      { type: 'option', top: MODEL_OPTION_HEADING_HEIGHT, height: MODEL_OPTION_ROW_HEIGHT },
      {
        type: 'option',
        top: MODEL_OPTION_HEADING_HEIGHT + MODEL_OPTION_ROW_HEIGHT,
        height: MODEL_OPTION_ROW_HEIGHT,
      },
    ]);
    expect(layout.totalHeight).toBe(MODEL_OPTION_HEADING_HEIGHT + 2 * MODEL_OPTION_ROW_HEIGHT);
  });

  it('windows large catalogs to visible entries plus overscan and clamps the range', () => {
    const models = Array.from({ length: 1000 }, (_, index) => ({
      id: `provider/model-${index}`,
      name: `Model ${index}`,
    })) satisfies ModelOption[];
    const layout = buildModelListLayout(
      groupIndexedModelOptions(createModelSearchIndex(models), [])
    );
    const maxWindowSize = 2 * MODEL_OPTION_OVERSCAN + 8;

    const top = computeVirtualWindowRange(layout.entries, 0, 256);
    expect(top.start).toBe(0);
    expect(top.end - top.start).toBeLessThanOrEqual(maxWindowSize);
    expect(top.end - top.start).toBeLessThan(layout.entries.length / 10);

    const middle = computeVirtualWindowRange(layout.entries, layout.totalHeight / 2, 256);
    expect(middle.start).toBeGreaterThan(0);
    expect(middle.end).toBeLessThan(layout.entries.length);
    expect(middle.end - middle.start).toBeLessThanOrEqual(maxWindowSize);

    const bottom = computeVirtualWindowRange(layout.entries, layout.totalHeight, 256);
    expect(bottom.end).toBe(layout.entries.length);
    expect(bottom.start).toBeGreaterThan(layout.entries.length - 20);
    expect(bottom.end - bottom.start).toBeLessThanOrEqual(maxWindowSize);

    expect(computeVirtualWindowRange(layout.entries, -100, 256)).toEqual(top);
    expect(computeVirtualWindowRange([], 0, 256)).toEqual({ start: 0, end: 0 });
  });

  it('reports whether a scroll offset changes the rendered window and accounts for pinned offset', () => {
    const models = Array.from({ length: 1000 }, (_, index) => ({
      id: `provider/model-${index}`,
      name: `Model ${index}`,
    })) satisfies ModelOption[];
    const layout = buildModelListLayout(
      groupIndexedModelOptions(createModelSearchIndex(models), [])
    );
    const renderedRange = computeVirtualWindowRange(layout.entries, 0, 220);

    expect(resolveModelListScrollWindow(layout.entries, 10, 220, 0, renderedRange)).toMatchObject({
      range: renderedRange,
      changed: false,
    });
    expect(resolveModelListScrollWindow(layout.entries, 44, 220, 44, renderedRange)).toMatchObject({
      range: renderedRange,
      changed: false,
    });

    const scrolled = resolveModelListScrollWindow(layout.entries, 4000, 220, 44, renderedRange);
    expect(scrolled.changed).toBe(true);
    expect(scrolled.range).toEqual(computeVirtualWindowRange(layout.entries, 4000 - 44, 220));
  });

  it('groups filtered catalogs with a precomputed index and preserves provider first-match order', () => {
    const models = [
      { id: 'beta/one', name: 'Beta First', providerGroup: { id: 'beta', label: 'Beta' } },
      { id: 'alpha/one', name: 'Shared Alpha', providerGroup: { id: 'alpha', label: 'Alpha' } },
      { id: 'beta/two', name: 'Shared Beta', providerGroup: { id: 'beta', label: 'Beta' } },
      { id: 'ungrouped/z', name: 'Zeta' },
      { id: 'ungrouped/a', name: 'Alpha' },
      { id: 'ungrouped/preferred-two', name: 'Shared Preferred Two' },
      { id: 'ungrouped/preferred-one', name: 'Shared Preferred One' },
    ] satisfies ModelOption[];
    const preferredModels = ['ungrouped/preferred-one', 'ungrouped/preferred-two'];
    const favoriteIds = new Set(['beta/one']);
    const index = createModelSearchIndex(models);
    const groupingIndex = createModelOptionGroupingIndex(index, preferredModels);

    const filtered = filterModelSearchIndex(index, '');
    const groups = groupIndexedModelOptions(filtered, groupingIndex, favoriteIds);
    expect(groups.map(group => group.id)).toEqual([
      'favorites',
      'provider:alpha',
      'provider:beta',
      'recommended',
      'all-models',
    ]);
    expect(groups.map(group => group.entries.map(entry => entry.model.id))).toEqual([
      ['beta/one'],
      ['alpha/one'],
      ['beta/two'],
      ['ungrouped/preferred-one', 'ungrouped/preferred-two'],
      ['ungrouped/a', 'ungrouped/z'],
    ]);
    expect(groups[0].entries[0].isFavorite).toBe(true);

    const matching = filterModelSearchIndex(index, 'shared');
    const filteredGroups = groupIndexedModelOptions(matching, groupingIndex, favoriteIds);
    expect(filteredGroups.map(group => group.id)).toEqual([
      'provider:alpha',
      'provider:beta',
      'recommended',
    ]);
    expect(filteredGroups.map(group => group.entries.map(entry => entry.model.id))).toEqual([
      ['alpha/one'],
      ['beta/two'],
      ['ungrouped/preferred-one', 'ungrouped/preferred-two'],
    ]);
    expect(
      filteredGroups.map(group => ({
        id: group.id,
        heading: group.heading,
        entries: group.entries.map(entry => ({
          model: entry.model,
          isFavorite: entry.isFavorite,
        })),
      }))
    ).toEqual([
      {
        id: 'provider:alpha',
        heading: 'Alpha',
        entries: [{ model: models[1], isFavorite: false }],
      },
      {
        id: 'provider:beta',
        heading: 'Beta',
        entries: [{ model: models[2], isFavorite: false }],
      },
      {
        id: 'recommended',
        heading: 'Recommended',
        entries: [
          { model: models[6], isFavorite: false },
          { model: models[5], isFavorite: false },
        ],
      },
    ]);
  });

  it('reuses the precomputed grouping index without sorting or preferred-list scans per query', () => {
    const models = [
      ...Array.from({ length: 80 }, (_, index) => ({
        id: `provider/model-${String(index).padStart(3, '0')}`,
        name: `Provider Model ${String(80 - index).padStart(3, '0')}`,
        providerGroup: {
          id: index % 2 === 0 ? 'provider-even' : 'provider-odd',
          label: index % 2 === 0 ? 'Even' : 'Odd',
        },
      })),
      ...Array.from({ length: 80 }, (_, index) => ({
        id: `ungrouped/model-${String(index).padStart(3, '0')}`,
        name: `Ungrouped ${String(80 - index).padStart(3, '0')}`,
      })),
      { id: 'ungrouped/preferred-z', name: 'Zed Preferred' },
      { id: 'ungrouped/preferred-a', name: 'Alpha Preferred' },
    ] satisfies ModelOption[];
    const preferredIds = ['ungrouped/preferred-a', 'ungrouped/preferred-z'];
    const target = [...preferredIds];
    let preferredReads = 0;
    const preferredModels = new Proxy(target, {
      get(array, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) preferredReads += 1;
        return Reflect.get(array, property, receiver);
      },
    });
    const index = createModelSearchIndex(models);
    const originalLocaleCompare = String.prototype.localeCompare;
    let localeCompareCalls = 0;
    String.prototype.localeCompare = function (this: string, that: string) {
      localeCompareCalls += 1;
      return originalLocaleCompare.call(this, that);
    };
    try {
      const groupingIndex = createModelOptionGroupingIndex(index, preferredModels);
      const readsAfterPrecompute = preferredReads;
      const comparisonsAfterPrecompute = localeCompareCalls;
      expect(comparisonsAfterPrecompute).toBeGreaterThan(0);
      expect(readsAfterPrecompute).toBeGreaterThan(0);

      for (const query of ['', 'model', 'provider', 'ungrouped', 'preferred', 'no-match']) {
        const filtered = filterModelSearchIndex(index, query);
        const groups = groupIndexedModelOptions(filtered, groupingIndex);
        expect(groups.every(group => group.entries.length > 0)).toBe(true);
      }

      expect(localeCompareCalls).toBe(comparisonsAfterPrecompute);
      expect(preferredReads).toBe(readsAfterPrecompute);
    } finally {
      String.prototype.localeCompare = originalLocaleCompare;
    }
  });

  it('matches favorites through the remote:kilo alias and leaves other grouping unchanged', () => {
    const kiloCliModel = {
      id: 'remote-model-0',
      name: 'Claude Sonnet 4',
      providerGroup: { id: 'kilo', label: 'Kilo' },
      modelRef: { providerID: 'kilo', modelID: 'anthropic/claude-sonnet-4' },
      overrideSource: 'cli-catalog',
    } satisfies ModelOption;
    const otherKiloModel = {
      id: 'remote-model-1',
      name: 'GPT 5',
      providerGroup: { id: 'kilo', label: 'Kilo' },
      modelRef: { providerID: 'kilo', modelID: 'openai/gpt-5' },
      overrideSource: 'cli-catalog',
    } satisfies ModelOption;

    expect(
      groupIndexedModelOptions(
        createModelSearchIndex([kiloCliModel, otherKiloModel]),
        [],
        new Set(['remote:kilo:anthropic/claude-sonnet-4'])
      ).map(group => ({
        id: group.id,
        heading: group.heading,
        models: group.entries.map(entry => entry.model),
      }))
    ).toEqual([
      { id: 'favorites', heading: 'Favorites', models: [kiloCliModel] },
      { id: 'provider:kilo', heading: 'Kilo', models: [otherKiloModel] },
    ]);

    expect(
      groupIndexedModelOptions(createModelSearchIndex([kiloCliModel, otherKiloModel]), []).map(
        group => ({
          id: group.id,
          heading: group.heading,
          models: group.entries.map(entry => entry.model),
        })
      )
    ).toEqual([{ id: 'provider:kilo', heading: 'Kilo', models: [kiloCliModel, otherKiloModel] }]);
  });
});

describe('catalogModelToOption', () => {
  it('maps catalog metadata, retirement labels, and present variants', () => {
    expect(
      catalogModelToOption({
        id: 'anthropic/claude-sonnet-4',
        name: 'Claude Sonnet 4',
        retires_on: '2025-11-20',
        isFree: false,
        mayTrainOnYourPrompts: false,
        hasUserByokAvailable: true,
        opencode: { variants: { low: {}, high: {} } },
      })
    ).toEqual({
      id: 'anthropic/claude-sonnet-4',
      name: 'Claude Sonnet 4 (retires Nov 20)',
      isFree: false,
      mayTrainOnYourPrompts: false,
      hasUserByokAvailable: true,
      variants: ['low', 'high'],
    });
  });

  it('leaves variants undefined when the catalog model defines none', () => {
    const option = catalogModelToOption({
      id: 'openai/gpt-5',
      name: 'GPT-5',
      isFree: true,
    });

    expect(option.name).toBe('GPT-5');
    expect(option.variants).toBeUndefined();
  });
});
