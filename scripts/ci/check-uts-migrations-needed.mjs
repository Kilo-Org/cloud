#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA_RE = /^[0-9a-f]{40}$/;
const EXPECTED_EVENT = 'push';
const EXPECTED_REF = 'refs/heads/main';
const EXPECTED_REPOSITORY = 'Kilo-Org/cloud';
export const MIGRATION_RECEIPT_JOB_NAMES = ['uts-migrations / migrate', 'uts-migrations / noop'];
const EXPECTED_WORKFLOW_PATH = '.github/workflows/ci.yml';
const WORKFLOW_FILE = 'ci.yml';
const PER_PAGE = 100;
const RUN_STATUSES = new Set([
  'queued',
  'in_progress',
  'completed',
  'waiting',
  'requested',
  'pending',
]);
const RUN_CONCLUSIONS = new Set([
  'success',
  'failure',
  'cancelled',
  'skipped',
  'timed_out',
  'action_required',
  'neutral',
  'stale',
  'startup_failure',
]);

export const MAX_BASE_SEARCH_ANCESTORS = 200;
export const MAX_RUN_PAGES = 3;
export const MAX_JOB_LOOKUPS = 40;
export const LOOKUP_DEADLINE_MS = 60_000;
export const PER_CALL_TIMEOUT_MS = 20_000;

// Any path that can change the launcher, its inputs, its dependencies, or its lease mechanics.
// The `uts_migration_gate` path filter in ci-path-filters.json must cover every path these
// patterns match; scripts/ci/match-path-filters.test.mjs enforces that agreement.
export const MIGRATION_INPUT_PATTERNS = [
  /^services\/uts\/migrations\//,
  /^services\/uts\/drizzle\//,
  /^services\/uts\/scripts\//,
  /^services\/uts\/production-migration-target\.json$/,
  /^services\/uts\/drizzle\.config/,
  /^services\/uts\/package\.json$/,
  /^packages\/sts-contracts\//,
  /^package\.json$/,
  /^pnpm-workspace\.yaml$/,
  /^patches\//,
  /^\.github\/workflows\/ci\.yml$/,
  /^\.github\/workflows\/uts-production-migrations\.yml$/,
  /^\.github\/actions\/sts-db-lease\//,
  /^scripts\/ci\/check-uts-migrations-needed\.mjs$/,
  /^pnpm-lock\.yaml$/,
  /^\.nvmrc$/,
];

class IndeterminateEvidence extends Error {}

function defaultGitTimeoutMs(args) {
  return args[0] === 'fetch' ? 60_000 : 30_000;
}

function runGit(args, cwd, { timeoutMs = defaultGitTimeoutMs(args) } = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: timeoutMs,
  });
}

function runGh(args, { timeoutMs = PER_CALL_TIMEOUT_MS } = {}) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: timeoutMs,
  });
}

function result(runMigrate, reason, { baseSha = '', headSha = '' } = {}) {
  return { runMigrate, reason, baseSha, headSha };
}

function isValidCommitSha(value) {
  return SHA_RE.test(value) && value !== ZERO_SHA;
}

function isResolvableCommit(git, sha, cwd) {
  try {
    return git(['rev-parse', '--verify', `${sha}^{commit}`], cwd).trim() !== '';
  } catch {
    return false;
  }
}

function parseTsvRows(output, expectedFields) {
  const rows = [];
  for (const line of output.split('\n')) {
    if (line === '') continue;
    const fields = line.split('\t');
    if (fields.length !== expectedFields) {
      throw new IndeterminateEvidence('Malformed TSV response');
    }
    rows.push(fields);
  }
  return rows;
}

function parsePagedRows(output, expectedFields, firstPageIndex = 0) {
  const pages = [];
  let current = null;
  for (const line of output.split('\n')) {
    if (line === '') continue;
    if (line.startsWith('__total__\t')) {
      const total = line.slice('__total__\t'.length);
      if (!/^\d+$/.test(total)) throw new IndeterminateEvidence('Malformed page total');
      current = { total: Number(total), rows: [] };
      pages.push(current);
      continue;
    }
    if (current === null) throw new IndeterminateEvidence('Page rows without a total');
    const fields = line.split('\t');
    if (fields.length !== expectedFields) {
      throw new IndeterminateEvidence('Malformed TSV response');
    }
    current.rows.push(fields);
  }
  if (pages.length === 0) throw new IndeterminateEvidence('Empty paged response');
  const total = pages[0].total;
  for (const [index, page] of pages.entries()) {
    if (page.total !== total) throw new IndeterminateEvidence('Page totals disagree');
    const expected = Math.min(PER_PAGE, Math.max(0, total - (firstPageIndex + index) * PER_PAGE));
    if (page.rows.length !== expected) throw new IndeterminateEvidence('Incomplete page');
  }
  return { total, rows: pages.flatMap(page => page.rows) };
}

function resolveWorkflowId(gh, repository) {
  const output = gh([
    'api',
    '--method',
    'GET',
    `repos/${repository}/actions/workflows/${WORKFLOW_FILE}`,
    '--jq',
    '[.id, .path, .state] | @tsv',
  ]);
  const rows = parseTsvRows(output, 3);
  if (rows.length !== 1) throw new IndeterminateEvidence('Malformed workflow response');
  const [id, path, state] = rows[0];
  if (!/^\d+$/.test(id) || path !== EXPECTED_WORKFLOW_PATH || state !== 'active') {
    throw new IndeterminateEvidence('Canonical workflow is not the active ci.yml');
  }
  return id;
}

function indexRecentRuns(gh, repository, workflowId) {
  const rows = [];
  let total = Number.POSITIVE_INFINITY;
  for (let page = 1; page <= MAX_RUN_PAGES && rows.length < total; page += 1) {
    const output = gh([
      'api',
      '--method',
      'GET',
      `repos/${repository}/actions/workflows/${workflowId}/runs`,
      '-f',
      'branch=main',
      '-f',
      'event=push',
      '-F',
      `per_page=${PER_PAGE}`,
      '-F',
      `page=${page}`,
      '--jq',
      '(["__total__", .total_count] | @tsv), (.workflow_runs[] | [.id, .run_attempt, .head_sha, .head_branch, .event, .status, .conclusion, .workflow_id, .path, .repository.full_name, .head_repository.full_name] | @tsv)',
    ]);
    const parsed = parsePagedRows(output, 11, page - 1);
    if (page === 1) {
      total = parsed.total;
    } else if (parsed.total !== total) {
      throw new IndeterminateEvidence('Run page totals disagree');
    }
    rows.push(...parsed.rows);
    if (parsed.rows.length < PER_PAGE) break;
  }
  if (rows.length !== Math.min(total, MAX_RUN_PAGES * PER_PAGE)) {
    throw new IndeterminateEvidence('Run listing is incomplete');
  }

  const bySha = new Map();
  const seenRunRows = new Map();
  for (const row of rows) {
    const [
      id,
      attempt,
      headSha,
      headBranch,
      event,
      status,
      conclusion,
      runWorkflowId,
      path,
      runRepository,
      headRepository,
    ] = row;
    if (!/^\d+$/.test(id) || !/^\d+$/.test(attempt) || !/^\d+$/.test(runWorkflowId)) {
      throw new IndeterminateEvidence('Malformed run identifiers');
    }
    if (!isValidCommitSha(headSha)) throw new IndeterminateEvidence('Malformed run head SHA');
    if (!RUN_STATUSES.has(status)) throw new IndeterminateEvidence('Unknown run status');
    if (status === 'completed' ? !RUN_CONCLUSIONS.has(conclusion) : conclusion !== '') {
      throw new IndeterminateEvidence('Unknown run conclusion');
    }
    const priorRow = seenRunRows.get(id);
    if (priorRow !== undefined) {
      if (priorRow.length !== row.length || priorRow.some((field, index) => field !== row[index])) {
        throw new IndeterminateEvidence('Conflicting rows for one run id');
      }
      continue;
    }
    seenRunRows.set(id, row);
    if (
      headBranch !== 'main' ||
      event !== 'push' ||
      status !== 'completed' ||
      runWorkflowId !== workflowId ||
      path !== EXPECTED_WORKFLOW_PATH ||
      runRepository !== EXPECTED_REPOSITORY ||
      headRepository !== EXPECTED_REPOSITORY
    ) {
      continue;
    }
    if (!bySha.has(headSha)) bySha.set(headSha, []);
    bySha.get(headSha).push({ id, attempt });
  }
  return bySha;
}

function migrationReceiptSucceeded(gh, repository, run, sha, budget) {
  if (budget.jobLookups >= MAX_JOB_LOOKUPS) {
    throw new IndeterminateEvidence('Job lookup budget exhausted');
  }
  budget.jobLookups += 1;
  const output = gh([
    'api',
    '--method',
    'GET',
    '--paginate',
    `repos/${repository}/actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=${PER_PAGE}`,
    '--jq',
    '(["__total__", .total_count] | @tsv), (.jobs[] | [.name, .conclusion, .status, .head_sha] | @tsv)',
  ]);
  const { total, rows: jobs } = parsePagedRows(output, 4);
  if (jobs.length !== total) throw new IndeterminateEvidence('Jobs listing is incomplete');
  for (const [, conclusion, status, headSha] of jobs) {
    if (!isValidCommitSha(headSha)) throw new IndeterminateEvidence('Malformed job head SHA');
    if (!RUN_STATUSES.has(status)) throw new IndeterminateEvidence('Unknown job status');
    if (status === 'completed' ? !RUN_CONCLUSIONS.has(conclusion) : conclusion !== '') {
      throw new IndeterminateEvidence('Unknown job conclusion');
    }
  }
  const receiptJobs = jobs.filter(([name]) => MIGRATION_RECEIPT_JOB_NAMES.includes(name));
  if (receiptJobs.length === 0) return false;
  if (new Set(receiptJobs.map(([name]) => name)).size !== receiptJobs.length) return false;
  const successful = receiptJobs.filter(
    ([, conclusion, status]) => status === 'completed' && conclusion === 'success'
  );
  if (successful.length !== 1) return false;
  if (
    !receiptJobs.every(
      ([, conclusion, status]) =>
        status === 'completed' && (conclusion === 'success' || conclusion === 'skipped')
    )
  ) {
    return false;
  }
  return successful[0][3] === sha;
}

function firstParentAncestors(git, headSha, cwd) {
  const output = git(
    ['rev-list', '--first-parent', `--max-count=${MAX_BASE_SEARCH_ANCESTORS + 1}`, headSha],
    cwd
  );
  const shas = output.split('\n').filter(line => line !== '');
  if (shas.length === 0 || shas[0] !== headSha || !shas.every(isValidCommitSha)) {
    throw new IndeterminateEvidence('Malformed first-parent history');
  }
  return shas.slice(1);
}

function isShallowRepository(git, cwd) {
  try {
    return git(['rev-parse', '--is-shallow-repository'], cwd).trim() === 'true';
  } catch {
    return false;
  }
}

function findMigratedBase({ git, gh, now, repository, headSha, cwd }) {
  const deadline = now() + LOOKUP_DEADLINE_MS;
  const boundedGh = args => {
    const remaining = deadline - now();
    if (remaining <= 0) throw new IndeterminateEvidence('Evidence lookup deadline exceeded');
    try {
      return gh(args, { timeoutMs: Math.min(PER_CALL_TIMEOUT_MS, remaining) });
    } catch (error) {
      if (error instanceof IndeterminateEvidence) throw error;
      throw new IndeterminateEvidence('Evidence lookup failed');
    }
  };

  const boundedGit = (args, gitCwd) => {
    const remaining = deadline - now();
    if (remaining <= 0) throw new IndeterminateEvidence('Evidence lookup deadline exceeded');
    return git(args, gitCwd, {
      timeoutMs: Math.min(defaultGitTimeoutMs(args), remaining),
    });
  };

  const workflowId = resolveWorkflowId(boundedGh, repository);
  const runsBySha = indexRecentRuns(boundedGh, repository, workflowId);
  const budget = { jobLookups: 0 };

  const checked = new Set();
  let deepened = false;
  for (;;) {
    let ancestors;
    try {
      ancestors = firstParentAncestors(boundedGit, headSha, cwd);
    } catch (error) {
      if (error instanceof IndeterminateEvidence) throw error;
      throw new IndeterminateEvidence('First-parent history unavailable');
    }
    for (const sha of ancestors) {
      if (checked.has(sha)) continue;
      checked.add(sha);
      for (const run of runsBySha.get(sha) ?? []) {
        if (migrationReceiptSucceeded(boundedGh, repository, run, sha, budget)) {
          if (now() >= deadline) {
            throw new IndeterminateEvidence('Evidence lookup deadline exceeded');
          }
          return sha;
        }
      }
    }
    if (ancestors.length >= MAX_BASE_SEARCH_ANCESTORS || deepened) return '';
    if (!isShallowRepository(boundedGit, cwd)) return '';
    deepened = true;
    try {
      boundedGit(['fetch', `--depth=${MAX_BASE_SEARCH_ANCESTORS + 1}`, 'origin', headSha], cwd);
    } catch {
      return '';
    }
  }
}

/**
 * Decide whether the production migration job must run.
 *
 * The examined range starts at the newest strict first-parent ancestor whose
 * canonical main-push CI run completed a successful migration receipt job
 * (`uts-migrations / migrate` or `uts-migrations / noop`), and it covers the
 * union of paths changed by every commit of that range, so a
 * migration added and reverted inside the range still runs the launcher.
 * Fails closed: any error, ambiguity, or unexpected input returns
 * runMigrate=true, and an indeterminate evidence lookup never falls back to
 * an older base.
 */
export function checkUtsMigrationsNeeded(
  {
    eventName = process.env.GITHUB_EVENT_NAME ?? '',
    ref = process.env.GITHUB_REF ?? '',
    repository = process.env.GITHUB_REPOSITORY ?? '',
    beforeSha = process.env.BEFORE_SHA ?? '',
    headSha = process.env.HEAD_SHA ?? '',
    cwd = process.cwd(),
  } = {},
  { git = runGit, gh = runGh, now = Date.now } = {}
) {
  const outputHeadSha = isValidCommitSha(headSha) ? headSha : '';
  const done = (runMigrate, reason, baseSha = '') =>
    result(runMigrate, reason, { baseSha, headSha: outputHeadSha });
  try {
    if (eventName !== EXPECTED_EVENT) {
      return done(true, `Event ${eventName || '(empty)'} is not a push`);
    }
    if (ref !== EXPECTED_REF) {
      return done(true, `Ref ${ref || '(empty)'} is not ${EXPECTED_REF}`);
    }
    if (repository !== EXPECTED_REPOSITORY) {
      return done(true, `Repository ${repository || '(empty)'} is not ${EXPECTED_REPOSITORY}`);
    }
    if (!isValidCommitSha(beforeSha)) {
      return done(true, 'BEFORE_SHA is not a valid non-zero commit SHA');
    }
    if (!isValidCommitSha(headSha)) {
      return done(true, 'HEAD_SHA is not a valid non-zero commit SHA');
    }
    if (!isResolvableCommit(git, headSha, cwd)) {
      return done(true, 'HEAD_SHA is not resolvable in the checkout');
    }

    let baseSha;
    try {
      baseSha = findMigratedBase({ git, gh, now, repository, headSha, cwd });
    } catch {
      return done(true, 'Migration evidence lookup was indeterminate; verification required');
    }
    if (baseSha === '') {
      return done(
        true,
        `No verified migrated first-parent ancestor within ${MAX_BASE_SEARCH_ANCESTORS} first-parent ancestors of HEAD_SHA and the newest ${MAX_RUN_PAGES * PER_PAGE} canonical main-push runs; verification required`
      );
    }
    if (!isResolvableCommit(git, baseSha, cwd)) {
      return done(true, 'Verified migrated base is not resolvable in the checkout', baseSha);
    }

    let logOutput;
    try {
      logOutput = git(
        [
          'log',
          '-z',
          '--first-parent',
          '-m',
          '--no-renames',
          '--name-only',
          '--format=',
          `${baseSha}..${headSha}`,
        ],
        cwd
      );
    } catch {
      return done(
        true,
        'Could not list the paths changed in the verified range; verification required',
        baseSha
      );
    }

    const changedPaths = logOutput
      .split('\0')
      .map(path => path.replace(/^\n+/, ''))
      .filter(path => path !== '');
    for (const path of changedPaths) {
      if (MIGRATION_INPUT_PATTERNS.some(pattern => pattern.test(path))) {
        return done(
          true,
          `UTS migration input changed in ${baseSha}..${headSha}: ${path}`,
          baseSha
        );
      }
    }

    return done(
      false,
      `No UTS migration inputs changed in ${baseSha}..${headSha} and ${baseSha} already migrated`,
      baseSha
    );
  } catch {
    return done(true, 'Unexpected detector error');
  }
}

export function sanitizeOutputValue(value) {
  return String(value).replace(/\s+/g, ' ').trim();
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
  const outcome = checkUtsMigrationsNeeded();
  process.stdout.write(
    `run_migrate=${outcome.runMigrate}\nreason=${sanitizeOutputValue(outcome.reason)}\nbase_sha=${sanitizeOutputValue(outcome.baseSha)}\nhead_sha=${sanitizeOutputValue(outcome.headSha)}\n`
  );
}
