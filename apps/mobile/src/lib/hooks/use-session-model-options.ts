/* eslint-disable max-lines -- Model source transitions stay beside their option projections. */
import { useMemo } from 'react';
import {
  type ModelRef,
  type ModelSelection,
  type RemoteModelOverride,
  type RemoteModelState,
  type ResolvedSession,
} from '@kilocode/cloud-agent-sdk';
import {
  buildSessionModelCatalogRows,
  classifySessionModelSource,
  createRemoteModelOverride,
  mapLegacyGatewayModelOptions,
  projectSessionModelSelection,
  resolveRemoteModelSelection,
  revalidateLegacyGatewayOverride,
  type SessionModelCatalogRow,
  type SessionModelSource,
} from '@kilocode/cloud-agent-sdk/session-model-options';

import { i18n } from '@/i18n';
import { type ModelOption, type ModelPricing } from '@/lib/hooks/use-available-models';
import { formatShortModelDisplayName, resolveCatalogModelName } from '@/lib/model-display-name';

export { createRemoteModelOverride, revalidateLegacyGatewayOverride };

export type SessionModelOption = {
  id: string;
  name: string;
  displayId: string;
  variants: string[];
  isPreferred: boolean;
  isFree?: boolean;
  mayTrainOnYourPrompts?: boolean;
  hasUserByokAvailable?: boolean;
  pricing?: ModelPricing;
  contextWindow?: number;
  provider?: { id: string; name: string };
  modelRef?: ModelRef;
  overrideSource?: RemoteModelOverride['source'];
  showGatewayMetadata: boolean;
  unavailable?: boolean;
  /** The `yyyy-MM-dd` the model retires, when the catalog entry dates it. */
  retires_on?: string;
  /**
   * What a custom or on-device chat model receives. Absent for Kilo models: all
   * of them receive tools, and the attach control shows which read images.
   */
  capabilities?: { tools: boolean; images: boolean };
};

type BuildSessionModelOptionsInput = {
  activeSessionType: ResolvedSession['type'] | null;
  remoteModelState: RemoteModelState;
  observedModel: ModelSelection | null;
  remoteModelOverride: RemoteModelOverride | null;
  gatewayModels: ModelOption[];
  gatewayModelsLoading: boolean;
  organizationId?: string;
};

type SessionModelOptions = {
  source: SessionModelSource;
  options: SessionModelOption[];
  selectedValue: string;
  selectedVariant: string;
  pickerDisabled: boolean;
  isLoading: boolean;
};

export function useSessionModelOptions({
  activeSessionType,
  gatewayModels,
  gatewayModelsLoading,
  observedModel,
  organizationId,
  remoteModelOverride,
  remoteModelState,
}: BuildSessionModelOptionsInput): SessionModelOptions {
  const catalog = remoteModelState.catalog;
  const catalogRows = useMemo(() => buildCliCatalogRows(catalog), [catalog]);

  return useMemo(
    () =>
      buildSessionModelOptions(
        {
          activeSessionType,
          gatewayModels,
          gatewayModelsLoading,
          observedModel,
          organizationId,
          remoteModelOverride,
          remoteModelState,
        },
        catalogRows
      ),
    [
      activeSessionType,
      catalogRows,
      gatewayModels,
      gatewayModelsLoading,
      observedModel,
      organizationId,
      remoteModelOverride,
      remoteModelState,
    ]
  );
}

export function buildSessionModelOptions(
  input: BuildSessionModelOptionsInput,
  catalogRows = buildCliCatalogRows(input.remoteModelState.catalog)
): SessionModelOptions {
  const source = classifySessionModelSource(input.activeSessionType, input.remoteModelState);

  if (source === 'cloud-agent-gateway') {
    return {
      source,
      options: input.gatewayModels.map(model => createGatewayOption(model)),
      selectedValue: '',
      selectedVariant: '',
      pickerDisabled: false,
      isLoading: input.gatewayModelsLoading,
    };
  }
  if (source === 'remote-cli-catalog') {
    return buildCliCatalogOptions(input, catalogRows);
  }
  if (source === 'remote-legacy-gateway') {
    return buildLegacyGatewayOptions(input);
  }
  return buildUnavailableRemoteOptions(input);
}

function buildUnavailableRemoteOptions(input: BuildSessionModelOptionsInput): SessionModelOptions {
  const currentSelection = resolveRemoteModelSelection(input);
  const option = currentSelection
    ? createUnavailableOption(currentSelection.model, input.gatewayModels)
    : ({
        id: 'remote-session-model',
        name: i18n.t('agentChat.modelSelector.sessionModel'),
        displayId: '',
        variants: [],
        isPreferred: false,
        showGatewayMetadata: false,
        unavailable: true,
      } satisfies SessionModelOption);
  const loading = input.remoteModelState.refresh === 'loading';

  return {
    source: 'remote-unavailable',
    options: [option],
    selectedValue: option.id,
    selectedVariant: currentSelection?.variant ?? '',
    pickerDisabled: true,
    isLoading: loading,
  };
}

function buildLegacyGatewayOptions(input: BuildSessionModelOptionsInput): SessionModelOptions {
  const options: SessionModelOption[] = mapLegacyGatewayModelOptions(
    input.gatewayModels.map(createGatewayOption)
  );
  const remoteModelOverride = revalidateLegacyGatewayOverride(
    input.remoteModelOverride,
    input.gatewayModels
  );
  const projection = projectSessionModelSelection(
    options,
    resolveRemoteModelSelection({ ...input, remoteModelOverride }),
    modelRef => createUnavailableOption(modelRef, input.gatewayModels)
  );

  return {
    source: 'remote-legacy-gateway',
    options: projection.options,
    selectedValue: projection.selectedValue ?? '',
    selectedVariant: projection.selectedVariant ?? '',
    pickerDisabled: input.gatewayModelsLoading,
    isLoading: input.gatewayModelsLoading,
  };
}

export function buildCliCatalogRows(
  catalog: RemoteModelState['catalog'] | null
): SessionModelOption[] {
  return buildSessionModelCatalogRows(catalog ?? undefined).map(row => toMobileCatalogOption(row));
}

function toMobileCatalogOption(row: SessionModelCatalogRow): SessionModelOption {
  return {
    id: row.id,
    name: formatShortModelDisplayName(row.name),
    displayId: row.displayId,
    variants: row.variants,
    isPreferred: false,
    isFree: row.isFree,
    mayTrainOnYourPrompts: row.mayTrainOnYourPrompts,
    hasUserByokAvailable: row.hasUserByokAvailable,
    contextWindow: row.contextWindow,
    provider: row.provider,
    modelRef: row.modelRef,
    overrideSource: row.overrideSource,
    showGatewayMetadata: false,
  };
}

function buildCliCatalogOptions(
  input: BuildSessionModelOptionsInput,
  catalogRows: SessionModelOption[]
): SessionModelOptions {
  const projection = projectSessionModelSelection(
    catalogRows,
    resolveRemoteModelSelection(input),
    modelRef => createUnavailableOption(modelRef, input.gatewayModels)
  );

  return {
    source: 'remote-cli-catalog',
    options: projection.options,
    selectedValue: projection.selectedValue ?? '',
    selectedVariant: projection.selectedVariant ?? '',
    pickerDisabled: false,
    isLoading: false,
  };
}

/**
 * The head row for a selected model the current option list cannot name. Its
 * name comes from the app's own model catalogue, the one the picker lists, so a
 * CLI session whose catalogue lost the model still shows the same human name
 * the new-session composer does; a model no catalogue carries keeps a readable
 * segment instead of the raw reference.
 */
function createUnavailableOption(
  modelRef: ModelRef,
  gatewayModels: ModelOption[]
): SessionModelOption {
  return {
    id: 'remote-unavailable-model',
    name: resolveCatalogModelName(modelRef.modelID, gatewayModels),
    displayId: modelRef.modelID,
    variants: [],
    isPreferred: false,
    provider: { id: modelRef.providerID, name: modelRef.providerID },
    modelRef,
    showGatewayMetadata: false,
    unavailable: true,
  };
}

export function createGatewayOption(model: ModelOption): SessionModelOption {
  // Strip the raw `context_length` so it doesn't leak onto SessionModelOption;
  // the projection below owns the camelCase `contextWindow` field.
  const { context_length: _contextLength, ...rest } = model;
  return {
    ...rest,
    displayId: model.id,
    contextWindow: model.context_length ?? undefined,
    showGatewayMetadata: true,
  };
}
