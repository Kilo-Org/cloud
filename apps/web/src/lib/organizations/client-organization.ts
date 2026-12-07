import type { Organization } from '@kilocode/db/schema';

/**
 * `organizations` columns that must never reach a browser: the Anthropic user profile id is
 * internal to the AI gateway, `organization_numeric_id` is an internal storage key, `sso_domain`
 * is the deprecated single-domain column whose claims live in `organization_sso_domains` and
 * reach the client as `sso_domains`, and `directory_adopted_at` is directory-sync bookkeeping.
 * This is a denylist, so every new internal column on `organizations` must be added here.
 */
export type ClientOrganization = Omit<
  Organization,
  'anthropic_user_profile_id' | 'organization_numeric_id' | 'sso_domain' | 'directory_adopted_at'
> & { sso_domains: string[] };

export function toClientOrganization(
  organization: Organization,
  ssoDomains: string[] = []
): ClientOrganization {
  const {
    anthropic_user_profile_id: _anthropicUserProfileId,
    organization_numeric_id: _organizationNumericId,
    sso_domain: _ssoDomain,
    directory_adopted_at: _directoryAdoptedAt,
    ...clientOrganization
  } = organization;
  return { ...clientOrganization, sso_domains: ssoDomains };
}
