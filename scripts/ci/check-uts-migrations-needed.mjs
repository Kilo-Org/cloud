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

function result(runMigrate, reason) {
  return { runMigrate, reason };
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

function priorMainMigrateSucceeded({ gh, repository, beforeSha }) {
  let runsOutput;
  try {
    runsOutput = gh([
      'api',
      '--method',
      'GET',
      '--paginate',
      `repos/${repository}/actions/workflows/ci.yml/runs`,
      '-f',
      'branch=main',
      '-f',
      'event=push',
      '-f',
      `head_sha=${beforeSha}`,
      '-F',
      'per_page=100',
      '--jq',
      '.workflow_runs[] | [.id, .run_attempt, .head_sha, .head_branch, .event, .status, .conclusion] | @tsv',
    ]);
  } catch {
    return result(true, 'Could not query prior main CI runs with gh api');
  }

  let runs;
  try {
    runs = parseTsvRows(runsOutput, 7);
  } catch {
    return result(true, 'Malformed prior main CI runs response');
  }

  const candidates = [];
  for (const [id, attempt, headSha, headBranch, event, status, conclusion] of runs) {
    if (!/^\d+$/.test(id) || !/^\d+$/.test(attempt)) {
      return result(true, 'Malformed prior main CI run identifiers');
    }
    if (
      headSha === beforeSha &&
      headBranch === 'main' &&
      event === 'push' &&
      status === 'completed' &&
      conclusion === 'success'
    ) {
      candidates.push({ id, attempt });
    }
  }

  if (candidates.length === 0) {
    return result(true, 'No successful main-push CI run found for BEFORE_SHA');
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
      return result(true, `Could not query jobs for CI run ${id} attempt ${attempt}`);
    }

    let jobs;
    try {
      jobs = parseTsvRows(jobsOutput, 4);
    } catch {
      return result(true, `Malformed jobs response for CI run ${id} attempt ${attempt}`);
    }

    for (const [name, conclusion, status, headSha] of jobs) {
      if (
        name === EXPECTED_JOB_NAME &&
        conclusion === 'success' &&
        status === 'completed' &&
        headSha === beforeSha
      ) {
        return result(false, `No UTS migration inputs changed and ${beforeSha} already migrated`);
      }
    }
  }

  return result(true, 'No successful UTS migrate job found for BEFORE_SHA');
}

/**
 * Decide whether the production migration job must run.
 *
 * Fails closed: any error, ambiguity, or unexpected input returns runMigrate=true.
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
  try {
    if (eventName !== EXPECTED_EVENT) {
      return result(true, `Event ${eventName || '(empty)'} is not a push`);
    }
    if (ref !== EXPECTED_REF) {
      return result(true, `Ref ${ref || '(empty)'} is not ${EXPECTED_REF}`);
    }
    if (repository !== EXPECTED_REPOSITORY) {
      return result(true, `Repository ${repository || '(empty)'} is not ${EXPECTED_REPOSITORY}`);
    }
    if (!isValidCommitSha(beforeSha)) {
      return result(true, 'BEFORE_SHA is not a valid non-zero commit SHA');
    }
    if (!isValidCommitSha(headSha)) {
      return result(true, 'HEAD_SHA is not a valid non-zero commit SHA');
    }

    if (!isResolvableCommit(git, beforeSha, cwd)) {
      try {
        git(['fetch', '--depth=1', 'origin', beforeSha], cwd);
      } catch {
        return result(true, 'BEFORE_SHA is not resolvable and fetch failed');
      }
      if (!isResolvableCommit(git, beforeSha, cwd)) {
        return result(true, 'BEFORE_SHA is still not resolvable after fetch');
      }
    }
    if (!isResolvableCommit(git, headSha, cwd)) {
      return result(true, 'HEAD_SHA is not resolvable in the checkout');
    }

    let diffOutput;
    try {
      diffOutput = git(['diff', '-z', '--no-renames', '--name-only', beforeSha, headSha], cwd);
    } catch {
      return result(true, 'Could not diff BEFORE_SHA and HEAD_SHA');
    }

    const changedPaths = diffOutput.split('\0').filter(path => path !== '');
    for (const path of changedPaths) {
      if (MIGRATION_INPUT_PATTERNS.some(pattern => pattern.test(path))) {
        return result(true, `UTS migration input changed: ${path}`);
      }
    }

    return priorMainMigrateSucceeded({ gh, repository, beforeSha });
  } catch {
    return result(true, 'Unexpected detector error');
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
    `run_migrate=${outcome.runMigrate}\nreason=${sanitizeOutputValue(outcome.reason)}\n`
  );
}
