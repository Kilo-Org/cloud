import { isGitHubOwnerName, isGitHubRepositoryName } from '@kilocode/app-shared/cloud-agent';
import {
  gitPlatformForHost,
  parseGitRemoteUrl,
  stripGitSuffix,
} from '@kilocode/app-shared/git-url-project';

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
  const parsed = parseGitRemoteUrl(gitUrl);
  if (!parsed) return null;
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:' && parsed.protocol !== 'scp') {
    return null;
  }

  if (parsed.hasEmptySegment) return null;
  const platform = gitPlatformForHost(parsed.host, { gitlabInstanceUrl });
  if (platform === 'github') {
    if (parsed.rawSegments.length !== 2) return null;
    const [owner, rawRepo] = parsed.decodedSegments;
    if (!owner || !rawRepo) return null;
    const repo = stripGitSuffix(rawRepo);
    return repo ? { platform, owner, repo } : null;
  }

  if (platform === 'gitlab') {
    if (parsed.projectSegments.length < 2) return null;
    const rawRepo = parsed.projectSegments.at(-1);
    if (!rawRepo) return null;
    const repo = stripGitSuffix(rawRepo);
    if (!repo) return null;
    return {
      platform,
      owner: parsed.projectSegments.slice(0, -1).join('/'),
      repo,
    };
  }

  return null;
}

/**
 * Parse a GitHub repository URL into `{ owner, repo }` when both names stay
 * inside GitHub's charset. Handles https, http, ssh:// and SCP-style URLs,
 * optional `.git` suffixes and trailing slashes, and `www.github.com`. Returns
 * `null` for non-GitHub hosts, URLs that are not exactly `owner/repo`, and
 * invalid owner or repo names.
 */
export function parseGitHubOwnerRepo(url: string): { owner: string; repo: string } | null {
  const parsed = parseGitRemoteUrl(url);
  if (!parsed) return null;
  if (
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'ssh:' &&
    parsed.protocol !== 'scp'
  ) {
    return null;
  }
  const host = parsed.host.toLowerCase();
  if (host !== 'github.com' && host !== 'www.github.com') {
    return null;
  }
  if (parsed.hasEmptySegment || parsed.rawSegments.length !== 2) {
    return null;
  }

  const [owner, rawRepo] = parsed.decodedSegments;
  if (!owner || !rawRepo) return null;
  const repo = stripGitSuffix(rawRepo);
  if (repo === '' || repo === '.' || repo === '..') return null;
  if (!isGitHubOwnerName(owner) || !isGitHubRepositoryName(repo)) {
    return null;
  }
  return { owner, repo };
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
  const parsed = parseGitRemoteUrl(url);
  if (!parsed) return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.rawSegments.length === 0) return null;
  for (const segment of parsed.rawSegments) {
    if (segment === '') continue;
    try {
      decodeURIComponent(segment);
    } catch {
      return null;
    }
  }

  // Build the stored URL from the WHATWG pathname so non-ASCII segments keep
  // their percent-encoding and doubled leading slashes are preserved.
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return null;
  }
  parsedUrl.username = '';
  parsedUrl.password = '';
  parsedUrl.search = '';
  parsedUrl.hash = '';
  const pathname = parsedUrl.pathname.replace(/\/+$/, '');
  if (pathname === '') return null;
  const path = `${pathname.replace(/\.git$/i, '')}.git`;
  return `${parsedUrl.protocol}//${parsedUrl.host.toLowerCase()}${path}`;
}
