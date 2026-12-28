import 'server-only';

import { isVirtualAutoModelId } from '@kilocode/auto-routing-contracts';
import { withoutUnservableByokOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/catalog-visibility';
import { tagPersonalByokAvailability } from '@kilocode/web-shared/lib/ai-gateway/handlers/personal-catalog';
import {
  getDirectByokModelsForUser,
  getDirectByokOwnerSnapshot,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { getAvailableModelsForOrganization } from '@kilocode/web-shared/lib/organizations/organization-models';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';

type EligibleModelInfo = {
  id: string;
};

export type EligibleCatalog = {
  byId: ReadonlyMap<string, EligibleModelInfo>;
  /** Bespoke model ids served by the owner's direct BYOK keys. */
  byokOnlyIds: ReadonlySet<string>;
  /** Managed catalog ids before owner filtering (for org-denied classification). */
  managedIds: ReadonlySet<string>;
  /** Ids present in the owner-scoped catalog after filtering. */
  ownerCatalogIds: ReadonlySet<string>;
  /**
   * Models the organization lists only because its own provider key serves them although it denies
   * data collection. Auto candidate selection excludes them whatever key it has, so a pool cannot use them.
   */
  dataCollectionDeniedIds: ReadonlySet<string>;
  organizationId: string | null;
};

async function personalPoolModels(
  userId: string,
  managedModels: OpenRouterCatalogModel[]
): Promise<OpenRouterCatalogModel[]> {
  // The full personal list resolves custom routers. Use its visibility rules on the base catalog.
  const visibleModels = await withoutUnservableByokOnlyModels(managedModels);
  if (visibleModels.length === managedModels.length) return visibleModels;

  // Only check the owner's keys and connections for models that have no Kilo route.
  const visibleIds = new Set(visibleModels.map(model => model.id));
  const hiddenModels = managedModels.filter(model => !visibleIds.has(model.id));
  const taggedModels = await tagPersonalByokAvailability(userId, hiddenModels);
  for (const model of taggedModels) {
    if (model.hasUserByokAvailable) visibleIds.add(model.id);
  }
  return managedModels.filter(model => visibleIds.has(model.id));
}

/**
 * Build the eligible managed catalog for pool membership.
 * Client-side filtering is never trusted; this is the authorization source.
 */
export async function buildEligibleCatalog(params: {
  userId: string;
  organizationId: string | null;
}): Promise<EligibleCatalog> {
  const { userId, organizationId } = params;

  const enhancedPromise = getEnhancedOpenRouterModels({
    countryCode: null,
    includeEnkrypt: false,
  });
  let managedModels: OpenRouterCatalogModel[];
  let byokModels: OpenRouterCatalogModel[];
  let ownerModels: OpenRouterCatalogModel[];
  let deniesDataCollection = false;

  if (organizationId) {
    const [enhanced, organizationByok] = await Promise.all([
      enhancedPromise,
      getDirectByokOwnerSnapshot({ type: 'organization', id: organizationId }),
    ]);
    managedModels = Array.isArray(enhanced.data) ? enhanced.data : [];
    byokModels = organizationByok.models;

    // Pool membership is organization-level configuration, so it resolves against
    // the organization's own policy rather than the configuring owner's group
    // grants. A member subject would also require direct membership, which a
    // parent-organization owner or platform admin may not have.
    const [organization, orgCatalog] = await Promise.all([
      getOrganizationById(organizationId),
      getAvailableModelsForOrganization(organizationId, { type: 'defaultAccess' }, 'member', {
        countryCode: null,
        preloadedCatalog: enhanced,
        preloadedDirectByok: organizationByok,
      }),
    ]);
    deniesDataCollection = organization?.settings.data_collection === 'deny';
    ownerModels = orgCatalog.data;
  } else {
    const [enhanced, personalByok] = await Promise.all([
      enhancedPromise,
      getDirectByokModelsForUser(userId),
    ]);
    managedModels = Array.isArray(enhanced.data) ? enhanced.data : [];
    byokModels = personalByok;
    ownerModels = await personalPoolModels(userId, managedModels);
  }

  const managedIds = new Set(managedModels.map(model => model.id));
  const byokOnlyIds = new Set(byokModels.map(model => model.id));

  const ownerCatalogIds = new Set(ownerModels.map(model => model.id));
  const byId = new Map<string, EligibleModelInfo>();
  const dataCollectionDeniedIds = new Set<string>();

  for (const model of ownerModels) {
    const id = model.id;
    if (isVirtualAutoModelId(id)) continue;
    if (byokOnlyIds.has(id)) continue;
    if (model.isCustomLlm) continue;
    if (deniesDataCollection && model.mayTrainOnYourPrompts === true) {
      dataCollectionDeniedIds.add(id);
      continue;
    }

    byId.set(id, { id });
  }

  return {
    byId,
    byokOnlyIds,
    managedIds,
    ownerCatalogIds,
    dataCollectionDeniedIds,
    organizationId,
  };
}
