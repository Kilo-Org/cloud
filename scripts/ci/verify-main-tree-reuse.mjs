#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const SHA_RE = /^[0-9a-f]{40}$/;
const CANONICAL_REPO = 'Kilo-Org/cloud';
const MERGE_QUEUE_BRANCH_PREFIX = 'gh-readonly-queue/main/';
const MAX_CANDIDATES = 15;
const REQUEST_TIMEOUT_MS = 15_000;

function readLocalTreeSha(cwd) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return SHA_RE.test(sha) ? sha : '';
  } catch {
    return '';
  }
}

function readLocalCommitTreeSha(commitSha, cwd) {
  try {
    const sha = execFileSync('git', ['rev-parse', `${commitSha}^{tree}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return SHA_RE.test(sha) ? sha : '';
  } catch {
    return '';
  }
}

async function fetchJson(url, token, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'kilo-ci-main-tree-reuse',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) return null;
  return response.json();
}

/**
 * Verify whether a canonical `merge_group` CI run on `Kilo-Org/cloud` already
 * succeeded for the exact Git tree SHA at `HEAD^{tree}`.
 *
 * Fails closed (`{ reused: false, reason }`) on any mismatch, missing token,
 * non-main ref, non-canonical repo, or API error so direct/admin pushes and
 * transient GitHub API issues always run full CI.
 */
export async function verifyMainTreeReuse(
  {
    eventName = process.env.GITHUB_EVENT_NAME ?? '',
    ref = process.env.GITHUB_REF ?? '',
    repository = process.env.GITHUB_REPOSITORY ?? '',
    token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '',
    apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com',
    workflowFile = process.env.MAIN_TREE_REUSE_WORKFLOW ?? 'ci.yml',
  } = {},
  {
    localTreeSha = readLocalTreeSha,
    localCommitTreeSha = readLocalCommitTreeSha,
    fetchImpl = globalThis.fetch,
  } = {}
) {
  if (eventName !== 'push' || ref !== 'refs/heads/main' || repository !== CANONICAL_REPO) {
    return { reused: false, reason: 'not-canonical-main-push' };
  }
  if (!token) {
    return { reused: false, reason: 'missing-token' };
  }
  const workflow = /^[A-Za-z0-9._-]+\.ya?ml$/.test(workflowFile) ? workflowFile : '';
  if (!workflow) {
    return { reused: false, reason: 'invalid-workflow' };
  }
  const targetTree = localTreeSha();
  if (!SHA_RE.test(targetTree)) {
    return { reused: false, reason: 'unreadable-local-tree' };
  }

  let data;
  try {
    data = await fetchJson(
      `${apiBase}/repos/${CANONICAL_REPO}/actions/workflows/${workflow}/runs?event=merge_group&status=success&per_page=30`,
      token,
      fetchImpl
    );
  } catch {
    return { reused: false, reason: 'api-error' };
  }
  const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];

  let checked = 0;
  for (const run of runs) {
    if (checked >= MAX_CANDIDATES) break;
    if (
      run?.event !== 'merge_group' ||
      run?.status !== 'completed' ||
      run?.conclusion !== 'success' ||
      run?.repository?.full_name !== CANONICAL_REPO ||
      run?.head_repository?.full_name !== CANONICAL_REPO ||
      typeof run?.head_branch !== 'string' ||
      !run.head_branch.startsWith(MERGE_QUEUE_BRANCH_PREFIX) ||
      typeof run?.head_sha !== 'string' ||
      !SHA_RE.test(run.head_sha)
    ) {
      continue;
    }
    checked += 1;

    let treeSha = localCommitTreeSha(run.head_sha);
    if (!SHA_RE.test(treeSha)) {
      try {
        const commit = await fetchJson(
          `${apiBase}/repos/${CANONICAL_REPO}/git/commits/${run.head_sha}`,
          token,
          fetchImpl
        );
        treeSha = typeof commit?.tree?.sha === 'string' ? commit.tree.sha : '';
      } catch {
        continue;
      }
    }
    if (treeSha === targetTree) {
      return {
        reused: true,
        reason: 'verified-merge-group-tree',
        runId: String(run.id ?? ''),
        headSha: run.head_sha,
        treeSha: targetTree,
      };
    }
  }

  return { reused: false, reason: 'no-matching-merge-group-tree' };
}

if (import.meta.main) {
  const result = await verifyMainTreeReuse();
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
