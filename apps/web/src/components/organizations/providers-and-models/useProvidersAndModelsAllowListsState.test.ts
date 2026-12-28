import { describe, expect, test } from '@jest/globals';
import {
  createProvidersAndModelsAllowListsInitialState,
  providersAndModelsAllowListsReducer,
  type ProvidersAndModelsAllowListsState,
} from '@/components/organizations/providers-and-models/useProvidersAndModelsAllowListsState';

describe('providersAndModelsAllowListsReducer', () => {
  test('refresh adopts server providers and replays only explicit provider edits', () => {
    const models = { modelAllowList: ['a'] };
    const initial = providersAndModelsAllowListsReducer(
      createProvidersAndModelsAllowListsInitialState(),
      {
        type: 'INIT_FROM_SERVER',
        models,
        providerAllowList: ['one', 'two'],
      }
    );
    const refresh = (state: ProvidersAndModelsAllowListsState) =>
      providersAndModelsAllowListsReducer(state, {
        type: 'REFRESH_FROM_SERVER',
        models,
        providerAllowList: ['One', 'three'],
      });
    expect(refresh(initial)).toMatchObject({
      initialProviderAllowList: ['one', 'three'],
      draftProviderAllowList: ['one', 'three'],
    });
    const edited = providersAndModelsAllowListsReducer(initial, {
      type: 'TOGGLE_PROVIDER',
      providerSlug: 'one',
      nextEnabled: false,
    });
    expect(refresh(edited)).toMatchObject({
      initialProviderAllowList: ['one', 'three'],
      draftProviderAllowList: ['three'],
    });
  });

  test('catalog refresh keeps explicit opt-outs and picks up newly pending models', () => {
    let state = providersAndModelsAllowListsReducer(
      createProvidersAndModelsAllowListsInitialState(),
      {
        type: 'INIT_FROM_SERVER',
        models: { modelAllowList: ['a'], pendingAutoEnable: ['b'] },
        providerAllowList: ['one'],
      }
    );
    state = providersAndModelsAllowListsReducer(state, {
      type: 'SET_MODELS_ALLOWED',
      modelIds: ['b'],
      nextAllowed: false,
    });
    state = providersAndModelsAllowListsReducer(state, {
      type: 'REFRESH_FROM_SERVER',
      models: { modelAllowList: ['a', 'b'], pendingAutoEnable: ['c'] },
      providerAllowList: ['one'],
    });
    if (state.status !== 'ready') throw new Error('expected ready state');
    expect(state.draftModels).toEqual({ modelAllowList: ['a'], pendingAutoEnable: ['c'] });
    expect(state.initialModels.modelAllowList).toEqual(['a', 'b']);
  });

  test('bulk selection preserves entries outside the requested models and providers', () => {
    let state = providersAndModelsAllowListsReducer(
      createProvidersAndModelsAllowListsInitialState(),
      {
        type: 'INIT_FROM_SERVER',
        models: { modelAllowList: ['vendor/a', 'vendor/hidden'] },
        providerAllowList: ['hidden', 'one'],
      }
    );
    state = providersAndModelsAllowListsReducer(state, {
      type: 'SET_MODELS_ALLOWED',
      modelIds: ['vendor/a', 'vendor/b'],
      nextAllowed: true,
    });
    state = providersAndModelsAllowListsReducer(state, {
      type: 'SET_PROVIDERS_ENABLED',
      providerSlugs: ['one', 'two'],
      nextEnabled: true,
    });
    if (state.status !== 'ready') throw new Error('expected ready state');
    expect(state.draftModels.modelAllowList).toEqual(['vendor/a', 'vendor/b', 'vendor/hidden']);
    expect(state.draftProviderAllowList).toEqual(['hidden', 'one', 'two']);

    state = providersAndModelsAllowListsReducer(state, {
      type: 'SET_MODELS_ALLOWED',
      modelIds: ['vendor/a', 'vendor/b'],
      nextAllowed: false,
    });
    state = providersAndModelsAllowListsReducer(state, {
      type: 'SET_PROVIDERS_ENABLED',
      providerSlugs: ['one', 'two'],
      nextEnabled: false,
    });
    if (state.status !== 'ready') throw new Error('expected ready state');
    expect(state.draftModels.modelAllowList).toEqual(['vendor/hidden']);
    expect(state.draftProviderAllowList).toEqual(['hidden']);
    state = providersAndModelsAllowListsReducer(state, { type: 'RESET_TO_INITIAL' });
    if (state.status !== 'ready') throw new Error('expected ready state');
    expect(state.draftModels.modelAllowList).toEqual(['vendor/a', 'vendor/hidden']);
    expect(state.draftProviderAllowList).toEqual(['hidden', 'one']);
  });

  test('bulk selection stores the canonical form of a mixed-case provider slug', () => {
    let state = providersAndModelsAllowListsReducer(
      createProvidersAndModelsAllowListsInitialState(),
      {
        type: 'INIT_FROM_SERVER',
        models: { modelAllowList: [] },
        providerAllowList: ['openai'],
      }
    );
    state = providersAndModelsAllowListsReducer(state, {
      type: 'SET_PROVIDERS_ENABLED',
      providerSlugs: ['OpenAI'],
      nextEnabled: true,
    });
    if (state.status !== 'ready') throw new Error('expected ready state');
    expect(state.draftProviderAllowList).toEqual(['openai']);

    state = providersAndModelsAllowListsReducer(state, {
      type: 'SET_PROVIDERS_ENABLED',
      providerSlugs: ['OpenAI'],
      nextEnabled: false,
    });
    if (state.status !== 'ready') throw new Error('expected ready state');
    expect(state.draftProviderAllowList).toEqual([]);
  });

  test('init -> toggle -> reset returns to initial', () => {
    let state: ProvidersAndModelsAllowListsState = createProvidersAndModelsAllowListsInitialState();

    state = providersAndModelsAllowListsReducer(state, {
      type: 'INIT_FROM_SERVER',
      models: { modelAllowList: ['anthropic/claude-3-opus'] },
      providerAllowList: ['openai'],
    });

    if (state.status !== 'ready') {
      throw new Error('expected ready state');
    }

    state = providersAndModelsAllowListsReducer(state, {
      type: 'SET_MODELS_ALLOWED',
      modelIds: ['anthropic/claude-3-opus:free'],
      nextAllowed: false,
    });

    state = providersAndModelsAllowListsReducer(state, { type: 'RESET_TO_INITIAL' });

    if (state.status !== 'ready') {
      throw new Error('expected ready state');
    }

    expect(state.draftModels).toEqual(state.initialModels);
    expect(state.draftProviderAllowList).toEqual(state.initialProviderAllowList);
  });

  test('the saved server response becomes the baseline, including newly classified models', () => {
    let state: ProvidersAndModelsAllowListsState = createProvidersAndModelsAllowListsInitialState();

    state = providersAndModelsAllowListsReducer(state, {
      type: 'INIT_FROM_SERVER',
      models: { modelAllowList: [] },
      providerAllowList: ['openai'],
    });

    if (state.status !== 'ready') {
      throw new Error('expected ready state');
    }

    state = providersAndModelsAllowListsReducer(state, {
      type: 'TOGGLE_PROVIDER',
      providerSlug: 'openai',
      nextEnabled: false,
    });

    state = providersAndModelsAllowListsReducer(state, {
      type: 'INIT_FROM_SERVER',
      models: { modelAllowList: ['new/model'] },
      providerAllowList: [],
    });

    if (state.status !== 'ready') {
      throw new Error('expected ready state');
    }

    expect(state.initialProviderAllowList).toEqual(state.draftProviderAllowList);
    expect(state.initialModels.modelAllowList).toEqual(['new/model']);
    expect(state.initialModels).toEqual(state.draftModels);
  });

  test('bulk model action updates the draft in one dispatch and reset restores it', () => {
    let state: ProvidersAndModelsAllowListsState = createProvidersAndModelsAllowListsInitialState();

    state = providersAndModelsAllowListsReducer(state, {
      type: 'INIT_FROM_SERVER',
      models: { modelAllowList: ['anthropic/claude-3-opus'] },
      providerAllowList: ['openai'],
    });

    state = providersAndModelsAllowListsReducer(state, {
      type: 'SET_MODELS_ALLOWED',
      modelIds: ['openai/gpt-4.1', 'openai/gpt-4o'],
      nextAllowed: true,
    });

    if (state.status !== 'ready') {
      throw new Error('expected ready state');
    }

    expect(state.draftModels.modelAllowList).toEqual([
      'anthropic/claude-3-opus',
      'openai/gpt-4.1',
      'openai/gpt-4o',
    ]);
    expect(state.initialModels.modelAllowList).toEqual(['anthropic/claude-3-opus']);

    state = providersAndModelsAllowListsReducer(state, {
      type: 'SET_MODELS_ALLOWED',
      modelIds: ['openai/gpt-4.1', 'openai/gpt-4o', 'anthropic/claude-3-opus'],
      nextAllowed: false,
    });

    if (state.status !== 'ready') {
      throw new Error('expected ready state');
    }

    expect(state.draftModels.modelAllowList).toEqual([]);

    state = providersAndModelsAllowListsReducer(state, { type: 'RESET_TO_INITIAL' });

    if (state.status !== 'ready') {
      throw new Error('expected ready state');
    }

    expect(state.draftModels.modelAllowList).toEqual(['anthropic/claude-3-opus']);
  });

  test('bulk model action is a no-op while loading', () => {
    const state = createProvidersAndModelsAllowListsInitialState();

    const next = providersAndModelsAllowListsReducer(state, {
      type: 'SET_MODELS_ALLOWED',
      modelIds: ['openai/gpt-4.1'],
      nextAllowed: false,
    });

    expect(next).toBe(state);
  });
});
