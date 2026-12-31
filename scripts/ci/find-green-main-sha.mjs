#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const KWF_PUBLISHER_APP_ID = 6230287;

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_RE = /^[A-Za-z0-9_.-]+$/;
const DEFAULT_MAX_COMMITS = 40;
const MAX_ALLOWED_COMMITS = 100;
const MAX_GH_BUFFER = 64 * 1024 * 1024;
export const WORKFLOW_RUNS_JQ =
  '{workflow_runs: [.workflow_runs[] | {head_branch, event, status, conclusion, head_sha, created_at}]}';
export const CHECK_RUNS_JQ =
  '{check_runs: [.check_runs[] | {name, status, conclusion, app: {id: .app.id}, pull_requests, check_suite_id: (.check_suite.id // null)}]}';
export const CHECK_SUITE_JQ = '{id, head_branch}';

export function isTrustedMainSuiteBranch(headBranch) {
  return (
    headBranch === 'main' ||
    (typeof headBranch === 'string' && headBranch.startsWith('gh-readonly-queue/main/'))
  );
}

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const options = {
    repo: env.GITHUB_REPOSITORY ?? '',
    workflow: '',
    ancestor: '',
    exactSha: '',
    checkName: '',
    requireCheckName: false,
    maxCommits: DEFAULT_MAX_COMMITS,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[index];
    };

    switch (flag) {
      case '--repo':
        options.repo = value();
        break;
      case '--workflow':
        options.workflow = value();
        break;
      case '--ancestor':
        options.ancestor = value();
        break;
      case '--exact-sha':
        options.exactSha = value();
        break;
      case '--check-name':
        options.checkName = value();
        break;
      case '--require-check-name':
        options.requireCheckName = true;
        break;
      case '--max-commits': {
        const raw = value();
        if (!/^\d+$/.test(raw))
          throw new Error(`--max-commits must be a positive integer (got '${raw}')`);
        options.maxCommits = Number(raw);
        break;
      }
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }

  if (!REPO_RE.test(options.repo)) {
    throw new Error(`--repo must be owner/name (got '${options.repo}')`);
  }
  if (!WORKFLOW_RE.test(options.workflow)) {
    throw new Error(`--workflow must be a workflow file name (got '${options.workflow}')`);
  }
  if (options.ancestor.startsWith('-')) {
    throw new Error(`--ancestor must not start with '-' (got '${options.ancestor}')`);
  }
  if (options.exactSha && !SHA_RE.test(options.exactSha)) {
    throw new Error(`--exact-sha must be a 40-hex commit SHA (got '${options.exactSha}')`);
  }
  if (options.requireCheckName && !options.checkName) {
    throw new Error('--require-check-name requires --check-name');
  }
  if (
    !Number.isInteger(options.maxCommits) ||
    options.maxCommits < 1 ||
    options.maxCommits > MAX_ALLOWED_COMMITS
  ) {
    throw new Error(`--max-commits must be between 1 and ${MAX_ALLOWED_COMMITS}`);
  }

  return options;
}

function isTrustedNativeCheckRun(run, checkName) {
  if (run === null || typeof run !== 'object') return false;
  return (
    run.name === checkName &&
    run.status === 'completed' &&
    run.conclusion === 'success' &&
    run.app?.id === KWF_PUBLISHER_APP_ID &&
    Array.isArray(run.pull_requests) &&
    run.pull_requests.length === 0
  );
}

function trustedNativeCheckRuns(response, checkName) {
  if (!response || typeof response !== 'object' || !Array.isArray(response.check_runs)) {
    throw new Error('Invalid check-runs response: expected a check_runs array');
  }
  return response.check_runs.filter(run => isTrustedNativeCheckRun(run, checkName));
}

export function hasTrustedNativeCheckSuccess(response, checkName) {
  return trustedNativeCheckRuns(response, checkName).length > 0;
}

function checkSuiteIdForRun(run) {
  const suiteId = run?.check_suite_id ?? run?.check_suite?.id;
  return Number.isSafeInteger(suiteId) && suiteId > 0 ? suiteId : null;
}

function parseCheckSuite(response, suiteId) {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error(`Invalid check-suite response for ${suiteId}: expected an object`);
  }
  return response;
}

function hasTrustedMainPushCheckRun(response, { repo, checkName, ghApi }) {
  for (const run of trustedNativeCheckRuns(response, checkName)) {
    const suiteId = checkSuiteIdForRun(run);
    if (suiteId === null) continue;
    const suite = parseCheckSuite(ghApi(checkSuitePath(repo, suiteId)), suiteId);
    if (isTrustedMainSuiteBranch(suite.head_branch)) return true;
  }
  return false;
}

function errorDetail(error) {
  const stderr = String(error?.stderr ?? '').trim();
  if (stderr) return stderr;
  if (error?.code) return String(error.code);
  if (error?.message) return String(error.message);
  return 'unknown error';
}

function jqForPath(path) {
  if (/\/actions\/workflows\/[^/]+\/runs\?/.test(path)) return WORKFLOW_RUNS_JQ;
  if (/\/commits\/[0-9a-f]{40}\/check-runs\?/.test(path)) return CHECK_RUNS_JQ;
  if (/\/check-suites\/\d+$/.test(path)) return CHECK_SUITE_JQ;
  throw new Error(`Unsupported GitHub API path: ${path}`);
}

function defaultGhApi(path) {
  let stdout;
  try {
    stdout = execFileSync('gh', ['api', path, '--jq', jqForPath(path)], {
      encoding: 'utf8',
      maxBuffer: MAX_GH_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(`Failed to look up ${path}: ${errorDetail(error)}`);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`Failed to parse GitHub API response for ${path}`);
  }
}

function defaultIsAncestor(sha, ref) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', sha, ref], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw new Error(
      `Failed to test whether ${sha} is an ancestor of ${ref}: ${errorDetail(error)}`
    );
  }
}

function defaultListCommits(ref, maxCommits) {
  try {
    const stdout = execFileSync(
      'git',
      ['rev-list', '--first-parent', `--max-count=${maxCommits}`, ref],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return stdout
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
  } catch (error) {
    throw new Error(`Failed to list commits of ${ref}: ${errorDetail(error)}`);
  }
}

function workflowRunsPath(repo, workflow, page) {
  return `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=100&page=${page}`;
}

function exactWorkflowRunsPath(repo, workflow, sha) {
  return `repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?head_sha=${sha}&event=push&per_page=100`;
}

function checkRunsPath(repo, sha, checkName) {
  return `repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(checkName)}&per_page=100`;
}

function checkSuitePath(repo, suiteId) {
  return `repos/${repo}/check-suites/${suiteId}`;
}

function parseWorkflowRuns(response, workflow) {
  if (!response || typeof response !== 'object' || !Array.isArray(response.workflow_runs)) {
    throw new Error(`Failed to parse workflow runs for ${workflow}`);
  }
  return [...response.workflow_runs]
    .sort((left, right) =>
      String(left?.created_at ?? '').localeCompare(String(right?.created_at ?? ''))
    )
    .reverse();
}

function isLegacyGreenMainPush(run) {
  return (
    run?.head_branch === 'main' &&
    run?.event === 'push' &&
    run?.status === 'completed' &&
    run?.conclusion === 'success' &&
    typeof run?.head_sha === 'string' &&
    run.head_sha !== ''
  );
}

function findLatestLegacyGreenMainSha({ repo, workflow, ancestor }, { ghApi, isAncestor }) {
  let page = 1;
  while (true) {
    const response = ghApi(workflowRunsPath(repo, workflow, page));
    const runs = parseWorkflowRuns(response, workflow);
    for (const run of runs) {
      if (!isLegacyGreenMainPush(run)) continue;
      if (ancestor && !isAncestor(run.head_sha, ancestor)) continue;
      return run.head_sha;
    }
    if (response.workflow_runs.length < 100) return '';
    page += 1;
  }
}

function findExactLegacyGreenMainSha({ repo, workflow, exactSha }, { ghApi }) {
  const response = ghApi(exactWorkflowRunsPath(repo, workflow, exactSha));
  for (const run of parseWorkflowRuns(response, workflow)) {
    if (!isLegacyGreenMainPush(run)) continue;
    if (run.head_sha === exactSha) return exactSha;
  }
  return '';
}

export function findLatestGreenMainSha(options, deps = {}) {
  const {
    ghApi = defaultGhApi,
    isAncestor = defaultIsAncestor,
    listCommits = defaultListCommits,
  } = deps;
  const {
    repo,
    workflow,
    ancestor = '',
    exactSha = '',
    checkName = '',
    requireCheckName = false,
  } = options;
  const maxCommits = options.maxCommits ?? DEFAULT_MAX_COMMITS;
  if (requireCheckName && !checkName) {
    throw new Error('requireCheckName requires checkName');
  }

  if (exactSha) {
    if (!SHA_RE.test(exactSha)) {
      throw new Error(`exactSha must be a 40-hex commit SHA (got '${exactSha}')`);
    }
    if (ancestor && !isAncestor(exactSha, ancestor)) return '';
    if (requireCheckName) {
      const response = ghApi(checkRunsPath(repo, exactSha, checkName));
      if (!hasTrustedMainPushCheckRun(response, { repo, checkName, ghApi })) return '';
      return findExactLegacyGreenMainSha({ repo, workflow, exactSha }, { ghApi });
    }
    if (checkName) {
      const response = ghApi(checkRunsPath(repo, exactSha, checkName));
      if (hasTrustedMainPushCheckRun(response, { repo, checkName, ghApi })) return exactSha;
    }
    return findExactLegacyGreenMainSha({ repo, workflow, exactSha }, { ghApi });
  }

  if (requireCheckName) {
    const ref = ancestor || 'HEAD';
    const commits = listCommits(ref, maxCommits);
    for (const sha of commits) {
      const response = ghApi(checkRunsPath(repo, sha, checkName));
      if (!hasTrustedMainPushCheckRun(response, { repo, checkName, ghApi })) continue;
      if (findExactLegacyGreenMainSha({ repo, workflow, exactSha: sha }, { ghApi })) return sha;
    }
    return '';
  }

  const legacySha = findLatestLegacyGreenMainSha(
    { repo, workflow, ancestor },
    { ghApi, isAncestor }
  );

  if (!checkName) return legacySha;

  const ref = ancestor || 'HEAD';
  const commits = listCommits(ref, maxCommits);
  for (const sha of commits) {
    if (sha === legacySha) return legacySha;
    const response = ghApi(checkRunsPath(repo, sha, checkName));
    if (hasTrustedMainPushCheckRun(response, { repo, checkName, ghApi })) return sha;
  }
  return legacySha;
}

async function main() {
  const options = parseArgs(process.argv.slice(2), process.env);
  const sha = findLatestGreenMainSha(options);
  if (sha) process.stdout.write(`${sha}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
