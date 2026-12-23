#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const SHA_RE = /^[0-9a-f]{40}$/;
const CANONICAL_REPO = 'Kilo-Org/cloud';
const MERGE_QUEUE_BRANCH_PREFIX = 'gh-readonly-queue/main/';
const MAX_CANDIDATES = 15;
const REQUEST_TIMEOUT_MS = 15_000;
const SUPPORTED_EVENTS = new Set(['merge_group']);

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

function validateRun(run, event) {
  return (
    run?.event === event &&
    event === 'merge_group' &&
    run?.status === 'completed' &&
    run?.conclusion === 'success' &&
    run?.repository?.full_name === CANONICAL_REPO &&
    run?.head_repository?.full_name === CANONICAL_REPO &&
    typeof run?.head_branch === 'string' &&
    run.head_branch.startsWith(MERGE_QUEUE_BRANCH_PREFIX) &&
    typeof run?.head_sha === 'string' &&
    SHA_RE.test(run.head_sha)
  );
}

/**
 * Verify whether a canonical `merge_group` workflow run on `Kilo-Org/cloud`
 * already succeeded for the exact Git tree SHA at `HEAD^{tree}`.
 *
 * `workflowFile` selects the workflow (`ci.yml` by default). Only canonical
 * `merge_group` runs targeting `main` can prove a main-push tree; `pull_request`
 * runs are rejected because they can target non-main stacked branches and API
 * `head_sha` points to the PR head rather than the tested merge commit.
 *
 * Fails closed (`{ reused: false, reason }`) on any mismatch, missing token,
 * non-main ref, non-canonical repo, unsupported event, or API error so direct
 * or admin pushes and transient GitHub API issues always run the full job.
 */
export async function verifyMainTreeReuse(
  {
    eventName = process.env.GITHUB_EVENT_NAME ?? '',
    ref = process.env.GITHUB_REF ?? '',
    repository = process.env.GITHUB_REPOSITORY ?? '',
    token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '',
    apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com',
    workflowFile = 'ci.yml',
    events = ['merge_group'],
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
  if (!/^[A-Za-z0-9._-]+\.ya?ml$/.test(workflowFile)) {
    return { reused: false, reason: 'invalid-workflow' };
  }
  const candidateEvents = Array.isArray(events)
    ? events.filter(
        (event, index) => SUPPORTED_EVENTS.has(event) && events.indexOf(event) === index
      )
    : [];
  if (candidateEvents.length === 0) {
    return { reused: false, reason: 'unsupported-reuse-event' };
  }
  const targetTree = localTreeSha();
  if (!SHA_RE.test(targetTree)) {
    return { reused: false, reason: 'unreadable-local-tree' };
  }

  let checked = 0;
  for (const event of candidateEvents) {
    let data;
    try {
      data = await fetchJson(
        `${apiBase}/repos/${CANONICAL_REPO}/actions/workflows/${workflowFile}/runs?event=${event}&status=success&per_page=30`,
        token,
        fetchImpl
      );
    } catch {
      return { reused: false, reason: 'api-error' };
    }
    const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];

    for (const run of runs) {
      if (checked >= MAX_CANDIDATES) break;
      if (!validateRun(run, event)) continue;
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
          reason:
            event === 'merge_group' ? 'verified-merge-group-tree' : 'verified-pull-request-tree',
          event,
          runId: String(run.id ?? ''),
          headSha: run.head_sha,
          treeSha: targetTree,
        };
      }
    }
    if (checked >= MAX_CANDIDATES) break;
  }

  const reason =
    candidateEvents.length === 1 && candidateEvents[0] === 'merge_group'
      ? 'no-matching-merge-group-tree'
      : 'no-matching-run-tree';
  return { reused: false, reason };
}

function parseCliArgs(argv) {
  const value = name => {
    const prefix = `--${name}=`;
    return argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length);
  };
  return {
    workflowFile:
      process.env.WORKFLOW_FILE ||
      value('workflow') ||
      argv.find(arg => !arg.startsWith('--')) ||
      'ci.yml',
    events: (process.env.REUSE_EVENTS || value('events') || '')
      .split(',')
      .map(event => event.trim())
      .filter(Boolean),
  };
}

if (import.meta.main) {
  const { workflowFile, events } = parseCliArgs(process.argv.slice(2));
  const result = await verifyMainTreeReuse({
    workflowFile,
    events: events.length > 0 ? events : ['merge_group'],
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
