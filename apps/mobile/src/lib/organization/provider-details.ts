import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import {
  normalizeInferenceProviderId,
  normalizeInferenceProviderIds,
} from '@kilocode/app-shared/organizations/model-access-providers';
import { type AuditRegionTag } from '@kilocode/app-shared/organizations';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { type CatalogModel, type ModelRow } from '@/lib/organization/model-access';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** The gateway's provider-details projection as `models.byProvider` answers it. */
export type ProviderDetailsPayload = RouterOutputs['models']['byProvider'];

/** One provider's metadata and offerings inside that projection. */
type ProviderDetails = ProviderDetailsPayload['providers'][number];

/** The data-policy badges a provider's aggregated guarantees earn. */
export type ProviderPolicyBadge = 'noTraining' | 'zdr' | 'safetyOnly';

/** One model row of a provider's detail sheet, joined with the policy catalog. */
export type ProviderModelRow = Readonly<{
  id: string;
  name: string;
  variantId?: string;
  retiresOn?: string;
  exempt: boolean;
  pendingAutoEnable: boolean;
}>;

/** The bulk-action state of a provider's model rows under the current draft. */
type ProviderModelSelectionState = Readonly<{
  editableIds: readonly string[];
  allEnabled: boolean;
  noneEnabled: boolean;
}>;

/**
 * The provider badges web `ProviderPolicyTags` renders: no training when every
 * offering guarantees it, and zero data retention or the narrower safety-only
 * guarantee when every offering declares ZDR.
 */
export function providerPolicyBadges(
  provider: Pick<ProviderDetails, 'noTraining' | 'zdr' | 'safetyRetention'>
): ProviderPolicyBadge[] {
  const badges: ProviderPolicyBadge[] = [];
  if (provider.noTraining) {
    badges.push('noTraining');
  }
  if (provider.zdr) {
    badges.push(provider.safetyRetention ? 'safetyOnly' : 'zdr');
  }
  return badges;
}

/** The provider's distinct inference regions across all of its offerings, in order. */
export function providerInferenceRegions(provider: ProviderDetails): AuditRegionTag[] {
  const seen = new Set<AuditRegionTag>();
  const regions: AuditRegionTag[] = [];
  for (const model of provider.models) {
    for (const region of model.inferenceRegions) {
      if (!seen.has(region)) {
        seen.add(region);
        regions.push(region);
      }
    }
  }
  return regions;
}

/** Resolves a provider's metadata by normalized slug, when the snapshot carries it. */
export function findProviderDetails(
  payload: ProviderDetailsPayload | undefined,
  providerSlug: string
): ProviderDetails | undefined {
  if (payload === undefined) {
    return undefined;
  }
  const slug = normalizeInferenceProviderId(providerSlug);
  return payload.providers.find(provider => normalizeInferenceProviderId(provider.slug) === slug);
}

/**
 * Joins the catalog's model-to-provider relationships with the provider's
 * offering metadata by normalized id. The catalog supplies the policy row
 * (name, retirement, exemption); the projection supplies the offering variant.
 */
export function providerModelRows(params: {
  providerSlug: string;
  catalog: readonly CatalogModel[];
  rows: readonly ModelRow[];
  details: ProviderDetails | undefined;
  pendingAutoEnable?: readonly string[];
}): ProviderModelRow[] {
  const slug = normalizeInferenceProviderId(params.providerSlug);
  const servedIds = new Set<string>();
  for (const model of params.catalog) {
    const providers = normalizeInferenceProviderIds(model.inference_provider_ids ?? []);
    if (providers.includes(slug)) {
      servedIds.add(normalizeModelId(model.id));
    }
  }
  const detailById = new Map<string, ProviderDetails['models'][number]>();
  for (const model of params.details?.models ?? []) {
    const id = normalizeModelId(model.modelId);
    if (!detailById.has(id)) {
      detailById.set(id, model);
    }
  }
  const pending = new Set((params.pendingAutoEnable ?? []).map(id => normalizeModelId(id)));
  const result: ProviderModelRow[] = [];
  for (const row of params.rows) {
    const id = normalizeModelId(row.id);
    if (servedIds.has(id)) {
      const detail = detailById.get(id);
      result.push({
        id: row.id,
        name: row.name,
        ...(detail?.variantId ? { variantId: detail.variantId } : {}),
        ...(row.retiresOn ? { retiresOn: row.retiresOn } : {}),
        exempt: row.exempt === true,
        pendingAutoEnable: pending.has(id),
      });
    }
  }
  return result;
}

/**
 * Which bulk decisions a provider's rows accept. Exempt routes stay out of both
 * bulk actions, and a pending auto-enable model is still off now but is not a
 * reason to disable Deselect all: a bulk deselect explicitly turns it off.
 */
export function providerModelSelectionState(
  rows: readonly ProviderModelRow[],
  selection: Readonly<{
    modelAllowList: readonly string[];
    pendingAutoEnable?: readonly string[];
  }>
): ProviderModelSelectionState {
  const editable = rows.filter(row => !row.exempt);
  const enabled = new Set(selection.modelAllowList.map(normalizeModelId));
  const pending = new Set((selection.pendingAutoEnable ?? []).map(id => normalizeModelId(id)));
  const allEnabled =
    editable.length > 0 && editable.every(row => enabled.has(normalizeModelId(row.id)));
  const noneEnabled = editable.every(
    row => !enabled.has(normalizeModelId(row.id)) && !pending.has(normalizeModelId(row.id))
  );
  return {
    editableIds: editable.map(row => row.id),
    allEnabled,
    noneEnabled,
  };
}
