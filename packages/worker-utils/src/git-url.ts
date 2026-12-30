import { isGitHubOwnerName, isGitHubRepositoryName } from '@kilocode/app-shared/cloud-agent';
import { parseGitUrlLocation, parseGitUrlProject } from '@kilocode/app-shared/git-url-project';

/**
 * Shared utilities for parsing, validating, and sanitizing git remote URLs.
 *
 * Supports both HTTPS (`https://host/owner/repo[.git]`) and SSH
 * (`git@host:owner/repo[.git]`) forms across GitHub, gitlab.com, and
 * self-hosted GitLab instances.
 */

export type RepoCoordinates = {
  platform: 'github' | 'gitlab';
  /**
   * Repository owner. For GitLab subgroups this is the full group path
   * (e.g. `group/subgroup`), since GitLab uses the entire path as the
   * project namespace.
   */
  owner: string;
  repo: string;
};

function isGitLabHost(host: string, gitlabInstanceUrl?: string): boolean {
  const normalizedHost = host.toLowerCase();
  if (normalizedHost === 'gitlab.com') return true;
  if (!gitlabInstanceUrl) return false;
  return parseGitUrlLocation(gitlabInstanceUrl)?.host === normalizedHost;
}

/**
 * Returns true when `url` is a syntactically valid HTTPS or SSH git URL.
 *
 * Does not validate that the host is a known git platform — use
 * `parseGitUrl` for that.
 */
export function isValidGitUrl(url: string): boolean {
  if (url.startsWith('git@') && url.includes(':')) return true;
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch {
    return false;
  }
}

/**
 * Strip embedded credentials, query parameters, and fragments from a git URL
 * so it is safe to log or display.
 *
 * Returns the input unchanged when parsing fails. Call `isValidGitUrl` first
 * if you want to reject malformed URLs.
 */
export function sanitizeGitUrl(url: string): string {
  const sshMatch = url.match(/^git@([^:]+):(.+)$/);
  if (sshMatch) {
    const host = sshMatch[1];
    const path = sshMatch[2].split('?')[0];
    return `git@${host}:${path}`;
  }

  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * Parse a git URL into platform/owner/repo coordinates. Supports HTTPS and
 * SSH formats, GitHub, gitlab.com, and self-hosted GitLab when the instance
 * URL is provided. Returns `null` when the URL doesn't match a recognized
 * platform.
 *
 * GitLab subgroups are flattened into `owner` (e.g. `group/subgroup`) with
 * `repo` set to the final path segment.
 */
export function parseGitUrl(gitUrl: string, gitlabInstanceUrl?: string): RepoCoordinates | null {
  const location = parseGitUrlLocation(gitUrl);
  if (!location) return null;
  if (
    location.protocol !== null &&
    location.protocol !== 'http' &&
    location.protocol !== 'https' &&
    location.protocol !== 'ssh'
  ) {
    return null;
  }
  const project = parseGitUrlProject(gitUrl);
  if (!project) return null;
  return coordinatesFromHostAndPath(location.host, project, gitlabInstanceUrl);
}

/**
 * Parse a GitHub repository URL into `{ owner, repo }` when both names stay
 * inside GitHub's charset. Handles https, http, ssh:// and SCP-style URLs,
 * optional `.git` suffixes and trailing slashes, and `www.github.com`. Returns
 * `null` for non-GitHub hosts, URLs that are not exactly `owner/repo`, and
 * invalid owner or repo names.
 */
export function parseGitHubOwnerRepo(url: string): { owner: string; repo: string } | null {
  const sshMatch = url.match(/^git@([^:]+):(.+)$/);
  let rawHost: string;
  let path: string;
  if (sshMatch) {
    rawHost = sshMatch[1];
    path = sshMatch[2];
  } else {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'ssh:') {
      return null;
    }
    rawHost = parsed.hostname;
    path = parsed.pathname.replace(/^\/+/, '');
  }

  const host = rawHost.toLowerCase();

  if (host !== 'github.com' && host !== 'www.github.com') {
    return null;
  }

  // Strip trailing slashes first, so `owner/repo.git/` loses its `.git` too.
  // The raw path must be exactly two non-empty, non-dot segments; only the
  // final segment may lose its `.git` suffix.
  const segments = path.replace(/\/+$/, '').split('/');
  if (segments.length !== 2) {
    return null;
  }
  const [rawOwner, rawRepo] = segments;
  if (!rawOwner || !rawRepo) {
    return null;
  }
  if (rawOwner === '.' || rawOwner === '..' || rawRepo === '.' || rawRepo === '..') {
    return null;
  }
  const owner = rawOwner;
  const repo = rawRepo.replace(/\.git$/i, '');
  if (repo === '' || repo === '.' || repo === '..') {
    return null;
  }
  if (!isGitHubOwnerName(owner) || !isGitHubRepositoryName(repo)) {
    return null;
  }
  return { owner, repo };
}

function coordinatesFromHostAndPath(
  host: string,
  fullPath: string,
  gitlabInstanceUrl?: string
): RepoCoordinates | null {
  const normalizedHost = host.toLowerCase();
  if (normalizedHost === 'github.com' || normalizedHost === 'www.github.com') {
    // GitHub clone URLs always have exactly two segments (owner/repo).
    const parts = fullPath.split('/');
    if (parts.length >= 2) {
      return { platform: 'github', owner: parts[0], repo: parts[1] };
    }
    return null;
  }

  if (isGitLabHost(normalizedHost, gitlabInstanceUrl)) {
    // GitLab supports subgroups; owner is everything except the last segment.
    const lastSlash = fullPath.lastIndexOf('/');
    if (lastSlash > 0) {
      return {
        platform: 'gitlab',
        owner: fullPath.slice(0, lastSlash),
        repo: fullPath.slice(lastSlash + 1),
      };
    }
    return null;
  }

  return null;
}

/**
 * Compose a `${owner}/${repo}` string suitable for repo-binding lookups.
 * Returns `undefined` when the URL can't be matched against a known platform.
 */
export function repoFullNameFromGitUrl(
  gitUrl: string,
  gitlabInstanceUrl?: string
): string | undefined {
  const coords = parseGitUrl(gitUrl, gitlabInstanceUrl);
  if (!coords) return undefined;
  return `${coords.owner}/${coords.repo}`;
}

/** The raw HTTP path, with backslash separators normalized before checking dot segments. */
function rawUrlPath(url: string): string | null {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd < 0) return null;

  const afterAuthority = url.slice(schemeEnd + 3).replaceAll('\\', '/');
  const pathStart = afterAuthority.search(/[/?#]/);
  if (pathStart < 0 || afterAuthority[pathStart] !== '/') return '';

  const rest = afterAuthority.slice(pathStart);
  const pathEnd = rest.search(/[?#]/);
  return pathEnd < 0 ? rest : rest.slice(0, pathEnd);
}

/**
 * Canonicalize a credential-free GitLab clone URL into the single string
 * repository environments are compared and stored by.
 *
 * Keeps a non-default port and any GitLab base path; drops a default port and
 * userinfo, query, and fragment. The host is lowercased, trailing slashes are
 * stripped, `.git` is appended when missing, and the path is rejected when
 * empty or when it contains a `.` or `..` segment. Returns `null` for an
 * unparseable or non-http(s) URL.
 */
export function canonicalGitLabCloneUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  // `new URL` resolves dot segments away, so reject them against the raw path.
  const rawPath = rawUrlPath(url);
  if (rawPath === null) return null;
  for (const segment of rawPath.split('/')) {
    if (segment === '') continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === '.' || decoded === '..') return null;
  }

  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';

  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname === '') return null;

  const path = `${pathname.replace(/\.git$/i, '')}.git`;
  return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}`;
}
