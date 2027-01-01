import {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  getCodeReviewActionRequiredCopy as getSharedCodeReviewActionRequiredCopy,
  getCodeReviewRepositoryUrl,
  getGitLabProjectAccessTokenSettingsUrl,
  isCodeReviewActionRequiredReason,
  matchesCodeReviewUrlSuffix,
  type CodeReviewActionRequiredCopy as SharedCodeReviewActionRequiredCopy,
  type CodeReviewActionRequiredProjectContext,
  type CodeReviewActionRequiredReason,
  type CodeReviewActionRequiredState,
} from '@kilocode/app-shared/code-review';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { GITHUB_IP_ALLOW_LIST_ERROR } from '@/lib/cloud-agent/github-branch-errors';
import { toSafeHttpUrl } from '@/lib/safe-http-url';

export {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  isCodeReviewActionRequiredReason,
  type CodeReviewActionRequiredProjectContext,
  type CodeReviewActionRequiredReason,
  type CodeReviewActionRequiredState,
};

export const CODE_REVIEW_ACTION_REQUIRED_RUNTIME_STATE_KEY = 'code_review_action_required';

// The shared type owns the three user-facing strings. The web app adds the
// fields it derives from them (`emailReason` and `checkSummary` come from the
// shared description, so the description text has exactly one source) and the
// provider-specific titles.
export type CodeReviewActionRequiredCopy = SharedCodeReviewActionRequiredCopy & {
  emailReason: string;
  checkTitle: string;
  checkSummary: string;
  gitlabDescription: string;
};

const WEB_COPY_BY_REASON: Record<
  CodeReviewActionRequiredReason,
  { checkTitle: string; gitlabDescription: string }
> = {
  github_installation_required: {
    checkTitle: 'Code Reviewer disabled: GitHub App access',
    gitlabDescription: 'Code Reviewer disabled: GitHub App access required',
  },
  [GITHUB_IP_ALLOW_LIST_ERROR]: {
    checkTitle: 'Code Reviewer disabled: IP allow list',
    gitlabDescription: 'Code Reviewer disabled: GitHub IP allow list blocks Kilo',
  },
  gitlab_project_access_required: {
    checkTitle: 'Code Reviewer disabled: GitLab token setup',
    gitlabDescription: 'Code Reviewer disabled: GitLab token setup required',
  },
  byok_invalid_key: {
    checkTitle: 'Code Reviewer disabled: BYOK key issue',
    gitlabDescription: 'Code Reviewer disabled: BYOK key needs attention',
  },
  selected_model_unavailable: {
    checkTitle: 'Code Reviewer disabled: model unavailable',
    gitlabDescription: 'Code Reviewer disabled: selected model unavailable',
  },
  repeated_repository_clone_timeout: {
    checkTitle: 'Code Reviewer disabled: clone timeouts',
    gitlabDescription: 'Code Reviewer disabled: three repository clone timeouts today',
  },
};

export function getCodeReviewActionRequiredCopy(
  reason: CodeReviewActionRequiredReason,
  context?: CodeReviewActionRequiredProjectContext
): CodeReviewActionRequiredCopy {
  const shared = getSharedCodeReviewActionRequiredCopy(reason, context);
  const web = WEB_COPY_BY_REASON[reason];
  return {
    ...shared,
    emailReason: shared.description,
    checkSummary: shared.description,
    ...web,
  };
}

export function getGitLabProjectUrlFromReviewUrl(
  reviewUrl: string | null | undefined
): string | undefined {
  if (!reviewUrl || !matchesCodeReviewUrlSuffix('gitlab', reviewUrl)) return undefined;
  return toSafeHttpUrl(getCodeReviewRepositoryUrl('gitlab', reviewUrl));
}

export function getGitLabIntegrationHref(organizationId?: string): string {
  return organizationId
    ? `/organizations/${organizationId}/integrations/gitlab`
    : '/integrations/gitlab';
}

export function getCodeReviewActionRequiredRecoveryHref(
  reason: CodeReviewActionRequiredReason,
  organizationId?: string,
  platform?: 'github' | 'gitlab' | 'bitbucket',
  context?: CodeReviewActionRequiredProjectContext
): string {
  if (reason === 'github_installation_required') {
    return organizationId
      ? `/organizations/${organizationId}/integrations/github`
      : '/integrations/github';
  }

  if (reason === GITHUB_IP_ALLOW_LIST_ERROR) {
    return `mailto:${SUPPORT_EMAIL}?subject=GitHub%20IP%20allow%20list%20for%20Code%20Reviewer`;
  }

  if (reason === 'repeated_repository_clone_timeout') {
    return `mailto:${SUPPORT_EMAIL}?subject=Repository%20clone%20timeouts%20for%20Code%20Reviewer`;
  }

  if (reason === 'gitlab_project_access_required') {
    const settingsUrl = getGitLabProjectAccessTokenSettingsUrl(context?.projectUrl);
    if (settingsUrl) return settingsUrl;
    return `mailto:${SUPPORT_EMAIL}?subject=GitLab%20project%20access%20tokens%20for%20Code%20Reviewer`;
  }

  if (reason === 'selected_model_unavailable') {
    const basePath = organizationId
      ? `/organizations/${organizationId}/code-reviews`
      : '/code-reviews';
    return platform ? `${basePath}?platform=${platform}` : basePath;
  }

  return organizationId ? `/organizations/${organizationId}/byok` : '/byok';
}
