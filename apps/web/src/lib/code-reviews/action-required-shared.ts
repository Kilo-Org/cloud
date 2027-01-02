import {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  getCodeReviewActionRequiredCopy as getSharedCodeReviewActionRequiredCopy,
  isCodeReviewActionRequiredReason,
  normalizeGitLabProjectPath,
  type CodeReviewActionRequiredCopy as SharedCodeReviewActionRequiredCopy,
  type CodeReviewActionRequiredReason,
  type CodeReviewActionRequiredState,
} from '@kilocode/app-shared/code-review';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { GITHUB_IP_ALLOW_LIST_ERROR } from '@/lib/cloud-agent/github-branch-errors';

export {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  isCodeReviewActionRequiredReason,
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
  projectPath?: string
): CodeReviewActionRequiredCopy {
  const shared = getSharedCodeReviewActionRequiredCopy(reason, projectPath);
  const web = WEB_COPY_BY_REASON[reason];
  return {
    ...shared,
    emailReason: shared.description,
    checkSummary: shared.description,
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
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) return undefined;
    if (hostname.includes(':')) {
      if (hostname === '::1' || /^(?:fc|fd|fe80)/i.test(hostname)) return undefined;
    } else if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
      const octets = hostname.split('.').map(Number);
      const [first, second] = octets;
      if (
        octets.some(octet => octet < 0 || octet > 255) ||
        first === 0 ||
        first === 10 ||
        first === 127 ||
        (first === 169 && second === 254) ||
        (first === 172 && second >= 16 && second <= 31) ||
        (first === 192 && second === 168)
      ) {
        return undefined;
      }
    }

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
    const markerIndex = reviewUrl.pathname.indexOf(marker);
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
