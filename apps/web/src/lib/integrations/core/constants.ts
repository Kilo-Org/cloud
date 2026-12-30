/**
 * Core constants for platform integrations
 * Use these enums instead of magic strings for type safety and maintainability
 */

/**
 * Integration status values for tracking the lifecycle of platform integrations
 */
export const INTEGRATION_STATUS = {
  PENDING: 'pending',
  ACTIVE: 'active',
  SUSPENDED: 'suspended',
} as const;

/**
 * Pending approval status values for tracking the GitHub installation approval process
 */
export const PENDING_APPROVAL_STATUS = {
  AWAITING_INSTALLATION: 'awaiting_installation',
} as const;

/**
 * GitHub webhook event types
 * These are the event names sent in the X-GitHub-Event header
 */
export const GITHUB_EVENT = {
  // Installation events
  INSTALLATION: 'installation',
  INSTALLATION_REPOSITORIES: 'installation_repositories',
  INSTALLATION_TARGET: 'installation_target',
  APP_AUTHORIZATION: 'github_app_authorization',

  // Repository events
  REPOSITORY: 'repository',

  // Issue events
  ISSUE_COMMENT: 'issue_comment',

  // Pull request events
  PULL_REQUEST: 'pull_request',
  PULL_REQUEST_REVIEW: 'pull_request_review',
  PULL_REQUEST_REVIEW_COMMENT: 'pull_request_review_comment',
  PULL_REQUEST_REVIEW_THREAD: 'pull_request_review_thread',

  // Push and commit events
  PUSH: 'push',
  CREATE: 'create',
  DELETE: 'delete',

  // Deployment events
  DEPLOYMENT: 'deployment',
  DEPLOYMENT_STATUS: 'deployment_status',
} as const;

/**
 * GitHub webhook action types
 * These are the action values within webhook payloads
 */
export const GITHUB_ACTION = {
  // Installation actions
  CREATED: 'created',
  DELETED: 'deleted',
  SUSPEND: 'suspend',
  UNSUSPEND: 'unsuspend',
  RENAMED: 'renamed',
  REVOKED: 'revoked',

  // Repository actions
  ADDED: 'added',
  REMOVED: 'removed',

  // Pull request actions
  OPENED: 'opened',
  CLOSED: 'closed',
  REOPENED: 'reopened',
  SYNCHRONIZE: 'synchronize',
  EDITED: 'edited',
  ASSIGNED: 'assigned',
  UNASSIGNED: 'unassigned',
  LABELED: 'labeled',
  UNLABELED: 'unlabeled',
  READY_FOR_REVIEW: 'ready_for_review',
  CONVERTED_TO_DRAFT: 'converted_to_draft',
  STACKED: 'stacked',

  // Review actions
  SUBMITTED: 'submitted',
  DISMISSED: 'dismissed',

  // Workflow actions
  REQUESTED: 'requested',
  COMPLETED: 'completed',
  IN_PROGRESS: 'in_progress',
  QUEUED: 'queued',
} as const;

/**
 * GitLab webhook event types
 * These are the event names sent in the X-Gitlab-Event header
 */
export const GITLAB_EVENT = {
  // Merge request events
  MERGE_REQUEST: 'Merge Request Hook',

  // Push events
  PUSH: 'Push Hook',
  TAG_PUSH: 'Tag Push Hook',

  // Note (comment) events
  NOTE: 'Note Hook',

  // Issue events
  ISSUE: 'Issue Hook',

  // Pipeline events
  PIPELINE: 'Pipeline Hook',
  JOB: 'Job Hook',

  // Wiki events
  WIKI_PAGE: 'Wiki Page Hook',

  // Deployment events
  DEPLOYMENT: 'Deployment Hook',

  // Release events
  RELEASE: 'Release Hook',
} as const;

/**
 * GitLab webhook action types
 * These are the action values within merge request webhook payloads
 */
export const GITLAB_ACTION = {
  // Merge request actions
  OPEN: 'open',
  CLOSE: 'close',
  REOPEN: 'reopen',
  UPDATE: 'update',
  MERGE: 'merge',
  APPROVED: 'approved',
  UNAPPROVED: 'unapproved',
  APPROVAL: 'approval',
  UNAPPROVAL: 'unapproval',
} as const;

/**
 * Platform types
 */
export const PLATFORM = {
  GITHUB: 'github',
  GITLAB: 'gitlab',
  BITBUCKET: 'bitbucket',
  SLACK: 'slack',
  DISCORD: 'discord',
  LINEAR: 'linear',
  DOLTHUB: 'dolthub',
} as const;

/**
 * GitHub repository selection types
 */
export const REPOSITORY_SELECTION = {
  ALL: 'all',
  SELECTED: 'selected',
} as const;

/**
 * Git-specific platforms (subset of all platforms).
 * Used for repository operations, cloud sessions, code reviews, etc.
 */
export const GIT_PLATFORM = {
  GITHUB: PLATFORM.GITHUB,
  GITLAB: PLATFORM.GITLAB,
} as const;

/**
 * Reasons a stored GitHub integration cannot serve repositories or workflows
 */
export const GITHUB_INTEGRATION_UNAVAILABLE_REASONS = [
  'suspended',
  'disconnected',
  'reauth_required',
  'not_configured',
] as const;

/**
 * User-facing messages when no GitHub integration exists for the owner context.
 * Defined here in the dependency-free core constants module so both server and
 * client code reuse the exact same text.
 */
export const MISSING_GITHUB_INTEGRATION_MESSAGES = {
  user: 'No GitHub integration found for this user',
  org: 'No GitHub integration found for this organization',
} as const;

/**
 * Type guard to check if a string is a valid git platform
 */
export function isGitPlatform(platform: string): platform is GitPlatform {
  return Object.values(GIT_PLATFORM).some(gitPlatform => gitPlatform === platform);
}

type PlatformIntegrationSuspensionState = {
  integration_status: string | null;
  suspended_at: string | null;
};

export function isPlatformIntegrationSuspended(
  integration: PlatformIntegrationSuspensionState | null | undefined
): boolean {
  return (
    integration?.integration_status === INTEGRATION_STATUS.SUSPENDED ||
    integration?.suspended_at != null
  );
}

/**
 * Whether an integration may act for its owner. The active status is required,
 * and the integration must carry no suspension, whether it is recorded as a
 * status or as a timestamp.
 */
export function isPlatformIntegrationActive(
  integration: PlatformIntegrationSuspensionState | null | undefined
): boolean {
  return (
    integration?.integration_status === INTEGRATION_STATUS.ACTIVE &&
    !isPlatformIntegrationSuspended(integration)
  );
}

// Type exports for use throughout the codebase
export type IntegrationStatus = (typeof INTEGRATION_STATUS)[keyof typeof INTEGRATION_STATUS];
export type PendingApprovalStatus =
  (typeof PENDING_APPROVAL_STATUS)[keyof typeof PENDING_APPROVAL_STATUS];
export type GitHubEvent = (typeof GITHUB_EVENT)[keyof typeof GITHUB_EVENT];
export type GitHubAction = (typeof GITHUB_ACTION)[keyof typeof GITHUB_ACTION];
export type GitLabEvent = (typeof GITLAB_EVENT)[keyof typeof GITLAB_EVENT];
export type GitLabAction = (typeof GITLAB_ACTION)[keyof typeof GITLAB_ACTION];
export type Platform = (typeof PLATFORM)[keyof typeof PLATFORM];
export type GitPlatform = (typeof GIT_PLATFORM)[keyof typeof GIT_PLATFORM];
export type RepositorySelection = (typeof REPOSITORY_SELECTION)[keyof typeof REPOSITORY_SELECTION];
export type GitHubIntegrationUnavailableReason =
  (typeof GITHUB_INTEGRATION_UNAVAILABLE_REASONS)[number];
