#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const WAITING_STATUSES = new Set(['pending', 'queued', 'waiting', 'requested']);
const COALESCED_EVENTS = new Set(['schedule', 'workflow_dispatch']);
const PER_PAGE = 100;
const MAX_PAGES = 5;
export const TOTAL_DEADLINE_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInteger(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseRun(run) {
  if (!isObject(run)) return null;
  const id = positiveInteger(run.id);
  const runNumber = positiveInteger(run.run_number);
  if (id === null || runNumber === null) return null;
  if (typeof run.status !== 'string' || run.status === '') return null;
  if (typeof run.event !== 'string' || run.event === '') return null;
  if (typeof run.head_branch !== 'string' || run.head_branch === '') return null;
  if (typeof run.path !== 'string' || run.path === '') return null;
  if (!isObject(run.repository) || typeof run.repository.full_name !== 'string') return null;
  if (run.repository.full_name === '') return null;
  return {
    id,
    runNumber,
    status: run.status,
    event: run.event,
    headBranch: run.head_branch,
    path: run.path,
    repository: run.repository.full_name,
  };
}

function parseRuns(data) {
  if (!isObject(data) || !Array.isArray(data.workflow_runs)) return null;
  const runs = [];
  for (const run of data.workflow_runs) {
    const parsed = parseRun(run);
    if (!parsed) return null;
    runs.push(parsed);
  }
  return runs;
}

async function readPage({ url, token, fetchImpl, remainingMs }) {
  const response = await fetchImpl(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'kilo-ci-deploy-run-superseded',
    },
    signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, remainingMs))),
  });
  if (!response.ok) return null;
  return parseRuns(await response.json());
}

/**
 * Whether a newer run of this workflow on `main` is already waiting behind the
 * deploy lock, making this scheduled run redundant.
 *
 * Only `schedule` runs can be superseded: a manual dispatch is explicit
 * operator intent and always deploys. Every API, deadline, input, or response
 * problem fails closed to `superseded: false` so a lookup failure never skips
 * a deployment.
 */
export async function deployRunSuperseded(
  {
    runNumber = process.env.GITHUB_RUN_NUMBER ?? '',
    repository = process.env.GITHUB_REPOSITORY ?? '',
    workflowFile = process.env.WORKFLOW_FILE ?? '',
    eventName = process.env.GITHUB_EVENT_NAME ?? '',
    token = process.env.GITHUB_TOKEN ?? '',
    apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com',
  } = {},
  { fetchImpl = globalThis.fetch, deadlineMs = TOTAL_DEADLINE_MS, now = Date.now } = {}
) {
  const result = { superseded: false, runId: null, runNumber: null, checked: 0, waiting: 0 };
  const currentRunNumber = positiveInteger(runNumber);
  if (currentRunNumber === null) return result;
  if (eventName !== 'schedule') return result;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return result;
  if (!/^[A-Za-z0-9_.-]+\.ya?ml$/.test(workflowFile)) return result;
  if (typeof token !== 'string' || token === '') return result;

  const base = String(apiBase).replace(/\/+$/, '');
  const workflowPath = `.github/workflows/${workflowFile}`;
  const deadline = now() + deadlineMs;
  let checked = 0;
  let waiting = 0;
  let newest = null;

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) return result;
    const url =
      `${base}/repos/${repository}/actions/workflows/${workflowFile}/runs` +
      `?branch=main&per_page=${PER_PAGE}&page=${page}`;
    let runs;
    try {
      runs = await readPage({ url, token, fetchImpl, remainingMs });
    } catch {
      return result;
    }
    if (!runs) return result;

    let sawOlderOrCurrent = false;
    for (const run of runs) {
      checked += 1;
      if (run.runNumber <= currentRunNumber) sawOlderOrCurrent = true;
      if (
        run.repository !== repository ||
        run.headBranch !== 'main' ||
        run.path !== workflowPath ||
        !COALESCED_EVENTS.has(run.event) ||
        !WAITING_STATUSES.has(run.status) ||
        run.runNumber <= currentRunNumber
      ) {
        continue;
      }
      waiting += 1;
      if (!newest || run.runNumber > newest.runNumber) newest = run;
    }
    if (newest) {
      return {
        superseded: true,
        runId: newest.id,
        runNumber: newest.runNumber,
        checked,
        waiting,
      };
    }
    if (runs.length < PER_PAGE || sawOlderOrCurrent) break;
  }

  return { ...result, checked, waiting };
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
  const result = await deployRunSuperseded();
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
