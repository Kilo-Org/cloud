import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { type AvailableModel, type ModelRow } from '@/lib/organization/model-access';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** The provider/model catalog `models.byProvider` answers with. */
export type ModelsByProviderResult = RouterOutputs['models']['byProvider'];

type ModelProviderDetail = ModelsByProviderResult['providers'][number];
type ProviderModelDetail = ModelProviderDetail['models'][number];
type InferenceRegion = ProviderModelDetail['inferenceRegions'][number];

/** One provider's offering of a model, with its prices, privacy and route facts. */
export type ModelDetailsOffering = Readonly<{
  providerSlug: string;
  providerDisplayName: string;
  promptPrice: string;
  completionPrice: string;
  noTraining: boolean;
  zdr: boolean;
  safetyRetention: boolean;
  openRouterRequired: boolean;
  inferenceRegions: readonly InferenceRegion[];
  byokOnly: boolean;
}>;

export type ModelDetails = Readonly<{
  modelId: string;
  contextLength: number | null;
  author: string | null;
  description: string | null;
  inputModalities: readonly string[];
  outputModalities: readonly string[];
  offerings: readonly ModelDetailsOffering[];
}>;

type MatchedOffering = Readonly<{
  provider: ModelProviderDetail;
  model: ProviderModelDetail;
}>;

function contextLengthFor(
  modelId: string,
  availableModels: readonly AvailableModel[]
): number | null {
  const variants = new Set<number>();
  for (const entry of availableModels) {
    const length = entry.context_length;
    if (length > 0) {
      // Policy rows group variants. Prefer the bare ID, or a shared window when
      // only variants exist — the same rule the web model dialog applies.
      if (entry.id === modelId) {
        return length;
      }
      if (normalizeModelId(entry.id) === modelId) {
        variants.add(length);
      }
    }
  }
  return variants.size === 1 ? ([...variants][0] ?? null) : null;
}

function matchedOfferings(
  modelId: string,
  providerDetails: ModelsByProviderResult | undefined
): MatchedOffering[] {
  const matches: MatchedOffering[] = [];
  for (const provider of providerDetails?.providers ?? []) {
    const model = provider.models.find(entry => normalizeModelId(entry.modelId) === modelId);
    if (model !== undefined) {
      matches.push({ provider, model });
    }
  }
  matches.sort((a, b) => a.provider.displayName.localeCompare(b.provider.displayName));
  return matches;
}

function nonEmpty(value: string | undefined): string | null {
  return value !== undefined && value.trim() !== '' ? value : null;
}

/**
 * Builds the model details sheet's view model from the organization's catalog
 * and the gateway's provider snapshot. Mimics the web providers-and-models
 * dialog: context length reads the catalog's bare model ID before a shared
 * variant value, offerings match by normalized model ID and sort by provider
 * display name, and metadata prefers the catalog entry with the snapshot as the
 * fallback for models the organization's policy already denies.
 */
export function buildModelDetails(params: {
  model: Pick<ModelRow, 'id'>;
  availableModels: readonly AvailableModel[];
  providerDetails: ModelsByProviderResult | undefined;
}): ModelDetails {
  const modelId = normalizeModelId(params.model.id);
  const matches = matchedOfferings(modelId, params.providerDetails);
  const first = matches[0];
  // Prefer the bare catalog entry; a variant entry is the fallback for the
  // metadata a denied model can still show from the provider snapshot.
  const available =
    params.availableModels.find(entry => entry.id === modelId) ??
    params.availableModels.find(entry => normalizeModelId(entry.id) === modelId);

  const description =
    nonEmpty(available?.description) ?? nonEmpty(first?.model.description) ?? null;
  const author = nonEmpty(first?.model.author);
  const inputModalities =
    available?.architecture.input_modalities ?? first?.model.inputModalities ?? [];
  const outputModalities =
    available?.architecture.output_modalities ?? first?.model.outputModalities ?? [];
  const offerings = matches.map(({ provider, model }): ModelDetailsOffering => ({
    providerSlug: provider.slug,
    providerDisplayName: provider.displayName,
    promptPrice: model.promptPrice,
    completionPrice: model.completionPrice,
    noTraining: model.noTraining,
    zdr: model.zdr,
    safetyRetention: model.safetyRetention,
    openRouterRequired: model.openRouterRequired,
    inferenceRegions: model.inferenceRegions,
    byokOnly: provider.byokOnly,
  }));

  return {
    modelId,
    contextLength: contextLengthFor(modelId, params.availableModels),
    author,
    description,
    inputModalities,
    outputModalities,
    offerings,
  };
}
