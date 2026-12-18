import {
  GITHUB_INSTALLATION_TOKEN_REJECTED,
  GITHUB_IP_ALLOW_LIST,
  type GitHubBrokerRejectionProvenance,
} from '@kilocode/worker-utils/github-authorization';

type ScmPlatform = 'github' | 'gitlab' | 'bitbucket';
export type ScmFailureKind = 'denied' | 'transient';

/**
 * The GitHub installation-lookup denials that mean the requested repository is
 * not accessible to the account's GitHub App installation. One account action
 * fixes all three: install the app on the repository or update its repository
 * access.
 */
export const GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS = [
  'no_installation_found',
  'repository_not_installed',
  'integration_mismatch',
] as const;
export type GitHubRepositoryAccessDenialReason =
  (typeof GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS)[number];

export function isGitHubRepositoryAccessDenialReason(
  reason: string
): reason is GitHubRepositoryAccessDenialReason {
  return (GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS as readonly string[]).includes(reason);
}

/** A GitHub reason that names the provider's own access refusal. */
export type GitHubCapabilityDenialReason =
  | typeof GITHUB_INSTALLATION_TOKEN_REJECTED
  | typeof GITHUB_IP_ALLOW_LIST
  | GitHubRepositoryAccessDenialReason;

// Only known access refusals prove denial. Service, configuration and unknown
// failures remain retryable within the caller's existing deadline. An IP
// allow-list exclusion persists until the organization changes its list.
const DENIED: Record<ScmPlatform, ReadonlySet<string>> = {
  github: new Set([
    'invalid_repo_format',
    ...GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS,
    'invalid_org_id',
    GITHUB_IP_ALLOW_LIST,
    'review_repository_not_assigned',
  ]),
  gitlab: new Set([
    'no_integration_found',
    'invalid_org_id',
    'no_token',
    'token_expired_no_refresh',
    'repository_url_required',
    'invalid_repository_url',
    'no_matching_integration',
    'ambiguous_integration',
    'no_project_token',
    'invalid_instance_url',
  ]),
  bitbucket: new Set([
    'not_connected',
    'reconnect_required',
    'insufficient_permissions',
    'integration_mismatch',
    'workspace_mismatch',
    'repository_not_found',
    'repository_mismatch',
  ]),
};

export function scmFailureKind(platform: ScmPlatform, reason: string): ScmFailureKind {
  return DENIED[platform].has(reason) ? 'denied' : 'transient';
}

/**
 * Two eligible installations covering one repository is a broker lookup
 * ambiguity, not missing repository access: the account already has the access,
 * and only the broker can choose the installation. It must not reach the user
 * as a repository-access denial.
 */
export function isAmbiguousInstallation(
  reason: string,
  rejectionProvenance: GitHubBrokerRejectionProvenance | undefined
): boolean {
  return (
    reason === 'no_installation_found' && rejectionProvenance === 'ambiguous_eligible_installations'
  );
}

/** Preserve broker refusal semantics without carrying credentials or raw responses. */
export class ScmCapabilityIssueError extends Error {
  readonly kind: ScmFailureKind;
  /**
   * The provider refused repository access for a reason the caller can name.
   * Absent for every other failure, including a lookup that found more than one
   * eligible installation, which keeps its existing handling.
   */
  readonly githubCapabilityDenialReason?: GitHubCapabilityDenialReason;
  /**
   * GitHub found more than one eligible installation: the account already has access and only
   * the broker can choose. Its `kind` stays `denied`, but it is no repository-access denial.
   */
  readonly ambiguousInstallation: boolean;
  /**
   * The broker cannot serve this GitLab repository: its URL does not parse, or the integration
   * names an instance the broker cannot reach. A retry cannot clear it until the environment or
   * integration changes; its `kind` stays `transient` for existing callers.
   */
  readonly unservableGitLab?: 'invalid_gitlab_url' | 'unsupported_gitlab_instance';

  constructor(
    platform: ScmPlatform,
    reason: string,
    rejectionProvenance?: GitHubBrokerRejectionProvenance
  ) {
    const kind = scmFailureKind(platform, reason);
    super(
      kind === 'denied' ? 'Repository access is denied' : 'SCM capability issuance is unavailable'
    );
    this.name = 'ScmCapabilityIssueError';
    this.kind = kind;
    this.ambiguousInstallation =
      platform === 'github' && isAmbiguousInstallation(reason, rejectionProvenance);
    if (
      platform === 'gitlab' &&
      (reason === 'invalid_gitlab_url' || reason === 'unsupported_gitlab_instance')
    )
      this.unservableGitLab = reason;
    this.githubCapabilityDenialReason =
      platform === 'github' &&
      !this.ambiguousInstallation &&
      (reason === GITHUB_INSTALLATION_TOKEN_REJECTED ||
        reason === GITHUB_IP_ALLOW_LIST ||
        isGitHubRepositoryAccessDenialReason(reason))
        ? reason
        : undefined;
  }
}
