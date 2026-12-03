import { z } from 'zod';

const githubRepositorySchema = z.object({ id: z.number(), full_name: z.string().min(1) });

export type FindingRepositoryResolution =
  | { status: 'ok'; fullName: string; token: string }
  | { status: 'token_unavailable' }
  | { status: 'missing' };

/** A GitHub failure worth retrying later (rate limit, server error); never a skip. */
export class RetryableGitHubRepositoryError extends Error {
  constructor(status: number) {
    super(`GitHub repository lookup failed: ${status}`);
    this.name = 'RetryableGitHubRepositoryError';
  }
}

function isRateLimited(response: Response): boolean {
  return (
    response.status === 429 ||
    (response.status === 403 &&
      (response.headers.get('x-ratelimit-remaining') === '0' ||
        response.headers.has('retry-after')))
  );
}

/**
 * Resolves the repository of a finding that carries an immutable GitHub repository ID. The
 * installation token is minted for that ID, and the current full name comes from
 * `GET /repositories/{id}`, so a stale or reused repository name can never select another
 * repository. `missing` means the ID is gone or not visible to the installation.
 */
export async function resolveFindingRepository(params: {
  env: CloudflareEnv;
  providerRepositoryId: string;
  userId: string;
  orgId?: string;
  expectedIntegrationId: string | null;
}): Promise<FindingRepositoryResolution> {
  const repositoryId = Number(params.providerRepositoryId);
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) return { status: 'missing' };
  if (!params.expectedIntegrationId) return { status: 'token_unavailable' };
  const lookup = await params.env.GIT_TOKEN_SERVICE.getTokenForRepositoryId({
    repositoryId,
    userId: params.userId,
    orgId: params.orgId,
    expectedIntegrationId: params.expectedIntegrationId,
  });
  if (!lookup.success) {
    if (lookup.reason === 'database_not_configured') throw new Error('database_not_configured');
    return { status: 'token_unavailable' };
  }

  const response = await fetch(`https://api.github.com/repositories/${repositoryId}`, {
    headers: {
      Authorization: `Bearer ${lookup.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'cloudflare-security-auto-analysis',
    },
  });
  if (isRateLimited(response)) throw new RetryableGitHubRepositoryError(response.status);
  if (response.status === 404 || response.status === 403) return { status: 'missing' };
  if (!response.ok) throw new RetryableGitHubRepositoryError(response.status);
  const repository = githubRepositorySchema.parse(await response.json());
  if (repository.id !== repositoryId) return { status: 'missing' };
  return { status: 'ok', fullName: repository.full_name, token: lookup.token };
}
