import type { Organization } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';

/*
 * When an enterprise organization has a `model_allow_list`, a model that
 * model policy covers is admitted at the organization level only when its normalized id is on the
 * list. The list is authoritative whatever `disable_new_models` says. A pin survives temporary
 * catalog gaps, but an unavailable model still has no route. Historical denials do not
 * override an initialized allow list for a model decision. The provider
 * sync and the settings router maintain the list; see
 * `apps/web/src/lib/organizations/model-allow-list.ts`.
 * Public custom LLMs are covered like any other catalog model, even when they pin providers.
 */

/** The one plan whose organizations enforce model restrictions. */
export const MODEL_RESTRICTIONS_PLAN: Organization['plan'] = 'enterprise';

/** Shared plan gate for organization model-restriction enforcement. */
export function hasEnforcedModelRestrictions(organization: Pick<Organization, 'plan'>): boolean {
  return organization.plan === MODEL_RESTRICTIONS_PLAN;
}

/** An empty array is initialized and admits no models on the organization baseline. */
export function readModelAllowList(settings: OrganizationSettings): readonly string[] | undefined {
  return Array.isArray(settings.model_allow_list) ? settings.model_allow_list : undefined;
}

/**
 * Without a list, enterprise organizations inherit the catalog minus normalized denials.
 * Provider restrictions and group policies remain separate.
 */
export function getEnforcedModelAllowList(
  organization: Pick<Organization, 'plan' | 'settings'>
): ReadonlySet<string> | undefined {
  if (!hasEnforcedModelRestrictions(organization)) return undefined;
  const modelAllowList = readModelAllowList(organization.settings ?? {});
  return modelAllowList === undefined ? undefined : new Set(modelAllowList.map(normalizeModelId));
}
