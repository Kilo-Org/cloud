import type { Organization } from '@kilocode/db/schema';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import type { ModelRestrictions } from '@kilocode/web-shared/lib/model-allow.server';
import {
  getEnforcedModelAllowList,
  readModelAllowList,
} from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';

/** The admin badge reports configuration, not membership-specific access. Provider sync
 * initializes even unrestricted organizations with the entire catalog. */
export function hasConfiguredProviderControls(
  settings: Organization['settings'],
  catalogIds: Iterable<string>
): boolean {
  if (settings.provider_allow_list !== undefined || settings.disable_new_models) return true;
  const stored = readModelAllowList(settings);
  if (stored === undefined) return (settings.model_deny_list?.length ?? 0) > 0;
  if (stored.length === 0) return true;
  const allowed = new Set(stored.map(normalizeModelId));
  for (const id of catalogIds) {
    if (!allowed.has(id)) return true;
  }
  return false;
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
