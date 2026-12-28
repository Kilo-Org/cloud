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
const ACTIVE = new Set(['requested', 'waiting', 'pending', 'queued', 'in_progress']);
const COMPLETED = new Set([
  ...BLOCKING_CONCLUSIONS,
  'success',
  'cancelled',
  'skipped',
  'neutral',
  'action_required',
  'stale',
]);
const MAX_REQUESTS = 32;
const DEADLINE_MS = 45_000;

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

function isCanonicalRun(run, workflowId) {
  return (
    run?.workflow_id === workflowId &&
    run.path === CANONICAL_WORKFLOW_PATH &&
    run.event === 'push' &&
    run.head_branch === 'main' &&
    run.repository?.full_name === CANONICAL_REPOSITORY &&
    run.head_repository?.full_name === CANONICAL_REPOSITORY
  );
}

function validateStatus(row) {
  if (
    row?.status === 'completed'
      ? !COMPLETED.has(row.conclusion)
      : !ACTIVE.has(row?.status) || row.conclusion !== null
  ) {
    throw new Error('inconsistent-status-or-conclusion');
  }
}

function positive(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validateRun(run) {
  if (!positive(run.id) || !positive(run.run_attempt) || !isSha(run.head_sha)) {
    throw new Error('invalid-workflow-run');
  }
  validateStatus(run);
}

function validateJobs(run) {
  if (!Array.isArray(run.jobs)) throw new Error('missing-jobs');
  const ids = new Set();
  for (const job of run.jobs) {
    if (
      !positive(job?.id) ||
      ids.has(job.id) ||
      job.run_id !== run.id ||
      job.run_attempt !== run.run_attempt ||
      job.head_sha !== run.head_sha
    ) {
      throw new Error('inconsistent-job-identity');
    }
    ids.add(job.id);
    validateStatus(job);
    if (
      !job.name ||
      typeof job.name !== 'string' ||
      !Array.isArray(job.steps) ||
      (job.started_at !== null && typeof job.started_at !== 'string')
    ) {
      throw new Error('invalid-job');
    }
    for (const step of job.steps) {
      if (typeof step?.name !== 'string') throw new Error('invalid-job-step');
      validateStatus(step);
    }
  }
}

function jobStarted(job) {
  return (
    job.started_at !== null ||
    job.steps.some(
      step =>
        step.started_at != null ||
        step.status === 'in_progress' ||
        (step.status === 'completed' && step.conclusion !== 'skipped')
    )
  );
}

function classifyAttempt(run) {
  if (BLOCKING_CONCLUSIONS.has(run.conclusion)) return 'red';
  if (run.conclusion === 'cancelled') {
    validateJobs(run);
    return run.jobs.some(jobStarted) ? 'red' : 'ignored';
  }
  if (run.conclusion !== 'success') return 'ignored';
  validateJobs(run);
  for (const name of [VERDICT_JOB_NAME, DEPLOY_GATE_JOB_NAME]) {
    const matches = run.jobs.filter(job => job.name === name);
    if (matches.length > 1) throw new Error('duplicate-verdict-job');
    if (matches[0]?.conclusion !== 'success') return 'ignored';
    const markers = matches[0].steps.filter(step => step.name === ENFORCING_MARKER_STEP);
    if (markers.length !== 1 || markers[0].conclusion !== 'success') return 'ignored';
  }
  return 'green';
}

function validatePrevious(current, previous) {
  if (
    !isCanonicalRun(previous, current.workflow_id) ||
    previous.id !== current.id ||
    previous.run_attempt !== current.run_attempt - 1 ||
    previous.head_sha !== current.head_sha ||
    previous.status !== 'completed'
  )
    throw new Error('invalid-previous-attempt');
  validateRun(previous);
}

// An earlier green can clear a red in that run, but only the current attempt
// can authorize a deploy. Independent run IDs never clear each other's reds.
function classifyRun(run) {
  const current = classifyAttempt(run);
  if (current !== 'ignored') return current;
  while (run.run_attempt > 1) {
    validatePrevious(run, run.previous);
    run = run.previous;
    const prior = classifyAttempt(run);
    if (prior !== 'ignored') return prior === 'red' ? 'red' : 'ignored';
  }
  return 'ignored';
}

function validateWorkflow(workflow) {
  if (!positive(workflow?.id) || workflow.path !== CANONICAL_WORKFLOW_PATH) {
    throw new Error('canonical-workflow-lookup-invalid');
  }
}

function indexChain(chain) {
  if (!Array.isArray(chain) || !chain.length) throw new Error('first-parent-chain-empty');
  const positions = new Map();
  for (const [index, sha] of chain.entries()) {
    if (!isSha(sha) || positions.has(sha)) throw new Error('first-parent-chain-invalid');
    positions.set(sha, index);
  }
  return positions;
}

function groupRuns(workflow, positions, rows) {
  const groups = new Map();
  const ids = new Set();
  for (const row of rows) {
    if (!isCanonicalRun(row, workflow.id)) continue;
    validateRun(row);
    if (!positions.has(row.head_sha)) throw new Error('run-outside-main-history');
    if (ids.has(row.id)) throw new Error('duplicate-run-id');
    ids.add(row.id);
    if (!groups.has(row.head_sha)) groups.set(row.head_sha, []);
    groups.get(row.head_sha).push(row);
  }
  return groups;
}

function decidePosition(runs, candidate) {
  let green;
  for (const run of runs) {
    // A first-attempt success on a newer SHA cannot block an exact request.
    if (!candidate && run.conclusion === 'success' && run.run_attempt === 1) continue;
    const verdict = classifyRun(run);
    if (verdict === 'red') return held('newer-or-equal-main-run-is-red');
    if (candidate && verdict === 'green') {
      if (green) throw new Error('multiple-green-runs-for-one-sha');
      green = admitted(run.head_sha, run.id, run.run_attempt);
    }
  }
  return green;
}

function decide(request, target) {
  if (!isRecord(request)) return error('admission request is not an object');
  const mode = deployGateMode(request.mode);
  if (mode === 'legacy') return { kind: 'legacy' };
  if (mode === 'hold') return held('deploy-gate-hold');
  if (mode === 'invalid') return held('deploy-gate-mode-invalid');
  if (target !== null && !isSha(target)) return error('candidate SHA is invalid');
  try {
    const { workflow, firstParentChain, runsComplete, runs, forSha, forBaseline } =
      request.evidence;
    validateWorkflow(workflow);
    if (!Array.isArray(runs) || runsComplete !== true) return error('incomplete-evidence');
    if (
      forSha !== undefined &&
      (forSha !== target || forBaseline !== (request.baselineSha ?? null))
    ) {
      return error('wrong-evidence-window');
    }
    const positions = indexChain(firstParentChain);
    const groups = groupRuns(workflow, positions, runs);
    const baseline = request.baselineSha;
    if (baseline != null && !positions.has(baseline)) return error('invalid-baseline');
    if (target !== null && !positions.has(target))
      return held('sha-not-on-main-first-parent-chain');
    for (const sha of firstParentChain) {
      const decision = decidePosition(groups.get(sha) ?? [], target === null || target === sha);
      if (decision) return decision;
      if (sha === target || sha === baseline) break;
    }
    return held('no-admitted-sha-on-main-first-parent-chain');
  } catch (caught) {
    return error(caught.message);
  }
}

export function decideAdmission(request) {
  return decide(request, request?.sha ?? '');
}

export function decideLatestAdmitted(request) {
  return decide(request, null);
}

function boundedReason(value) {
  return String(value)
    .replaceAll(/[\r\n]+/g, ' ')
    .slice(0, 200);
}

function remaining(deadline) {
  const ms = Math.ceil(deadline - performance.now());
  if (ms <= 0) throw new Error('decision-deadline-exceeded');
  return ms;
}

async function fetchJson(fetchFn, url, token, signal) {
  let response;
  try {
    response = await fetchFn(url, {
      redirect: 'error',
      signal,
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

function pageRows(payload, key) {
  const rows = payload?.[key];
  if (
    !Array.isArray(rows) ||
    rows.length > 100 ||
    !Number.isSafeInteger(payload.total_count) ||
    payload.total_count < rows.length
  )
    throw new Error('github-api-list-invalid');
  if (rows.length === 0 && payload.total_count !== 0) throw new Error('github-api-list-incomplete');
  return rows;
}

// Only an attempt's jobs or one exact SHA require a complete, stable list.
// Never require a stable total across the repository's entire push history.
async function completeList(get, url, key) {
  const rows = [];
  let total;
  for (let page = 1; ; page++) {
    const payload = await get(`${url}per_page=100&page=${page}`);
    const batch = pageRows(payload, key);
    total ??= payload.total_count;
    if (payload.total_count !== total) throw new Error('github-api-total-count-changed');
    rows.push(...batch);
    if (rows.length === total) return rows;
    if (batch.length < 100 || rows.length > total) throw new Error('github-api-list-incomplete');
  }
}

export function firstParentChainFromGit(cwd, deadline = performance.now() + DEADLINE_MS) {
  const git = args =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: remaining(deadline),
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  // Fetch only the public main ref. Never switch the trusted reader checkout.
  git([
    'fetch',
    '--no-tags',
    '--filter=blob:none',
    `https://github.com/${CANONICAL_REPOSITORY}.git`,
    'refs/heads/main',
  ]);
  const chain = git(['rev-list', '--first-parent', 'FETCH_HEAD']).split('\n');
  if (!chain.includes(git(['rev-parse', 'HEAD']))) throw new Error('trusted-head-not-on-main');
  return chain;
}

async function hydrateRun(get, run, candidate) {
  if (!candidate && run.conclusion === 'success' && run.run_attempt === 1) return;
  const path = `/actions/runs/${run.id}/attempts/`;
  while (true) {
    if (run.conclusion === 'success' || run.conclusion === 'cancelled') {
      run.jobs = await completeList(get, `${path}${run.run_attempt}/jobs?`, 'jobs');
    }
    if (run.run_attempt === 1 || classifyAttempt(run) !== 'ignored') return;
    const previous = await get(`${path}${run.run_attempt - 1}`);
    validatePrevious(run, previous);
    run.previous = previous;
    run = previous;
  }
}

// A workflow list is ordered by run creation, not first-parent position.
// When truncated, prove every relevant position (including gaps and same-SHA
// siblings) with narrow searches instead of guessing where older pages start.
export async function collectEvidence({
  fetchFn = globalThis.fetch,
  token,
  repository,
  firstParentChain,
  cwd = process.cwd(),
  apiBase = 'https://api.github.com',
  sha = null,
  baselineSha = null,
  deadline = performance.now() + DEADLINE_MS,
} = {}) {
  if (apiBase !== 'https://api.github.com') throw new Error('github-api-base-not-allowed');
  if (repository !== CANONICAL_REPOSITORY) throw new Error('repository-not-canonical');
  if (typeof token !== 'string' || token === '') throw new Error('github-token-missing');
  const signal = AbortSignal.timeout(remaining(deadline));
  let requests = 0;
  const get = async path => {
    remaining(deadline);
    if (++requests > MAX_REQUESTS) throw new Error('github-api-request-limit');
    return fetchJson(fetchFn, `${apiBase}/repos/${CANONICAL_REPOSITORY}${path}`, token, signal);
  };
  const workflow = await get(`/actions/workflows/${CANONICAL_WORKFLOW_FILE}`);
  validateWorkflow(workflow);
  const url = `/actions/workflows/${workflow.id}/runs?branch=main&event=push&`;
  const chain = firstParentChain ?? firstParentChainFromGit(cwd, deadline);
  const page = await get(`${url}per_page=100&page=1`);
  const rows = pageRows(page, 'workflow_runs');
  const positions = indexChain(chain);
  const groups = groupRuns(workflow, positions, rows);
  const truncated = rows.length < page.total_count;
  const runs = [];
  for (const head of chain) {
    let group = groups.get(head) ?? [];
    if (truncated) {
      const exact = await completeList(get, `${url}head_sha=${head}&`, 'workflow_runs');
      const bySha = groupRuns(workflow, positions, exact);
      const confirmed = bySha.get(head) ?? [];
      if (
        bySha.size > (confirmed.length ? 1 : 0) ||
        group.some(
          row =>
            !confirmed.some(
              other =>
                other.id === row.id &&
                other.run_attempt === row.run_attempt &&
                other.status === row.status &&
                other.conclusion === row.conclusion
            )
        )
      ) {
        throw new Error('github-api-run-window-changed');
      }
      group = confirmed;
    }
    // A definitive failure settles this position without consulting sibling jobs.
    const red = group.find(run => BLOCKING_CONCLUSIONS.has(run.conclusion));
    if (red) {
      runs.push(red);
      break;
    }
    const candidate = sha === null || sha === head;
    for (const run of group) await hydrateRun(get, run, candidate);
    runs.push(...group);
    if (decidePosition(group, candidate) || head === sha || head === baselineSha) break;
  }
  if (firstParentChain === undefined) {
    const tip = await get('/git/ref/heads/main');
    if (tip?.object?.sha !== chain[0]) throw new Error('main-tip-changed');
  }
  remaining(deadline);
  return {
    workflow,
    firstParentChain: chain,
    runs,
    runsComplete: true,
    forSha: sha,
    forBaseline: baselineSha,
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
      const deadline = performance.now() + DEADLINE_MS;
      const evidence = await collectEvidence({
        token: env.GITHUB_TOKEN ?? env.GH_TOKEN,
        repository: env.GITHUB_REPOSITORY,
        cwd,
        deadline,
        sha: parsed.sha,
        baselineSha: parsed.baselineSha,
        apiBase: env.GITHUB_API_URL
          ? env.GITHUB_API_URL.replace(/\/$/, '')
          : 'https://api.github.com',
      });
      decision =
        parsed.command === 'require'
          ? decideAdmission({ mode, sha: parsed.sha, baselineSha: parsed.baselineSha, evidence })
          : decideLatestAdmitted({ mode, baselineSha: parsed.baselineSha, evidence });
      remaining(deadline);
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
