#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA_RE = /^[0-9a-f]{40}$/;
const EXPECTED_EVENT = 'push';
const EXPECTED_REF = 'refs/heads/main';
const EXPECTED_REPOSITORY = 'Kilo-Org/cloud';
const EXPECTED_JOB_NAME = 'uts-migrations / migrate';
const EXPECTED_WORKFLOW_PATH = '.github/workflows/ci.yml';
const WORKFLOW_FILE = 'ci.yml';

export const MAX_BASE_SEARCH_ANCESTORS = 200;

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

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function runGh(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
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
      throw new Error('Malformed TSV response');
    }
    rows.push(fields);
  }
  return rows;
}

function resolveWorkflowId(gh, repository) {
  let output;
  try {
    output = gh([
      'api',
      '--method',
      'GET',
      `repos/${repository}/actions/workflows/${WORKFLOW_FILE}`,
      '--jq',
      '[.id, .path, .state] | @tsv',
    ]);
  } catch {
    return '';
  }
  let rows;
  try {
    rows = parseTsvRows(output, 3);
  } catch {
    return '';
  }
  if (rows.length !== 1) return '';
  const [id, path, state] = rows[0];
  if (!/^\d+$/.test(id) || path !== EXPECTED_WORKFLOW_PATH || state !== 'active') return '';
  return id;
}

function migrateJobSucceeded({ gh, repository, workflowId, sha }) {
  let runsOutput;
  try {
    runsOutput = gh([
      'api',
      '--method',
      'GET',
      '--paginate',
      `repos/${repository}/actions/workflows/${workflowId}/runs`,
      '-f',
      'branch=main',
      '-f',
      'event=push',
      '-f',
      `head_sha=${sha}`,
      '-F',
      'per_page=100',
      '--jq',
      '.workflow_runs[] | [.id, .run_attempt, .head_sha, .head_branch, .event, .status, .conclusion, .workflow_id, .path, .repository.full_name, .head_repository.full_name] | @tsv',
    ]);
  } catch {
    return false;
  }

  let runs;
  try {
    runs = parseTsvRows(runsOutput, 11);
  } catch {
    return false;
  }

  const candidates = [];
  for (const [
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
  ] of runs) {
    if (!/^\d+$/.test(id) || !/^\d+$/.test(attempt)) continue;
    if (
      headSha === sha &&
      headBranch === 'main' &&
      event === 'push' &&
      status === 'completed' &&
      conclusion !== '' &&
      runWorkflowId === workflowId &&
      path === EXPECTED_WORKFLOW_PATH &&
      runRepository === EXPECTED_REPOSITORY &&
      headRepository === EXPECTED_REPOSITORY
    ) {
      candidates.push({ id, attempt });
    }
  }

  for (const { id, attempt } of candidates) {
    let jobsOutput;
    try {
      jobsOutput = gh([
        'api',
        '--method',
        'GET',
        '--paginate',
        `repos/${repository}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`,
        '--jq',
        '.jobs[] | [.name, .conclusion, .status, .head_sha] | @tsv',
      ]);
    } catch {
      continue;
    }

    let jobs;
    try {
      jobs = parseTsvRows(jobsOutput, 4);
    } catch {
      continue;
    }

    const migrateJobs = jobs.filter(([name]) => name === EXPECTED_JOB_NAME);
    if (migrateJobs.length !== 1) continue;
    const [, conclusion, status, headSha] = migrateJobs[0];
    if (conclusion === 'success' && status === 'completed' && headSha === sha) {
      return true;
    }
  }

  return false;
}

function firstParentAncestors(git, headSha, cwd) {
  const output = git(
    ['rev-list', '--first-parent', `--max-count=${MAX_BASE_SEARCH_ANCESTORS + 1}`, headSha],
    cwd
  );
  const shas = output.split('\n').filter(line => line !== '');
  if (shas.length === 0 || shas[0] !== headSha || !shas.every(isValidCommitSha)) {
    throw new Error('Malformed first-parent history');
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

function findMigratedBase({ git, gh, repository, headSha, cwd }) {
  const workflowId = resolveWorkflowId(gh, repository);
  if (workflowId === '') return '';

  const checked = new Set();
  let deepened = false;
  for (;;) {
    let ancestors;
    try {
      ancestors = firstParentAncestors(git, headSha, cwd);
    } catch {
      return '';
    }
    for (const sha of ancestors) {
      if (checked.has(sha)) continue;
      checked.add(sha);
      if (migrateJobSucceeded({ gh, repository, workflowId, sha })) return sha;
    }
    if (ancestors.length >= MAX_BASE_SEARCH_ANCESTORS || deepened) return '';
    if (!isShallowRepository(git, cwd)) return '';
    deepened = true;
    try {
      git(['fetch', `--depth=${MAX_BASE_SEARCH_ANCESTORS + 1}`, 'origin', headSha], cwd);
    } catch {
      return '';
    }
  }
}

/**
 * Decide whether the production migration job must run.
 *
 * The examined range starts at the newest strict first-parent ancestor whose
 * canonical main-push CI run completed the migrate job successfully, so pushes
 * whose own run never examined them stay inside the range. Fails closed: any
 * error, ambiguity, or unexpected input returns runMigrate=true.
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
  { git = runGit, gh = runGh } = {}
) {
  const done = (runMigrate, reason, baseSha = '') =>
    result(runMigrate, reason, { baseSha, headSha });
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

    const baseSha = findMigratedBase({ git, gh, repository, headSha, cwd });
    if (baseSha === '') {
      return done(
        true,
        `No verified migrated first-parent ancestor within ${MAX_BASE_SEARCH_ANCESTORS} first-parent ancestors of HEAD_SHA; verification required`
      );
    }
    if (!isResolvableCommit(git, baseSha, cwd)) {
      return done(true, 'Verified migrated base is not resolvable in the checkout', baseSha);
    }

    let diffOutput;
    try {
      diffOutput = git(['diff', '-z', '--no-renames', '--name-only', baseSha, headSha], cwd);
    } catch {
      return done(true, 'Could not diff the verified migrated base and HEAD_SHA', baseSha);
    }

    const changedPaths = diffOutput.split('\0').filter(path => path !== '');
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
