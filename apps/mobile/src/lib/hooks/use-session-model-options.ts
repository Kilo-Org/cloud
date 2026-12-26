/* eslint-disable max-lines -- Model source transitions stay beside their option projections. */
import { useMemo } from 'react';
import {
  type ModelRef,
  type ModelSelection,
  type RemoteModelOverride,
  type RemoteModelState,
  type ResolvedSession,
} from '@kilocode/cloud-agent-sdk';
import { sortRemoteModelCatalogProviders } from '@kilocode/cloud-agent-sdk/remote-model-order';

import { i18n } from '@/i18n';
import { type ModelOption, type ModelPricing } from '@/lib/hooks/use-available-models';
import { formatShortModelDisplayName, resolveCatalogModelName } from '@/lib/model-display-name';

type SessionModelSource =
  | 'cloud-agent-gateway'
  | 'remote-cli-catalog'
  | 'remote-legacy-gateway'
  | 'remote-unavailable';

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
  if (input.activeSessionType === 'remote') {
    if (input.remoteModelState.protocol === 'v1' && input.remoteModelState.catalog) {
      // A v1 catalog with zero models is an empty answer (the CLI replied
      // before its model list was ready, or a late/absent response), and must
      // not become an enabled, zero-option picker whose sheet shows "No models
      // available". Count models, not providers: the wire schema allows a
      // connected provider with an empty `models` record, which projects to
      // zero options. Route either shape through the unavailable projection
      // instead, so the chip stays loading/disabled for the whole retry window.
      // A populated catalog is unchanged.
      if (catalogRows.length === 0) {
        return buildUnavailableRemoteOptions(input);
      }
      return buildCliCatalogOptions(input, catalogRows);
    }
    if (input.remoteModelState.protocol === 'legacy') {
      return buildLegacyGatewayOptions(input);
    }
    return buildUnavailableRemoteOptions(input);
  }

  return {
    source: 'cloud-agent-gateway',
    options: input.gatewayModels.map(createGatewayOption),
    selectedValue: '',
    selectedVariant: '',
    pickerDisabled: false,
    isLoading: input.gatewayModelsLoading,
  };
}

function buildUnavailableRemoteOptions(input: BuildSessionModelOptionsInput): SessionModelOptions {
  const currentSelection = getCurrentRemoteSelection(input);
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

export function revalidateLegacyGatewayOverride(
  override: RemoteModelOverride | null,
  gatewayModels: ModelOption[]
): RemoteModelOverride | null {
  if (override?.source !== 'legacy-gateway') {
    return override;
  }

  const selectedModel = gatewayModels.find(model => model.id === override.selection.model.modelID);
  if (!selectedModel) {
    return null;
  }
  if (!override.selection.variant || selectedModel.variants.includes(override.selection.variant)) {
    return override;
  }

  return {
    source: 'legacy-gateway',
    selection: { model: override.selection.model },
  };
}

function buildLegacyGatewayOptions(input: BuildSessionModelOptionsInput): SessionModelOptions {
  const options: SessionModelOption[] = input.gatewayModels.map(model => ({
    ...createGatewayOption(model),
    modelRef: { providerID: 'kilo', modelID: model.id },
    overrideSource: 'legacy-gateway' as const,
  }));
  const remoteModelOverride = revalidateLegacyGatewayOverride(
    input.remoteModelOverride,
    input.gatewayModels
  );
  const projection = projectSelection(
    options,
    getCurrentRemoteSelection(input, remoteModelOverride),
    input.gatewayModels
  );

  return {
    source: 'remote-legacy-gateway',
    options: projection.options,
    selectedValue: projection.selectedValue,
    selectedVariant: projection.selectedVariant,
    pickerDisabled: input.gatewayModelsLoading,
    isLoading: input.gatewayModelsLoading,
  };
}

function buildCliCatalogRows(catalog: RemoteModelState['catalog']): SessionModelOption[] {
  if (!catalog) {
    return [];
  }

  let opaqueIndex = 0;
  return sortRemoteModelCatalogProviders(catalog.providers).flatMap(provider =>
    provider.models.map(model => {
      const option: SessionModelOption = {
        id: `remote-model-${opaqueIndex}`,
        name: formatShortModelDisplayName(model.name ?? model.id),
        displayId: model.id,
        variants: model.variants,
        isPreferred: false,
        isFree: model.isFree,
        mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
        hasUserByokAvailable: model.hasUserByokAvailable,
        contextWindow: model.limits.context,
        provider: { id: provider.id, name: provider.name ?? provider.id },
        modelRef: { providerID: provider.id, modelID: model.id },
        overrideSource: 'cli-catalog',
        showGatewayMetadata: false,
      };
      opaqueIndex += 1;
      return option;
    })
  );
}

function buildCliCatalogOptions(
  input: BuildSessionModelOptionsInput,
  catalogRows: SessionModelOption[]
): SessionModelOptions {
  const projection = projectSelection(
    catalogRows,
    getCurrentRemoteSelection(input),
    input.gatewayModels
  );

  return {
    source: 'remote-cli-catalog',
    options: projection.options,
    selectedValue: projection.selectedValue,
    selectedVariant: projection.selectedVariant,
    pickerDisabled: false,
    isLoading: false,
  };
}

/**
 * Resolve a stored or observed selection against the option list it will be
 * shown in: the matching row, plus an unavailable head row when the catalogue
 * no longer lists the selected model. A variant survives only while the
 * resolved row offers it.
 *
 * `gatewayModels` names that head row: a CLI catalogue that does not carry the
 * model still leaves the app's own catalogue able to name it.
 */
function projectSelection(
  options: SessionModelOption[],
  selection: ModelSelection | null,
  gatewayModels: ModelOption[]
) {
  const matched = selection
    ? options.find(option => option.modelRef && modelRefsEqual(option.modelRef, selection.model))
    : undefined;

  if (selection && !matched) {
    const unavailable = createUnavailableOption(selection.model, gatewayModels);
    return {
      options: [unavailable, ...options],
      selectedValue: unavailable.id,
      selectedVariant: '',
    };
  }

  return {
    options,
    selectedValue: matched?.id ?? '',
    selectedVariant:
      selection?.variant && matched?.variants.includes(selection.variant) ? selection.variant : '',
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

function getCurrentRemoteSelection(
  input: BuildSessionModelOptionsInput,
  remoteModelOverride = input.remoteModelOverride
): ModelSelection | null {
  const defaultModel = input.remoteModelState.catalog?.defaultModel;
  return (
    remoteModelOverride?.selection ??
    input.observedModel ??
    (defaultModel ? { model: defaultModel } : null)
  );
}

// Mirrors the SDK's modelRefsEqual. Kept local because mobile imports only
// types from cloud-agent-sdk (vitest does not resolve the SDK value barrel).
function modelRefsEqual(left: ModelRef, right: ModelRef): boolean {
  return left.providerID === right.providerID && left.modelID === right.modelID;
}

export function createRemoteModelOverride(
  option: SessionModelOption | undefined,
  variant: string
): RemoteModelOverride | null {
  if (!option?.modelRef || !option.overrideSource || option.unavailable) {
    return null;
  }

  const validVariant = option.variants.includes(variant) ? variant : undefined;
  return {
    source: option.overrideSource,
    selection: {
      model: option.modelRef,
      ...(validVariant ? { variant: validVariant } : {}),
    },
  };
}
