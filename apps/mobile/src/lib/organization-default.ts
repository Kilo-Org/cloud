/**
 * The account's default organization from a settled membership list: the first
 * membership, or the first membership other than `excludeOrganizationId` when a
 * missing or denied selection must be replaced. Returns null for Personal.
 *
 * Both the organization provider and the share gate call this resolver so the
 * default and fallback targets stay one policy.
 */
export function resolveDefaultOrganizationId(
  membershipIds: readonly string[],
  excludeOrganizationId?: string | null
): string | null {
  return membershipIds.find(id => id !== excludeOrganizationId) ?? null;
}
