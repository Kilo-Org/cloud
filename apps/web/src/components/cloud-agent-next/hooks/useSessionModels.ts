import { useMemo } from 'react';
import {
  buildSessionModelCatalogRows,
  classifySessionModelSource,
  createModelRefKeyMap,
  createRemoteModelOverride,
  mapLegacyGatewayModelOptions,
  projectSessionModelSelection,
  resolveRemoteModelSelection,
  validateRemoteModelOverride,
  type CloudAgentModelOverride,
  type FetchedSessionData,
  type ModelRef,
  type ModelSelection,
  type RemoteModelOverride,
  type RemoteModelState,
  type ResolvedSession,
  type SessionModelCatalogRow,
  type SessionModelSource,
} from '@kilocode/cloud-agent-sdk';
import type { ModelOption } from '@/components/shared/ModelCombobox';
import {
  buildContextLengthByProviderAndModel,
  type ContextLengthByProviderAndModel,
} from '@kilocode/cloud-agent-sdk/model-context-lengths';
import { toKnownModel, withKnownModel, type KnownModel } from '../known-models';
import { useOrganizationModels } from './useOrganizationModels';
import { useRememberKnownModel } from './useRememberKnownModel';

type ActiveSessionType = ResolvedSession['type'];

type SessionModelOption = ModelOption & {
  displayId?: string;
  providerGroup?: { id: string; label: string };
  searchTerms?: string[];
  supportsReasoning?: boolean;
  showGatewayMetadata?: boolean;
  modelRef?: ModelRef;
  overrideSource?: RemoteModelOverride['source'];
  unavailable?: boolean;
};

type BuildSessionModelsInput = {
  activeSessionType: ActiveSessionType | null;
  remoteModelState: RemoteModelState;
  observedModel: ModelSelection | null;
  remoteModelOverride: RemoteModelOverride | null;
  cloudAgentModelOverride?: CloudAgentModelOverride | null;
  gatewayModels: ModelOption[];
  gatewayModelsLoading: boolean;
  gatewayModelId?: string;
  gatewayVariant?: string | null;
  gatewayOrganizationId?: string;
};

type UseSessionModelsInput = Omit<
  BuildSessionModelsInput,
  'gatewayModels' | 'gatewayModelsLoading' | 'gatewayOrganizationId'
> & {
  fetchedSessionData: Pick<FetchedSessionData, 'organizationId'> | null;
  routeOrganizationId?: string;
  sessionIdFromParams: string | null;
  knownModels: readonly KnownModel[];
  currentUserId?: string;
  pinnedGatewayModel?: string;
};

type SessionModels = {
  source: SessionModelSource;
  modelOptions: SessionModelOption[];
  selectedValue?: string;
  selectedVariant?: string;
  availableVariants: string[];
  modelPickerDisabled: boolean;
  isLoadingModels: boolean;
  gatewayOrganizationId?: string;
};

type UseSessionModelsResult = SessionModels & {
  gatewaySelectionAvailability?: 'checking' | 'available' | 'unavailable' | 'catalog-error';
  refreshGatewayCatalog: () => Promise<unknown>;
  invalidateGatewayCatalog: () => void;
  gatewayContextLengthByModelId: ReadonlyMap<string, number>;
  remoteContextLengthByProviderAndModel?: ContextLengthByProviderAndModel;
};

type GatewayOrganization = { organizationId?: string; resolved: boolean };

export function resolveGatewayOrganization(
  fetchedSessionData: Pick<FetchedSessionData, 'organizationId'> | null,
  routeOrganizationId: string | undefined,
  sessionIdFromParams: string | null
): GatewayOrganization {
  if (fetchedSessionData) {
    return { organizationId: fetchedSessionData.organizationId ?? undefined, resolved: true };
  }
  // An existing session's owning organization is only known once its data
  // loads. Until then the Gateway catalog must stay unfetched — falling back
  // to the personal catalog could expose models outside the organization's
  // model policy (e.g. through the legacy-CLI Gateway fallback).
  if (sessionIdFromParams) {
    return { resolved: false };
  }
  return { organizationId: routeOrganizationId, resolved: true };
}

export function useSessionModels(input: UseSessionModelsInput): UseSessionModelsResult {
  const {
    activeSessionType,
    remoteModelState,
    observedModel,
    remoteModelOverride,
    cloudAgentModelOverride,
    fetchedSessionData,
    routeOrganizationId,
    sessionIdFromParams,
    knownModels,
    currentUserId,
  } = input;
  const { model: gatewayModelId, variant: gatewayVariant } = cloudAgentSelection(input);
  const gatewayOrganization = resolveGatewayOrganization(
    fetchedSessionData,
    routeOrganizationId,
    sessionIdFromParams
  );
  const usesGateway = activeSessionType !== 'remote' || remoteModelState.protocol === 'legacy';
  const usesComposerModel = activeSessionType !== 'remote';
  const selectedModel = usesComposerModel
    ? (input.pinnedGatewayModel ?? gatewayModelId)?.trim() || undefined
    : undefined;
  const gatewayModels = useOrganizationModels(
    gatewayOrganization.organizationId,
    usesGateway && gatewayOrganization.resolved,
    selectedModel
  );
  const catalogLoaded = gatewayOrganization.resolved && gatewayModels.hasLoadedModels;
  const gatewaySelectionAvailability = !selectedModel
    ? undefined
    : !gatewayOrganization.resolved || gatewayModels.catalogChecking
      ? 'checking'
      : gatewayModels.catalogFailed
        ? 'catalog-error'
        : gatewayModels.cloudAgentModelAvailable === true
          ? 'available'
          : gatewayModels.cloudAgentModelAvailable === false
            ? 'unavailable'
            : 'checking';
  // A remote session's model comes from its CLI, not from the composer settings.
  const catalog = useMemo(
    () =>
      withKnownModel(
        {
          modelOptions: gatewayOrganization.resolved ? gatewayModels.modelOptions : [],
          isLoadingModels: !catalogLoaded,
          contextLengthByModelId: gatewayModels.contextLengthByModelId,
        },
        usesComposerModel ? knownModels : [],
        gatewayModelId
      ),
    [
      catalogLoaded,
      gatewayModelId,
      gatewayModels.contextLengthByModelId,
      gatewayModels.modelOptions,
      gatewayOrganization.resolved,
      knownModels,
      usesComposerModel,
    ]
  );
  const selectedCatalogModel = useMemo(() => {
    const option =
      catalogLoaded && usesComposerModel
        ? gatewayModels.modelOptions.find(model => model.id === gatewayModelId)
        : undefined;
    return option
      ? toKnownModel(option, gatewayModels.contextLengthByModelId.get(option.id))
      : null;
  }, [
    catalogLoaded,
    gatewayModelId,
    gatewayModels.contextLengthByModelId,
    gatewayModels.modelOptions,
    usesComposerModel,
  ]);
  useRememberKnownModel(knownModels, selectedCatalogModel, {
    userId: currentUserId,
    organizationId: routeOrganizationId,
  });
  const models = useMemo(
    () =>
      buildSessionModels({
        activeSessionType,
        remoteModelState,
        observedModel,
        remoteModelOverride,
        cloudAgentModelOverride,
        gatewayModels: catalog.modelOptions,
        gatewayModelsLoading: catalog.isLoadingModels,
        gatewayModelId,
        gatewayVariant,
        gatewayOrganizationId: gatewayOrganization.organizationId,
      }),
    [
      activeSessionType,
      catalog,
      cloudAgentModelOverride,
      gatewayModelId,
      gatewayOrganization.organizationId,
      gatewayVariant,
      observedModel,
      remoteModelOverride,
      remoteModelState,
    ]
  );
  const remoteContextLengthByProviderAndModel = useMemo(
    () =>
      models.source === 'remote-cli-catalog' && remoteModelState.catalog
        ? buildContextLengthByProviderAndModel(remoteModelState.catalog.providers)
        : undefined,
    [models.source, remoteModelState.catalog]
  );

  return {
    ...models,
    gatewaySelectionAvailability,
    refreshGatewayCatalog: gatewayModels.refreshCatalog,
    invalidateGatewayCatalog: gatewayModels.invalidateCatalog,
    gatewayContextLengthByModelId: catalog.contextLengthByModelId,
    remoteContextLengthByProviderAndModel,
  };
}

export function buildSessionModels(input: BuildSessionModelsInput): SessionModels {
  switch (classifySessionModelSource(input.activeSessionType, input.remoteModelState)) {
    case 'cloud-agent-gateway': {
      const selection = cloudAgentSelection(input);
      const selectedOption = input.gatewayModels.find(model => model.id === selection.model);

      return {
        source: 'cloud-agent-gateway',
        modelOptions: input.gatewayModels,
        selectedValue: selection.model,
        selectedVariant: supportedRemoteVariant(selection.variant, selectedOption),
        availableVariants: selectedOption?.variants ?? [],
        modelPickerDisabled: false,
        isLoadingModels: input.gatewayModelsLoading,
        gatewayOrganizationId: input.gatewayOrganizationId,
      };
    }
    case 'remote-cli-catalog':
      return buildCliCatalogModels(input);
    case 'remote-legacy-gateway':
      return buildLegacyGatewayModels(input);
    case 'remote-unavailable':
      return buildUnavailableRemoteModels(input);
  }
}

function cloudAgentSelection(
  input: Pick<
    BuildSessionModelsInput,
    | 'activeSessionType'
    | 'cloudAgentModelOverride'
    | 'observedModel'
    | 'gatewayModelId'
    | 'gatewayVariant'
  >
) {
  if (input.activeSessionType !== 'remote') {
    if (input.cloudAgentModelOverride) return input.cloudAgentModelOverride;
    if (input.observedModel?.model.providerID === 'kilo') {
      return {
        model: input.observedModel.model.modelID,
        variant: input.observedModel.variant,
      };
    }
  }
  return { model: input.gatewayModelId, variant: input.gatewayVariant };
}

function buildUnavailableRemoteModels(input: BuildSessionModelsInput): SessionModels {
  const currentSelection = resolveRemoteModelSelection(input);
  const unavailableOption = currentSelection
    ? createUnavailableOption(currentSelection.model)
    : ({
        id: 'remote-session-model-unavailable',
        name: 'Session model',
        showGatewayMetadata: false,
        unavailable: true,
      } satisfies SessionModelOption);
  const loading = input.remoteModelState.refresh === 'loading';

  return {
    source: 'remote-unavailable',
    modelOptions: [unavailableOption],
    selectedValue: unavailableOption.id,
    selectedVariant: currentSelection?.variant,
    availableVariants: [],
    modelPickerDisabled: true,
    isLoadingModels: loading,
    gatewayOrganizationId: input.gatewayOrganizationId,
  };
}

function buildLegacyGatewayModels(input: BuildSessionModelsInput): SessionModels {
  const modelOptions: SessionModelOption[] = mapLegacyGatewayModelOptions(input.gatewayModels);
  const projection = projectSessionModelSelection(
    modelOptions,
    resolveRemoteModelSelection(input),
    createUnavailableOption
  );

  return {
    source: 'remote-legacy-gateway',
    modelOptions: projection.options,
    selectedValue: projection.selectedValue,
    selectedVariant: projection.selectedVariant,
    availableVariants: projection.selectedOption?.variants ?? [],
    modelPickerDisabled: input.gatewayModelsLoading,
    isLoadingModels: input.gatewayModelsLoading,
    gatewayOrganizationId: input.gatewayOrganizationId,
  };
}

function buildCliCatalogModels(input: BuildSessionModelsInput): SessionModels {
  const catalog = input.remoteModelState.catalog;
  if (!catalog) throw new Error('CLI catalog is required for v1 model options');

  const modelOptions = buildSessionModelCatalogRows(catalog).map(toWebCatalogOption);
  const projection = projectSessionModelSelection(
    modelOptions,
    resolveRemoteModelSelection(input),
    createUnavailableOption
  );

  return {
    source: 'remote-cli-catalog',
    modelOptions: projection.options,
    selectedValue: projection.selectedValue,
    selectedVariant: projection.selectedVariant,
    availableVariants: projection.selectedOption?.variants ?? [],
    modelPickerDisabled: false,
    isLoadingModels: false,
    gatewayOrganizationId: input.gatewayOrganizationId,
  };
}

function toWebCatalogOption(row: SessionModelCatalogRow): SessionModelOption {
  return {
    id: row.id,
    name: row.name,
    displayId: row.displayId,
    providerGroup:
      row.provider.id === 'kilo' && row.recommended
        ? { id: 'kilo-recommended', label: 'Recommended' }
        : { id: row.provider.id, label: row.provider.name },
    searchTerms: row.searchTerms,
    supportsVision: row.supportsVision,
    supportsReasoning: row.supportsReasoning,
    isFree: row.isFree,
    mayTrainOnYourPrompts: row.mayTrainOnYourPrompts,
    hasUserByokAvailable: row.hasUserByokAvailable,
    showGatewayMetadata: row.showGatewayMetadata,
    variants: row.variants,
    modelRef: row.modelRef,
    overrideSource: row.overrideSource,
  };
}

function supportedRemoteVariant(
  variant: string | null | undefined,
  option: SessionModelOption | undefined
): string | undefined {
  return variant && option?.variants?.includes(variant) ? variant : undefined;
}

function createUnavailableOption(modelRef: ModelRef): SessionModelOption {
  const keyMap = createModelRefKeyMap();
  return {
    id: `unavailable-${keyMap.getOrCreateKey(modelRef)}`,
    name: modelRef.modelID,
    displayId: modelRef.modelID,
    providerGroup: { id: modelRef.providerID, label: modelRef.providerID },
    searchTerms: [modelRef.providerID, modelRef.modelID],
    showGatewayMetadata: false,
    modelRef,
    unavailable: true,
  };
}

export { createRemoteModelOverride, validateRemoteModelOverride };

export type {
  BuildSessionModelsInput,
  SessionModelOption,
  SessionModels,
  UseSessionModelsInput,
  UseSessionModelsResult,
};
