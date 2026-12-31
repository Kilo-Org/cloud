import type { WorkerDb } from '@kilocode/db/client';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { isGitHubRateLimitPhrase } from '@kilocode/worker-utils';
import { z } from 'zod';
import { gitHubEgressFetchForOrganization } from './github-egress';
import { gitTokenReadAuth } from './git-token-rpc-auth';

const githubRepositorySchema = z.object({ id: z.number(), full_name: z.string().min(1) });

export type FindingRepositoryResolution =
  | {
      status: 'ok';
      fullName: string;
      token: string;
      githubFetch: GitHubEgressFetch | null;
    }
  | { status: 'token_unavailable'; reason: GitHubTokenUnavailableReason }
  | { status: 'missing' };

export const MISSING_INTEGRATION_ID_REASON = 'missing_platform_integration_id';

export type GitHubTokenUnavailableReason = string;

/**
 * Owner/integration-level failures that will not heal on their own within a retry window:
 * a disconnected installation, a revoked or unreadable user authorization, or insufficient
 * user access. A missing platform integration id is a per-finding orphan condition, handled on
 * that row alone. Transient failures such as `refresh_failed` and `database_not_configured` keep
 * the bounded per-row retry schedule.
 */
const PERMANENT_TOKEN_FAILURE_REASONS = new Set([
  'no_installation_found',
  'revoked',
  'no_user_authorization',
  'insufficient_user_access',
  'credential_unreadable',
]);

export function isPermanentGitHubTokenFailure(reason: GitHubTokenUnavailableReason): boolean {
  return PERMANENT_TOKEN_FAILURE_REASONS.has(reason);
}

/** A GitHub failure worth retrying later (rate limit, server error); never a skip. */
export class RetryableGitHubRepositoryError extends Error {
  constructor(status: number) {
    super(`GitHub repository lookup failed: ${status}`);
    this.name = 'RetryableGitHubRepositoryError';
  }
}

/** Primary and secondary rate limits are retryable; GitHub reports both as 403 or 429. */
async function isRateLimited(response: Response): Promise<boolean> {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  if (
    response.headers.get('x-ratelimit-remaining') === '0' ||
    response.headers.has('retry-after')
  ) {
    return true;
  }
  return isGitHubRateLimitPhrase(await response.clone().text());
}

/**
 * Resolves the repository of a finding that carries an immutable GitHub repository ID. The
 * installation token is minted for that ID, and the current full name comes from
 * `GET /repositories/{id}`, so a stale or reused repository name can never select another
 * repository. `missing` means the ID is gone or not visible to the installation.
 */
export async function resolveFindingRepository(params: {
  env: CloudflareEnv;
  db: Pick<WorkerDb, 'select'>;
  providerRepositoryId: string;
  userId: string;
  orgId?: string;
  expectedIntegrationId: string | null;
  /** Keeps an STS token renewal alive after the invocation ends. */
  ctx?: ExecutionContext;
}): Promise<FindingRepositoryResolution> {
  const repositoryId = Number(params.providerRepositoryId);
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) return { status: 'missing' };
  if (!params.expectedIntegrationId) {
    return { status: 'token_unavailable', reason: MISSING_INTEGRATION_ID_REASON };
  }
  const request = {
    repositoryId,
    userId: params.userId,
    orgId: params.orgId,
    expectedIntegrationId: params.expectedIntegrationId,
  };
  const auth = await gitTokenReadAuth(params.env, params.ctx);
  const lookup = await (auth === undefined
    ? params.env.GIT_TOKEN_SERVICE.getTokenForRepositoryId(request)
    : params.env.GIT_TOKEN_SERVICE.getTokenForRepositoryId(request, auth));
  if (!lookup.success) {
    if (lookup.reason === 'database_not_configured') throw new Error('database_not_configured');
    return { status: 'token_unavailable', reason: lookup.reason };
  }

  const githubFetch = await gitHubEgressFetchForOrganization(params.env, params.db, params.orgId);
  const response = await (githubFetch ?? fetch)(
    `https://api.github.com/repositories/${repositoryId}`,
    {
      headers: {
        Authorization: `Bearer ${lookup.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'cloudflare-security-auto-analysis',
      },
      redirect: 'manual',
    }
  );
  if (await isRateLimited(response)) throw new RetryableGitHubRepositoryError(response.status);
  if (response.status === 404 || response.status === 403) return { status: 'missing' };
  if (!response.ok) throw new RetryableGitHubRepositoryError(response.status);
  const repository = githubRepositorySchema.parse(await response.json());
  if (repository.id !== repositoryId) return { status: 'missing' };
  return {
    status: 'ok',
    fullName: repository.full_name,
    token: lookup.token,
    githubFetch,
  };
}
