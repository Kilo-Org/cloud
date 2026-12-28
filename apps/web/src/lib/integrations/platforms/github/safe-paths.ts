/**
 * Builds the path suffix for a GitHub REST route from validated components.
 *
 * Octokit encodes a whole `path`/`ref` parameter, so a call such as `git.getRef` with
 * `heads/feature/x` reaches GitHub as `heads%2Ffeature%2Fx`. The shared egress rejects encoded
 * separators in the path, so these callers build the suffix themselves: each component is
 * validated and encoded separately, and the separators stay literal.
 */

export type GitHubPathKind = 'ref' | 'content';

/**
 * Encodes one GitHub ref or content path. Every `/`-separated component must be non-empty and
 * must not be `.` or `..`; each component is then percent-encoded on its own.
 */
export function encodeGitHubPath(path: string, kind: GitHubPathKind): string {
  if (path.length === 0) {
    throw new Error(`Invalid GitHub ${kind} path: it is empty`);
  }
  const segments = path.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`Invalid GitHub ${kind} path component`);
    }
  }
  return segments.map(segment => encodeURIComponent(segment)).join('/');
}
