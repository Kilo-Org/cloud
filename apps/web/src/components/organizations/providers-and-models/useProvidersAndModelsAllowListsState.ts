import { useCallback, useMemo, useReducer } from 'react';
import {
  modelAllowListChanges,
  type ModelSelection,
  setModelsAllowed as updateAllowedModels,
} from '@kilocode/app-shared/organizations/model-access';
import {
  buildModelProvidersIndex,
  canonicalizeProviderAllowList,
  computeAllModelIds,
  computeAllProviderSlugsWithEndpoints,
  computeEnabledProviderSlugs,
  stringListsEqual,
  sortUniqueStrings,
  toggleProviderEnabled,
  type OpenRouterModelSlugSnapshot,
  type OpenRouterProviderModelsSnapshot,
} from '@/components/organizations/providers-and-models/allowLists.domain';
import { normalizeInferenceProviderIds } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';

export type ProviderPolicyFilter = 'all' | 'yes' | 'no';

export type ProvidersAndModelsAllowListsReadyState = {
  status: 'ready';
  draftModels: ModelSelection;
  draftProviderAllowList: string[];
  initialModels: ModelSelection;
  initialProviderAllowList: string[];
  modelSearch: string;
  modelSelectedOnly: boolean;
  infoModelId: string | null;
  providerSearch: string;
  enabledProvidersOnly: boolean;
  providerTrainsFilter: ProviderPolicyFilter;
  providerRetainsPromptsFilter: ProviderPolicyFilter;
  providerLocationsFilter: string[];
  infoProviderSlug: string | null;
};

export type ProvidersAndModelsAllowListsState =
  | {
      status: 'loading';
      modelSearch: string;
      modelSelectedOnly: boolean;
      infoModelId: string | null;
      providerSearch: string;
      enabledProvidersOnly: boolean;
      providerTrainsFilter: ProviderPolicyFilter;
      providerRetainsPromptsFilter: ProviderPolicyFilter;
      providerLocationsFilter: string[];
      infoProviderSlug: string | null;
    }
  | ProvidersAndModelsAllowListsReadyState;

export type ProvidersAndModelsAllowListsAction =
  | {
      type: 'INIT_FROM_SERVER' | 'REFRESH_FROM_SERVER';
      models: ModelSelection;
      providerAllowList: ReadonlyArray<string>;
    }
  | {
      type: 'TOGGLE_PROVIDER';
      providerSlug: string;
      nextEnabled: boolean;
    }
  | {
      type: 'SET_MODELS_ALLOWED';
      modelIds: ReadonlyArray<string>;
      nextAllowed: boolean;
    }
  | {
      type: 'SET_PROVIDERS_ENABLED';
      providerSlugs: string[];
      nextEnabled: boolean;
    }
  | {
      type: 'RESET_TO_INITIAL';
    }
  | {
      type: 'SET_MODEL_SEARCH';
      value: string;
    }
  | {
      type: 'SET_MODEL_SELECTED_ONLY';
      value: boolean;
    }
  | {
      type: 'SET_INFO_MODEL_ID';
      value: string | null;
    }
  | {
      type: 'SET_PROVIDER_SEARCH';
      value: string;
    }
  | {
      type: 'SET_ENABLED_PROVIDERS_ONLY';
      value: boolean;
    }
  | {
      type: 'SET_PROVIDER_TRAINS_FILTER';
      value: ProviderPolicyFilter;
    }
  | {
      type: 'SET_PROVIDER_RETAINS_PROMPTS_FILTER';
      value: ProviderPolicyFilter;
    }
  | {
      type: 'SET_PROVIDER_LOCATIONS_FILTER';
      value: string[];
    }
  | {
      type: 'SET_INFO_PROVIDER_SLUG';
      value: string | null;
    };

export function createProvidersAndModelsAllowListsInitialState(): ProvidersAndModelsAllowListsState {
  return {
    status: 'loading',
    modelSearch: '',
    modelSelectedOnly: false,
    infoModelId: null,
    providerSearch: '',
    enabledProvidersOnly: false,
    providerTrainsFilter: 'all',
    providerRetainsPromptsFilter: 'all',
    providerLocationsFilter: [],
    infoProviderSlug: null,
  };
}

export function providersAndModelsAllowListsReducer(
  state: ProvidersAndModelsAllowListsState,
  action: ProvidersAndModelsAllowListsAction
): ProvidersAndModelsAllowListsState {
  switch (action.type) {
    case 'REFRESH_FROM_SERVER':
    case 'INIT_FROM_SERVER': {
      const nextProviderAllowList = canonicalizeProviderAllowList(action.providerAllowList);
      // A new catalog or change to the new-model policy can change which unchecked models
      // are pending. Replay only explicit edits; a completed save starts a clean draft.
      if (action.type === 'REFRESH_FROM_SERVER' && state.status === 'ready') {
        const changes = modelAllowListChanges(state.initialModels, state.draftModels);
        const draftModels = changes
          ? updateAllowedModels(
              updateAllowedModels(action.models, changes.enable, true),
              changes.disable,
              false
            )
          : action.models;
        const before = new Set(state.initialProviderAllowList);
        const draft = new Set(state.draftProviderAllowList);
        const providers = new Set(nextProviderAllowList);
        for (const slug of before) if (!draft.has(slug)) providers.delete(slug);
        for (const slug of draft) if (!before.has(slug)) providers.add(slug);
        return {
          ...state,
          initialModels: action.models,
          draftModels,
          initialProviderAllowList: nextProviderAllowList,
          draftProviderAllowList: sortUniqueStrings([...providers]),
        };
      }
      return {
        status: 'ready',
        draftModels: action.models,
        draftProviderAllowList: nextProviderAllowList,
        initialModels: action.models,
        initialProviderAllowList: nextProviderAllowList,
        modelSearch: state.modelSearch,
        modelSelectedOnly: state.modelSelectedOnly,
        infoModelId: state.infoModelId,
        providerSearch: state.providerSearch,
        enabledProvidersOnly: state.enabledProvidersOnly,
        providerTrainsFilter: state.providerTrainsFilter,
        providerRetainsPromptsFilter: state.providerRetainsPromptsFilter,
        providerLocationsFilter: state.providerLocationsFilter,
        infoProviderSlug: state.infoProviderSlug,
      };
    }

    case 'TOGGLE_PROVIDER': {
      if (state.status !== 'ready') return state;
      const nextProviderAllowList = toggleProviderEnabled({
        providerSlug: action.providerSlug,
        nextEnabled: action.nextEnabled,
        draftProviderAllowList: state.draftProviderAllowList,
      });
      return {
        ...state,
        draftProviderAllowList: nextProviderAllowList,
      };
    }

    case 'SET_MODELS_ALLOWED': {
      if (state.status !== 'ready') return state;
      return {
        ...state,
        draftModels: updateAllowedModels(state.draftModels, action.modelIds, action.nextAllowed),
      };
    }

    case 'SET_PROVIDERS_ENABLED': {
      if (state.status !== 'ready') return state;
      const providerSlugs = new Set(normalizeInferenceProviderIds(action.providerSlugs));
      return {
        ...state,
        draftProviderAllowList: action.nextEnabled
          ? sortUniqueStrings([...state.draftProviderAllowList, ...providerSlugs])
          : state.draftProviderAllowList.filter(slug => !providerSlugs.has(slug)),
      };
    }

    case 'RESET_TO_INITIAL': {
      if (state.status !== 'ready') return state;
      return {
        ...state,
        draftModels: state.initialModels,
        draftProviderAllowList: state.initialProviderAllowList,
      };
    }

    case 'SET_MODEL_SEARCH':
      return { ...state, modelSearch: action.value };
    case 'SET_MODEL_SELECTED_ONLY':
      return { ...state, modelSelectedOnly: action.value };
    case 'SET_INFO_MODEL_ID':
      return { ...state, infoModelId: action.value };
    case 'SET_PROVIDER_SEARCH':
      return { ...state, providerSearch: action.value };
    case 'SET_ENABLED_PROVIDERS_ONLY':
      return { ...state, enabledProvidersOnly: action.value };
    case 'SET_PROVIDER_TRAINS_FILTER':
      return { ...state, providerTrainsFilter: action.value };
    case 'SET_PROVIDER_RETAINS_PROMPTS_FILTER':
      return { ...state, providerRetainsPromptsFilter: action.value };
    case 'SET_PROVIDER_LOCATIONS_FILTER':
      return { ...state, providerLocationsFilter: action.value };
    case 'SET_INFO_PROVIDER_SLUG':
      return { ...state, infoProviderSlug: action.value };
  }
}

export type ProvidersAndModelsAllowListsSelectors = {
  allProviderSlugsWithEndpoints: string[];
  enabledProviderSlugs: Set<string>;
  allowedModelIds: Set<string>;
  pendingAutoEnable: ReadonlySet<string>;
  modelChanges: ReturnType<typeof modelAllowListChanges>;
  providerChanges: string[] | undefined;
  allModelIds: string[];
  modelProvidersIndex: Map<string, Set<string>>;
  hasUnsavedChanges: boolean;
};

export function useProvidersAndModelsAllowListsState(params: {
  openRouterModels: ReadonlyArray<OpenRouterModelSlugSnapshot>;
  openRouterProviders: OpenRouterProviderModelsSnapshot;
}): {
  state: ProvidersAndModelsAllowListsState;
  dispatch: (action: ProvidersAndModelsAllowListsAction) => void;
  selectors: ProvidersAndModelsAllowListsSelectors;
  actions: {
    toggleProvider: (params: { providerSlug: string; nextEnabled: boolean }) => void;
    setModelsAllowed: (params: { modelIds: ReadonlyArray<string>; nextAllowed: boolean }) => void;
    resetToInitial: () => void;
    setModelSearch: (value: string) => void;
    setModelSelectedOnly: (value: boolean) => void;
    setInfoModelId: (value: string | null) => void;
    setProviderSearch: (value: string) => void;
    setEnabledProvidersOnly: (value: boolean) => void;
    setProviderTrainsFilter: (value: ProviderPolicyFilter) => void;
    setProviderRetainsPromptsFilter: (value: ProviderPolicyFilter) => void;
    setProviderLocationsFilter: (value: string[]) => void;
    setInfoProviderSlug: (value: string | null) => void;
  };
} {
  const { openRouterModels, openRouterProviders } = params;

  const [state, dispatch] = useReducer(
    providersAndModelsAllowListsReducer,
    undefined,
    createProvidersAndModelsAllowListsInitialState
  );

  const draftProviderAllowList = state.status === 'ready' ? state.draftProviderAllowList : null;
  const draftModels = state.status === 'ready' ? state.draftModels : null;
  const initialProviderAllowList = state.status === 'ready' ? state.initialProviderAllowList : null;
  const initialModels = state.status === 'ready' ? state.initialModels : null;

  const allProviderSlugsWithEndpoints = useMemo(() => {
    return computeAllProviderSlugsWithEndpoints(openRouterProviders);
  }, [openRouterProviders]);

  const allModelIds = useMemo(() => {
    return computeAllModelIds(openRouterModels);
  }, [openRouterModels]);

  const modelProvidersIndex = useMemo(() => {
    return buildModelProvidersIndex(openRouterProviders);
  }, [openRouterProviders]);

  const enabledProviderSlugs = useMemo(() => {
    if (!draftProviderAllowList) return new Set<string>();
    return computeEnabledProviderSlugs(draftProviderAllowList, allProviderSlugsWithEndpoints);
  }, [allProviderSlugsWithEndpoints, draftProviderAllowList]);

  const allowedModelIds = useMemo(() => {
    const allowed = new Set(draftModels?.modelAllowList);
    return new Set(allModelIds.filter(id => allowed.has(id)));
  }, [draftModels, allModelIds]);

  const pendingAutoEnable = useMemo(() => new Set(draftModels?.pendingAutoEnable), [draftModels]);
  const modelChanges = useMemo(
    () =>
      initialModels && draftModels ? modelAllowListChanges(initialModels, draftModels) : undefined,
    [initialModels, draftModels]
  );
  const providerChanges =
    draftProviderAllowList !== null &&
    initialProviderAllowList !== null &&
    !stringListsEqual(draftProviderAllowList, initialProviderAllowList)
      ? draftProviderAllowList
      : undefined;
  const hasUnsavedChanges = modelChanges !== undefined || providerChanges !== undefined;

  const toggleProvider = useCallback((input: { providerSlug: string; nextEnabled: boolean }) => {
    dispatch({
      type: 'TOGGLE_PROVIDER',
      providerSlug: input.providerSlug,
      nextEnabled: input.nextEnabled,
    });
  }, []);

  const setModelsAllowed = useCallback(
    (input: { modelIds: ReadonlyArray<string>; nextAllowed: boolean }) => {
      dispatch({
        type: 'SET_MODELS_ALLOWED',
        modelIds: input.modelIds,
        nextAllowed: input.nextAllowed,
      });
    },
    []
  );

  const selectors: ProvidersAndModelsAllowListsSelectors = useMemo(
    () => ({
      allProviderSlugsWithEndpoints,
      enabledProviderSlugs,
      allowedModelIds,
      pendingAutoEnable,
      modelChanges,
      providerChanges,
      allModelIds,
      modelProvidersIndex,
      hasUnsavedChanges,
    }),
    [
      allModelIds,
      allProviderSlugsWithEndpoints,
      allowedModelIds,
      pendingAutoEnable,
      modelChanges,
      providerChanges,
      enabledProviderSlugs,
      hasUnsavedChanges,
      modelProvidersIndex,
    ]
  );

  const actions = useMemo(
    () => ({
      toggleProvider,
      setModelsAllowed,
      resetToInitial: () => dispatch({ type: 'RESET_TO_INITIAL' }),
      setModelSearch: (value: string) => dispatch({ type: 'SET_MODEL_SEARCH', value }),
      setModelSelectedOnly: (value: boolean) =>
        dispatch({ type: 'SET_MODEL_SELECTED_ONLY', value }),
      setInfoModelId: (value: string | null) => dispatch({ type: 'SET_INFO_MODEL_ID', value }),
      setProviderSearch: (value: string) => dispatch({ type: 'SET_PROVIDER_SEARCH', value }),
      setEnabledProvidersOnly: (value: boolean) =>
        dispatch({ type: 'SET_ENABLED_PROVIDERS_ONLY', value }),
      setProviderTrainsFilter: (value: ProviderPolicyFilter) =>
        dispatch({ type: 'SET_PROVIDER_TRAINS_FILTER', value }),
      setProviderRetainsPromptsFilter: (value: ProviderPolicyFilter) =>
        dispatch({ type: 'SET_PROVIDER_RETAINS_PROMPTS_FILTER', value }),
      setProviderLocationsFilter: (value: string[]) =>
        dispatch({ type: 'SET_PROVIDER_LOCATIONS_FILTER', value }),
      setInfoProviderSlug: (value: string | null) =>
        dispatch({ type: 'SET_INFO_PROVIDER_SLUG', value }),
    }),
    [setModelsAllowed, toggleProvider]
  );

  return {
    state,
    dispatch,
    selectors,
    actions,
  };
}
