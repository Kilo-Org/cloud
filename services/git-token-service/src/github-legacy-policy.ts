import type { RedeemGitHubSessionCapabilityFailureReason } from './index.js';

// Frozen request policy for existing container-bound kgh2 workspaces.
const GITHUB_USER_ATTACHMENT_PATH = '/user-attachments/assets';

type GitHubCapabilityCredential = 'pinned' | 'user' | 'none';

type GitHubCapabilityUpstream =
  | {
      failure: RedeemGitHubSessionCapabilityFailureReason;
      credential?: never;
      repositoryId?: never;
      isGraphql?: never;
      requiresScopedExchange?: never;
    }
  | {
      failure: null;
      credential: GitHubCapabilityCredential;
      repositoryId?: number;
      isGraphql?: true;
      requiresScopedExchange?: true;
    };

// Reads are confined to the resource families within the session repository
// permission ceiling. Writes are likewise confined to the resource families agent
// sessions actually use, so a sealed legacy capability cannot change repository
// administration: hooks, settings, secrets, environments, Actions permissions and
// dispatch, branch protection, collaborators, transfer, or deletion stay
// unreachable even with a valid session. The read allowlist matters for unscoped
// provided_token credentials, which cannot be exchanged for a GitHub-scoped token.
const GITHUB_REPOSITORY_READ_METHODS = ['GET', 'HEAD'];
const GITHUB_REPOSITORY_READ_PATHS: readonly RegExp[] = [
  /^$/,
  /^languages$/,
  /^topics$/,
  /^license$/,
  /^readme(?:\/.*)?$/,
  /^contents(?:\/.*)?$/,
  /^branches$/,
  /^branches\/[^/]+$/,
  /^tags$/,
  /^(?:tarball|zipball)(?:\/.*)?$/,
  /^releases(?:\/.*)?$/,
  /^commits(?:\/.*)?$/,
  /^statuses(?:\/.*)?$/,
  /^compare\/.+$/,
  /^git\/(?:refs|blobs|trees|commits|tags)(?:\/.*)?$/,
  /^pulls(?:\/.*)?$/,
  /^issues(?:\/.*)?$/,
  /^labels(?:\/.*)?$/,
  /^milestones(?:\/.*)?$/,
  /^assignees(?:\/.*)?$/,
  /^actions\/(?:workflows|runs|jobs|artifacts|caches)(?:\/.*)?$/,
  /^check-runs(?:\/.*)?$/,
  /^check-suites(?:\/.*)?$/,
];
const GITHUB_UPLOAD_READ_PATH =
  /^\/repos\/[^/]+\/[^/]+\/releases\/(?:[1-9]\d*\/assets|assets\/[1-9]\d*)$/;
const GITHUB_REPOSITORY_WRITE_PATHS: Readonly<Partial<Record<string, readonly RegExp[]>>> = {
  POST: [
    /^pulls$/,
    /^pulls\/[1-9]\d*\/(?:reviews|requested_reviewers|comments)$/,
    /^pulls\/[1-9]\d*\/comments\/[1-9]\d*\/replies$/,
    /^pulls\/[1-9]\d*\/reviews\/[1-9]\d*\/events$/,
    /^pulls\/comments\/[1-9]\d*\/reactions$/,
    /^issues$/,
    /^issues\/[1-9]\d*\/(?:comments|labels|assignees|reactions)$/,
    /^issues\/comments\/[1-9]\d*\/reactions$/,
    /^labels$/,
    /^git\/(?:refs|blobs|trees|commits)$/,
    /^merges$/,
    /^releases$/,
    /^releases\/[1-9]\d*\/assets$/,
  ],
  PATCH: [
    /^pulls\/[1-9]\d*$/,
    /^pulls\/comments\/[1-9]\d*$/,
    /^issues\/[1-9]\d*$/,
    /^issues\/comments\/[1-9]\d*$/,
    /^labels\/[^/]+$/,
    /^git\/refs\/.+$/,
    /^releases\/[1-9]\d*$/,
  ],
  PUT: [/^pulls\/[1-9]\d*\/merge$/, /^issues\/[1-9]\d*\/labels$/, /^contents\/.+$/],
  DELETE: [
    /^pulls\/[1-9]\d*\/requested_reviewers$/,
    /^pulls\/[1-9]\d*\/reviews\/[1-9]\d*$/,
    /^pulls\/comments\/[1-9]\d*$/,
    /^pulls\/comments\/[1-9]\d*\/reactions\/[1-9]\d*$/,
    /^issues\/comments\/[1-9]\d*$/,
    /^issues\/comments\/[1-9]\d*\/reactions\/[1-9]\d*$/,
    /^issues\/[1-9]\d*\/(?:labels(?:\/[^/]+)?|assignees)$/,
    /^issues\/[1-9]\d*\/reactions\/[1-9]\d*$/,
    /^labels\/[^/]+$/,
    /^git\/refs\/.+$/,
    /^contents\/.+$/,
    /^releases\/[1-9]\d*$/,
    /^releases\/assets\/[1-9]\d*$/,
  ],
};
const GITHUB_IDENTITY_METHODS = ['GET', 'HEAD'];
const GITHUB_REGISTRY_METHODS = ['GET', 'HEAD'];

function repositoryApiPath(repository: { owner: string; repo: string }): string {
  return `/repos/${repository.owner}/${repository.repo}`;
}

function parseGitHubRepositoryId(url: URL): number | null {
  if (url.search.includes(';')) return null;
  const values = url.searchParams.getAll('repository_id');
  if (values.length !== 1) return null;
  const value = values[0];
  if (!value || !/^[1-9][0-9]*$/.test(value)) return null;
  const repositoryId = Number(value);
  return Number.isSafeInteger(repositoryId) ? repositoryId : null;
}

function isRepositoryApiPath(path: string, repository: { owner: string; repo: string }): boolean {
  const prefix = repositoryApiPath(repository);
  return path === prefix || path.startsWith(`${prefix}/`);
}

function isAllowedRepositoryApiRead(
  method: string,
  path: string,
  repository: { owner: string; repo: string }
): boolean {
  if (!GITHUB_REPOSITORY_READ_METHODS.includes(method)) return false;
  const prefix = repositoryApiPath(repository);
  const suffix = path.slice(prefix.length).replace(/^\/+/, '');
  // The decoded suffix is sufficient for `%2F`-encoded label names: they decode
  // under `labels/...` (or `issues/.../labels/...`) and match below, while
  // `branches/main%2Fprotection` decodes to a protection path and stays rejected.
  return GITHUB_REPOSITORY_READ_PATHS.some(pattern => pattern.test(suffix));
}

function isAllowedRepositoryApiWrite(
  method: string,
  path: string,
  encodedPath: string,
  repository: { owner: string; repo: string }
): boolean {
  const patterns = GITHUB_REPOSITORY_WRITE_PATHS[method];
  if (!patterns) return false;
  const prefix = repositoryApiPath(repository);
  const suffix = path.slice(prefix.length).replace(/^\/+/, '');
  // GitHub decodes a label name containing `%2F` into one segment (`kind%2Fbug` is
  // the label `kind/bug`), so the still-encoded suffix keeps it in one piece.
  const encodedSuffix = encodedPath.startsWith(prefix)
    ? encodedPath.slice(prefix.length).replace(/^\/+/, '')
    : '';
  return patterns.some(
    pattern => pattern.test(suffix) || (encodedSuffix !== '' && pattern.test(encodedSuffix))
  );
}

function isRepositoryRootPath(path: string, repository: { owner: string; repo: string }): boolean {
  const root = `/${repository.owner}/${repository.repo}`;
  return (
    path === root ||
    path.startsWith(`${root}/`) ||
    path === `${root}.git` ||
    path.startsWith(`${root}.git/`)
  );
}

/**
 * Matches a Git smart-HTTP or LFS endpoint by the path after the repository
 * root, for example `/info/refs` or `/git-receive-pack`.
 */
function matchesGitRequestSuffix(method: string, url: URL, suffix: string): boolean {
  if (method === 'GET' && suffix === '/info/refs') {
    const entries = [...url.searchParams.entries()];
    const service = url.searchParams.get('service');
    return (
      entries.length === 1 && (service === 'git-upload-pack' || service === 'git-receive-pack')
    );
  }
  if (method === 'GET' && suffix === '/info/lfs/locks') return true;
  if (method !== 'POST' || url.search !== '') return false;
  return (
    suffix === '/git-upload-pack' ||
    suffix === '/git-receive-pack' ||
    suffix === '/info/lfs/objects/batch' ||
    suffix === '/info/lfs/locks' ||
    suffix === '/info/lfs/locks/verify' ||
    /^\/info\/lfs\/locks\/[^/]+\/unlock$/.test(suffix)
  );
}

function matchesGitHubGitRequest(
  method: string,
  url: URL,
  path: string,
  repositoryPath: string
): boolean {
  if (!path.startsWith(repositoryPath)) return false;
  return matchesGitRequestSuffix(method, url, path.slice(repositoryPath.length));
}

/**
 * A clone URL may omit the `.git` suffix, and GitHub answers it with a redirect to
 * the suffixed form, so both spellings belong to the same repository.
 */
function matchesRepositoryGitRequest(
  method: string,
  url: URL,
  path: string,
  repository: { owner: string; repo: string }
): boolean {
  const root = `/${repository.owner}/${repository.repo}`;
  return (
    matchesGitHubGitRequest(method, url, path, `${root}.git`) ||
    matchesGitHubGitRequest(method, url, path, root)
  );
}

/**
 * Matches the Git endpoints that need no authorization header, such as a public
 * repository's clone and LFS requests.
 */
function matchesAnonymousGitHubGitRequest(method: string, url: URL, path: string): boolean {
  const segments = path.split('/');
  if (segments.length < 3) return false;
  return matchesGitRequestSuffix(method, url, `/${segments.slice(3).join('/')}`);
}

/**
 * GitHub Packages publishes a repository owner's packages under its own scope, so
 * registry reads are confined to `@<owner>` (metadata, tarball, and download paths).
 */
function isOwnerPackageScopePath(path: string, owner: string): boolean {
  const scope = `@${owner}`;
  const segments = path.split('/');
  return (
    (segments[1] === scope && segments.length >= 3) ||
    (segments[1] === 'download' && segments[2] === scope && segments.length >= 4)
  );
}

export function parseGitHubCapabilityRequest(
  requestMethod: string,
  requestUrl: string
):
  | { failure: RedeemGitHubSessionCapabilityFailureReason; request?: never }
  | {
      failure: null;
      request: { url: URL; method: string; path: string; encodedPath: string };
    } {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return { failure: 'invalid_upstream_url' };
  }
  if (url.protocol !== 'https:') return { failure: 'invalid_upstream_url' };
  if (url.username || url.password || url.hash) return { failure: 'invalid_upstream_url' };
  if (url.port !== '') return { failure: 'upstream_host_not_allowed' };
  const path = normalizeSafePathname(url.pathname);
  if (path === null) {
    return { failure: 'invalid_upstream_url' };
  }
  return {
    failure: null,
    request: {
      url,
      method: requestMethod.toUpperCase(),
      path: path.toLowerCase(),
      encodedPath: url.pathname.toLowerCase(),
    },
  };
}

export function validateLegacyGitHubRequest(
  requestMethod: string,
  requestUrl: string,
  repository: {
    owner: string;
    repo: string;
    permissionScope?: 'repository';
    source?: 'user' | 'installation';
    repositoryId?: number;
  }
): GitHubCapabilityUpstream {
  const parsed = parseGitHubCapabilityRequest(requestMethod, requestUrl);
  if (parsed.failure) return { failure: parsed.failure };
  const { url, method } = parsed.request;
  let { path, encodedPath } = parsed.request;
  let repositoryId: number | undefined;

  if (url.hostname === 'api.github.com') {
    if (path === '/user') {
      return GITHUB_IDENTITY_METHODS.includes(method)
        ? { failure: null, credential: 'pinned' }
        : { failure: 'invalid_upstream_request' };
    }
    if (path === '/graphql') {
      // GraphQL has no repository URL path; redemption inspects the body for repository
      // binding and exchanges user tokens for a session-repository-scoped token.
      return method === 'POST'
        ? { failure: null, credential: 'pinned', isGraphql: true, requiresScopedExchange: true }
        : { failure: 'invalid_upstream_request' };
    }
    const numeric = /^\/repositories\/([^/]*)(\/.*)?$/.exec(path);
    if (numeric) {
      // `/repositories/<id>` is the session repository only when `<id>` is its numeric
      // GitHub ID; redemption verifies the returned repositoryId against GitHub.
      const [, rawId, rest = ''] = numeric;
      const id = /^[1-9][0-9]*$/.test(rawId) ? Number(rawId) : NaN;
      const encodedPrefix = `/repositories/${rawId}`;
      if (
        !Number.isSafeInteger(id) ||
        (encodedPath !== encodedPrefix && !encodedPath.startsWith(`${encodedPrefix}/`)) ||
        (repository.repositoryId !== undefined && id !== repository.repositoryId)
      ) {
        return { failure: 'repository_mismatch' };
      }
      const canonical = repositoryApiPath(repository);
      path = `${canonical}${rest}`;
      encodedPath = `${canonical}${encodedPath.slice(encodedPrefix.length)}`;
      repositoryId = id;
    }
    if (!isRepositoryApiPath(path, repository)) return { failure: 'repository_mismatch' };
    if (
      !isAllowedRepositoryApiRead(method, path, repository) &&
      !isAllowedRepositoryApiWrite(method, path, encodedPath, repository)
    ) {
      return { failure: 'invalid_upstream_request' };
    }
    return repositoryId === undefined
      ? { failure: null, credential: 'pinned' }
      : { failure: null, credential: 'pinned', repositoryId };
  }
  if (url.hostname === 'uploads.github.com') {
    if (path === GITHUB_USER_ATTACHMENT_PATH) {
      if (method !== 'POST') return { failure: 'invalid_upstream_request' };
      // Attachments need the user's OAuth token, which installation authority never grants.
      if (repository.source !== 'user') {
        return { failure: 'invalid_upstream_request' };
      }
      if (repository.permissionScope === 'repository') {
        return { failure: 'invalid_upstream_request' };
      }
      const repositoryId = parseGitHubRepositoryId(url);
      return repositoryId === null
        ? { failure: 'invalid_upstream_request' }
        : { failure: null, credential: 'user', repositoryId, requiresScopedExchange: true };
    }
    if (!isRepositoryApiPath(path, repository)) return { failure: 'repository_mismatch' };
    // The upload host serves release assets only; reads stay confined to them.
    const uploadAllowed =
      (GITHUB_REPOSITORY_READ_METHODS.includes(method) && GITHUB_UPLOAD_READ_PATH.test(path)) ||
      (method === 'POST' && /^\/repos\/[^/]+\/[^/]+\/releases\/[1-9]\d*\/assets$/.test(path)) ||
      (method === 'DELETE' && /^\/repos\/[^/]+\/[^/]+\/releases\/assets\/[1-9]\d*$/.test(path));
    return uploadAllowed
      ? { failure: null, credential: 'pinned' }
      : { failure: 'invalid_upstream_request' };
  }
  if (url.hostname === 'npm.pkg.github.com') {
    if (!GITHUB_REGISTRY_METHODS.includes(method)) return { failure: 'invalid_upstream_request' };
    return isOwnerPackageScopePath(path, repository.owner)
      ? { failure: null, credential: 'pinned', requiresScopedExchange: true }
      : { failure: 'repository_mismatch' };
  }
  if (url.hostname === 'github.com') {
    if (matchesRepositoryGitRequest(method, url, path, repository)) {
      return { failure: null, credential: 'pinned' };
    }
    if (matchesAnonymousGitHubGitRequest(method, url, path)) {
      return { failure: null, credential: 'none' };
    }
    return isRepositoryRootPath(path, repository)
      ? { failure: 'invalid_upstream_request' }
      : { failure: 'repository_mismatch' };
  }
  return { failure: 'upstream_host_not_allowed' };
}

export function validateReadOnlyGitHubRequest(
  requestMethod: string,
  requestUrl: string,
  repository: { owner: string; repo: string }
): RedeemGitHubSessionCapabilityFailureReason | null {
  const parsed = parseGitHubCapabilityRequest(requestMethod, requestUrl);
  if (parsed.failure) return parsed.failure;
  const { url } = parsed.request;
  if (url.hostname !== 'github.com') return 'upstream_host_not_allowed';
  const [, owner, repo, ...suffix] = url.pathname.split('/');
  if (
    owner?.toLowerCase() !== repository.owner ||
    repo?.toLowerCase() !== `${repository.repo}.git`
  ) {
    return 'repository_mismatch';
  }
  const operation = suffix.join('/');
  if (
    (requestMethod === 'GET' &&
      operation === 'info/refs' &&
      url.search === '?service=git-upload-pack') ||
    (requestMethod === 'POST' && operation === 'git-upload-pack' && !url.href.includes('?'))
  ) {
    return null;
  }
  return 'invalid_upstream_request';
}

/**
 * Iteratively percent-decodes a URL pathname, returning the fully decoded value
 * only if decoding stabilizes within four passes.
 *
 * Callers rely on this bound to fail closed against nested percent-encoded
 * traversal: malformed escapes or input that has not stabilized after four
 * decode passes return `null` and must be treated as an invalid upstream
 * URL/path.
 */
export function decodePathnameIteratively(pathname: string): string | null {
  let decoded = pathname;
  for (let depth = 0; depth < 4; depth++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) return decoded;
    decoded = next;
  }
  return null;
}

export function normalizeSafePathname(pathname: string): string | null {
  const decoded = decodePathnameIteratively(pathname);
  return decoded === null || decoded.includes('\\') || /(?:^|\/)\.{1,2}(?:\/|$)/.test(decoded)
    ? null
    : decoded;
}
