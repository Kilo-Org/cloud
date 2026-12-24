import { decodePercentEncodedSegments } from './percent-encoded-segments';

/** Drop one trailing `.git`, the suffix a clone URL carries and a name does not. */
function stripGitSuffix(value: string): string {
  return value.endsWith('.git') ? value.slice(0, -4) : value;
}

/**
 * Split a raw URL path into the segments that belong to the project. Empty
 * segments are dropped, so a trailing slash or a doubled separator adds no
 * part. A GitLab `-` separator at index 2 or later ends the project path: the
 * parts after it (`tree`, `blob`, `issues`) address something inside the
 * repository rather than the repository itself.
 */
function projectPathSegments(path: string): string[] {
  const segments = path.split('/').filter(Boolean);
  const dashIndex = segments.indexOf('-');
  return dashIndex >= 2 ? segments.slice(0, dashIndex) : segments;
}

/**
 * The `owner/repo` path `segments` name: decoded once, one `.git` stripped. Fewer
 * than two parts is not a project path, so it returns `fallback` instead.
 */
function formatProjectSegments(segments: readonly string[], fallback: string): string {
  if (segments.length < 2) {
    return fallback;
  }
  return stripGitSuffix(decodePercentEncodedSegments(segments.join('/')));
}

/**
 * Extract the path portion of a git URL: the part after the colon in an scp
 * remote (`git@host:path`) or after the host in a `scheme://host/path` URL,
 * cut at the first `?` or `#`. Returns `null` when there is no path.
 */
function extractGitUrlPath(gitUrl: string): string | null {
  const sshMatch = /^git@[^:]+:(.+)$/i.exec(gitUrl);
  const sshPath = sshMatch?.[1];
  if (sshPath) {
    return sshPath;
  }

  const protocolIndex = gitUrl.indexOf('://');
  if (protocolIndex === -1) {
    return null;
  }

  const pathStart = gitUrl.indexOf('/', protocolIndex + 3);
  if (pathStart === -1) {
    return null;
  }

  // The query and the fragment are not part of the path, so the first `?` or
  // `#` ends it.
  const pathText = gitUrl.slice(pathStart + 1);
  const pathEnd = pathText.search(/[?#]/);
  return pathEnd === -1 ? pathText : pathText.slice(0, pathEnd);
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
  const path = extractGitUrlPath(gitUrl);
  if (path === null) {
    return gitUrl;
  }
  return formatProjectSegments(projectPathSegments(path), gitUrl);
}

/**
 * The repository name a git URL names: the last project path segment, decoded
 * once and with one trailing `.git` stripped case-insensitively. Returns `null`
 * when the value carries no URL path or no project segment.
 */
export function gitUrlRepoName(gitUrl: string): string | null {
  const path = extractGitUrlPath(gitUrl);
  if (path === null) {
    return null;
  }

  const segments = projectPathSegments(path);
  const last = segments[segments.length - 1];
  if (!last) {
    return null;
  }

  const decoded = decodePercentEncodedSegments(last);
  return decoded.toLowerCase().endsWith('.git') ? decoded.slice(0, -4) : decoded;
}
