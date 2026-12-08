/**
 * Rollout allowlist for personal GitHub commit signing, shared by the Web app
 * and `git-token-service` so both make one decision from one value.
 *
 * The value is a comma-separated list of Kilo user ids, trimmed. Empty disables
 * the feature for everyone; `*` enables it for every user. An id must match
 * exactly: a prefix or substring is not a match.
 */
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
