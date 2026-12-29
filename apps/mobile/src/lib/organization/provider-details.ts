import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import { normalizeInferenceProviderId } from '@kilocode/app-shared/organizations/model-access-providers';

import {
  type ModelProviderDetails,
  type ModelProviderOffering,
  type ModelsByProvider,
} from '@/lib/hooks/use-org-settings-queries';
import { type ModelAccessDraft } from '@/lib/organization/model-access';

/** The models-by-provider snapshot the details sheet reads. */
export type ProviderDetailsSnapshot = ModelsByProvider;

/** One provider in the snapshot, with its offerings. */
export type ProviderDetailsEntry = ModelProviderDetails;

/** One offering of a provider. */
export type ProviderDetailsModel = ModelProviderOffering;

/** The provider's policy summary over its enabled models. */
type ProviderPolicySummary = Readonly<{
  noTraining: boolean;
  zdr: boolean;
  safetyRetention: boolean;
}>;

/** What the provider's bulk model actions can do over the current draft. */
type ProviderModelBulkState = Readonly<{
  selectableIds: readonly string[];
  hasModels: boolean;
  allAllowed: boolean;
  noModelsAllowed: boolean;
}>;

/** The four states the provider details sheet renders. */
export type ProviderDetailsPhase =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'error' }>
  | Readonly<{ kind: 'empty'; reason: 'provider' | 'models' }>
  | Readonly<{ kind: 'ready'; provider: ProviderDetailsEntry }>;

/** The regions an offering can run in, named by their existing translation keys. */
export const PROVIDER_REGION_KEYS = {
  us: 'organizationModelAccess.region.us',
  eu: 'organizationModelAccess.region.eu',
  au: 'organizationModelAccess.region.au',
  jp: 'organizationModelAccess.region.jp',
} as const satisfies Record<ProviderDetailsModel['inferenceRegions'][number], string>;

const PROVIDER_DESCRIPTION_KEYS: ReadonlyMap<string, string> = new Map([
  ['stealth', 'organizationModelAccess.providerDetails.descriptionStealth'],
  ['virtual', 'organizationModelAccess.providerDetails.descriptionRouter'],
  ['kilo-auto', 'organizationModelAccess.providerDetails.descriptionRouter'],
]);

/** The description key for a catalog entry that is not a company running inference. */
export function providerDescriptionKey(providerSlug: string): string | undefined {
  return PROVIDER_DESCRIPTION_KEYS.get(normalizeInferenceProviderId(providerSlug));
}

/** The snapshot entry for a provider slug, matched after slug normalization. */
export function findProviderDetails(
  snapshot: ProviderDetailsSnapshot,
  providerSlug: string
): ProviderDetailsEntry | null {
  const slug = normalizeInferenceProviderId(providerSlug);
  if (slug.length === 0) {
    return null;
  }
  return (
    snapshot.providers.find(provider => normalizeInferenceProviderId(provider.slug) === slug) ??
    null
  );
}

/** Whether a provider switch is on in the draft, after slug normalization. */
export function providerIsEnabled(draft: ModelAccessDraft, providerSlug: string): boolean {
  const slug = normalizeInferenceProviderId(providerSlug);
  return draft.providerAllowList.some(id => normalizeInferenceProviderId(id) === slug);
}

/** The normalized ids of the models currently allowed by the draft. */
export function allowedModelIdSet(draft: ModelAccessDraft): ReadonlySet<string> {
  return new Set(draft.modelAllowList.map(normalizeModelId));
}

/** The normalized ids of the models the draft will enable automatically unless disabled. */
function pendingModelIdSet(draft: ModelAccessDraft): ReadonlySet<string> {
  return new Set((draft.pendingAutoEnable ?? []).map(id => normalizeModelId(id)));
}

/** Virtual routers bypass policy lists, so provider details never edits them. */
export function isExemptProviderModel(modelId: string): boolean {
  return /^kilo-auto\//i.test(normalizeModelId(modelId).trim());
}

/**
 * The provider's policy summary over the models the draft enables or will
 * enable automatically. A protection is reported only when every enabled model
 * has it; nothing enabled reports no protection, matching web's provider rows.
 */
export function providerPolicySummary(
  provider: ProviderDetailsEntry,
  draft: ModelAccessDraft
): ProviderPolicySummary {
  const enabled = new Set([...allowedModelIdSet(draft), ...pendingModelIdSet(draft)]);
  const policies = provider.models.filter(model => enabled.has(normalizeModelId(model.modelId)));
  return {
    noTraining: policies.length > 0 && policies.every(model => model.noTraining),
    zdr: policies.length > 0 && policies.every(model => model.zdr),
    safetyRetention: policies.some(model => model.safetyRetention),
  };
}

/**
 * The provider's policy-editable model ids: normalized, de-duplicated across
 * variants, and excluding exempt virtual-router models.
 */
export function selectableProviderModelIds(provider: ProviderDetailsEntry): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const model of provider.models) {
    const id = normalizeModelId(model.modelId);
    if (id.length > 0 && !isExemptProviderModel(id) && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * The bulk state of a provider's models: `allAllowed` only counts enabled
 * models, while `noModelsAllowed` treats pending auto-enable models as not
 * allowed so Deselect all can still disable them explicitly.
 */
export function providerModelBulkState(
  provider: ProviderDetailsEntry,
  draft: ModelAccessDraft
): ProviderModelBulkState {
  const selectableIds = selectableProviderModelIds(provider);
  const allowed = allowedModelIdSet(draft);
  const pending = pendingModelIdSet(draft);
  const hasModels = selectableIds.length > 0;
  return {
    selectableIds,
    hasModels,
    allAllowed: selectableIds.every(id => allowed.has(id)),
    noModelsAllowed: selectableIds.every(id => !allowed.has(id) && !pending.has(id)),
  };
}

/** Resolves the sheet's phase from the models-by-provider query state. */
export function deriveProviderDetailsPhase({
  isPending,
  isError,
  data,
  providerSlug,
}: Readonly<{
  isPending: boolean;
  isError: boolean;
  data: ProviderDetailsSnapshot | undefined;
  providerSlug: string;
}>): ProviderDetailsPhase {
  if (data === undefined) {
    if (isError) {
      return { kind: 'error' };
    }
    if (isPending) {
      return { kind: 'loading' };
    }
    return { kind: 'empty', reason: 'provider' };
  }
  const provider = findProviderDetails(data, providerSlug);
  if (provider === null) {
    return { kind: 'empty', reason: 'provider' };
  }
  if (provider.models.length === 0) {
    return { kind: 'empty', reason: 'models' };
  }
  return { kind: 'ready', provider };
}
