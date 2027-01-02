import {
  createModelRefKeyMap,
  modelRefsEqual,
  type ModelRef,
  type ModelSelection,
  type RemoteModelCatalogV1,
  type RemoteModelOverride,
  type RemoteModelState,
} from './remote-model-catalog';
import { isRemoteModelRecommended, sortRemoteModelCatalogProviders } from './remote-model-order';
import type { ResolvedSession } from './types';

export type SessionModelSource =
  | 'cloud-agent-gateway'
  | 'remote-cli-catalog'
  | 'remote-legacy-gateway'
  | 'remote-unavailable';

export type SessionModelCatalogRow = {
  id: string;
  name: string;
  displayId: string;
  variants: string[];
  isFree?: boolean | undefined;
  mayTrainOnYourPrompts?: boolean | undefined;
  hasUserByokAvailable?: boolean | undefined;
  contextWindow?: number | undefined;
  provider: { id: string; name: string };
  modelRef: ModelRef;
  overrideSource: 'cli-catalog';
  showGatewayMetadata: false;
  supportsVision: boolean;
  supportsReasoning: boolean;
  recommended: boolean;
  searchTerms: string[];
};

export type SessionModelSelectionOption = {
  id: string;
  modelRef?: ModelRef;
  variants?: readonly string[];
};

export type SessionModelOverrideOption = SessionModelSelectionOption & {
  overrideSource?: RemoteModelOverride['source'];
  unavailable?: boolean;
};

export type SessionModelSelectionProjection<TOption extends SessionModelSelectionOption> = {
  options: TOption[];
  selectedOption: TOption | undefined;
  selectedValue: string | undefined;
  selectedVariant: string | undefined;
};

function countCatalogModelRows(catalog: RemoteModelCatalogV1 | undefined): number {
  if (!catalog) return 0;
  let count = 0;
  for (const provider of catalog.providers) {
    count += provider.models.length;
  }
  return count;
}

export function classifySessionModelSource(
  activeSessionType: ResolvedSession['type'] | null,
  remoteModelState: Pick<RemoteModelState, 'protocol' | 'catalog'>
): SessionModelSource {
  if (activeSessionType !== 'remote') {
    return 'cloud-agent-gateway';
  }
  if (remoteModelState.protocol === 'legacy') {
    return 'remote-legacy-gateway';
  }
  if (
    remoteModelState.protocol === 'v1' &&
    remoteModelState.catalog &&
    countCatalogModelRows(remoteModelState.catalog) > 0
  ) {
    return 'remote-cli-catalog';
  }
  return 'remote-unavailable';
}

export function resolveRemoteModelSelection(input: {
  remoteModelOverride: RemoteModelOverride | null;
  observedModel: ModelSelection | null;
  remoteModelState: Pick<RemoteModelState, 'catalog'>;
}): ModelSelection | null {
  const defaultModel = input.remoteModelState.catalog?.defaultModel;
  return (
    input.remoteModelOverride?.selection ??
    input.observedModel ??
    (defaultModel ? { model: defaultModel } : null)
  );
}

export function buildSessionModelCatalogRows(
  catalog: RemoteModelState['catalog']
): SessionModelCatalogRow[] {
  if (!catalog) {
    return [];
  }

  const keyMap = createModelRefKeyMap();
  return sortRemoteModelCatalogProviders(catalog.providers).flatMap(provider =>
    provider.models.map(model => {
      const modelRef = { providerID: provider.id, modelID: model.id };
      return {
        id: keyMap.getOrCreateKey(modelRef),
        name: model.name ?? model.id,
        displayId: model.id,
        variants: model.variants,
        isFree: model.isFree,
        mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
        hasUserByokAvailable: model.hasUserByokAvailable,
        contextWindow: model.limits.context,
        provider: { id: provider.id, name: provider.name ?? provider.id },
        modelRef,
        overrideSource: 'cli-catalog',
        showGatewayMetadata: false,
        supportsVision: model.capabilities.attachment,
        supportsReasoning: model.capabilities.reasoning,
        recommended: isRemoteModelRecommended(provider.id, model),
        searchTerms: [provider.id, provider.name, model.id, model.name].filter(
          (term): term is string => term !== undefined
        ),
      };
    })
  );
}

export function mapLegacyGatewayModelOptions<TOption extends { id: string }>(
  gatewayModels: readonly TOption[]
): Array<TOption & { modelRef: ModelRef; overrideSource: 'legacy-gateway' }> {
  return gatewayModels.map(model => ({
    ...model,
    modelRef: { providerID: 'kilo', modelID: model.id },
    overrideSource: 'legacy-gateway' as const,
  }));
}

export function projectSessionModelSelection<TOption extends SessionModelSelectionOption>(
  options: TOption[],
  selection: ModelSelection | null,
  createUnavailableOption: (modelRef: ModelRef) => TOption
): SessionModelSelectionProjection<TOption> {
  const matched = selection
    ? options.find(option => option.modelRef && modelRefsEqual(option.modelRef, selection.model))
    : undefined;

  if (selection && !matched) {
    const unavailable = createUnavailableOption(selection.model);
    return {
      options: [unavailable, ...options],
      selectedOption: unavailable,
      selectedValue: unavailable.id,
      selectedVariant: undefined,
    };
  }

  return {
    options,
    selectedOption: matched,
    selectedValue: matched?.id,
    selectedVariant:
      selection?.variant && matched?.variants?.includes(selection.variant)
        ? selection.variant
        : undefined,
  };
}

export function validateRemoteModelOverride<TOption extends SessionModelOverrideOption>(
  override: RemoteModelOverride | null,
  modelOptions: readonly TOption[],
  source: RemoteModelOverride['source']
): RemoteModelOverride | null {
  if (!override || override.source !== source) return override;

  const selectedOption = modelOptions.find(
    option =>
      !option.unavailable &&
      option.overrideSource === source &&
      option.modelRef !== undefined &&
      modelRefsEqual(option.modelRef, override.selection.model)
  );

  if (!selectedOption) return null;

  const variant = override.selection.variant;
  if (!variant || selectedOption.variants?.includes(variant)) return override;

  return {
    source: override.source,
    selection: { model: override.selection.model },
  };
}

export function validateRemoteModelOverrideForState(
  override: RemoteModelOverride | null,
  state: Pick<RemoteModelState, 'protocol' | 'catalog'>
): RemoteModelOverride | null {
  if (!override || state.protocol === 'unknown') return override;

  if (state.protocol === 'legacy') {
    const valid =
      override.source === 'legacy-gateway' && override.selection.model.providerID === 'kilo';
    return valid ? override : null;
  }

  if (override.source !== 'cli-catalog') return null;
  const provider = state.catalog?.providers.find(
    item => item.id === override.selection.model.providerID
  );
  const model = provider?.models.find(item => item.id === override.selection.model.modelID);
  if (!provider || !model) {
    return validateRemoteModelOverride(override, [], 'cli-catalog');
  }

  const option = {
    id: model.id,
    modelRef: override.selection.model,
    variants: model.variants,
    overrideSource: 'cli-catalog' as const,
  };
  return validateRemoteModelOverride(override, [option], 'cli-catalog');
}

export function revalidateLegacyGatewayOverride(
  override: RemoteModelOverride | null,
  gatewayModels: readonly { id: string; variants?: readonly string[] }[]
): RemoteModelOverride | null {
  if (override?.source !== 'legacy-gateway') {
    return override;
  }

  return validateRemoteModelOverride(
    override,
    mapLegacyGatewayModelOptions(gatewayModels),
    'legacy-gateway'
  );
}

export function createRemoteModelOverride(
  option: SessionModelOverrideOption | undefined,
  variant?: string | null
): RemoteModelOverride | null {
  if (!option?.modelRef || !option.overrideSource || option.unavailable) {
    return null;
  }

  const validVariant = variant && option.variants?.includes(variant) ? variant : undefined;
  return {
    source: option.overrideSource,
    selection: {
      model: option.modelRef,
      ...(validVariant ? { variant: validVariant } : {}),
    },
  };
}
