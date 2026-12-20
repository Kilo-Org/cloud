import { z } from 'zod';

export const githubBrokerRejectionProvenanceSchema = z.enum([
  'managed_lookup_miss',
  'ambiguous_eligible_installations',
  'installation_token_http404',
]);
export type GitHubBrokerRejectionProvenance = z.infer<typeof githubBrokerRejectionProvenanceSchema>;

export const GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE = 'installation_login_repair_incomplete';
export const GITHUB_INSTALLATION_LOGIN_REPAIR_COOLDOWN_SECONDS = 15 * 60;
export const GITHUB_INSTALLATION_LOGIN_REPAIR_ERROR_MESSAGE = `GitHub repository authorization failed (${GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE})`;

export const githubRepositoryAuthorizationFailureReasonSchema = z.enum([
  'database_not_configured',
  'invalid_repo_format',
  'no_installation_found',
  'repository_not_installed',
  'integration_mismatch',
  'invalid_org_id',
]);

/**
 * A capability-issuance result only, never a lookup or direct-token result:
 * GitHub answered an installation-token request with a 403 it did not name as
 * a known denial. Bounded and non-permanent: a later request may succeed.
 */
export const GITHUB_INSTALLATION_TOKEN_REJECTED = 'github_installation_token_rejected';

/**
 * A capability-issuance result only, never a lookup or direct-token result:
 * GitHub refused the installation token because the organization's IP allow
 * list excludes Kilo. The token service classifies the provider message once;
 * this reason carries that decision to the caller.
 */
export const GITHUB_IP_ALLOW_LIST = 'github_ip_allow_list';

export const githubRepositoryAuthorizationResultSchema = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true) }),
  z.object({
    success: z.literal(false),
    reason: githubRepositoryAuthorizationFailureReasonSchema.or(
      z.literal(GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE)
    ),
  }),
]);

export type GitHubRepositoryAuthorizationFailureReason = z.infer<
  typeof githubRepositoryAuthorizationFailureReasonSchema
>;

export type GitHubRepositoryAuthorizationResult = z.infer<
  typeof githubRepositoryAuthorizationResultSchema
>;
export type GitHubRateLimitBodySignal =
  | 'primary_limit'
  | 'secondary_limit'
  | 'abuse_detection'
  | 'too_many_requests'
  | 'unavailable'
  | 'none';

export type GitHubAccessDenialSignal =
  | 'installation_token_denied'
  | 'personal_token_denied'
  | 'none';

export type GitHubInstallationDenialSignal = 'installation_suspended' | 'ip_allow_list' | 'none';

function normalizeGitHubPhraseText(body: string): string {
  return body.toLowerCase().replace(/\s+/g, ' ');
}

/** Classifies known provider phrases without retaining or returning the body. */
export function classifyGitHubRateLimitBody(body: string): GitHubRateLimitBodySignal {
  const normalized = normalizeGitHubPhraseText(body);

  if (/\bsecondary[ -]?rate[ -]?limit\b/.test(normalized)) return 'secondary_limit';
  if (/\babuse detection\b|\babuse[- ]?detected\b/.test(normalized)) {
    return 'abuse_detection';
  }
  if (
    /\b(?:api|primary)[ -]?rate[ -]?limit\b/.test(normalized) ||
    /\brate[ -]?limit(?: has been| is)? (?:exceeded|reached)\b/.test(normalized) ||
    /\b(?:exceeded|reached) (?:the )?(?:api|primary|rate[ -]?limit)\b/.test(normalized)
  ) {
    return 'primary_limit';
  }
  if (/\btoo many requests\b|\b429\b/.test(normalized)) return 'too_many_requests';
  if (/\bunavailable\b/.test(normalized)) return 'unavailable';
  return 'none';
}

/** Classifies GitHub's bounded permission-refusal phrases without retaining the body. */
export function classifyGitHubAccessDenialBody(body: string): GitHubAccessDenialSignal {
  const normalized = normalizeGitHubPhraseText(body);
  if (/\bresource not accessible by integration\b/.test(normalized)) {
    return 'installation_token_denied';
  }
  if (/\bresource not accessible by personal access token\b/.test(normalized)) {
    return 'personal_token_denied';
  }
  return 'none';
}

/** Classifies installation-level refusal phrases without retaining the body. */
export function classifyGitHubInstallationDenialBody(body: string): GitHubInstallationDenialSignal {
  const normalized = normalizeGitHubPhraseText(body);
  if (/\binstallation has been suspended\b/.test(normalized)) return 'installation_suspended';
  if (/\bip allow list\b/.test(normalized)) return 'ip_allow_list';
  return 'none';
}
