import type { Organization } from '@kilocode/db/schema';

/**
 * `organizations` columns that must never reach a browser: the Anthropic user profile id is
 * internal to the AI gateway, `organization_numeric_id` is an internal storage key kept out so
 * clients never depend on it, and `directory_adopted_at` is directory-sync bookkeeping. This is a
 * denylist, so every new internal column on `organizations` must be added here.
 */
export type ClientOrganization = Omit<
  Organization,
  'anthropic_user_profile_id' | 'organization_numeric_id' | 'directory_adopted_at'
>;

export function toClientOrganization(organization: Organization): ClientOrganization {
  const {
    anthropic_user_profile_id: _anthropicUserProfileId,
    organization_numeric_id: _organizationNumericId,
    directory_adopted_at: _directoryAdoptedAt,
    ...clientOrganization
  } = organization;
  return clientOrganization;
}
