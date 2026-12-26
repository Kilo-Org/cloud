import 'server-only';

import { z } from 'zod';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import { generateGitHubInstallationToken } from '@/lib/integrations/platforms/github/adapter';
import { gitHubEgressFetchForInstallation } from '@/lib/integrations/platforms/github/egress';
import { createGitHubOctokit } from '@/lib/integrations/platforms/github/octokit';
import { encodeGitHubPath } from '@/lib/integrations/platforms/github/safe-paths';

const GITHUB_BRANCH_OPS_TIMEOUT_MS = 10_000;

const GitHubBranchHeadSchema = z.object({
  commit: z.object({ sha: z.string().min(1) }),
});

function splitRepository(repositoryFullName: string): { owner: string; repo: string } {
  const parts = repositoryFullName.split('/');
  const [owner, repo] = parts;
  if (
    parts.length !== 2 ||
    owner === undefined ||
    repo === undefined ||
    owner === '' ||
    repo === '' ||
    owner === '.' ||
    repo === '.' ||
    owner === '..' ||
    repo === '..' ||
    owner.includes('\\') ||
    repo.includes('\\')
  ) {
    throw new Error('Expected a GitHub repository as owner/repo');
  }
  return { owner, repo };
}

/**
 * Encodes a branch as literal slash-separated path segments so the shared egress never refuses an
 * encoded separator or dot segment. A malformed branch is a missing branch, not an error: the
 * caller only needs to know GitHub does not hold it.
 */
function encodeGitHubBranchPath(branch: string): string | null {
  for (const character of branch) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f || character === '\\') return null;
  }
  if (branch.includes('..')) return null;
  try {
    return encodeGitHubPath(branch, 'ref');
  } catch {
    return null;
  }
}

function isNotFound(error: unknown): boolean {
  return (error as { status?: unknown } | null)?.status === 404;
}

/**
 * The exact remote head of one branch through the installation that already
 * authorized the session's repository. A missing branch is `null`, not an
 * error, because "not pushed yet" is a state the caller reports.
 */
export async function fetchGitHubBranchHead(params: {
  installationId: string;
  appType: GitHubAppType;
  expectedIntegrationId: string;
  repositoryFullName: string;
  branch: string;
  purpose: 'workflow' | 'agent';
}): Promise<{ sha: string } | null> {
  const { owner, repo } = splitRepository(params.repositoryFullName);
  const branchPath = encodeGitHubBranchPath(params.branch);
  if (branchPath === null) return null;
  const signal = AbortSignal.timeout(GITHUB_BRANCH_OPS_TIMEOUT_MS);
  const egress = await gitHubEgressFetchForInstallation(params.installationId);
  const token = await generateGitHubInstallationToken(
    params.installationId,
    params.appType,
    params.expectedIntegrationId,
    params.purpose,
    signal
  );
  const octokit = createGitHubOctokit({ auth: token.token, egress, signal });
  try {
    const { data } = await octokit.request(
      `GET /repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${branchPath}`
    );
    const parsed = GitHubBranchHeadSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error('GitHub returned no commit SHA for the branch head');
    }
    return { sha: parsed.data.commit.sha };
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * Idempotently point an existing pull request at another base branch. Used
 * after a completed Restack when GitHub has not already retargeted the stack.
 */
export async function retargetGitHubPullRequestBase(params: {
  installationId: string;
  expectedIntegrationId: string;
  repositoryFullName: string;
  pullNumber: number;
  base: string;
  purpose: 'workflow' | 'agent';
}): Promise<void> {
  const { owner, repo } = splitRepository(params.repositoryFullName);
  const signal = AbortSignal.timeout(GITHUB_BRANCH_OPS_TIMEOUT_MS);
  const egress = await gitHubEgressFetchForInstallation(params.installationId);
  const token = await generateGitHubInstallationToken(
    params.installationId,
    'standard',
    params.expectedIntegrationId,
    params.purpose,
    signal
  );
  const octokit = createGitHubOctokit({ auth: token.token, egress, signal });
  await octokit.pulls.update({
    owner,
    repo,
    pull_number: params.pullNumber,
    base: params.base,
  });
}
