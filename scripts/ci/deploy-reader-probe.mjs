import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CANONICAL_REPOSITORY,
  CANONICAL_WORKFLOW_PATH,
  collectEvidence,
  collectSuiteNodes,
  decideAdmission,
  decideLatestAdmitted,
  firstParentChainFromGit,
  isSha,
} from './deploy-candidate.mjs';

const api = 'https://api.github.com';
const repo = `${api}/repos/${CANONICAL_REPOSITORY}`;
const elapsed = start => Math.round(performance.now() - start) / 1000;
const positive = n => Number.isSafeInteger(n) && n > 0;
const nodeId = id => typeof id === 'string' && /^[A-Za-z0-9_+=/-]{1,256}$/.test(id);
class ProbeError extends Error {}

function check(ok, code) {
  if (!ok) throw new ProbeError(code);
}

function reason(error) {
  return error instanceof ProbeError ? error.message : 'unavailable-or-invalid-response';
}

function rate(headers, resource) {
  const values = {};
  for (const field of ['limit', 'remaining', 'reset']) {
    const value = headers.get('x-ratelimit-' + field);
    check(
      /^\d+$/.test(value) && Number.isSafeInteger(Number(value)),
      'missing-rate-limit-' + field
    );
    values[field] = Number(value);
  }
  check(
    headers.get('x-ratelimit-resource') === resource &&
      positive(values.limit) &&
      positive(values.reset) &&
      values.remaining <= values.limit,
    'invalid-rate-limit'
  );
  return values;
}

// Split the five minutes and 60 GraphQL calls across the two independent job tokens.
export function client(
  token,
  report,
  control,
  fetchFn = fetch,
  now = performance.now.bind(performance)
) {
  const deadline = now() + (control ? 40_000 : 260_000);
  const limits = { core: control ? 0 : 400, graphql: control ? 2 : 58 };
  const counts = (report.requests = { core: 0, graphql: 0 });
  report.rates = {};
  report.timings = {};
  async function request(url, label, query, record, signal) {
    const key = query ? 'graphql' : 'core';
    check(query ? url === api + '/graphql' : url.startsWith(repo + '/'), 'unexpected-api-origin');
    check(counts[key] < limits[key], key + '-request-limit');
    const remaining = Math.ceil(deadline - now());
    check(remaining > 0, 'probe-deadline');
    const timeout = AbortSignal.timeout(Math.min(remaining, 15_000));
    const start = performance.now();
    const timings = (report.timings[label] ??= []);
    counts[key]++;
    try {
      const response = await fetchFn(url, {
        method: query ? 'POST' : 'GET',
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          authorization: 'Bearer ' + token,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
          'x-github-api-version': '2022-11-28',
        },
        body: query && JSON.stringify(query),
      });
      if (record) record.http = response.status;
      check(response.status === 200, 'http-' + response.status);
      const snapshot = rate(response.headers, key);
      const rates = (report.rates[key] ??= { first: snapshot });
      rates.last = snapshot;
      const body = await response.json();
      if (!query) return body;
      if (Number.isSafeInteger(body?.data?.rateLimit?.cost)) record.cost = body.data.rateLimit.cost;
      if (body?.errors !== undefined) {
        check(Array.isArray(body.errors), 'invalid-graphql-errors');
        if (body.errors.length) {
          record.errors = [
            ...new Set(
              body.errors.map(e =>
                [
                  'FORBIDDEN',
                  'INSUFFICIENT_SCOPES',
                  'NOT_FOUND',
                  'RATE_LIMITED',
                  'UNAUTHORIZED',
                  'INTERNAL',
                  'UNPROCESSABLE',
                  'MAX_NODE_LIMIT_EXCEEDED',
                ].includes(e?.type)
                  ? e.type
                  : 'OTHER'
              )
            ),
          ];
          throw new ProbeError('graphql-' + record.errors.join('-'));
        }
      }
      check(positive(record.cost), 'missing-query-cost');
      return body.data;
    } catch (error) {
      if (now() >= deadline) throw new ProbeError('probe-deadline');
      if (timeout.aborted || signal?.aborted) throw new ProbeError('request-timeout');
      if (error instanceof ProbeError) throw error;
      throw new ProbeError('network-or-json-error');
    } finally {
      const seconds = elapsed(start);
      timings.push(seconds);
      if (record) record.seconds = seconds;
    }
  }
  return {
    deadline,
    rest: (path, label, signal) => request(repo + path, label, undefined, undefined, signal),
    graph: (query, variables, record, signal) =>
      request(api + '/graphql', 'graphql', { query, variables }, record, signal),
  };
}

function endpoint(url) {
  const path = new URL(url);
  if (path.pathname.endsWith('/jobs')) return 'attemptJobs';
  if (path.pathname.endsWith('/runs'))
    return path.searchParams.has('head_sha') ? 'exactRuns' : 'prefix';
  if (path.pathname.includes('/attempts/')) return 'priorAttempt';
  if (path.pathname.endsWith('/ci.yml')) return 'workflow';
  if (path.pathname.endsWith('/git/ref/heads/main')) return 'tip';
  throw new ProbeError('reader-endpoint-changed');
}

export function walkExtent(back, chain, baseline, decision) {
  const actualBaselineDistance = chain.indexOf(baseline);
  const stoppedAt = decision.sha
    ? chain.indexOf(decision.sha)
    : decision.reason === 'no-admitted-sha-on-main-first-parent-chain'
      ? actualBaselineDistance
      : null;
  const reachedBaseline = actualBaselineDistance >= 0 && stoppedAt === actualBaselineDistance;
  return {
    actualBaselineDistance: actualBaselineDistance < 0 ? null : actualBaselineDistance,
    stoppedAt: stoppedAt < 0 ? null : stoppedAt,
    reachedBaseline,
    measurement: reachedBaseline
      ? `MEASURED at ${stoppedAt} (requested ${back})`
      : `NOT MEASURED at ${back}`,
    projectedWithOneActiveAndRestSuperseded: reachedBaseline
      ? undefined
      : 4 + 2 * (back + 1) + 9 + (back - 1),
  };
}

export function projectRequests(rows, back) {
  const previous = rows.findLast(row => row.reachedBaseline);
  if (previous) return Math.ceil((previous.rest * (back + 1)) / (previous.stoppedAt + 1));
}

export function readerFailureReason(error, failure) {
  if (failure) return failure;
  const message = error instanceof Error ? error.message : '';
  return /^[A-Za-z0-9_-]+$/.test(message) ? message : 'reader-failed';
}

export async function integrated(http, rows, back, chain, ordinary, exact, firstParentChain) {
  const row = {
    back,
    mode: exact ? 'exact' : 'latest',
    rest: 0,
    graphql: 0,
    graphqlPoints: 0,
    byEndpoint: {},
    admittedDistance: null,
    ordinarySuccessDistance: null,
    restarts: 0,
    coveredPositions: null,
  };
  rows.push(row);
  const start = performance.now();
  let failure;
  try {
    const evidence = await collectEvidence({
      token: process.env.GITHUB_TOKEN,
      repository: CANONICAL_REPOSITORY,
      deadline: start + 45_000,
      ...(firstParentChain ? { firstParentChain } : {}),
      ...(exact ? { sha: chain[back] } : { baselineSha: chain[back] }),
      fetchFn: async (url, options) => {
        try {
          if (url === api + '/graphql') {
            row.graphql++;
            row.byEndpoint.graphql = (row.byEndpoint.graphql ?? 0) + 1;
            const body = JSON.parse(options.body);
            const record = {};
            const data = await http.graph(body.query, body.variables, record, options.signal);
            row.graphqlPoints += record.cost ?? 0;
            return { status: 200, json: async () => ({ data }) };
          }
          const name = endpoint(url);
          check(url.startsWith(repo + '/'), 'unexpected-reader-url');
          row.rest++;
          row.byEndpoint[name] = (row.byEndpoint[name] ?? 0) + 1;
          const body = await http.rest(
            url.slice(repo.length),
            `${exact ? 'exact' : 'latest'}-${back}-${name}`,
            options.signal
          );
          return { status: 200, json: async () => body };
        } catch (error) {
          failure = reason(error);
          throw error;
        }
      },
    });
    row.rest = evidence.counts.restRequests;
    row.graphql = evidence.counts.graphqlRequests;
    row.graphqlPoints = evidence.counts.graphqlPoints;
    row.restarts = evidence.counts.restarts;
    row.coveredPositions = evidence.counts.coveredPositions;
    const decision = exact
      ? decideAdmission({ mode: 'enforce', sha: chain[back], evidence })
      : decideLatestAdmitted({ mode: 'enforce', baselineSha: chain[back], evidence });
    row.result = decision.kind;
    if (decision.kind === 'admitted')
      row.admittedDistance = evidence.firstParentChain.indexOf(decision.sha);
    else row.reason = decision.reason;
    const extentDecision =
      decision.reason === 'main-run-pending' ? { ...decision, sha: chain[back] } : decision;
    Object.assign(row, walkExtent(back, evidence.firstParentChain, chain[back], extentDecision));
    const distance = evidence.firstParentChain.findIndex(sha => ordinary.has(sha));
    if (distance >= 0) row.ordinarySuccessDistance = distance;
  } catch (error) {
    row.result = 'error';
    if (error.counts) {
      row.rest = error.counts.restRequests;
      row.graphql = error.counts.graphqlRequests;
      row.graphqlPoints = error.counts.graphqlPoints;
      row.restarts = error.counts.restarts;
      row.coveredPositions = error.counts.coveredPositions;
    }
    row.reason = readerFailureReason(error, failure);
  } finally {
    row.seconds = elapsed(start);
    row.over45s = row.seconds > 45;
    if (row.result === 'error') Object.assign(row, walkExtent(back, [], chain[back], row));
    if (!exact && !row.reachedBaseline) row.linearProjection = projectRequests(rows, back);
  }
}

function list(body, key, limit) {
  check(
    Number.isSafeInteger(body?.total_count) &&
      body.total_count >= 0 &&
      Array.isArray(body[key]) &&
      body[key].length <= limit &&
      body[key].length <= body.total_count,
    'invalid-rest-page'
  );
  return body[key];
}

function validateRun(run, workflow) {
  check(
    run?.workflow_id === workflow.id &&
      run.path === CANONICAL_WORKFLOW_PATH &&
      run.event === 'push' &&
      run.head_branch === 'main' &&
      run.repository?.full_name === CANONICAL_REPOSITORY &&
      run.head_repository?.full_name === CANONICAL_REPOSITORY &&
      isSha(run.head_sha) &&
      positive(run.id) &&
      positive(run.run_attempt) &&
      nodeId(run.node_id) &&
      nodeId(run.check_suite_node_id) &&
      typeof run.status === 'string' &&
      (run.conclusion === null || typeof run.conclusion === 'string'),
    'invalid-ci-run'
  );
}

async function discovery(http, chain) {
  const workflow = await http.rest('/actions/workflows/ci.yml', 'workflow');
  check(
    positive(workflow?.id) && nodeId(workflow.node_id) && workflow.path === CANONICAL_WORKFLOW_PATH,
    'invalid-workflow'
  );
  const path = `/actions/workflows/${workflow.id}/runs?branch=main&event=push&per_page=100`;
  const byId = new Map();
  const positions = new Map(chain.map((sha, i) => [sha, i]));
  for (let page = 1; page <= 10; page++) {
    const body = await http.rest(path + '&page=' + page, 'discovery');
    const rows = list(body, 'workflow_runs', 100);
    check(
      rows.length === Math.min(100, body.total_count - (page - 1) * 100),
      'incomplete-discovery'
    );
    let crossed = false;
    for (const run of rows) {
      validateRun(run, workflow);
      const position = positions.get(run.head_sha);
      check(position !== undefined, 'main-changed-during-discovery');
      check(!byId.has(run.node_id), 'unstable-rest-pagination');
      byId.set(run.node_id, run);
      if (position >= 301) crossed = true;
    }
    if (crossed || page * 100 >= body.total_count)
      return { workflow, runs: [...byId.values()], path };
  }
  throw new ProbeError('discovery-window-incomplete');
}

// https://api.github.com/apps/github-actions
const githubActionsAppId = 15368;

function commitWindow(shas) {
  const positions = new Set(shas);
  check(
    shas.length > 0 && shas.length <= 301 && positions.size === shas.length && shas.every(isSha),
    'invalid-commit-window'
  );
  return positions;
}

export function closingQuery(shas) {
  commitWindow(shas);
  return `query { rateLimit { cost } repository(owner:"Kilo-Org",name:"cloud") {
    ref(qualifiedName:"refs/heads/main"){target{oid}}
    ${shas.map((sha, i) => `c${i}:object(oid:"${sha}"){... on Commit {...Evidence}}`).join('\n')}
  }} fragment Evidence on Commit {
    oid checkSuites(first:100,filterBy:{appId:${githubActionsAppId}}){ totalCount pageInfo{hasNextPage endCursor} nodes{
      id branch{name} status conclusion workflowRun{id event runAttempt workflow{id}}
    }}
  }`;
}

export function compare(data, shas, workflow, runs, requireTip = true) {
  const repository = data?.repository;
  check(isSha(repository?.ref?.target?.oid), 'inaccessible-main-ref');
  if (requireTip) check(repository.ref.target.oid === shas[0], 'main-tip-changed');
  const positions = commitWindow(shas);
  const expected = new Map(
    runs.filter(run => positions.has(run.head_sha)).map(run => [run.node_id, run])
  );
  let gaps = 0,
    cancelled = 0,
    activeChanges = 0,
    matches = 0;
  for (const [i, sha] of shas.entries()) {
    const commit = repository['c' + i];
    check(commit?.oid === sha, 'inaccessible-commit');
    const suites = commit.checkSuites;
    check(
      Array.isArray(suites?.nodes) &&
        suites.pageInfo?.hasNextPage === false &&
        suites.totalCount === suites.nodes.length,
      'inaccessible-or-incomplete-check-suites'
    );
    let found = false;
    for (const suite of suites.nodes) {
      check(nodeId(suite?.id), 'invalid-suite-id');
      const run = suite.workflowRun;
      check(run, 'inaccessible-workflow-run');
      check(
        nodeId(run.workflow?.id) && nodeId(run.id) && typeof run.event === 'string',
        'incomplete-graphql-identity'
      );
      if (run.workflow.id !== workflow.node_id || run.event !== 'push') continue;
      check(suite.branch?.name, 'inaccessible-branch');
      if (suite.branch.name !== 'main') continue;
      const rest = expected.get(run.id);
      check(
        rest &&
          rest.head_sha === sha &&
          suite.id === rest.check_suite_node_id &&
          run.runAttempt === rest.run_attempt,
        'rest-graphql-membership-mismatch'
      );
      const status = rest.status.toUpperCase();
      const conclusion = rest.conclusion === null ? null : rest.conclusion.toUpperCase();
      for (const [state, verdict] of [
        [status, conclusion],
        [suite.status, suite.conclusion],
      ]) {
        check(
          state === 'COMPLETED'
            ? typeof verdict === 'string' && verdict.length > 0
            : ['QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED'].includes(state) &&
                verdict === null,
          'invalid-verdict'
        );
      }
      if (status === 'COMPLETED' && suite.status === 'COMPLETED')
        check(suite.conclusion === conclusion, 'rest-graphql-verdict-mismatch');
      else if (status !== suite.status) activeChanges++;
      expected.delete(run.id);
      found = true;
      matches++;
      if (rest.conclusion === 'cancelled') cancelled++;
    }
    if (!found) gaps++;
  }
  check(expected.size === 0, 'missing-graphql-run');
  return { matches, gaps, cancelled, activeChanges };
}

const checkQuery = `query($ids:[ID!]!){rateLimit{cost} nodes(ids:$ids){... on CheckSuite{
 id commit{oid} workflowRun{id runAttempt} checkRuns(first:1,filterBy:{checkType:ALL}){totalCount}
}}}`;

export function checkCounts(data, sample) {
  check(
    sample.length > 0 && Array.isArray(data?.nodes) && data.nodes.length === sample.length,
    'incomplete-check-counts'
  );
  return sample.map((run, i) => {
    const suite = data.nodes[i];
    check(
      suite?.id === run.check_suite_node_id &&
        suite.commit?.oid === run.head_sha &&
        suite.workflowRun?.id === run.node_id &&
        suite.workflowRun.runAttempt === run.run_attempt,
      'inaccessible-or-mismatched-suite'
    );
    const count = suite.checkRuns?.totalCount;
    check(Number.isSafeInteger(count) && count >= 0, 'inaccessible-check-runs');
    return count;
  });
}

async function measure(row, fn) {
  try {
    Object.assign(row, await fn());
    row.complete = true;
  } catch (error) {
    row.complete = false;
    row.error = reason(error);
  }
}

const tipQuery = `query { rateLimit { cost } repository(owner:"Kilo-Org",name:"cloud") {
  ref(qualifiedName:"refs/heads/main"){target{oid}}
}}`;

export const probeGraphqlQueries = {
  closing: shas => closingQuery(shas),
  checkCounts: checkQuery,
  tip: tipQuery,
};

export async function closure(http, shas, found, paged) {
  const start = performance.now();
  const calls = [];
  const row = {
    size: shas.length,
    form: paged ? 'paged' : 'single',
    matches: 0,
    gaps: 0,
    cancelled: 0,
    activeChanges: 0,
    tipMoved: false,
  };
  if (shas.length === 0 || shas.length > 301) {
    return {
      ...row,
      calls,
      complete: false,
      error: 'invalid-commit-window',
      requests: 0,
      cost: null,
      seconds: elapsed(start),
    };
  }
  const pageSize = paged ? 50 : 301;
  const requiredPages = Math.ceil(shas.length / pageSize);
  const seen = new Set();
  let completedPages = 0;
  const query = async (text, call) => {
    const data = await http.graph(text, {}, call);
    const tip = data?.repository?.ref?.target?.oid;
    check(isSha(tip), 'inaccessible-main-ref');
    call.tipMoved = tip !== shas[0];
    row.tipMoved ||= call.tipMoved;
    return data;
  };
  for (let offset = 0; offset < shas.length; offset += pageSize) {
    const page = shas.slice(offset, offset + pageSize);
    const call = { offset, positions: page.length };
    calls.push(call);
    await measure(call, async () => {
      for (const sha of page) {
        check(!seen.has(sha), 'invalid-commit-window');
        seen.add(sha);
      }
      const data = await query(closingQuery(page), call);
      call.returnedPositions = Object.keys(data.repository).filter(key =>
        /^c\d+$/.test(key)
      ).length;
      check(call.returnedPositions === page.length, 'incomplete-page');
      call.requests = 1;
      const post = async (text, variables) => {
        const record = {};
        call.requests++;
        try {
          const follow = await http.graph(text, variables, record);
          const tipOid = follow?.repository?.ref?.target?.oid;
          check(isSha(tipOid), 'inaccessible-main-ref');
          call.tipMoved ||= tipOid !== shas[0];
          row.tipMoved ||= call.tipMoved;
          return follow;
        } finally {
          call.cost = (call.cost ?? 0) + (record.cost ?? 0);
        }
      };
      try {
        for (const [index, sha] of page.entries()) {
          const commit = data.repository['c' + index];
          if (commit?.checkSuites?.pageInfo?.hasNextPage) {
            const nodes = await collectSuiteNodes(post, sha, commit, null);
            commit.checkSuites = {
              nodes,
              totalCount: nodes.length,
              pageInfo: { hasNextPage: false, endCursor: null },
            };
          }
        }
      } catch (error) {
        if (error instanceof ProbeError) throw error;
        throw new ProbeError(readerFailureReason(error));
      }
      const counts = compare(data, page, found.workflow, found.runs, false);
      for (const field of Object.keys(counts)) row[field] += counts[field];
    });
    if (!call.complete) break;
    completedPages++;
  }
  const tip = { refetch: true };
  if (paged) {
    calls.push(tip);
    await measure(tip, async () => {
      await query(tipQuery, tip);
    });
  }
  row.seconds = elapsed(start);
  row.requests = calls.reduce(
    (sum, call) => sum + (call.seconds !== undefined ? (call.requests ?? 1) : 0),
    0
  );
  row.cost = calls.every(c => c.cost !== undefined)
    ? calls.reduce((sum, c) => sum + c.cost, 0)
    : null;
  row.complete = completedPages === requiredPages && (!paged || tip.complete);
  row.calls = calls;
  return row;
}

async function permissions(http, sample) {
  const result = { suites: {}, checks: {} };
  const shas = sample.map(r => r.head_sha);
  await measure(result.suites, async () => {
    const data = await http.graph(closingQuery(shas), {}, result.suites);
    for (const [i, run] of sample.entries()) {
      const node = data.repository?.['c' + i];
      const suites = node?.checkSuites;
      check(
        node?.oid === run.head_sha &&
          Array.isArray(suites?.nodes) &&
          suites.nodes.length === suites.totalCount &&
          suites.pageInfo?.hasNextPage === false &&
          suites.nodes.some(
            s => s?.id === run.check_suite_node_id && s.workflowRun?.id === run.node_id
          ),
        'inaccessible-check-suites'
      );
    }
    return { present: sample.length };
  });
  await measure(result.checks, async () => ({
    counts: checkCounts(
      await http.graph(checkQuery, { ids: sample.map(r => r.check_suite_node_id) }, result.checks),
      sample
    ),
  }));
  return result;
}

export async function cancellations(http, report, discovery) {
  const body = await http.rest(discovery.path + '&status=cancelled', 'cancelledRuns');
  const candidates = list(body, 'workflow_runs', 100).filter(r => r.run_attempt === 1);
  report.cancellations.eligible = candidates.length;
  for (const run of candidates) {
    validateRun(run, discovery.workflow);
    check(run.conclusion === 'cancelled', 'unexpected-cancellation');
  }
  check(candidates.length, 'missing-cancellation-samples');
  const counts = checkCounts(
    await http.graph(
      checkQuery,
      { ids: candidates.map(r => r.check_suite_node_id) },
      report.cancellations
    ),
    candidates
  );
  const samples = (report.cancellations.samples = []);
  const selected = new Set([counts.indexOf(0), counts.findIndex(n => n > 0), ...counts.keys()]);
  for (const i of selected) {
    if (i < 0) continue;
    const run = candidates[i];
    const sample = { jobs: null, checks: counts[i], started: null };
    samples.push(sample);
    const path = `/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=30&page=`;
    const ids = new Set();
    let started = false,
      total;
    for (let page = 1; ; page++) {
      const body = await http.rest(path + page, 'cancelledAttemptJobs');
      const jobs = list(body, 'jobs', 30);
      total ??= body.total_count;
      check(
        body.total_count === total && jobs.length === Math.min(30, total - ids.size),
        'incomplete-jobs'
      );
      for (const job of jobs) {
        check(
          job?.run_id === run.id &&
            job.run_attempt === run.run_attempt &&
            job.head_sha === run.head_sha &&
            positive(job.id) &&
            !ids.has(job.id) &&
            Array.isArray(job.steps),
          'invalid-attempt-job'
        );
        ids.add(job.id);
        if (
          job.status === 'in_progress' ||
          job.runner_id > 0 ||
          job.steps.some(
            s =>
              s.status === 'in_progress' ||
              (s.conclusion !== 'skipped' && (s.started_at != null || s.status === 'completed'))
          )
        )
          started = true;
      }
      if (ids.size === total) break;
    }
    sample.jobs = total;
    sample.started = started;
    if (samples.length === 12 || (samples.some(s => s.started) && samples.some(s => !s.started)))
      break;
  }
  check(
    samples.length > 0 && samples.every(s => s.jobs === s.checks),
    'cancelled-job-count-mismatch'
  );
  check(
    samples.some(s => s.started) && samples.some(s => !s.started),
    'missing-started-or-unstarted-cancellation'
  );
  return {};
}

export async function discoverMain(http, report, readChain = firstParentChainFromGit) {
  report.initialGitSeconds = 0;
  report.discoveryRestarts = 0;
  for (;;) {
    const start = performance.now();
    const chain = readChain(process.cwd(), Math.min(http.deadline, start + 45_000));
    report.initialGitSeconds += elapsed(start);
    check(chain.length >= 301, 'short-main-history');
    try {
      return { chain, found: await discovery(http, chain) };
    } catch (error) {
      if (
        report.discoveryRestarts ||
        !['main-changed-during-discovery', 'unstable-rest-pagination'].includes(reason(error))
      )
        throw error;
      report.discoveryRestarts++;
    }
  }
}

async function runMain(http, report) {
  const { chain, found } = await discoverMain(http, report);
  const ordinary = new Set(found.runs.filter(r => r.conclusion === 'success').map(r => r.head_sha));
  const newest = chain.findIndex(sha => ordinary.has(sha));
  report.newestOrdinarySuccessAtDiscovery = newest < 0 ? null : newest;
  const sample = [];
  for (const run of found.runs) {
    if (sample.some(s => s.head_sha === run.head_sha)) continue;
    const { head_sha, node_id, check_suite_node_id, run_attempt } = run;
    sample.push({ head_sha, node_id, check_suite_node_id, run_attempt });
    if (sample.length === 3) break;
  }
  check(sample.length === 3, 'too-few-control-samples');
  report.access = await permissions(http, sample);
  const access = report.access.suites.complete && report.access.checks.complete;
  appendFileSync(process.env.GITHUB_OUTPUT, `sample=${JSON.stringify({ sample, access })}\n`);
  report.closures = [];
  for (const size of [141, 301])
    report.closures.push(await closure(http, chain.slice(0, size), found, true));
  report.closuresWithMovedTip = report.closures.filter(row => row.tipMoved).length;
  report.closuresWithActiveChanges = report.closures.filter(row => row.activeChanges > 0).length;
  report.cancellations = {};
  await measure(report.cancellations, () => cancellations(http, report, found));
  report.exact = [];
  for (const back of [20, 60, 140])
    await integrated(http, report.exact, back, chain, ordinary, true);
  report.latest = [];
  for (const back of [20, 60, 140])
    await integrated(http, report.latest, back, chain, ordinary, false);
  await integrated(http, report.exact, 300, chain, ordinary, true);
}

export function assess(report) {
  const required = [];
  const diagnostics = [];
  const timings = [];
  for (const resource of ['core', 'graphql']) {
    if (!report.rates[resource]) required.push(`missing-${resource}-limits`);
  }
  for (const [name, row] of Object.entries(report.access)) {
    if (!row.complete) required.push(`${name}: ${row.error}`);
  }
  for (const row of report.closures) {
    const paged = row.form === 'paged';
    if (!row.complete) {
      const failures = row.calls.filter(call => !call.complete).map(call => call.error);
      const codes = row.error ?? ([...new Set(failures)].join(', ') || 'incomplete-coverage');
      const target = paged ? required : diagnostics;
      target.push(`${row.form} ${row.size}: ${codes}`);
    }
    if (paged) {
      const margin = 45 - row.seconds;
      const comparison = row.complete
        ? `${Math.abs(margin).toFixed(2)} s ${margin >= 0 ? 'remaining' : 'over'}`
        : 'incomplete';
      timings.push(`${row.size}: ${row.seconds} s (${comparison})`);
    }
  }
  if (report.closures.length && !report.closures.at(-1).gaps)
    diagnostics.push('no-first-parent-gaps-sampled');
  if (!report.cancellations.complete)
    diagnostics.push(`cancellations: ${report.cancellations.error}`);
  for (const row of report.exact ?? []) {
    if (row.result === 'error') diagnostics.push(`exact ${row.back}: ${row.reason}`);
  }
  for (const row of report.latest) {
    if (row.result === 'error') diagnostics.push(`reader ${row.back}: ${row.reason}`);
  }
  const integratedRows = [...(report.exact ?? []), ...report.latest];
  if (integratedRows.length && integratedRows.every(row => row.result === 'error'))
    required.push('all-integrated-reads-failed');
  return {
    error: required.length ? required.join('; ') : undefined,
    diagnostics,
    pagedTiming: `Paged elapsed vs 45 s reader deadline — ${timings.join('; ')}`,
  };
}

async function runControl(http, report) {
  const { sample, access } = JSON.parse(process.env.PROBE_SAMPLE);
  check(
    typeof access === 'boolean' &&
      Array.isArray(sample) &&
      sample.length === 3 &&
      sample.every(
        r =>
          isSha(r.head_sha) &&
          nodeId(r.node_id) &&
          nodeId(r.check_suite_node_id) &&
          positive(r.run_attempt)
      ),
    'invalid-permission-sample'
  );
  report.access = await permissions(http, sample);
  const failed = Object.values(report.access).filter(row => !row.complete);
  if (!failed.length) report.permission = 'works without checks: read';
  else if (!access) report.permission = 'fails with both';
  else if (
    failed.every(
      row =>
        [401, 403].includes(row.http) ||
        row.errors?.some(e => ['FORBIDDEN', 'INSUFFICIENT_SCOPES'].includes(e))
    )
  )
    report.permission = 'needs checks: read';
  else throw new ProbeError('permission-test-inconclusive');
  check(access, 'measurement-job-checks-access-failed');
}

async function main() {
  const control = process.argv[2] === '--control';
  const report = {};
  const start = performance.now();
  try {
    check(
      process.env.GITHUB_REPOSITORY === CANONICAL_REPOSITORY &&
        process.env.GITHUB_REF === 'refs/heads/main' &&
        process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
        process.env.GITHUB_TOKEN,
      'not-canonical-main-dispatch'
    );
    const http = client(process.env.GITHUB_TOKEN, report, control);
    if (control) await runControl(http, report);
    else {
      report.staticReaderCallsPerRelease = 48;
      await runMain(http, report);
      Object.assign(report, assess(report));
    }
  } catch (error) {
    report.error = reason(error);
  }
  if (report.error) process.exitCode = 1;
  report.seconds = elapsed(start);
  const name = control ? 'control' : 'measurements';
  writeFileSync(
    join(process.env.RUNNER_TEMP, `deploy-reader-${name}.json`),
    JSON.stringify(report, null, 2) + '\n'
  );
  const { timings: _timings, ...summary } = report;
  const message = [
    report.error && `Required evidence failed: ${report.error}`,
    report.diagnostics?.length && `Diagnostic failures: ${report.diagnostics.join('; ')}`,
    report.pagedTiming,
    control
      ? report.permission
      : 'Large single queries (especially 301 positions) can exceed the server timeout. In shadow there is no enforcing green, so the reader can hold early or exhaust the probe budget. These rows and cancellation samples are diagnostic. Paged coverage, token limits and the permission comparison are required. The 48 calls are static fanout, not a deployment.',
  ]
    .filter(Boolean)
    .join('\n\n');
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    `## Reader ${name}\n\n${message}\n\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\`\n`
  );
  if (report.error) console.error('Reader probe failed: ' + report.error);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
