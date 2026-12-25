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
 * The project path segments a git URL names, or `null` when the value is not a
 * URL at all. Shared by the `owner/repo` formatter and the repository-name
 * extractor so both read the path the same way.
 */
function extractProjectPathSegments(gitUrl: string): string[] | null {
  const sshMatch = /^git@[^:]+:(.*)$/i.exec(gitUrl);
  if (sshMatch) {
    return projectPathSegments(sshMatch[1] ?? '');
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
  const rawPath = pathEnd === -1 ? pathText : pathText.slice(0, pathEnd);
  return projectPathSegments(rawPath);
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
  const segments = extractProjectPathSegments(gitUrl);
  return segments === null ? gitUrl : formatProjectSegments(segments, gitUrl);
}

/**
 * The repository name a git URL points at, or `null` when the value is not a
 * URL, has no project path, or names an empty repository.
 *
 * A single-segment path (such as `https://example.com/path`) still yields a
 * name. The segment is percent-decoded once and one trailing `.git` is removed
 * in any letter case. A decoded segment carrying a control character is kept in
 * its raw encoded form: the URL comes from an untrusted header, and a decoded
 * NUL cannot be stored in a text column.
 */
export function gitUrlRepoName(gitUrl: string): string | null {
  const segments = extractProjectPathSegments(gitUrl);
  const rawSegment = segments?.[segments.length - 1];
  if (!rawSegment) {
    return null;
  }

  const decoded = decodePercentEncodedSegments(rawSegment);
  const segment = /\p{Cc}/u.test(decoded) ? rawSegment : decoded;
  const name = segment.replace(/\.git$/i, '');
  return name || null;
}
