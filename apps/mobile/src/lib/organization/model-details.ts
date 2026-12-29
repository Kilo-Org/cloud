import {
  KILO_AUTO_MODEL_TIERS,
  normalizeModelId,
} from '@kilocode/app-shared/organizations/model-access';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type ModelProviderDetails = RouterOutputs['models']['byProvider'];
type Provider = ModelProviderDetails['providers'][number];
type ProviderModel = Provider['models'][number];
type InferenceRegion = ProviderModel['inferenceRegions'][number];

export type DefaultModelCandidate = Readonly<{
  id: string;
  name: string;
  retiresOn?: string;
}>;

export type ModelDetailsOffering = Readonly<{
  providerSlug: string;
  providerDisplayName: string;
  byokOnly: boolean;
  openRouterRequired: boolean;
  promptPrice: string;
  completionPrice: string;
  noTraining: boolean;
  zdr: boolean;
  safetyRetention: boolean;
  inferenceRegions: readonly InferenceRegion[];
}>;

type ModelDetailsMetadata = Readonly<{
  description: string;
  contextLength: number | null;
  author: string;
  inputModalities: readonly string[];
  outputModalities: readonly string[];
}>;

export type ModelDetailsProjection = Readonly<{
  metadata: ModelDetailsMetadata | null;
  offerings: readonly ModelDetailsOffering[];
}>;

const ORGANIZATION_AUTO_MODEL_ID = KILO_AUTO_MODEL_TIERS.organization.id;

/** Whether a default model id is the feature-flagged Organization Auto route. */
export function isOrganizationAutoModelId(modelId: string): boolean {
  return normalizeModelId(modelId) === ORGANIZATION_AUTO_MODEL_ID;
}

/**
 * The models a manager may pin as the organization default. Organization Auto
 * stays out of the selectable list, while a currently active Auto default is
 * still shown by the sheet so it can be replaced or reset.
 */
export function defaultModelOptions(
  models: readonly Readonly<{ id: string; name: string; retires_on?: string }>[]
): readonly DefaultModelCandidate[] {
  const seen = new Set<string>();
  const options: DefaultModelCandidate[] = [];
  for (const model of models) {
    if (!isOrganizationAutoModelId(model.id) && !seen.has(model.id)) {
      seen.add(model.id);
      options.push({
        id: model.id,
        name: model.name.trim() === '' ? model.id : model.name,
        ...(model.retires_on === undefined ? {} : { retiresOn: model.retires_on }),
      });
    }
  }
  return options;
}

function contextLengthFor(
  modelId: string,
  availableModels: readonly Readonly<{ id: string; context_length: number }>[]
): number | null {
  const exact = availableModels.find(model => model.id === modelId && model.context_length > 0);
  if (exact !== undefined) {
    return exact.context_length;
  }
  const variants = new Set<number>();
  for (const model of availableModels) {
    if (normalizeModelId(model.id) === modelId && model.context_length > 0) {
      variants.add(model.context_length);
    }
  }
  const only = [...variants][0];
  return variants.size === 1 && only !== undefined ? only : null;
}

function matchingModel(provider: Provider, modelId: string): ProviderModel | undefined {
  return provider.models.find(
    model =>
      normalizeModelId(model.modelId) === modelId || normalizeModelId(model.variantId) === modelId
  );
}

function offeringFor(provider: Provider, model: ProviderModel): ModelDetailsOffering {
  return {
    providerSlug: provider.slug,
    providerDisplayName: provider.displayName,
    byokOnly: provider.byokOnly,
    openRouterRequired: model.openRouterRequired,
    promptPrice: model.promptPrice,
    completionPrice: model.completionPrice,
    noTraining: model.noTraining,
    zdr: model.zdr,
    safetyRetention: model.safetyRetention,
    inferenceRegions: model.inferenceRegions,
  };
}

/**
 * Projects the global provider snapshot into the metadata and matching
 * provider offerings the model details sheet renders. Context length comes
 * from the organization's available model catalog, the same figure web's
 * dialog reads from its gateway model catalog.
 */
export function projectModelDetails(params: {
  modelId: string;
  providerDetails: ModelProviderDetails | undefined;
  availableModels: readonly Readonly<{ id: string; context_length: number }>[];
}): ModelDetailsProjection {
  const modelId = normalizeModelId(params.modelId);
  const offerings: ModelDetailsOffering[] = [];
  let metadataModel: ProviderModel | undefined = undefined;
  for (const provider of params.providerDetails?.providers ?? []) {
    const model = matchingModel(provider, modelId);
    if (model !== undefined) {
      metadataModel ??= model;
      offerings.push(offeringFor(provider, model));
    }
  }
  offerings.sort(
    (a, b) =>
      a.providerDisplayName.localeCompare(b.providerDisplayName) ||
      a.providerSlug.localeCompare(b.providerSlug)
  );
  return {
    metadata:
      metadataModel === undefined
        ? null
        : {
            description: metadataModel.description,
            contextLength: contextLengthFor(modelId, params.availableModels),
            author: metadataModel.author,
            inputModalities: metadataModel.inputModalities,
            outputModalities: metadataModel.outputModalities,
          },
    offerings,
  };
}
