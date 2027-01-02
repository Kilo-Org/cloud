import {
  type CodeReviewActionRequiredReason,
  isCodeReviewActionRequiredReason,
} from '@kilocode/app-shared/code-review';

// Catalog keys for the needs-attention banner. packages/app-shared keeps its
// English for web; mobile renders the translated copy for the same reason code.
export const ACTION_REQUIRED_KEYS = {
  github_installation_required: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.githubInstallationRequired.description',
    recoveryLabel: 'codeReviewer.actionRequired.githubInstallationRequired.recoveryLabel',
  },
  github_ip_allow_list: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.githubIpAllowList.description',
    recoveryLabel: 'codeReviewer.actionRequired.recoveryLabel',
  },
  gitlab_project_access_required: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.gitlabProjectAccessRequired.description',
    recoveryLabel: 'codeReviewer.actionRequired.gitlabProjectAccessRequired.recoveryLabel',
  },
  byok_invalid_key: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.byokInvalidKey.description',
    recoveryLabel: 'codeReviewer.actionRequired.byokInvalidKey.recoveryLabel',
  },
  selected_model_unavailable: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.selectedModelUnavailable.description',
    recoveryLabel: 'codeReviewer.actionRequired.selectedModelUnavailable.recoveryLabel',
  },
  repeated_repository_clone_timeout: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.repeatedRepositoryCloneTimeout.description',
    recoveryLabel: 'codeReviewer.actionRequired.recoveryLabel',
  },
} satisfies Record<
  CodeReviewActionRequiredReason,
  { title: string; description: string; recoveryLabel: string }
>;

// Where each reason's recovery label takes the user. Every destination exists:
// the two GitHub App reasons and the GitLab reason open the integration shell
// pages the reviewer and integrations screens already open, BYOK opens the
// app's own provider-keys screen for the scope, and the reviewer's model is
// edited in place on this screen.
export type ActionRequiredRecoveryKind =
  | 'github-app'
  | 'gitlab-integration'
  | 'byok'
  | 'model'
  | 'support';

export const RECOVERY_KIND = {
  github_installation_required: 'github-app',
  github_ip_allow_list: 'support',
  gitlab_project_access_required: 'gitlab-integration',
  byok_invalid_key: 'byok',
  selected_model_unavailable: 'model',
  repeated_repository_clone_timeout: 'support',
} satisfies Record<CodeReviewActionRequiredReason, ActionRequiredRecoveryKind>;

type ActionRequiredKeys = {
  title: string;
  description?: string;
  recoveryLabel: string;
};

// A pinned build can be older than the server that emitted the reason. The
// generic attention banner keeps the fallback safe: it names the problem and
// offers support, without exposing a raw reason token or opening an unrelated
// integration handoff.
const FALLBACK_KEYS: ActionRequiredKeys = {
  title: 'codeReviewer.actionRequired.title',
  recoveryLabel: 'codeReviewer.actionRequired.recoveryLabel',
};

export type ActionRequiredPresentation = {
  keys: ActionRequiredKeys;
  recoveryKind: ActionRequiredRecoveryKind;
};

export function isSupportedActionRequiredReason(
  reason: string
): reason is CodeReviewActionRequiredReason {
  return (
    isCodeReviewActionRequiredReason(reason) &&
    Object.hasOwn(ACTION_REQUIRED_KEYS, reason) &&
    Object.hasOwn(RECOVERY_KIND, reason)
  );
}

export function resolveActionRequiredPresentation(reason: string): ActionRequiredPresentation {
  if (isSupportedActionRequiredReason(reason)) {
    return {
      keys: ACTION_REQUIRED_KEYS[reason],
      recoveryKind: RECOVERY_KIND[reason],
    };
  }
  return { keys: FALLBACK_KEYS, recoveryKind: 'support' };
}
