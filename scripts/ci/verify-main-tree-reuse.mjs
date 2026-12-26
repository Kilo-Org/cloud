#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/;
const CANONICAL_REPO = 'Kilo-Org/cloud';
const MERGE_QUEUE_BRANCH_PREFIX = 'gh-readonly-queue/main/';
const MAX_WORKFLOW_RUNS = 100;
const MAX_CANDIDATES = 100;
const REQUEST_TIMEOUT_MS = 15_000;
const TOTAL_DEADLINE_MS = 45_000;
const MAX_RETRY_AFTER_MS = 5_000;
const LOCAL_GIT_TIMEOUT_MS = 5_000;
const RETRY_BACKOFF_MS = 250;
const SUPPORTED_EVENTS = new Set(['merge_group']);
const FAILURE_PRIORITY = new Map([
  ['tree_unavailable', 1],
  ['invalid_response', 2],
  ['api_error', 3],
]);

function readLocalTreeSha(cwd) {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: LOCAL_GIT_TIMEOUT_MS,
    }).trim();
    return SHA_RE.test(sha) ? sha : '';
  } catch {
    return '';
  }
}

export function readLocalCommitTreeSha(commitSha, cwd) {
  try {
    // A partial clone must not fetch a missing commit here: the bounded commits
    // API lookup handles it, and an unbounded fetch would outlive the deadline.
    const sha = execFileSync('git', ['rev-parse', `${commitSha}^{tree}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      timeout: LOCAL_GIT_TIMEOUT_MS,
    }).trim();
    return SHA_RE.test(sha) ? sha : '';
  } catch {
    return '';
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseRetryAfter(value, now) {
  if (typeof value !== 'string' || value.trim() === '') return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - now());
  return 0;
}

function responseHeader(response, name) {
  const headers = response?.headers;
  if (headers && typeof headers.get === 'function') return headers.get(name);
  return undefined;
}

// An unread body keeps its connection and buffer alive until garbage collection.
async function discardBody(response) {
  try {
    await response?.body?.cancel();
  } catch {
    // The stream is already closed or errored: nothing is left to release.
  }
}

async function readJson(url, { token, fetchImpl, now, wait, deadline }) {
  let retried = false;
  // One retry for a transient failure, after a short pause that never outlives
  // the deadline. Returns the final failure, or null to try again.
  const retryTransient = async () => {
    const left = deadline - now();
    if (left <= 0) return { ok: false, reason: 'deadline' };
    if (retried) return { ok: false, reason: 'api_error' };
    retried = true;
    await wait(Math.min(RETRY_BACKOFF_MS, left));
    return null;
  };
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) return { ok: false, reason: 'deadline' };
    let response;
    try {
      response = await fetchImpl(url, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'kilo-ci-main-tree-reuse',
        },
        signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, remaining))),
      });
    } catch {
      const failure = await retryTransient();
      if (failure) return failure;
      continue;
    }

    if (response?.status === 429) {
      await discardBody(response);
      // Without a usable Retry-After the retry still waits the short pause.
      const delay = Math.max(
        RETRY_BACKOFF_MS,
        parseRetryAfter(responseHeader(response, 'retry-after'), now)
      );
      if (delay > MAX_RETRY_AFTER_MS || retried) return { ok: false, reason: 'api_error' };
      if (delay >= deadline - now()) return { ok: false, reason: 'deadline' };
      await wait(delay);
      if (deadline - now() <= 0) return { ok: false, reason: 'deadline' };
      retried = true;
      continue;
    }

    if (response && response.status >= 500 && response.status <= 599) {
      await discardBody(response);
      const failure = await retryTransient();
      if (failure) return failure;
      continue;
    }

    if (!response || !response.ok) {
      await discardBody(response);
      return { ok: false, reason: 'api_error' };
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (error instanceof SyntaxError) return { ok: false, reason: 'invalid_response' };
      // The body stream failed or timed out: the same transient class as a
      // failed request.
      const failure = await retryTransient();
      if (failure) return failure;
      continue;
    }
    return { ok: true, data };
  }
}

function embeddedTreeSha(run) {
  const commit = run.head_commit;
  if (!isRecord(commit) || commit.id !== run.head_sha) return '';
  return typeof commit.tree_id === 'string' && SHA_RE.test(commit.tree_id) ? commit.tree_id : '';
}

function validateRun(run, event, workflowFile) {
  return (
    isRecord(run) &&
    run.event === event &&
    event === 'merge_group' &&
    run.status === 'completed' &&
    run.conclusion === 'success' &&
    run.path === `.github/workflows/${workflowFile}` &&
    isRecord(run.repository) &&
    run.repository.full_name === CANONICAL_REPO &&
    isRecord(run.head_repository) &&
    run.head_repository.full_name === CANONICAL_REPO &&
    typeof run.head_branch === 'string' &&
    run.head_branch.startsWith(MERGE_QUEUE_BRANCH_PREFIX) &&
    typeof run.head_sha === 'string' &&
    SHA_RE.test(run.head_sha) &&
    Number.isInteger(run.id) &&
    run.id > 0 &&
    Number.isInteger(run.run_attempt) &&
    run.run_attempt > 0
  );
}

function recordFailure(current, next) {
  if (!current) return next;
  return (FAILURE_PRIORITY.get(next) ?? 0) > (FAILURE_PRIORITY.get(current) ?? 0) ? next : current;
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
 * non-main ref, non-canonical repo, unsupported event, or lookup failure so
 * direct or admin pushes and transient GitHub API issues always run the full job.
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
    deadlineMs = TOTAL_DEADLINE_MS,
  } = {},
  {
    localTreeSha = readLocalTreeSha,
    localCommitTreeSha = readLocalCommitTreeSha,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    wait = sleep,
  } = {}
) {
  const failure = (reason, candidateCount = 0, inspectedCount = 0) => ({
    reused: false,
    reason,
    candidateCount,
    inspectedCount,
  });

  if (eventName !== 'push' || ref !== 'refs/heads/main' || repository !== CANONICAL_REPO) {
    return failure('not-canonical-main-push');
  }
  if (!token) return failure('missing-token');
  if (!/^[A-Za-z0-9._-]+\.ya?ml$/.test(workflowFile)) return failure('invalid-workflow');
  const candidateEvents = Array.isArray(events)
    ? events.filter(
        (event, index) => SUPPORTED_EVENTS.has(event) && events.indexOf(event) === index
      )
    : [];
  if (candidateEvents.length === 0) return failure('unsupported-reuse-event');
  let targetTree;
  try {
    targetTree = localTreeSha();
  } catch {
    targetTree = '';
  }
  if (!SHA_RE.test(targetTree)) return failure('unreadable-local-tree');

  const deadline = now() + deadlineMs;
  const context = { token, fetchImpl, now, wait, deadline };
  const event = candidateEvents[0];

  const runsResponse = await readJson(
    `${apiBase}/repos/${CANONICAL_REPO}/actions/workflows/${workflowFile}/runs?event=${event}&per_page=${MAX_WORKFLOW_RUNS}`,
    context
  );
  if (!runsResponse.ok) return failure(runsResponse.reason);

  const data = runsResponse.data;
  if (!isRecord(data) || !Array.isArray(data.workflow_runs)) {
    return failure('invalid_response');
  }
  const recentRuns = data.workflow_runs.slice(0, MAX_WORKFLOW_RUNS);
  if (recentRuns.some(run => !isRecord(run))) return failure('invalid_response');
  const candidates = recentRuns
    .filter(run => validateRun(run, event, workflowFile))
    .slice(0, MAX_CANDIDATES);
  const candidateCount = candidates.length;
  if (candidateCount === 0) return failure('no_candidates');

  let inspectedCount = 0;
  let lookupFailure = null;
  for (const run of candidates) {
    if (now() >= deadline) return failure('deadline', candidateCount, inspectedCount);
    inspectedCount += 1;

    let treeSha = embeddedTreeSha(run);
    if (!treeSha) {
      try {
        const local = localCommitTreeSha(run.head_sha);
        if (typeof local === 'string' && SHA_RE.test(local)) treeSha = local;
      } catch {
        treeSha = '';
      }
    }
    if (!treeSha) {
      const commitResponse = await readJson(
        `${apiBase}/repos/${CANONICAL_REPO}/git/commits/${run.head_sha}`,
        context
      );
      if (!commitResponse.ok) {
        if (commitResponse.reason === 'deadline') {
          return failure('deadline', candidateCount, inspectedCount);
        }
        lookupFailure = recordFailure(lookupFailure, commitResponse.reason);
        continue;
      }
      const commit = commitResponse.data;
      if (!isRecord(commit) || commit.sha !== run.head_sha) {
        lookupFailure = recordFailure(lookupFailure, 'invalid_response');
        continue;
      }
      if (
        !isRecord(commit.tree) ||
        typeof commit.tree.sha !== 'string' ||
        !SHA_RE.test(commit.tree.sha)
      ) {
        lookupFailure = recordFailure(lookupFailure, 'tree_unavailable');
        continue;
      }
      treeSha = commit.tree.sha;
    }

    if (treeSha === targetTree) {
      return {
        reused: true,
        reason: 'verified-merge-group-tree',
        event,
        workflow: workflowFile,
        runId: String(run.id),
        runAttempt: String(run.run_attempt),
        headSha: run.head_sha,
        treeSha: targetTree,
      };
    }
  }

  if (lookupFailure) return failure(lookupFailure, candidateCount, inspectedCount);
  return failure('no_matching_tree', candidateCount, inspectedCount);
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

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const { workflowFile, events } = parseCliArgs(process.argv.slice(2));
  const result = await verifyMainTreeReuse({
    workflowFile,
    events: events.length > 0 ? events : ['merge_group'],
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
