import { decodePercentEncodedSegments } from './percent-encoded-segments';

export type GitUrlPlatform = 'github' | 'gitlab' | 'bitbucket';

export type GitUrlLocation = {
  /** Scheme without `:`, or `null` for an scp-style `user@host:path` URL. */
  protocol: string | null;
  /** Lowercased hostname without credentials or port. */
  host: string;
  /** Explicit non-default port, if any. */
  port: string | null;
  /** Raw path after the authority, without a leading slash or query/fragment. */
  path: string;
};

const DEFAULT_PORTS: Record<string, string> = { http: '80', https: '443', ssh: '22' };

/** Drop one trailing `.git`, the suffix a clone URL carries and a name does not. */
function stripGitSuffix(value: string): string {
  return value.toLowerCase().endsWith('.git') ? value.slice(0, -4) : value;
}

/**
 * The query and the fragment are not part of the path, so the first `?` or `#`
 * ends it.
 */
function pathWithoutQueryOrFragment(pathText: string): string {
  const pathEnd = pathText.search(/[?#]/);
  return pathEnd === -1 ? pathText : pathText.slice(0, pathEnd);
}

function parseAuthority(authority: string): { host: string; port: string | null } | null {
  const atIndex = authority.lastIndexOf('@');
  const hostPort = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  if (!hostPort) return null;

  let host: string;
  let port: string | null = null;
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close === -1) return null;
    host = hostPort.slice(0, close + 1);
    const rest = hostPort.slice(close + 1);
    if (rest.startsWith(':')) port = rest.slice(1) || null;
    else if (rest !== '') return null;
  } else {
    const colon = hostPort.lastIndexOf(':');
    if (colon === -1) {
      host = hostPort;
    } else {
      host = hostPort.slice(0, colon);
      port = hostPort.slice(colon + 1) || null;
    }
  }

  if (!host) return null;
  return { host: host.toLowerCase(), port };
}

/**
 * Parse a git URL once into its host, port, protocol, and raw path. Both
 * scp-style (`git@host:owner/repo`) and protocol URLs (`https://`, `ssh://`,
 * …) share this pipeline: credentials, query strings, and fragments are
 * dropped, and the host is lowercased. Returns `null` for non-URL values.
 */
export function parseGitUrlLocation(gitUrl: string): GitUrlLocation | null {
  const trimmed = gitUrl.trim();
  if (!trimmed) return null;

  const scpMatch = /^([^@/\s]+)@([^:/\s]+):(.+)$/.exec(trimmed);
  if (scpMatch?.[2] && scpMatch[3] !== undefined) {
    return {
      protocol: null,
      host: scpMatch[2].toLowerCase(),
      port: null,
      path: pathWithoutQueryOrFragment(scpMatch[3]).replace(/^\/+/, ''),
    };
  }

  const protocolMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)(.*)$/.exec(trimmed);
  if (!protocolMatch?.[1] || protocolMatch[2] === undefined) return null;

  const protocol = protocolMatch[1].toLowerCase();
  const authority = parseAuthority(protocolMatch[2]);
  if (!authority) return null;

  let port = authority.port;
  if (port !== null && DEFAULT_PORTS[protocol] === port) port = null;

  return {
    protocol,
    host: authority.host,
    port,
    path: pathWithoutQueryOrFragment(protocolMatch[3] ?? '').replace(/^\/+/, ''),
  };
}

/**
 * Trim trailing slashes and then drop one case-insensitive `.git` suffix from
 * a raw project path. No percent-decoding happens here.
 */
export function trimGitProjectSuffix(pathText: string): string {
  return stripGitSuffix(pathText.replace(/\/+$/, ''));
}

/**
 * Decode each path segment once, then trim trailing slashes and one `.git`
 * suffix. This is the shared path normalizer for strict clone parsers.
 */
export function normalizeGitProjectPath(pathText: string): string {
  return trimGitProjectSuffix(decodePercentEncodedSegments(pathText));
}

function isShortProjectPathHost(host: string): boolean {
  return host === 'github.com' || host === 'www.github.com' || host === 'bitbucket.org';
}

/**
 * Split a raw URL path into the project segments. Empty segments are dropped,
 * so a trailing slash or a doubled separator adds no part. GitHub and Bitbucket
 * paths keep only the first two project segments (browse URLs may add resource
 * paths after them); other hosts stop at a GitLab `-` marker at index 2 or
 * later, since the parts after it (`tree`, `blob`, `issues`) address something
 * inside the repository rather than the repository itself.
 */
function projectPathSegments(location: GitUrlLocation): string[] {
  const segments = location.path.split('/').filter(Boolean);
  if (isShortProjectPathHost(location.host)) {
    return segments.slice(0, 2);
  }
  const dashIndex = segments.indexOf('-', 2);
  return dashIndex === -1 ? segments : segments.slice(0, dashIndex);
}

/**
 * Extract the canonical `owner/repo` project path from a git URL, or `null`
 * when the value is not a URL or has fewer than two project segments. Segments
 * are decoded once and one case-insensitive `.git` suffix is removed after
 * query/fragment and trailing-slash removal.
 */
export function parseGitUrlProject(gitUrl: string): string | null {
  const location = parseGitUrlLocation(gitUrl);
  if (!location) return null;
  const segments = projectPathSegments(location);
  if (segments.length < 2) return null;
  return normalizeGitProjectPath(segments.join('/'));
}

/**
 * Render a git URL as the `owner/repo` path its labels and filter keys show.
 * One normalizer serves every surface that names a repository, so an https URL,
 * an ssh URL and an already-short `owner/repo` value compare the same way on
 * the web todo list and in the mobile session list.
 *
 * Segments are percent-decoded because a session stores the encoded URL while
 * the repository's own name is the decoded one, and each segment is decoded
 * once: a name holding a literal `%` stays intact. A value that is already an
 * `owner/repo` path, or a URL — ssh or protocol — whose path holds fewer than
 * two parts, is returned unchanged.
 */
export function formatGitUrlProject(gitUrl: string): string {
  return parseGitUrlProject(gitUrl) ?? gitUrl;
}

/**
 * Extract the final repository segment from a git URL using the same parsing
 * pipeline as `formatGitUrlProject`. The returned name is percent-decoded once
 * and has one case-insensitive `.git` suffix removed. Values that are not a
 * git URL (including bare `owner/repo` identifiers) and malformed URLs with
 * raw whitespace are returned unchanged.
 */
export function repositoryNameFromGitUrl(gitUrl: string): string {
  if (/\s/.test(gitUrl)) {
    return gitUrl;
  }

  const location = parseGitUrlLocation(gitUrl);
  if (!location) {
    return gitUrl;
  }

  const segments = projectPathSegments(location);
  const lastSegment = segments.at(-1);
  if (lastSegment === undefined) {
    return gitUrl;
  }
  return stripGitSuffix(decodePercentEncodedSegments(lastSegment));
}

/**
 * Detect the public git platform a URL belongs to. Self-hosted and unknown
 * hosts return `undefined`; callers that authorize self-hosted instances apply
 * their own explicit host policy.
 */
export function detectGitUrlPlatform(
  gitUrl: string | null | undefined
): GitUrlPlatform | undefined {
  if (!gitUrl) return undefined;
  const host = parseGitUrlLocation(gitUrl)?.host;
  if (host === 'github.com' || host === 'www.github.com') return 'github';
  if (host === 'gitlab.com') return 'gitlab';
  if (host === 'bitbucket.org') return 'bitbucket';
  return undefined;
}
