import type { Organization } from '@kilocode/db/schema';
import type { ModelRestrictions } from '@kilocode/web-shared/lib/model-allow.server';
import {
  getEnforcedModelAllowList,
  hasActiveOrganizationModelPolicy,
  readModelAllowList,
} from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';

/** The admin badge reports configuration, not membership-specific access. Provider sync
 * initializes even unrestricted organizations with the entire catalog. */
export function hasConfiguredProviderControls(
  settings: Organization['settings'],
  catalogIds: ReadonlySet<string>
): boolean | null {
  // The new-model default is a configured control even before it has excluded a model.
  if (settings.disable_new_models || settings.provider_allow_list !== undefined) return true;
  // The cached index returns an empty map when the snapshot could not be loaded.
  if (catalogIds.size === 0 && readModelAllowList(settings)?.length) return null;
  return hasActiveOrganizationModelPolicy(settings, catalogIds);
}

// Teams plans store deny lists but do not enforce them.
export function getEffectiveModelRestrictions(organization: Organization): ModelRestrictions {
  if (organization.plan !== 'enterprise') {
    return { requireModelInCurrentSnapshot: false, modelDenyList: [] };
  }
  return {
    requireModelInCurrentSnapshot: true,
    providerAllowList: organization.settings?.provider_allow_list,
    modelDenyList: organization.settings?.model_deny_list ?? [],
    modelAllowList: getEnforcedModelAllowList(organization),
    customLlmGrantee: { organizationId: organization.id, groupIds: [] },
  };
}
