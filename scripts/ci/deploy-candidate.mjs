import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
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
const MAX_REQUESTS = 100;
const CONCURRENCY = 4;
const MAX_WINDOWS = 3;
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
  let incomplete = !positive(run?.workflow_id);
  if (!incomplete && run.workflow_id !== workflowId) return false;
  for (const [actual, expected] of [
    [run?.path, CANONICAL_WORKFLOW_PATH],
    [run?.event, 'push'],
    [run?.head_branch, 'main'],
    [run?.repository?.full_name, CANONICAL_REPOSITORY],
    [run?.head_repository?.full_name, CANONICAL_REPOSITORY],
  ]) {
    if (typeof actual !== 'string' || !actual.trim()) incomplete = true;
    else if (actual !== expected) return false;
  }
  if (incomplete) throw new Error('incomplete-run-identity');
  return true;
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
      (job.runner_id != null && (!Number.isSafeInteger(job.runner_id) || job.runner_id < 0))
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
    job.status === 'in_progress' ||
    job.runner_id > 0 ||
    job.steps.some(
      step =>
        (step.started_at != null && step.conclusion !== 'skipped') ||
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
    if (!positions.has(row.head_sha)) throw new WindowChanged('run-outside-main-history');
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
    if (verdict === 'red')
      return { ...held('newer-or-equal-main-run-is-red'), sha: run.head_sha, runId: run.id };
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
      if (sha === target) {
        const runsAtTarget = groups.get(sha);
        if (runsAtTarget?.length === 1 && ACTIVE.has(runsAtTarget[0].status)) {
          return held('main-run-pending');
        }
        break;
      }
      if (sha === baseline) break;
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
  const size = key === 'jobs' ? 30 : 100;
  const width = key === 'jobs' ? CONCURRENCY : 1;
  const fetchPage = page => get(`${url}per_page=${size}&page=${page}`);
  const first = await fetchPage(1);
  const rows = pageRows(first, key);
  const total = first.total_count;
  if (rows.length !== Math.min(size, total)) throw new Error('github-api-list-incomplete');
  const pages = Math.ceil(total / size);
  for (let page = 2; page <= pages; page += width) {
    const count = Math.min(width, pages - page + 1);
    const batch = await Promise.all(Array.from({ length: count }, (_, i) => fetchPage(page + i)));
    for (const payload of batch) {
      const items = pageRows(payload, key);
      if (payload.total_count !== total) throw new Error('github-api-total-count-changed');
      if (items.length !== Math.min(size, total - rows.length))
        throw new Error('github-api-list-incomplete');
      rows.push(...items);
    }
  }
  return rows;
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

class WindowChanged extends Error {}

function checkRows(before, after, complete) {
  if (
    (complete && before.length !== after.length) ||
    before.some(
      row =>
        !after.some(
          other =>
            other.id === row.id &&
            other.run_attempt === row.run_attempt &&
            other.conclusion === row.conclusion &&
            (other.status === row.status || row.conclusion === null)
        )
    )
  )
    throw new WindowChanged('github-api-run-window-changed');
}

async function readWindow(get, workflow, chain, sha, baselineSha, verifyTip) {
  const url = `/actions/workflows/${workflow.id}/runs?branch=main&event=push&`;
  const positions = indexChain(chain);
  const readPrefix = async () => {
    const page = await get(`${url}per_page=100&page=1`);
    const rows = pageRows(page, 'workflow_runs');
    return {
      groups: groupRuns(workflow, positions, rows),
      truncated: rows.length < page.total_count,
    };
  };
  const { groups, truncated } = await readPrefix();
  const exact = async head => {
    const rows = await completeList(get, `${url}head_sha=${head}&`, 'workflow_runs');
    const bySha = groupRuns(workflow, positions, rows);
    if (bySha.size > 1 || (bySha.size && !bySha.has(head))) throw new Error('wrong-exact-sha');
    return bySha.get(head) ?? [];
  };
  const runs = [];
  const stop = Math.min(
    positions.get(sha) ?? chain.length - 1,
    positions.get(baselineSha) ?? chain.length - 1
  );
  const window = new Map();
  let decision;
  for (let i = 0; i <= stop && !decision;) {
    const count = truncated && i > 0 ? CONCURRENCY : 1;
    const heads = chain.slice(i, Math.min(i + count, stop + 1));
    const batch = truncated ? await Promise.all(heads.map(exact)) : null;
    for (const [index, head] of heads.entries()) {
      const prefix = groups.get(head) ?? [];
      const group = batch ? batch[index] : prefix;
      if (batch) checkRows(prefix, group, false);
      window.set(head, group);
      const red = group.find(run => BLOCKING_CONCLUSIONS.has(run.conclusion));
      if (red) {
        runs.push(red);
        return runs;
      }
      const candidate = sha === null || sha === head;
      for (const run of group) await hydrateRun(get, run, candidate);
      runs.push(...group);
      decision = decidePosition(group, candidate);
      if (decision) break;
    }
    i += heads.length;
  }

  // A queued run can fail while an older SHA's jobs load without moving main.
  if (decision?.kind === 'admitted') {
    if (truncated) {
      for (let i = 0; i < window.size; i += CONCURRENCY) {
        const heads = chain.slice(i, Math.min(i + CONCURRENCY, window.size));
        const batch = await Promise.all(heads.map(exact));
        for (const [index, head] of heads.entries())
          checkRows(window.get(head), batch[index], true);
      }
    }
    if (verifyTip) {
      const tip = await get('/git/ref/heads/main');
      if (!isSha(tip?.object?.sha)) throw new Error('invalid-main-tip');
      if (tip.object.sha !== chain[0]) throw new WindowChanged('main-tip-changed');
    }

    // Exact reads prove completeness, but their batches are not one snapshot.
    // The final main-push page must show every relevant run at decision time.
    const closing = await readPrefix();
    for (const [head, rows] of window) {
      const current = closing.groups.get(head) ?? [];
      if (closing.truncated && rows.some(row => !current.some(other => other.id === row.id))) {
        throw new Error('github-api-run-window-uncovered');
      }
      checkRows(rows, current, true);
    }
  }
  return runs;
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
  for (let attempt = 1; ; attempt++) {
    const chain = firstParentChain ?? firstParentChainFromGit(cwd, deadline);
    try {
      const runs = await readWindow(
        get,
        workflow,
        chain,
        sha,
        baselineSha,
        firstParentChain === undefined
      );
      remaining(deadline);
      return {
        workflow,
        firstParentChain: chain,
        runs,
        runsComplete: true,
        forSha: sha,
        forBaseline: baselineSha,
      };
    } catch (caught) {
      if (attempt >= MAX_WINDOWS || !(caught instanceof WindowChanged)) throw caught;
    }
  }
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

// Only entry points can turn a hold into a no-op. A recheck can follow real writes.
function entryDecision(decision, parsed, evidence, triggerSha) {
  if (decision.kind === 'error') return decision;
  const cutoff = Date.now() - 120 * 60_000;
  for (const run of evidence?.runs ?? []) {
    if (!ACTIVE.has(run.status)) continue;
    const started = Date.parse(run.run_started_at);
    if (!Number.isFinite(started)) return error('invalid-pending-run-age');
    if (started < cutoff) return error('verdict-pending-too-long');
  }
  if (
    decision.kind === 'admitted' &&
    (parsed.command !== 'latest' || decision.sha !== parsed.baselineSha)
  )
    return decision;
  if (decision.reason === 'newer-or-equal-main-run-is-red') return decision;
  if (decision.reason === 'deploy-gate-hold') return { ...decision, sha: parsed.sha ?? triggerSha };
  if (!evidence || decision.reason === 'sha-not-on-main-first-parent-chain')
    return error('entry-evidence-invalid');
  const sha = parsed.sha ?? evidence.firstParentChain[0];
  const matching = evidence.runs.filter(run => run.head_sha === sha);
  if (matching.length === 0 && decision.kind === 'admitted') {
    return {
      kind: 'held',
      reason: 'no-new-admitted-commit',
      sha: decision.sha,
      runId: decision.runId,
    };
  }
  if (matching.length !== 1) return error('entry-run-missing-or-ambiguous');
  const [run] = matching;
  const reason = ACTIVE.has(run.status)
    ? 'verdict-pending'
    : decision.kind === 'admitted'
      ? 'no-new-admitted-commit'
      : decision.reason;
  return { kind: 'held', reason, sha, runId: run.id };
}

function reportHold(decision, summary) {
  const { sha, reason, runId } = decision;
  if (!isSha(sha)) throw new Error('invalid-blocking-commit');
  const actions = 'https://github.com/' + CANONICAL_REPOSITORY + '/actions';
  const link = runId
    ? actions + '/runs/' + runId
    : actions + '/workflows/ci.yml?query=branch%3Amain+event%3Apush+sha%3A' + sha;
  appendFileSync(
    summary,
    'Deploy **held**: `' +
      reason +
      '` · `' +
      sha +
      '` · [CI ' +
      (runId ? 'run' : 'runs for commit') +
      '](' +
      link +
      ')\n'
  );
  process.stdout.write(JSON.stringify(decision) + '\n');
}

async function main(argv, env, cwd) {
  const entry = argv[0] === '--entry';
  const parsed = parseCliArgs(entry ? argv.slice(1) : argv);
  if (!parsed) {
    process.stderr.write(
      'usage: deploy-candidate.mjs [--entry] require --sha <40hex> [--baseline <40hex>] | latest [--baseline <40hex>]\n'
    );
    return 2;
  }
  const mode = env[DEPLOY_GATE_MODE_VARIABLE];
  if (deployGateMode(mode) === 'legacy') {
    process.stderr.write('held: deploy-gate-mode-legacy\n');
    return 1;
  }
  let decision;
  let evidence;
  try {
    if (deployGateMode(mode) === 'enforce') {
      const deadline = performance.now() + DEADLINE_MS;
      evidence = await collectEvidence({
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
    if (entry) {
      decision = entryDecision(decision, parsed, evidence, env.GITHUB_SHA);
      if (decision.kind === 'held') reportHold(decision, env.GITHUB_STEP_SUMMARY);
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
