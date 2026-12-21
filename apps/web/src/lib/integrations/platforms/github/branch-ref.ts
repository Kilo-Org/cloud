import type { Octokit } from '@octokit/rest';
import { encodeGitHubPath } from './safe-paths';

/**
 * Reads one branch ref's commit SHA.
 *
 * The route carries the validated ref as literal path segments instead of the `git.getRef`
 * parameter, whose encoding turns `heads/feature/x` into `heads%2Ffeature%2Fx` and is refused by
 * the shared egress. The proxy keep its encoded-separator check; only this caller changes.
 */
export async function fetchGitHubBranchRefSha(params: {
  octokit: Octokit;
  owner: string;
  repo: string;
  branch: string;
  signal?: AbortSignal;
}): Promise<string> {
  const ref = encodeGitHubPath(`heads/${params.branch}`, 'ref');
  const { data } = await params.octokit.request(`GET /repos/{owner}/{repo}/git/ref/${ref}`, {
    owner: params.owner,
    repo: params.repo,
    ...(params.signal === undefined ? {} : { request: { signal: params.signal } }),
  });
  const record = data as { object?: { sha?: unknown } };
  if (typeof record.object?.sha !== 'string') {
    throw new Error('GitHub returned no commit SHA for the branch ref');
  }
  return record.object.sha;
}
