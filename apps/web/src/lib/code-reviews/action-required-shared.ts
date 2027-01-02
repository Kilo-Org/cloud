import {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  getCodeReviewActionRequiredCopy as getSharedCodeReviewActionRequiredCopy,
  isCodeReviewActionRequiredReason,
  type CodeReviewActionRequiredCopy as SharedCodeReviewActionRequiredCopy,
  type CodeReviewActionRequiredReason,
  type CodeReviewActionRequiredState as SharedCodeReviewActionRequiredState,
} from '@kilocode/app-shared/code-review';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { GITHUB_IP_ALLOW_LIST_ERROR } from '@/lib/cloud-agent/github-branch-errors';
import {
  isUnsafeHostname,
  stripIpv6Brackets,
} from '@/lib/integrations/platforms/gitlab/host-safety';

export type CodeReviewActionRequiredState = SharedCodeReviewActionRequiredState & {
  projectPath?: string;
  projectUrl?: string;
};

export {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  isCodeReviewActionRequiredReason,
  type CodeReviewActionRequiredReason,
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

const GITLAB_PROJECT_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;
const GITLAB_PROJECT_PATH_SEGMENT_MAX_LENGTH = 255;
const GITLAB_PROJECT_PATH_MAX_LENGTH = 1024;

export function normalizeGitLabProjectPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > GITLAB_PROJECT_PATH_MAX_LENGTH) return undefined;
  const segments = trimmed.split('/');
  if (segments.length < 2) return undefined;

  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment.length > GITLAB_PROJECT_PATH_SEGMENT_MAX_LENGTH ||
      segment === '.' ||
      segment === '..' ||
      !GITLAB_PROJECT_PATH_SEGMENT_PATTERN.test(segment)
    ) {
      return undefined;
    }
  }

  return segments.join('/');
}

export function getCodeReviewActionRequiredCopy(
  reason: CodeReviewActionRequiredReason,
  projectPath?: string
): CodeReviewActionRequiredCopy {
  const shared = getSharedCodeReviewActionRequiredCopy(reason);
  const web = WEB_COPY_BY_REASON[reason];
  const normalizedProjectPath =
    reason === 'gitlab_project_access_required'
      ? normalizeGitLabProjectPath(projectPath)
      : undefined;
  const copy =
    reason === 'gitlab_project_access_required'
      ? {
          ...shared,
          recoveryLabel: 'Update GitLab project settings',
          ...(normalizedProjectPath
            ? {
                description: `Code Reviewer was disabled because Kilo cannot create a GitLab Project Access Token for project ${normalizedProjectPath}. Grant Maintainer access or enable Project Access Tokens, then enable Code Reviewer again.`,
              }
            : {}),
        }
      : shared;
  return {
    ...copy,
    emailReason: copy.description,
    checkSummary: copy.description,
    ...web,
  };
}

function normalizeSafeGitLabHttpsUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      return undefined;
    }
    const hostname = stripIpv6Brackets(url.hostname.toLowerCase()).replace(/\.$/, '');
    if (!hostname || isUnsafeHostname(hostname)) return undefined;

    const pathSegments = url.pathname.split('/').filter(Boolean);
    for (const segment of pathSegments) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        return undefined;
      }
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
        return undefined;
      }
    }

    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host.toLowerCase()}${pathname === '/' ? '' : pathname}`;
  } catch {
    return undefined;
  }
}

function normalizeGitLabProjectAccessTokenSettingsUrl(
  value: string | undefined
): string | undefined {
  const safeUrl = normalizeSafeGitLabHttpsUrl(value);
  if (!safeUrl) return undefined;
  const url = new URL(safeUrl);
  const segments = url.pathname.split('/').filter(Boolean);
  if (
    segments.length < 5 ||
    segments.at(-3) !== '-' ||
    segments.at(-2) !== 'settings' ||
    segments.at(-1) !== 'access_tokens'
  ) {
    return undefined;
  }
  return safeUrl;
}

export function buildGitLabProjectAccessTokenSettingsUrl(
  instanceUrl: string | undefined,
  projectPath: string | undefined
): string | undefined {
  const normalizedProjectPath = normalizeGitLabProjectPath(projectPath);
  const normalizedInstanceUrl = normalizeSafeGitLabHttpsUrl(instanceUrl);
  if (!normalizedProjectPath || !normalizedInstanceUrl) return undefined;
  return `${normalizedInstanceUrl}/${normalizedProjectPath}/-/settings/access_tokens`;
}

export function buildGitLabProjectAccessTokenSettingsUrlFromReviewUrl(
  repoFullName: string | undefined,
  prUrl: string | undefined
): string | undefined {
  const projectPath = normalizeGitLabProjectPath(repoFullName);
  if (!projectPath || !prUrl) return undefined;
  try {
    const reviewUrl = new URL(prUrl.trim());
    if (
      reviewUrl.protocol !== 'https:' ||
      reviewUrl.username ||
      reviewUrl.password ||
      reviewUrl.search ||
      reviewUrl.hash
    ) {
      return undefined;
    }
    const marker = `/${projectPath}/`;
    const markerIndex = reviewUrl.pathname.lastIndexOf(marker);
    if (markerIndex < 0) return undefined;
    const reviewSuffix = reviewUrl.pathname.slice(markerIndex + marker.length);
    if (!/^-\/merge_requests\/\d+\/?$/.test(reviewSuffix)) return undefined;
    const instanceUrl = `${reviewUrl.protocol}//${reviewUrl.host}${reviewUrl.pathname.slice(0, markerIndex)}`;
    return buildGitLabProjectAccessTokenSettingsUrl(instanceUrl, projectPath);
  } catch {
    return undefined;
  }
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
  projectUrl?: string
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
    const safeProjectUrl = normalizeGitLabProjectAccessTokenSettingsUrl(projectUrl);
    if (safeProjectUrl) return safeProjectUrl;
    const basePath = organizationId
      ? `/organizations/${organizationId}/code-reviews`
      : '/code-reviews';
    return `${basePath}?platform=gitlab`;
  }

  if (reason === 'selected_model_unavailable') {
    const basePath = organizationId
      ? `/organizations/${organizationId}/code-reviews`
      : '/code-reviews';
    return platform ? `${basePath}?platform=${platform}` : basePath;
  }

  return organizationId ? `/organizations/${organizationId}/byok` : '/byok';
}
