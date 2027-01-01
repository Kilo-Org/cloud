import { SUPPORT_EMAIL } from '../support';

export const CODE_REVIEW_ACTION_REQUIRED_REASONS = [
  'github_installation_required',
  'github_ip_allow_list',
  'gitlab_project_access_required',
  'byok_invalid_key',
  'selected_model_unavailable',
  'repeated_repository_clone_timeout',
] as const;

export type CodeReviewActionRequiredReason = (typeof CODE_REVIEW_ACTION_REQUIRED_REASONS)[number];

const ACTION_REQUIRED_REASON_SET = new Set<string>(CODE_REVIEW_ACTION_REQUIRED_REASONS);

export function isCodeReviewActionRequiredReason(
  reason: string | null | undefined
): reason is CodeReviewActionRequiredReason {
  return reason !== null && reason !== undefined && ACTION_REQUIRED_REASON_SET.has(reason);
}

export type CodeReviewActionRequiredProjectContext = {
  projectFullName?: string;
  projectUrl?: string;
};

export type CodeReviewActionRequiredState = {
  reason: CodeReviewActionRequiredReason;
  detectedAt: string;
  lastSeenAt: string;
  triggeringReviewId?: string;
  lastErrorMessage: string;
  emailSentAt?: string;
  projectFullName?: string;
  projectUrl?: string;
};

export type CodeReviewActionRequiredCopy = {
  title: string;
  description: string;
  recoveryLabel: string;
};

// Canonical producer sentences and fragments. Producers emit these constants
// and consumers classify them through the shared predicates below, so rewording
// a user-facing error cannot silently drift out of action-required handling.
export const SELECTED_MODEL_UNAVAILABLE_MESSAGE =
  'Selected model is not available for this cloud agent session';
export const REQUESTED_MODEL_NOT_ALLOWED_FOR_TEAM_MESSAGE =
  'The requested model is not allowed for your team.';
export const NO_ELIGIBLE_PROVIDER_CAN_SERVE_SELECTED_MODEL_MESSAGE =
  'No eligible provider can serve the selected model.';
export const BYOK_INVALID_KEY_MESSAGE =
  '[BYOK] Your API key is invalid or has been revoked. Please check your API key configuration.';
export const BYOK_PERMISSION_DENIED_MESSAGE =
  '[BYOK] Your API key does not have permission to access this model. Please check your API key permissions.';
export const BYOK_OPENCODE_GO_PERMISSION_DENIED_MESSAGE =
  '[BYOK] Your API key does not have permission to access this model. Some OpenCode Go models require opting in to data collection or region-specific inference in OpenCode Go.';
export const GITLAB_PROJECT_ACCESS_TOKEN_PERMISSION_MESSAGE =
  'User does not have permission to create project access token';
export const GITLAB_PROJECT_ACCESS_TOKENS_GROUP_PLAN_FRAGMENT =
  'Check that the group plan and settings allow project access tokens';
export const GITLAB_PROJECT_ACCESS_TOKENS_DISABLED_FRAGMENT =
  'Project Access Tokens are disabled for this project';
export const GITLAB_MAINTAINER_ROLE_FRAGMENT = 'Maintainer role or higher';
export const REPOSITORY_CLONE_TIMEOUT_MESSAGE = 'Repository clone timed out';

const GITLAB_CODE_REVIEW_PROJECT_ACCESS_TOKEN_FRAGMENT =
  'Cannot create Project Access Token for GitLab code review';
const GITLAB_INSUFFICIENT_PROJECT_ACCESS_TOKEN_FRAGMENT =
  'Insufficient permissions to create Project Access Token';
// Legacy producer wording: kept as a prefix so older and in-flight payloads
// carrying either the standard or OpenCode Go sentence still classify.
const BYOK_PERMISSION_DENIED_LEGACY_FRAGMENT =
  '[byok] your api key does not have permission to access this ';
// Legacy period-free wording retained so payloads truncated before the trailing
// period still classify as a requested-model refusal.
const REQUESTED_MODEL_NOT_ALLOWED_FOR_TEAM_LEGACY_FRAGMENT =
  'the requested model is not allowed for your team';
// Legacy wording without the "Check that the" prefix retained for older
// in-flight errors.
const GITLAB_PROJECT_ACCESS_TOKENS_GROUP_PLAN_LEGACY_FRAGMENT =
  'group plan and settings allow project access tokens';

export function buildGitLabProjectAccessTokenMaintainerRoleMessage(
  projectId: string | number
): string {
  return `${GITLAB_INSUFFICIENT_PROJECT_ACCESS_TOKEN_FRAGMENT} for project ${projectId}. Requires ${GITLAB_MAINTAINER_ROLE_FRAGMENT}.`;
}

export function buildGitLabProjectAccessTokenGroupPlanMessage(projectId: string | number): string {
  return `${GITLAB_INSUFFICIENT_PROJECT_ACCESS_TOKEN_FRAGMENT} for project ${projectId}. ${GITLAB_PROJECT_ACCESS_TOKENS_GROUP_PLAN_FRAGMENT}.`;
}

export function buildGitLabProjectAccessTokenDisabledMessage(projectId: string | number): string {
  return `Project ${projectId} not found or ${GITLAB_PROJECT_ACCESS_TOKENS_DISABLED_FRAGMENT}.`;
}

export function buildGitLabBotTokenMaintainerRoleMessage(projectId: string | number): string {
  return `Cannot create bot token for project ${projectId}. You need ${GITLAB_MAINTAINER_ROLE_FRAGMENT}.`;
}

export function buildGitLabBotTokenGroupPlanMessage(projectId: string | number): string {
  return `Cannot create bot token for project ${projectId}. ${GITLAB_PROJECT_ACCESS_TOKENS_GROUP_PLAN_FRAGMENT}.`;
}

export function buildGitLabReviewProjectAccessTokenMaintainerRoleMessage(
  repoFullName: string,
  errorMessage: string
): string {
  return `${GITLAB_CODE_REVIEW_PROJECT_ACCESS_TOKEN_FRAGMENT}. You need ${GITLAB_MAINTAINER_ROLE_FRAGMENT} on project ${repoFullName}. Error: ${errorMessage}`;
}

function normalizedIncludes(message: string, fragment: string): boolean {
  return message.toLowerCase().includes(fragment.toLowerCase());
}

function stripKnownErrorPrefixes(errorMessage: string): string {
  let message = errorMessage.trim();
  let next = message.replace(/^dispatch failed:\s*/i, '').trim();

  while (next !== message) {
    message = next;
    next = message.replace(/^dispatch failed:\s*/i, '').trim();
  }

  return message;
}

export function isSelectedModelUnavailableMessage(message?: string | null): boolean {
  return message ? normalizedIncludes(message, SELECTED_MODEL_UNAVAILABLE_MESSAGE) : false;
}

export function isSelectedModelActionRequiredMessage(message?: string | null): boolean {
  if (!message) return false;

  const normalized = stripKnownErrorPrefixes(message).toLowerCase();
  return (
    normalized.includes(SELECTED_MODEL_UNAVAILABLE_MESSAGE.toLowerCase()) ||
    normalized.includes(REQUESTED_MODEL_NOT_ALLOWED_FOR_TEAM_MESSAGE.toLowerCase()) ||
    normalized.includes(REQUESTED_MODEL_NOT_ALLOWED_FOR_TEAM_LEGACY_FRAGMENT) ||
    normalized.includes('provider_not_allowed') ||
    normalized.includes(NO_ELIGIBLE_PROVIDER_CAN_SERVE_SELECTED_MODEL_MESSAGE.toLowerCase()) ||
    normalized.includes('no allowed providers are specified.') ||
    normalized.includes('no allowed providers are available for the selected model.') ||
    normalized.includes('no endpoints found matching your data policy')
  );
}

export function isRepositoryCloneTimeoutMessage(errorMessage?: string | null): boolean {
  return errorMessage ? normalizedIncludes(errorMessage, REPOSITORY_CLONE_TIMEOUT_MESSAGE) : false;
}

export function isGitLabProjectAccessTokenPermissionRefusal(message?: string | null): boolean {
  return message
    ? normalizedIncludes(message, GITLAB_PROJECT_ACCESS_TOKEN_PERMISSION_MESSAGE)
    : false;
}

export function isGitLabProjectAccessTokenGroupPlanRefusalMessage(
  message?: string | null
): boolean {
  return message
    ? normalizedIncludes(message, GITLAB_PROJECT_ACCESS_TOKENS_GROUP_PLAN_FRAGMENT) ||
        normalizedIncludes(message, GITLAB_PROJECT_ACCESS_TOKENS_GROUP_PLAN_LEGACY_FRAGMENT)
    : false;
}

export function isGitLabMaintainerRoleRefusalMessage(message?: string | null): boolean {
  return message ? normalizedIncludes(message, GITLAB_MAINTAINER_ROLE_FRAGMENT) : false;
}

export function classifyCodeReviewActionRequiredFailure(
  errorMessage?: string | null
): CodeReviewActionRequiredReason | null {
  if (!errorMessage) return null;

  const stripped = stripKnownErrorPrefixes(errorMessage);
  const normalized = stripped.toLowerCase();

  if (
    normalized.includes('github token or active app installation required for this repository') &&
    (normalized.includes('no_installation_found') ||
      normalized.includes('repository_not_installed'))
  ) {
    return 'github_installation_required';
  }

  if (
    normalized.includes(BYOK_INVALID_KEY_MESSAGE.toLowerCase()) ||
    normalized.includes(BYOK_PERMISSION_DENIED_MESSAGE.toLowerCase()) ||
    normalized.includes(BYOK_OPENCODE_GO_PERMISSION_DENIED_MESSAGE.toLowerCase()) ||
    normalized.includes(BYOK_PERMISSION_DENIED_LEGACY_FRAGMENT)
  ) {
    return 'byok_invalid_key';
  }

  if (
    normalized.includes('project access token') &&
    (normalized.includes(GITLAB_CODE_REVIEW_PROJECT_ACCESS_TOKEN_FRAGMENT.toLowerCase()) ||
      normalized.includes(GITLAB_INSUFFICIENT_PROJECT_ACCESS_TOKEN_FRAGMENT.toLowerCase()) ||
      isGitLabMaintainerRoleRefusalMessage(stripped) ||
      normalized.includes(GITLAB_PROJECT_ACCESS_TOKENS_DISABLED_FRAGMENT.toLowerCase()) ||
      normalized.includes('user does not have permission') ||
      isGitLabProjectAccessTokenPermissionRefusal(stripped) ||
      isGitLabProjectAccessTokenGroupPlanRefusalMessage(stripped))
  ) {
    return 'gitlab_project_access_required';
  }

  if (
    normalized.includes('although you appear to have the correct authorization credentials') &&
    normalized.includes('organization has an ip allow list enabled')
  ) {
    return 'github_ip_allow_list';
  }

  if (isSelectedModelActionRequiredMessage(stripped)) {
    return 'selected_model_unavailable';
  }

  return null;
}

// One title for every reason: the banner, the check run and the email all say the
// same thing, so a reword happens here once.
const CODE_REVIEW_ACTION_REQUIRED_TITLE = 'Code Reviewer needs attention';

const COPY_BY_REASON: Record<CodeReviewActionRequiredReason, CodeReviewActionRequiredCopy> = {
  github_installation_required: {
    title: CODE_REVIEW_ACTION_REQUIRED_TITLE,
    description:
      'Code Reviewer was disabled because Kilo cannot access this repository with an active GitHub App installation. Update the GitHub App installation, then enable Code Reviewer again.',
    recoveryLabel: 'Update GitHub App',
  },
  github_ip_allow_list: {
    title: CODE_REVIEW_ACTION_REQUIRED_TITLE,
    description: `Code Reviewer was disabled because this GitHub organization uses an IP allow list that blocks Kilo. Contact ${SUPPORT_EMAIL} for help, then enable Code Reviewer again.`,
    recoveryLabel: 'Contact support',
  },
  gitlab_project_access_required: {
    title: CODE_REVIEW_ACTION_REQUIRED_TITLE,
    description:
      'Code Reviewer was disabled because Kilo cannot create a GitLab Project Access Token for this project. Grant Maintainer access or enable Project Access Tokens, then enable Code Reviewer again.',
    recoveryLabel: 'Contact support',
  },
  byok_invalid_key: {
    title: CODE_REVIEW_ACTION_REQUIRED_TITLE,
    description:
      'Code Reviewer was disabled because the selected BYOK API key is invalid, revoked, or lacks permission. Update the key or choose another model, then enable Code Reviewer again.',
    recoveryLabel: 'Update BYOK settings',
  },
  selected_model_unavailable: {
    title: CODE_REVIEW_ACTION_REQUIRED_TITLE,
    description:
      'Code Reviewer was disabled because the selected model is not available for cloud agent sessions. Choose an available model, then enable Code Reviewer again.',
    recoveryLabel: 'Update Code Reviewer settings',
  },
  repeated_repository_clone_timeout: {
    title: CODE_REVIEW_ACTION_REQUIRED_TITLE,
    description: `Code Reviewer was disabled after three repository clone timeouts today. Contact ${SUPPORT_EMAIL} for help, then enable Code Reviewer again.`,
    recoveryLabel: 'Contact support',
  },
};

const GITLAB_PROJECT_ACCESS_REQUIRED_GENERIC_DESCRIPTION =
  'Code Reviewer was disabled because Kilo cannot create a GitLab Project Access Token for this project. Grant Maintainer access or enable Project Access Tokens, then enable Code Reviewer again.';

function normalizeProjectFullName(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeHttpProjectUrl(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.includes('?') || trimmed.includes('#')) {
    return undefined;
  }
  if (!/^https?:\/\/[^/?#\s<>"']+(?:\/[^\s<>"']*)?$/i.test(trimmed)) {
    return undefined;
  }
  return trimmed.replace(/\/+$/, '');
}

export function getGitLabProjectAccessTokenSettingsUrl(
  projectUrl: string | undefined
): string | undefined {
  const normalized = normalizeHttpProjectUrl(projectUrl);
  return normalized ? `${normalized}/-/settings/access_tokens` : undefined;
}

export function getCodeReviewActionRequiredCopy(
  reason: CodeReviewActionRequiredReason,
  context?: CodeReviewActionRequiredProjectContext
): CodeReviewActionRequiredCopy {
  const base = COPY_BY_REASON[reason];
  if (reason !== 'gitlab_project_access_required') return base;

  const projectFullName = normalizeProjectFullName(context?.projectFullName);
  const hasSettingsUrl = getGitLabProjectAccessTokenSettingsUrl(context?.projectUrl) !== undefined;

  return {
    ...base,
    description: projectFullName
      ? `Code Reviewer was disabled because Kilo cannot create a GitLab Project Access Token for ${projectFullName}. Grant Maintainer access or enable Project Access Tokens, then enable Code Reviewer again.`
      : GITLAB_PROJECT_ACCESS_REQUIRED_GENERIC_DESCRIPTION,
    recoveryLabel: hasSettingsUrl ? 'Open project access token settings' : 'Contact support',
  };
}
