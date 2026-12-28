import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const CANONICAL_REPOSITORY = 'Kilo-Org/cloud';
export const CANONICAL_WORKFLOW_PATH = '.github/workflows/ci.yml';
export const CANONICAL_WORKFLOW_FILE = 'ci.yml';
export const VERDICT_JOB_NAME = 'full-tests';
export const DEPLOY_GATE_JOB_NAME = 'deploy-gate';
export const ENFORCING_MARKER_STEP = 'Enforce deploy gate v1';
export const DEPLOY_GATE_MODE_VARIABLE = 'CI_DEPLOY_GATE';

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const BLOCKING_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
const MAX_RUN_PAGES = 50;
const MAX_JOB_PAGES = 10;

export function isSha(value) {
  return typeof value === 'string' && SHA_PATTERN.test(value);
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Maps the raw CI_DEPLOY_GATE value to the behaviour callers must use.
 * `legacy` means the calling workflow keeps its current selector and must not
 * use this reader at all. An invalid value never admits.
 */
export function deployGateMode(rawValue) {
  if (
    rawValue === undefined ||
    rawValue === null ||
    rawValue === '' ||
    rawValue === 'off' ||
    rawValue === 'shadow'
  ) {
    return 'legacy';
  }
  if (rawValue === 'enforce') return 'enforce';
  if (rawValue === 'hold') return 'hold';
  return 'invalid';
}

function held(reason) {
  return { kind: 'held', reason };
}

function error(reason) {
  return { kind: 'error', reason };
}

function admitted(sha, runId, runAttempt) {
  return { kind: 'admitted', sha, runId, runAttempt };
}

function validateRunShape(run) {
  if (!isRecord(run)) return 'workflow run is not an object';
  if (!Number.isSafeInteger(run.id) || run.id <= 0) return 'workflow run id is invalid';
  if (!Number.isSafeInteger(run.workflow_id) || run.workflow_id <= 0)
    return 'workflow run workflow_id is invalid';
  if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt <= 0)
    return 'workflow run run_attempt is invalid';
  if (typeof run.path !== 'string' || run.path === '') return 'workflow run path is invalid';
  if (typeof run.event !== 'string' || run.event === '') return 'workflow run event is invalid';
  if (typeof run.head_branch !== 'string') return 'workflow run head_branch is invalid';
  if (!isSha(run.head_sha)) return 'workflow run head_sha is invalid';
  if (typeof run.status !== 'string' || run.status === '') return 'workflow run status is invalid';
  if (run.conclusion !== null && typeof run.conclusion !== 'string')
    return 'workflow run conclusion is invalid';
  if (!isRecord(run.repository) || typeof run.repository.full_name !== 'string') {
    return 'workflow run repository is invalid';
  }
  if (!isRecord(run.head_repository) || typeof run.head_repository.full_name !== 'string') {
    return 'workflow run head_repository is invalid';
  }
  return null;
}

function isCanonicalRun(run, workflowId) {
  return (
    run.workflow_id === workflowId &&
    run.path === CANONICAL_WORKFLOW_PATH &&
    run.event === 'push' &&
    run.head_branch === 'main' &&
    run.repository.full_name === CANONICAL_REPOSITORY &&
    run.head_repository.full_name === CANONICAL_REPOSITORY
  );
}

function validateJobShape(job) {
  if (!isRecord(job)) return 'workflow job is not an object';
  if (typeof job.name !== 'string' || job.name === '') return 'workflow job name is invalid';
  if (typeof job.status !== 'string' || job.status === '') return 'workflow job status is invalid';
  if (job.conclusion !== null && typeof job.conclusion !== 'string')
    return 'workflow job conclusion is invalid';
  if (job.started_at !== null && typeof job.started_at !== 'string')
    return 'workflow job started_at is invalid';
  if (!Array.isArray(job.steps)) return 'workflow job steps are invalid';
  for (const step of job.steps) {
    if (!isRecord(step)) return 'workflow job step is not an object';
    if (typeof step.name !== 'string') return 'workflow job step name is invalid';
    if (typeof step.status !== 'string' || step.status === '')
      return 'workflow job step status is invalid';
    if (step.conclusion !== null && typeof step.conclusion !== 'string') {
      return 'workflow job step conclusion is invalid';
    }
  }
  return null;
}

function jobStarted(job) {
  return job.started_at !== null || job.status === 'in_progress' || job.status === 'completed';
}

/**
 * Classifies one canonical run that carries its same-attempt jobs.
 * Returns 'green', 'red', 'ignored', or an error string.
 */
function classifyRun(run) {
  if (run.status !== 'completed') return 'ignored';
  if (run.conclusion === 'success') {
    if (!Array.isArray(run.jobs)) return 'successful run is missing its jobs';
    for (const requiredName of [VERDICT_JOB_NAME, DEPLOY_GATE_JOB_NAME]) {
      const matches = run.jobs.filter(job => isRecord(job) && job.name === requiredName);
      if (matches.length > 1) return `successful run has duplicate ${requiredName} jobs`;
      if (matches.length === 0) return 'ignored';
      const job = matches[0];
      if (job.status !== 'completed' || job.conclusion !== 'success') return 'ignored';
      const marker = job.steps.filter(
        step => isRecord(step) && step.name === ENFORCING_MARKER_STEP
      );
      if (marker.length !== 1) return 'ignored';
      if (marker[0].status !== 'completed' || marker[0].conclusion !== 'success') return 'ignored';
    }
    return 'green';
  }
  if (BLOCKING_CONCLUSIONS.has(run.conclusion)) return 'red';
  if (run.conclusion === 'cancelled') {
    if (!Array.isArray(run.jobs)) return 'cancelled run is missing its jobs';
    return run.jobs.some(job => isRecord(job) && jobStarted(job)) ? 'red' : 'ignored';
  }
  return 'ignored';
}

/**
 * Validates the shared evidence once so admission and latest decisions cannot
 * disagree. Returns an error decision, or the per-SHA classification index.
 */
function buildIndex(evidence) {
  if (!isRecord(evidence)) return { failure: error('evidence is not an object') };
  const { workflow, runs, runsComplete, firstParentChain } = evidence;
  if (!isRecord(workflow) || !Number.isSafeInteger(workflow.id) || workflow.id <= 0) {
    return { failure: error('canonical workflow id is invalid') };
  }
  if (workflow.path !== CANONICAL_WORKFLOW_PATH) {
    return { failure: error('canonical workflow path mismatch') };
  }
  if (runsComplete !== true) return { failure: error('workflow run list is incomplete') };
  if (!Array.isArray(runs)) return { failure: error('workflow runs are invalid') };
  if (!Array.isArray(firstParentChain) || firstParentChain.length === 0) {
    return { failure: error('first-parent chain is empty') };
  }
  const position = new Map();
  for (const [index, sha] of firstParentChain.entries()) {
    if (!isSha(sha)) return { failure: error('first-parent chain contains an invalid SHA') };
    if (position.has(sha)) return { failure: error('first-parent chain contains a duplicate SHA') };
    position.set(sha, index);
  }
  const seenRunIds = new Set();
  const greenBySha = new Map();
  const redPositions = [];
  for (const run of runs) {
    const shapeFailure = validateRunShape(run);
    if (shapeFailure) return { failure: error(shapeFailure) };
    if (seenRunIds.has(run.id))
      return { failure: error('workflow run list contains a duplicate run id') };
    seenRunIds.add(run.id);
    if (!isCanonicalRun(run, workflow.id)) continue;
    if (run.status === 'completed' && Array.isArray(run.jobs)) {
      for (const job of run.jobs) {
        const jobFailure = validateJobShape(job);
        if (jobFailure) return { failure: error(jobFailure) };
      }
    }
    const runPosition = position.get(run.head_sha);
    if (runPosition === undefined) continue;
    const classification = classifyRun(run);
    if (classification !== 'green' && classification !== 'red' && classification !== 'ignored') {
      return { failure: error(classification) };
    }
    if (classification === 'green') {
      const existing = greenBySha.get(run.head_sha);
      if (existing && existing.id !== run.id) {
        return { failure: error('multiple green runs for one SHA') };
      }
      greenBySha.set(run.head_sha, run);
    } else if (classification === 'red') {
      redPositions.push(runPosition);
    }
  }
  return { position, greenBySha, redPositions };
}

function decideWithIndex(index, sha, baselineSha) {
  const shaPosition = index.position.get(sha);
  if (shaPosition === undefined) return held('sha-not-on-main-first-parent-chain');
  if (baselineSha !== undefined && baselineSha !== null && baselineSha !== '') {
    if (!isSha(baselineSha)) return error('baseline SHA is invalid');
    const baselinePosition = index.position.get(baselineSha);
    if (baselinePosition === undefined)
      return error('baseline SHA is not on the first-parent chain');
    if (shaPosition > baselinePosition) return held('sha-older-than-deployed-baseline');
  }
  if (index.redPositions.some(redPosition => redPosition <= shaPosition)) {
    return held('newer-or-equal-main-run-is-red');
  }
  const green = index.greenBySha.get(sha);
  if (!green) return held('no-qualifying-green-run-for-sha');
  return admitted(sha, green.id, green.run_attempt);
}

/**
 * Pure admission decision. Evidence shape:
 * { workflow: {id, path}, runsComplete: true, firstParentChain: [newestSha, ...],
 *   runs: [{id, workflow_id, path, event, head_branch, head_sha, status, conclusion,
 *           run_attempt, repository: {full_name}, head_repository: {full_name},
 *           jobs?: [{name, status, conclusion, started_at, steps: [{name, status, conclusion}]}]}] }
 * Jobs are required on completed successful and cancelled canonical runs and
 * must come from that run's own attempt.
 */
export function decideAdmission(request) {
  if (!isRecord(request)) return error('admission request is not an object');
  const mode = deployGateMode(request.mode);
  if (mode === 'legacy') return { kind: 'legacy' };
  if (mode === 'hold') return held('deploy-gate-hold');
  if (mode === 'invalid') return held('deploy-gate-mode-invalid');
  if (!isSha(request.sha)) return error('candidate SHA is invalid');
  const index = buildIndex(request.evidence);
  if (index.failure) return index.failure;
  return decideWithIndex(index, request.sha, request.baselineSha);
}

export function decideLatestAdmitted(request) {
  if (!isRecord(request)) return error('admission request is not an object');
  const mode = deployGateMode(request.mode);
  if (mode === 'legacy') return { kind: 'legacy' };
  if (mode === 'hold') return held('deploy-gate-hold');
  if (mode === 'invalid') return held('deploy-gate-mode-invalid');
  const index = buildIndex(request.evidence);
  if (index.failure) return index.failure;
  for (const sha of request.evidence.firstParentChain) {
    const decision = decideWithIndex(index, sha, request.baselineSha);
    if (decision.kind === 'admitted') return decision;
    if (decision.kind === 'error') return decision;
  }
  return held('no-admitted-sha-on-main-first-parent-chain');
}

function boundedReason(value) {
  return String(value)
    .replaceAll(/[\r\n]+/g, ' ')
    .slice(0, 200);
}

async function fetchJson(fetchFn, url, token) {
  let response;
  try {
    response = await fetchFn(url, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      },
    });
  } catch {
    throw new Error('github-api-request-failed');
  }
  if (!isRecord(response) || typeof response.status !== 'number')
    throw new Error('github-api-response-invalid');
  if (response.status !== 200) throw new Error(`github-api-status-${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error('github-api-json-invalid');
  }
}

async function fetchAllPages(fetchFn, makeUrl, token, listKey, maxPages) {
  const items = [];
  let total = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const payload = await fetchJson(fetchFn, makeUrl(page), token);
    if (!isRecord(payload) || !Array.isArray(payload[listKey]))
      throw new Error('github-api-list-invalid');
    if (!Number.isSafeInteger(payload.total_count) || payload.total_count < 0) {
      throw new Error('github-api-total-count-invalid');
    }
    if (total === null) total = payload.total_count;
    if (payload.total_count !== total) throw new Error('github-api-total-count-changed');
    items.push(...payload[listKey]);
    if (items.length > total) throw new Error('github-api-list-exceeds-total-count');
    if (payload[listKey].length < 100) {
      if (items.length !== total) throw new Error('github-api-list-incomplete');
      return items;
    }
  }
  throw new Error('github-api-list-incomplete');
}

export function firstParentChainFromGit(cwd) {
  const raw = execFileSync('git', ['rev-list', '--first-parent', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const chain = raw
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  if (chain.length === 0 || chain.some(sha => !isSha(sha)))
    throw new Error('first-parent-chain-invalid');
  return chain;
}

/** Thin GitHub adapter. The token is only ever sent to api.github.com. */
export async function collectEvidence({
  fetchFn = globalThis.fetch,
  token,
  repository,
  firstParentChain,
  apiBase = 'https://api.github.com',
} = {}) {
  if (apiBase !== 'https://api.github.com') throw new Error('github-api-base-not-allowed');
  if (repository !== CANONICAL_REPOSITORY) throw new Error('repository-not-canonical');
  if (typeof token !== 'string' || token === '') throw new Error('github-token-missing');
  if (typeof fetchFn !== 'function') throw new Error('fetch-unavailable');
  const repoPath = `${apiBase}/repos/${CANONICAL_REPOSITORY}`;
  const workflow = await fetchJson(
    fetchFn,
    `${repoPath}/actions/workflows/${CANONICAL_WORKFLOW_FILE}`,
    token
  );
  if (
    !isRecord(workflow) ||
    !Number.isSafeInteger(workflow.id) ||
    workflow.path !== CANONICAL_WORKFLOW_PATH
  ) {
    throw new Error('canonical-workflow-lookup-invalid');
  }
  const runs = await fetchAllPages(
    fetchFn,
    page => `${repoPath}/actions/workflows/${workflow.id}/runs?per_page=100&page=${page}`,
    token,
    'workflow_runs',
    MAX_RUN_PAGES
  );
  for (const run of runs) {
    if (!isRecord(run) || run.status !== 'completed') continue;
    if (run.conclusion !== 'success' && run.conclusion !== 'cancelled') continue;
    if (!Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_attempt)) continue;
    run.jobs = await fetchAllPages(
      fetchFn,
      page =>
        `${repoPath}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
      token,
      'jobs',
      MAX_JOB_PAGES
    );
  }
  return {
    workflow: { id: workflow.id, path: workflow.path },
    runs,
    runsComplete: true,
    firstParentChain,
  };
}

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'require' && command !== 'latest') return null;
  const parsed = { command, sha: null, baselineSha: null };
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (value === undefined) return null;
    if (flag === '--sha' && parsed.sha === null) parsed.sha = value;
    else if (flag === '--baseline' && parsed.baselineSha === null) parsed.baselineSha = value;
    else return null;
  }
  if (command === 'require' && !isSha(parsed.sha)) return null;
  if (command === 'latest' && parsed.sha !== null) return null;
  if (parsed.baselineSha !== null && !isSha(parsed.baselineSha)) return null;
  return parsed;
}

async function main(argv, env, cwd) {
  const parsed = parseCliArgs(argv);
  if (!parsed) {
    process.stderr.write(
      'usage: deploy-candidate.mjs require --sha <40hex> [--baseline <40hex>] | latest [--baseline <40hex>]\n'
    );
    return 2;
  }
  const mode = env[DEPLOY_GATE_MODE_VARIABLE];
  if (deployGateMode(mode) === 'legacy') {
    process.stderr.write('held: deploy-gate-mode-legacy\n');
    return 1;
  }
  let decision;
  try {
    if (deployGateMode(mode) === 'enforce') {
      const evidence = await collectEvidence({
        token: env.GITHUB_TOKEN ?? env.GH_TOKEN,
        repository: env.GITHUB_REPOSITORY,
        firstParentChain: firstParentChainFromGit(cwd),
        apiBase: env.GITHUB_API_URL
          ? env.GITHUB_API_URL.replace(/\/$/, '')
          : 'https://api.github.com',
      });
      decision =
        parsed.command === 'require'
          ? decideAdmission({ mode, sha: parsed.sha, baselineSha: parsed.baselineSha, evidence })
          : decideLatestAdmitted({ mode, baselineSha: parsed.baselineSha, evidence });
    } else {
      decision =
        parsed.command === 'require'
          ? decideAdmission({ mode, sha: parsed.sha })
          : decideLatestAdmitted({ mode });
    }
  } catch (caught) {
    process.stderr.write(
      `error: ${boundedReason(caught instanceof Error ? caught.message : 'unknown')}\n`
    );
    return 2;
  }
  if (decision.kind === 'admitted') {
    process.stdout.write(`${decision.sha}\n`);
    return 0;
  }
  if (decision.kind === 'error') {
    process.stderr.write(`error: ${boundedReason(decision.reason)}\n`);
    return 2;
  }
  process.stderr.write(`held: ${boundedReason(decision.reason ?? decision.kind)}\n`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), process.env, process.cwd());
}
