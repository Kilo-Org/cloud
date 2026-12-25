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
 * Split a git URL (scp or protocol form) into the segments of its project
 * path. Returns `null` when the value is not a git URL. Protocol paths end at
 * the first `?` or `#`; scp paths keep the whole value after the colon.
 */
function splitGitUrlProjectPath(gitUrl: string): string[] | null {
  const sshMatch = /^git@[^:]+:(.+)$/i.exec(gitUrl);
  const sshPath = sshMatch?.[1];
  if (sshPath) {
    return projectPathSegments(sshPath);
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
  const segments = splitGitUrlProjectPath(gitUrl);
  if (!segments) {
    return gitUrl;
  }
  return formatProjectSegments(segments, gitUrl);
}

/**
 * Return the repository name a git URL points at: the last segment of its
 * project path, with one case-insensitive `.git` suffix removed and the
 * segment percent-decoded once. A segment that decodes to a control character
 * (for example `%00`) keeps its raw spelling so no control character reaches a
 * stored identifier; a malformed escape is likewise kept raw.
 *
 * Returns `null` when the value is not a git URL, has no project path, or has
 * no repository name.
 */
export function gitUrlRepositoryName(gitUrl: string): string | null {
  if (!gitUrl) {
    return null;
  }

  const segments = splitGitUrlProjectPath(gitUrl);
  const rawName = segments?.[segments.length - 1];
  if (!rawName) {
    return null;
  }

  const decoded = decodePercentEncodedSegments(rawName);
  // eslint-disable-next-line no-control-regex
  const name = /[\u0000-\u001f\u007f]/.test(decoded) ? rawName : decoded;
  const withoutSuffix = name.toLowerCase().endsWith('.git') ? name.slice(0, -4) : name;
  return withoutSuffix || null;
}
