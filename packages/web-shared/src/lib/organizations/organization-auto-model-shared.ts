import { KILO_AUTO_MODEL_NAMESPACE_PREFIX } from '@kilocode/app-shared/organizations/model-access';
import {
  parseCustomRouterModelId,
  type CustomRouterReference,
} from '@kilocode/auto-routing-contracts';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  ORG_AUTO_MODEL,
  ORGANIZATION_AUTO_TARGET_MODELS,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  hasEnforcedModelRestrictions,
  readModelAllowList,
} from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
export { MAX_ORGANIZATION_AUTO_ROUTES } from '@kilocode/db/schema-types';

type OrganizationAutoState = {
  plan?: Organization['plan'];
  settings?: OrganizationSettings;
};

export function isOrganizationAutoEligible(
  organization: { plan?: Organization['plan'] } | undefined
): boolean {
  if (!organization?.plan) return false;
  return hasEnforcedModelRestrictions({ plan: organization.plan });
}

export function isOrganizationAutoConfigured(
  organization: OrganizationAutoState | undefined
): boolean {
  return isOrganizationAutoEligible(organization) && !!organization?.settings?.org_auto_model;
}

export function isOrganizationAutoEnabled(
  organization: OrganizationAutoState | undefined
): boolean {
  return (
    isOrganizationAutoConfigured(organization) &&
    organization?.settings?.default_model === ORG_AUTO_MODEL.id
  );
}

export function hasOrganizationAutoRoute(
  routes: Record<string, string> | undefined,
  slug: string
): boolean {
  return !!routes && Object.prototype.hasOwnProperty.call(routes, slug);
}

export function getOrganizationAutoRoute(
  settings: OrganizationSettings | undefined,
  slug: string
): string | undefined {
  const routes = settings?.org_auto_model?.routes;
  if (!hasOrganizationAutoRoute(routes, slug)) {
    return undefined;
  }
  return routes?.[slug];
}

export function isOrganizationAutoTargetModel(modelId: string): boolean {
  return ORGANIZATION_AUTO_TARGET_MODELS.includes(modelId);
}

export function isOrganizationAutoRouteEligible(
  model: { id: string; isCustomLlm?: boolean | null },
  hasActiveModelPolicy: boolean
): boolean {
  if (model.isCustomLlm) return false;
  if (isOrganizationCustomRouterTarget(model.id)) return true;
  if (model.id.startsWith(KILO_AUTO_MODEL_NAMESPACE_PREFIX)) {
    return !hasActiveModelPolicy && isOrganizationAutoTargetModel(model.id);
  }
  return true;
}

/** The org-scoped custom router reference an Organization Auto target names, or null (ADR 0005). */
export function organizationCustomRouterTargetReference(
  modelId: string
): CustomRouterReference | null {
  const reference = parseCustomRouterModelId(modelId);
  return reference?.scope === 'org' ? reference : null;
}

// Organization Auto may route to the organization's own custom routers, never to a member's
// personal router (ADR 0005).
export function isOrganizationCustomRouterTarget(modelId: string): boolean {
  return organizationCustomRouterTargetReference(modelId) !== null;
}

/** Saved controls, independent of catalog freshness. A pending addition isn't an opt-out;
 * an explicit exclusion remains configured even while the model is retired. */
export function hasActiveOrganizationModelPolicy(
  settings: OrganizationSettings | undefined
): boolean {
  if (!settings) return false;
  if (settings.disable_new_models || settings.provider_allow_list !== undefined) return true;
  const list = readModelAllowList(settings);
  if (list?.length === 0) return true;
  if (!settings.model_deny_list?.length) return false;
  const allowed = new Set(list?.map(normalizeModelId));
  return settings.model_deny_list.some(id => !allowed.has(normalizeModelId(id)));
}
