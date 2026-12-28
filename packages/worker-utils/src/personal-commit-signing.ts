/**
 * Rollout allowlist for personal GitHub commit signing, shared by the Web app
 * and `git-token-service` so both make one decision from one value.
 *
 * `GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS` is a comma-separated list of
 * Kilo user ids, trimmed. Empty disables the feature for everyone; `*` enables
 * it for every user. An id must match exactly: a prefix or substring is not a
 * match.
 *
 * `GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS` is a comma-separated list of
 * Kilo organization ids. A member of any listed organization is enabled. There
 * is no wildcard; an entry that is not a UUID is dropped, so it can never reach
 * a query that casts it.
 */

/** Canonical hyphenated UUID; any hexadecimal digit and either case. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EMPTY_ORGANIZATION_IDS: ReadonlySet<string> = new Set();

export function isGitHubPersonalCommitSigningEnabledForUser(
  configuredUserIds: string | undefined,
  userId: string
): boolean {
  if (!configuredUserIds) return false;
  for (const entry of configuredUserIds.split(',')) {
    const candidate = entry.trim();
    if (candidate === '*' || candidate === userId) return true;
  }
  return false;
}

/**
 * Reads `GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS`: Kilo organization ids
 * separated by commas. Whitespace around an entry is ignored, and an entry that
 * is not a UUID is dropped. There is no wildcard, so `*` enrolls no organization.
 */
export function parseGitHubPersonalCommitSigningOrganizationIds(
  value: string | null | undefined
): ReadonlySet<string> {
  if (value === null || value === undefined) return EMPTY_ORGANIZATION_IDS;
  const organizationIds = new Set<string>();
  for (const entry of value.split(',')) {
    const candidate = entry.trim();
    if (UUID_PATTERN.test(candidate)) organizationIds.add(candidate.toLowerCase());
  }
  return organizationIds;
}

/**
 * The answer the two allowlist values give without a database, or that the
 * caller must ask the database about organization membership. The user-id match
 * is decided first so a listed user never causes a query, and no listed
 * organization means nobody else can be enabled.
 */
export type GitHubPersonalCommitSigningAllowlistDecision =
  | { decision: 'enabled' }
  | { decision: 'disabled' }
  | { decision: 'organization_membership'; organizationIds: readonly string[] };

export function resolveGitHubPersonalCommitSigningAllowlist(params: {
  enabledUserIds: string | null | undefined;
  enabledOrganizationIds: string | null | undefined;
  kiloUserId: string;
}): GitHubPersonalCommitSigningAllowlistDecision {
  if (
    isGitHubPersonalCommitSigningEnabledForUser(
      params.enabledUserIds ?? undefined,
      params.kiloUserId
    )
  ) {
    return { decision: 'enabled' };
  }
  const organizationIds = [
    ...parseGitHubPersonalCommitSigningOrganizationIds(params.enabledOrganizationIds),
  ];
  if (organizationIds.length === 0) return { decision: 'disabled' };
  return { decision: 'organization_membership', organizationIds };
}
