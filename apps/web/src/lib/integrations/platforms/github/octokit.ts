import { Octokit } from '@octokit/rest';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';

export type GitHubOctokitOptions = {
  /** The GitHub credential: an installation token or a user token. */
  auth?: string;
  /**
   * Sends `api.github.com` calls through the shared egress; absent or `null` keeps the direct
   * path. The egress client rewrites the origin and keeps every other request field unchanged.
   */
  egress?: GitHubEgressFetch | null;
  /** A shared deadline for every request this client makes. */
  signal?: AbortSignal;
  userAgent?: string;
};

/**
 * The one Octokit factory for GitHub clients in the web app. It puts the egress `fetch` into the
 * request defaults, so every call of the returned client, including a paginated one, takes the
 * same route. A client built without an egress keeps the direct path.
 */
export function createGitHubOctokit(options: GitHubOctokitOptions): Octokit {
  const request = {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.egress ? { fetch: options.egress } : {}),
  };
  return new Octokit({
    ...(options.auth !== undefined ? { auth: options.auth } : {}),
    ...(options.userAgent !== undefined ? { userAgent: options.userAgent } : {}),
    ...(Object.keys(request).length > 0 ? { request } : {}),
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  });
}
