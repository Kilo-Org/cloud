import { lookup } from 'dns/promises';
import { isIP } from 'net';
import { DEFAULT_GITLAB_INSTANCE_URL } from '@kilocode/worker-utils/gitlab-url';
import { isUnsafeHostname, stripIpv6Brackets } from './host-safety';

export { DEFAULT_GITLAB_INSTANCE_URL };

/**
 * Name-resolution failures that mean the hostname does not exist rather than
 * that resolution is temporarily unavailable.
 */
const PERMANENT_RESOLUTION_ERROR_CODES: Record<string, true> = {
  ENOTFOUND: true,
  EAI_NONAME: true,
  EAI_FAIL: true,
};

export class GitLabInstanceUrlError extends Error {
  /**
   * True when the same URL may resolve on a later attempt because name
   * resolution failed, rather than the URL violating a policy.
   */
  readonly transient: boolean;

  constructor(message: string, options: { transient?: boolean } = {}) {
    super(message);
    this.name = 'GitLabInstanceUrlError';
    this.transient = options.transient ?? false;
  }
}

export function normalizeGitLabInstanceUrl(instanceUrl?: string): string {
  const rawUrl = (instanceUrl || DEFAULT_GITLAB_INSTANCE_URL).trim();
  if (!rawUrl) {
    return DEFAULT_GITLAB_INSTANCE_URL;
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new GitLabInstanceUrlError('Invalid URL format.');
  }

  if (url.protocol !== 'https:') {
    throw new GitLabInstanceUrlError('Invalid URL protocol. GitLab instance URLs must use https.');
  }

  if (url.username || url.password) {
    throw new GitLabInstanceUrlError('GitLab instance URL must not include credentials.');
  }

  if (url.search || url.hash) {
    throw new GitLabInstanceUrlError(
      'GitLab instance URL must not include query strings or fragments.'
    );
  }

  const hostname = stripIpv6Brackets(url.hostname.toLowerCase());
  if (isUnsafeHostname(hostname)) {
    throw new GitLabInstanceUrlError('GitLab instance URL host is not allowed.');
  }

  const path = normalizeBasePath(url.pathname);
  return `${url.protocol}//${url.host.toLowerCase()}${path}`;
}

export function isDefaultGitLabInstanceUrl(instanceUrl?: string): boolean {
  return normalizeGitLabInstanceUrl(instanceUrl) === DEFAULT_GITLAB_INSTANCE_URL;
}

/**
 * Reads `gitlab_instance_url` from stored integration metadata, returning the
 * raw non-empty string when present on a plain object, otherwise the default.
 */
export function readGitLabInstanceUrlFromMetadata(metadata: unknown): string {
  if (metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const instanceUrl = (metadata as Record<string, unknown>).gitlab_instance_url;
    if (typeof instanceUrl === 'string' && instanceUrl.length > 0) {
      return instanceUrl;
    }
  }
  return DEFAULT_GITLAB_INSTANCE_URL;
}

export function buildGitLabPlatformRepositoryId(input: {
  instanceUrl?: string;
  projectId: number;
}): string {
  return `${normalizeGitLabInstanceUrl(input.instanceUrl)}/-/projects/${input.projectId}`;
}

function assertSafeGitLabApiPath(path: string): void {
  if (!path.startsWith('/')) {
    throw new Error('GitLab API path must start with a slash');
  }
  if (path.includes('\\') || path.includes('?') || path.includes('#')) {
    throw new Error('GitLab API path must not contain backslashes, query strings, or fragments');
  }

  for (const segment of path.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error('GitLab API path contains invalid percent-encoding');
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('\\')) {
      throw new Error('GitLab API path must not contain dot segments or backslashes');
    }
  }
}

export function buildGitLabUrl(
  instanceUrl: string | undefined,
  path: string,
  query?: Record<string, string | number | boolean>
): string {
  assertSafeGitLabApiPath(path);

  const safeBase = new URL(normalizeGitLabInstanceUrl(instanceUrl));
  const basePath = safeBase.pathname.replace(/\/+$/, '');
  safeBase.pathname = `${basePath}${path}`;
  safeBase.search = '';
  safeBase.hash = '';

  const queryParams = query
    ? Object.entries(query).map(
        ([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`
      )
    : [];

  if (queryParams.length > 0) {
    safeBase.search = queryParams.join('&');
  }

  return safeBase.toString();
}

export function buildGitLabMergeRequestUrl(
  instanceUrl: string,
  projectPath: string,
  mrIid: number
): string {
  const path = projectPath.split('/').map(encodeURIComponent).join('/');
  return buildGitLabUrl(instanceUrl, `/${path}/-/merge_requests/${mrIid}`);
}

export async function assertGitLabUrlResolvesSafely(urlString: string): Promise<void> {
  await resolveGitLabUrlSafely(urlString);
}

export type GitLabResolvedUrl = {
  url: URL;
  address?: string;
  family?: number;
};

export async function resolveGitLabUrlSafely(urlString: string): Promise<GitLabResolvedUrl> {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    throw new GitLabInstanceUrlError('Invalid URL format.');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new GitLabInstanceUrlError('Invalid URL protocol. Must be http or https.');
  }

  if (url.username || url.password) {
    throw new GitLabInstanceUrlError('GitLab URL must not include credentials.');
  }

  const address = await resolveHostnameSafely(
    stripIpv6Brackets(url.hostname.toLowerCase()),
    url.origin
  );
  return { url, ...address };
}

function normalizeBasePath(pathname: string): string {
  if (pathname === '/' || pathname === '') {
    return '';
  }

  const segments = pathname.split('/').filter(Boolean);
  if (segments.length === 0) {
    return '';
  }

  for (const segment of segments) {
    let decodedSegment: string;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      throw new GitLabInstanceUrlError('GitLab instance URL path is invalid.');
    }

    if (decodedSegment === '.' || decodedSegment === '..') {
      throw new GitLabInstanceUrlError('GitLab instance URL path must not contain traversal.');
    }
  }

  return `/${segments.join('/')}`;
}

async function resolveHostnameSafely(
  hostname: string,
  origin: string
): Promise<{ address?: string; family?: number }> {
  if (isIP(hostname)) {
    if (isUnsafeHostname(hostname)) {
      throw new GitLabInstanceUrlError('GitLab instance URL host is not allowed.');
    }
    return {};
  }

  if (isDefaultGitLabInstanceUrl(origin)) {
    return {};
  }

  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const permanent = typeof code === 'string' && PERMANENT_RESOLUTION_ERROR_CODES[code] === true;
    throw new GitLabInstanceUrlError('GitLab instance URL host could not be resolved.', {
      transient: !permanent,
    });
  }

  if (addresses.length === 0) {
    throw new GitLabInstanceUrlError('GitLab instance URL host could not be resolved.', {
      transient: true,
    });
  }

  for (const { address } of addresses) {
    if (isUnsafeHostname(stripIpv6Brackets(address.toLowerCase()))) {
      throw new GitLabInstanceUrlError(
        'GitLab instance URL host resolves to an address that is not allowed.'
      );
    }
  }

  return addresses[0];
}
