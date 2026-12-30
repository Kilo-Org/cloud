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
export const MAX_REST_REQUESTS = 120;
export const MAX_GRAPHQL_REQUESTS = 40;
export const MAX_GRAPHQL_POINTS = 120;
export const MAX_POSITIONS = 301;
export const GRAPHQL_PAGE_SIZE = 50;
const CONCURRENCY = 4;
const JOB_PAGE_SIZE = 30;
const GRAPHQL_CONCURRENCY = 2;
const MAX_WINDOWS = 3;
const DEADLINE_MS = 45_000;
const NODE_ID_PATTERN = /^[A-Za-z0-9_+=/-]{1,256}$/;
const GITHUB_ACTIONS_APP_ID = 15368;

function isNodeId(value) {
  return typeof value === 'string' && NODE_ID_PATTERN.test(value);
}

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

function jobPage(run, page) {
  return `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=${JOB_PAGE_SIZE}&page=${page}`;
}

// Only an attempt's jobs require a complete, stable list.
// Never require a stable total across the repository's entire push history.
async function completeJobs(get, run) {
  const size = JOB_PAGE_SIZE;
  const fetchPage = page => get(jobPage(run, page));
  const first = await fetchPage(1);
  const rows = pageRows(first, 'jobs');
  const total = first.total_count;
  if (rows.length !== Math.min(size, total)) throw new Error('github-api-list-incomplete');
  const pages = Math.ceil(total / size);
  for (let page = 2; page <= pages; page += CONCURRENCY) {
    const count = Math.min(CONCURRENCY, pages - page + 1);
    const batch = await Promise.all(Array.from({ length: count }, (_, i) => fetchPage(page + i)));
    for (const payload of batch) {
      const items = pageRows(payload, 'jobs');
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

async function hydrateRun(get, run, candidate, zeroCheckRunIds = new Set()) {
  if (!candidate && run.conclusion === 'success' && run.run_attempt === 1) return;
  const path = `/actions/runs/${run.id}/attempts/`;
  while (true) {
    if (run.conclusion === 'success' || run.conclusion === 'cancelled') {
      if (run.conclusion === 'cancelled' && run.run_attempt === 1 && zeroCheckRunIds.has(run.id)) {
        run.jobs = [];
      } else {
        run.jobs = await completeJobs(get, run);
      }
    }
    if (run.run_attempt === 1 || classifyAttempt(run) !== 'ignored') return;
    const previous = await get(`${path}${run.run_attempt - 1}`);
    validatePrevious(run, previous);
    run.previous = previous;
    run = previous;
  }
}

class WindowChanged extends Error {}
class LookupError extends Error {}

const CHECK_COUNTS_QUERY = `query($ids:[ID!]!){rateLimit{cost} nodes(ids:$ids){... on CheckSuite{
 id commit{oid} workflowRun{id runAttempt} checkRuns(first:1,filterBy:{checkType:ALL}){totalCount}
}}}`;

const SUCCESS_COUNTS_QUERY = `query($ids:[ID!]!){rateLimit{cost} nodes(ids:$ids){... on CheckSuite{
 id commit{oid} workflowRun{id runAttempt}
 checkRuns(first:1,filterBy:{checkType:ALL,checkName:"${VERDICT_JOB_NAME}",conclusions:[SUCCESS]}){totalCount}
}}}`;

const TIP_QUERY = `query { rateLimit { cost } repository(owner:"Kilo-Org",name:"cloud") {
  ref(qualifiedName:"refs/heads/main"){target{oid}}
}}`;

function closingQuery(shas) {
  return `query { rateLimit { cost } repository(owner:"Kilo-Org",name:"cloud") {
    ref(qualifiedName:"refs/heads/main"){target{oid}}
    ${shas.map((sha, i) => `c${i}:object(oid:"${sha}"){... on Commit {...Evidence}}`).join('\n')}
  }} fragment Evidence on Commit {
    oid checkSuites(first:100,filterBy:{appId:${GITHUB_ACTIONS_APP_ID}}){ totalCount pageInfo{hasNextPage endCursor} nodes{
      id branch{name} status conclusion workflowRun{id event runAttempt workflow{id}}
    }}
  }`;
}

function validVerdict(status, conclusion) {
  return status === 'COMPLETED'
    ? typeof conclusion === 'string' && conclusion.length > 0
    : ACTIVE.has(status.toLowerCase()) || status === 'QUEUED'
      ? conclusion === null
      : false;
}

function verdictOf(status, conclusion) {
  const upperStatus = typeof status === 'string' ? status.toUpperCase() : '';
  const upperConclusion =
    conclusion === null || conclusion === undefined
      ? null
      : typeof conclusion === 'string'
        ? conclusion.toUpperCase()
        : '';
  if (!validVerdict(upperStatus, upperConclusion)) {
    throw new Error('github-graphql-verdict-invalid');
  }
  return { status: upperStatus, conclusion: upperConclusion };
}

async function discoverRuns(get, workflow, positions, bound) {
  const groups = new Map();
  const ids = new Set();
  let total = null;
  for (let page = 1; ; page++) {
    const payload = await get(
      `/actions/workflows/${workflow.id}/runs?branch=main&event=push&per_page=100&page=${page}`
    );
    const rows = pageRows(payload, 'workflow_runs');
    if (total === null) total = payload.total_count;
    else if (payload.total_count !== total)
      throw new WindowChanged('github-api-run-window-changed');
    let crossed = false;
    for (const row of rows) {
      if (!isCanonicalRun(row, workflow.id)) continue;
      validateRun(row);
      const position = positions.get(row.head_sha);
      if (position === undefined) throw new WindowChanged('run-outside-main-history');
      if (ids.has(row.id)) throw new WindowChanged('github-api-run-window-changed');
      ids.add(row.id);
      if (!groups.has(row.head_sha)) groups.set(row.head_sha, []);
      groups.get(row.head_sha).push(row);
      if (position > bound) crossed = true;
    }
    if (crossed || rows.length < 100 || page * 100 >= total) break;
  }
  return groups;
}

async function zeroCheckRunIds(post, candidates, query = CHECK_COUNTS_QUERY) {
  const zero = new Set();
  for (let offset = 0; offset < candidates.length; offset += 100) {
    const sample = candidates.slice(offset, offset + 100);
    for (const run of sample) {
      if (!isNodeId(run.node_id) || !isNodeId(run.check_suite_node_id)) {
        throw new LookupError('missing-run-node-identity');
      }
    }
    const data = await post(query, {
      ids: sample.map(run => run.check_suite_node_id),
    });
    if (!Array.isArray(data?.nodes) || data.nodes.length !== sample.length) {
      throw new LookupError('github-graphql-check-counts-incomplete');
    }
    for (const [index, run] of sample.entries()) {
      const suite = data.nodes[index];
      const identityMatches =
        suite?.id === run.check_suite_node_id &&
        suite?.commit?.oid === run.head_sha &&
        suite?.workflowRun?.id === run.node_id;
      if (identityMatches && suite?.workflowRun?.runAttempt !== run.run_attempt) {
        throw new WindowChanged('github-api-run-window-changed');
      }
      if (!identityMatches || suite?.workflowRun?.runAttempt !== run.run_attempt) {
        throw new LookupError('github-graphql-check-counts-mismatch');
      }
      const count = suite?.checkRuns?.totalCount;
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new LookupError('github-graphql-check-counts-incomplete');
      }
      if (count === 0) zero.add(run.id);
    }
  }
  return zero;
}

function singleSuccess(group) {
  return group?.length === 1 && group[0].run_attempt === 1 && group[0].conclusion === 'success';
}

// A zero can only withhold admission. Read every earlier position through REST
// if any older success could qualify, even if the earlier count said zero.
async function successHints(post, groups, chain, start, bound) {
  const candidates = [];
  let required = 0;
  for (let i = start; i <= bound; i++) {
    const group = groups.get(chain[i]);
    if (!group) continue;
    if (group.some(run => BLOCKING_CONCLUSIONS.has(run.conclusion))) break;
    if (singleSuccess(group)) candidates.push(group[0]);
    else if (group.some(run => run.conclusion === 'success')) required = candidates.length;
  }
  const hints = new Map();
  if (!candidates.length) return hints;
  let zeros;
  try {
    zeros = await zeroCheckRunIds(post, candidates, SUCCESS_COUNTS_QUERY);
  } catch (error) {
    if (!(error instanceof LookupError || error instanceof WindowChanged)) throw error;
    return hints;
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    const id = candidates[i].id;
    if (zeros.has(id)) hints.set(id, i < required ? 'verify' : 'skip');
    else required = Math.max(required, i);
  }
  return hints;
}

// Start a later run only after charging every page of the current one.
// Longer lists resume ordinary pagination without competing for the budget.
function prefetchJobs(get, candidates, signal) {
  const pages = new Map();
  function start(index, page) {
    const path = jobPage(candidates[index], page);
    const pending = get(path, signal).then(
      body => {
        if (
          page === 1 &&
          !signal.aborted &&
          Number.isSafeInteger(body?.total_count) &&
          body.total_count <= 2 * JOB_PAGE_SIZE
        ) {
          if (body.total_count > JOB_PAGE_SIZE) start(index, 2);
          if (index + 1 < candidates.length) start(index + 1, 1);
        }
        return { body };
      },
      error => ({ error })
    );
    pages.set(path, pending);
  }
  start(0, 1);
  return async path => {
    const pending = pages.get(path);
    if (!pending) return get(path);
    const result = await pending;
    if (result.error) throw result.error;
    return result.body;
  };
}

function compareSuites(sha, nodes, workflow, groupedWindow) {
  const expected = new Map();
  for (const run of groupedWindow.get(sha) ?? []) {
    if (!isNodeId(run.node_id) || !isNodeId(run.check_suite_node_id)) {
      throw new Error('missing-run-node-identity');
    }
    if (expected.has(run.node_id)) throw new Error('duplicate-run-id');
    expected.set(run.node_id, run);
  }
  for (const suite of nodes) {
    if (!isNodeId(suite?.id)) throw new Error('github-graphql-suite-invalid');
    const run = suite?.workflowRun;
    if (
      !isRecord(run) ||
      !isNodeId(run?.id) ||
      !isNodeId(run?.workflow?.id) ||
      typeof run?.event !== 'string'
    ) {
      throw new Error('github-graphql-suite-invalid');
    }
    if (run.workflow.id !== workflow.node_id || run.event !== 'push') continue;
    if (typeof suite?.branch?.name !== 'string' || !suite.branch.name) {
      throw new Error('github-graphql-suite-invalid');
    }
    if (suite.branch.name !== 'main') continue;
    const rest = expected.get(run.id);
    if (
      !rest ||
      rest.head_sha !== sha ||
      suite.id !== rest.check_suite_node_id ||
      run.runAttempt !== rest.run_attempt
    ) {
      throw new WindowChanged('github-api-run-window-changed');
    }
    const restVerdict = verdictOf(rest.status, rest.conclusion);
    const graphVerdict = verdictOf(suite.status, suite.conclusion);
    const restCompleted = restVerdict.status === 'COMPLETED';
    const graphCompleted = graphVerdict.status === 'COMPLETED';
    if (restCompleted !== graphCompleted) throw new WindowChanged('github-api-run-window-changed');
    if (restCompleted && restVerdict.conclusion !== graphVerdict.conclusion) {
      throw new WindowChanged('github-api-run-window-changed');
    }
    expected.delete(run.id);
  }
  if (expected.size !== 0) throw new WindowChanged('github-api-run-window-changed');
}

function checkRef(repository, chainTip) {
  const tip = repository?.ref?.target?.oid;
  if (!isSha(tip)) throw new Error('github-graphql-ref-invalid');
  if (tip !== chainTip) throw new WindowChanged('main-tip-changed');
}

function suitePageQuery(sha) {
  return `query($cursor:String) { rateLimit { cost } repository(owner:"Kilo-Org",name:"cloud") {
    ref(qualifiedName:"refs/heads/main"){target{oid}}
    c0:object(oid:"${sha}"){... on Commit {
      oid checkSuites(first:100, after:$cursor, filterBy:{appId:${GITHUB_ACTIONS_APP_ID}}){ totalCount pageInfo{hasNextPage endCursor} nodes{
        id branch{name} status conclusion workflowRun{id event runAttempt workflow{id}}
      }}
    }}
  }}`;
}

export async function collectSuiteNodes(post, sha, commit, chainTip) {
  const suites = commit?.checkSuites;
  if (!Array.isArray(suites?.nodes) || typeof suites?.pageInfo?.hasNextPage !== 'boolean') {
    throw new Error('github-graphql-suites-incomplete');
  }
  const nodes = [...suites.nodes];
  const total = suites.totalCount;
  if (!Number.isSafeInteger(total) || total < nodes.length) {
    throw new Error('github-graphql-suites-incomplete');
  }
  let hasNextPage = suites.pageInfo.hasNextPage;
  let cursor = suites.pageInfo.endCursor;
  while (hasNextPage) {
    if (typeof cursor !== 'string' || !cursor) {
      throw new Error('github-graphql-suites-incomplete');
    }
    const next = await post(suitePageQuery(sha), { cursor });
    if (chainTip !== null) checkRef(next?.repository, chainTip);
    const follow = next?.repository?.c0;
    if (follow?.oid !== sha) throw new Error('github-graphql-commit-invalid');
    const followSuites = follow?.checkSuites;
    if (
      !Array.isArray(followSuites?.nodes) ||
      typeof followSuites?.pageInfo?.hasNextPage !== 'boolean'
    ) {
      throw new Error('github-graphql-suites-incomplete');
    }
    if (!Number.isSafeInteger(followSuites.totalCount)) {
      throw new Error('github-graphql-suites-incomplete');
    }
    if (followSuites.totalCount !== total) throw new WindowChanged('github-api-run-window-changed');
    nodes.push(...followSuites.nodes);
    hasNextPage = followSuites.pageInfo.hasNextPage;
    cursor = followSuites.pageInfo.endCursor;
  }
  if (nodes.length !== total) throw new Error('github-graphql-suites-incomplete');
  if (new Set(nodes.map(node => node?.id)).size !== total) {
    throw new Error('github-graphql-suites-incomplete');
  }
  return nodes;
}

async function comparePage(post, data, page, chainTip, workflow, groupedWindow) {
  checkRef(data?.repository, chainTip);
  for (const [index, sha] of page.entries()) {
    const commit = data.repository['c' + index];
    if (commit?.oid !== sha) throw new Error('github-graphql-commit-invalid');
    const nodes = await collectSuiteNodes(post, sha, commit, chainTip);
    compareSuites(sha, nodes, workflow, groupedWindow);
  }
}

const RECHECK_QUERY = `query($ids:[ID!]!){rateLimit{cost} repository(owner:"Kilo-Org",name:"cloud"){
  ref(qualifiedName:"refs/heads/main"){target{oid}}} nodes(ids:$ids){
  ... on WorkflowRun{id runAttempt event workflow{id} checkSuite{id status conclusion commit{oid}}}}}`;

export const readerGraphqlQueries = {
  closing: shas => closingQuery(shas),
  suitePage: sha => suitePageQuery(sha),
  checkCounts: CHECK_COUNTS_QUERY,
  successCounts: SUCCESS_COUNTS_QUERY,
  recheck: RECHECK_QUERY,
  tip: TIP_QUERY,
};

async function recheckRuns(post, expected, workflow, chainTip) {
  const ids = [...expected.keys()];
  for (let offset = 0; offset < ids.length; offset += 100) {
    const chunk = ids.slice(offset, offset + 100);
    const data = await post(RECHECK_QUERY, { ids: chunk });
    checkRef(data?.repository, chainTip);
    if (!Array.isArray(data?.nodes)) throw new Error('github-graphql-recheck-invalid');
    const byId = new Map();
    for (const node of data.nodes) {
      if (!isRecord(node) || !isNodeId(node?.id) || byId.has(node.id)) {
        throw new Error('github-graphql-recheck-invalid');
      }
      byId.set(node.id, node);
    }
    for (const id of chunk) {
      const run = expected.get(id);
      const node = byId.get(id);
      if (!node) throw new Error('github-graphql-recheck-invalid');
      const suite = node.checkSuite;
      if (
        !isRecord(suite) ||
        !isNodeId(suite?.id) ||
        !isRecord(suite?.commit) ||
        !isSha(suite?.commit?.oid)
      ) {
        throw new Error('github-graphql-recheck-invalid');
      }
      if (
        suite.commit.oid !== run.head_sha ||
        suite.id !== run.check_suite_node_id ||
        node.event !== 'push' ||
        node.workflow?.id !== workflow.node_id ||
        node.runAttempt !== run.run_attempt
      ) {
        throw new WindowChanged('github-api-run-window-changed');
      }
      const restVerdict = verdictOf(run.status, run.conclusion);
      const nodeVerdict = verdictOf(suite.status, suite.conclusion);
      const restCompleted = restVerdict.status === 'COMPLETED';
      const nodeCompleted = nodeVerdict.status === 'COMPLETED';
      if (restCompleted !== nodeCompleted) throw new WindowChanged('github-api-run-window-changed');
      if (restCompleted && restVerdict.conclusion !== nodeVerdict.conclusion) {
        throw new WindowChanged('github-api-run-window-changed');
      }
    }
  }
}

async function readWindow(get, post, workflow, chain, sha, baselineSha) {
  const positions = indexChain(chain);
  const requested = [];
  if (sha !== null && positions.has(sha)) requested.push(positions.get(sha));
  if (baselineSha !== null && positions.has(baselineSha))
    requested.push(positions.get(baselineSha));
  const wanted = requested.length ? Math.min(...requested) : Number.POSITIVE_INFINITY;
  const bound = Math.min(wanted, MAX_POSITIONS - 1, chain.length - 1);
  const groups = await discoverRuns(get, workflow, positions, bound);
  const zeroChecks = new Set();
  let checkedThrough = -1;
  const runs = [];
  const groupedWindow = new Map();
  let hints;
  let prefetchedThrough = -1;
  let fetchJobs = get;
  let decision;
  let readAhead;
  try {
    for (let i = 0; i <= bound && !decision; i++) {
      const head = chain[i];
      const group = groups.get(head) ?? [];
      groupedWindow.set(head, group);
      const candidate = sha === null || sha === head;
      const red = group.find(run => BLOCKING_CONCLUSIONS.has(run.conclusion));
      if (red) {
        runs.push(red);
        decision = { ...held('newer-or-equal-main-run-is-red'), sha: head, runId: red.id };
      } else {
        const firstCancelled = run => run.conclusion === 'cancelled' && run.run_attempt === 1;
        if (i > checkedThrough && group.some(firstCancelled)) {
          const batch = [...group];
          for (checkedThrough = i; checkedThrough < bound; checkedThrough++) {
            const next = groups.get(chain[checkedThrough + 1]) ?? [];
            const canSettle = run =>
              BLOCKING_CONCLUSIONS.has(run.conclusion) ||
              (sha === null && run.conclusion === 'success');
            if (next.some(canSettle)) break;
            batch.push(...next);
          }
          for (const id of await zeroCheckRunIds(post, batch.filter(firstCancelled)))
            zeroChecks.add(id);
        }
        if (i > prefetchedThrough && hints?.get(group[0]?.id) === 'verify') {
          const batch = [group[0]];
          while (batch.length < CONCURRENCY && i + batch.length <= bound) {
            const next = groups.get(chain[i + batch.length]);
            if (!singleSuccess(next)) break;
            batch.push(next[0]);
            if (!hints.has(next[0].id)) break;
          }
          if (batch.length > 1) {
            readAhead ??= new AbortController();
            fetchJobs = prefetchJobs(get, batch, readAhead.signal);
            prefetchedThrough = i + batch.length - 1;
          }
        }
        for (const run of group) {
          if (hints?.get(run.id) === 'skip') run.jobs = [];
          else
            await hydrateRun(i <= prefetchedThrough ? fetchJobs : get, run, candidate, zeroChecks);
        }
        runs.push(...group);
        decision = decidePosition(group, candidate);
        // The first success often qualifies. Avoid a lookup until it does not.
        if (
          sha === null &&
          !decision &&
          !hints &&
          group.some(run => run.conclusion === 'success')
        ) {
          hints = await successHints(post, groups, chain, i + 1, bound);
        }
      }
    }
  } finally {
    readAhead?.abort();
  }
  if (!decision && bound === MAX_POSITIONS - 1 && wanted > bound && chain.length > MAX_POSITIONS) {
    throw new Error('deploy-window-exhausted');
  }
  if (decision?.reason === 'newer-or-equal-main-run-is-red') {
    return { runs, coveredPositions: groupedWindow.size };
  }
  const windowShas = [...groupedWindow.keys()];
  const pages = [];
  for (let offset = 0; offset < windowShas.length; offset += GRAPHQL_PAGE_SIZE) {
    pages.push(windowShas.slice(offset, offset + GRAPHQL_PAGE_SIZE));
  }
  for (let offset = 0; offset < pages.length; offset += GRAPHQL_CONCURRENCY) {
    const settled = await Promise.allSettled(
      pages.slice(offset, offset + GRAPHQL_CONCURRENCY).map(async page => {
        const data = await post(closingQuery(page), {});
        await comparePage(post, data, page, chain[0], workflow, groupedWindow);
      })
    );
    const failed = settled.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  const recheck = new Map();
  for (const group of groupedWindow.values()) {
    for (const run of group) {
      if (!isNodeId(run.node_id) || !isNodeId(run.check_suite_node_id)) {
        throw new Error('missing-run-node-identity');
      }
      recheck.set(run.node_id, run);
    }
  }
  if (recheck.size) await recheckRuns(post, recheck, workflow, chain[0]);
  const tipData = await post(TIP_QUERY, {});
  const tip = tipData?.repository?.ref?.target?.oid;
  if (!isSha(tip)) throw new Error('github-graphql-ref-invalid');
  if (tip !== chain[0]) throw new WindowChanged('main-tip-changed');
  return { runs, coveredPositions: windowShas.length };
}

// A workflow list is ordered by run creation, not first-parent position.
// Discovery pages through the candidate or baseline; the admission cut is
// established after candidate hydration and every window position is then
// compared against complete post-cut GraphQL suite membership.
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
  const counts = {
    restRequests: 0,
    graphqlRequests: 0,
    graphqlPoints: 0,
    restarts: 0,
    coveredPositions: 0,
    peakConcurrency: 0,
  };
  let inFlight = 0;
  const tracked = async fn => {
    inFlight++;
    counts.peakConcurrency = Math.max(counts.peakConcurrency, inFlight);
    try {
      return await fn();
    } finally {
      inFlight--;
    }
  };
  const get = async (path, readAhead) => {
    remaining(deadline);
    if (counts.restRequests >= MAX_REST_REQUESTS) throw new Error('github-api-request-limit');
    counts.restRequests++;
    const requestSignal = readAhead ? AbortSignal.any([signal, readAhead]) : signal;
    return tracked(() =>
      fetchJson(fetchFn, `${apiBase}/repos/${CANONICAL_REPOSITORY}${path}`, token, requestSignal)
    );
  };
  const post = async (query, variables) => {
    remaining(deadline);
    if (counts.graphqlPoints >= MAX_GRAPHQL_POINTS) throw new Error('github-graphql-points-limit');
    if (++counts.graphqlRequests > MAX_GRAPHQL_REQUESTS) {
      throw new Error('github-graphql-request-limit');
    }
    const data = await tracked(async () => {
      let response;
      try {
        response = await fetchFn(`${apiBase}/graphql`, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'x-github-api-version': '2022-11-28',
          },
          body: JSON.stringify({ query, variables }),
        });
      } catch {
        remaining(deadline);
        throw new LookupError('github-api-request-failed');
      }
      if (!isRecord(response) || typeof response.status !== 'number') {
        throw new LookupError('github-api-response-invalid');
      }
      if (response.status !== 200) throw new LookupError(`github-api-status-${response.status}`);
      let payload;
      try {
        payload = await response.json();
      } catch {
        remaining(deadline);
        throw new LookupError('github-api-json-invalid');
      }
      if (!isRecord(payload)) throw new LookupError('github-graphql-response-invalid');
      if (payload.errors !== undefined) {
        if (!Array.isArray(payload.errors)) throw new LookupError('github-graphql-errors');
        if (payload.errors.length) throw new LookupError('github-graphql-errors');
      }
      if (!isRecord(payload.data)) throw new LookupError('github-graphql-response-invalid');
      return payload.data;
    });
    const cost = data?.rateLimit?.cost;
    if (!positive(cost)) throw new LookupError('github-graphql-cost-invalid');
    counts.graphqlPoints += cost;
    if (counts.graphqlPoints > MAX_GRAPHQL_POINTS) throw new Error('github-graphql-points-limit');
    return data;
  };
  const workflow = await get(`/actions/workflows/${CANONICAL_WORKFLOW_FILE}`);
  validateWorkflow(workflow);
  if (!isNodeId(workflow.node_id)) throw new Error('canonical-workflow-node-invalid');
  for (let attempt = 1; ; attempt++) {
    const chain = firstParentChain ?? firstParentChainFromGit(cwd, deadline);
    try {
      const { runs, coveredPositions } = await readWindow(
        get,
        post,
        workflow,
        chain,
        sha,
        baselineSha
      );
      remaining(deadline);
      counts.coveredPositions = coveredPositions;
      counts.restarts = attempt - 1;
      return {
        workflow,
        firstParentChain: chain,
        runs,
        runsComplete: true,
        forSha: sha,
        forBaseline: baselineSha,
        counts: { ...counts },
        budgets: {
          restRequests: counts.restRequests,
          graphqlRequests: counts.graphqlRequests,
          graphqlPoints: counts.graphqlPoints,
        },
      };
    } catch (caught) {
      if (caught instanceof Error) {
        caught.counts = { ...counts, restarts: attempt - 1 };
      }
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
