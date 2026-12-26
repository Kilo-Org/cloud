import { decodePercentEncodedSegments } from './percent-encoded-segments';

/** Drop one trailing `.git`, the suffix a clone URL carries and a name does not. */
function stripGitSuffix(value: string): string {
  return value.toLowerCase().endsWith('.git') ? value.slice(0, -4) : value;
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
 * The query and the fragment are not part of the path, so the first `?` or `#`
 * ends it.
 */
function pathWithoutQueryOrFragment(pathText: string): string {
  const pathEnd = pathText.search(/[?#]/);
  return pathEnd === -1 ? pathText : pathText.slice(0, pathEnd);
}

/**
 * Extract the project path segments from a git URL. Both scp-style
 * (`git@host:owner/repo`) and protocol URLs (`https://`, `ssh://`, …) reach the
 * same segment pipeline. Non-URL values return `null` so callers can pass them
 * through unchanged.
 */
function projectSegmentsFromUrl(gitUrl: string): string[] | null {
  const sshMatch = /^git@[^:]+:(.+)$/.exec(gitUrl);
  if (sshMatch?.[1]) {
    return projectPathSegments(pathWithoutQueryOrFragment(sshMatch[1]));
  }

  const protocolIndex = gitUrl.indexOf('://');
  if (protocolIndex === -1) {
    return null;
  }

  const pathStart = gitUrl.indexOf('/', protocolIndex + 3);
  if (pathStart === -1) {
    return null;
  }

  return projectPathSegments(pathWithoutQueryOrFragment(gitUrl.slice(pathStart + 1)));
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
  const segments = projectSegmentsFromUrl(gitUrl);
  if (!segments) {
    return gitUrl;
  }
  return formatProjectSegments(segments, gitUrl);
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

  const segments = projectSegmentsFromUrl(gitUrl);
  if (!segments || segments.length === 0) {
    return gitUrl;
  }

  const lastSegment = segments.at(-1);
  if (lastSegment === undefined) {
    return gitUrl;
  }
  return stripGitSuffix(decodePercentEncodedSegments(lastSegment));
}
