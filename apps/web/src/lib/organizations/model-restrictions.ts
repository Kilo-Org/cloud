import type { Organization } from '@kilocode/db/schema';
import type { ModelRestrictions } from '@kilocode/web-shared/lib/model-allow.server';
import { getEnforcedModelAllowList } from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';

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
