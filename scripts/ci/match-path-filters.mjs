#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

import { isDependencyInput, isNeutral } from '../affected-workspaces.mjs';

const SHA_RE = /^[0-9a-f]{40}$/;

const FULL_WEB_TEST_PATTERNS = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'patches/**',
  'apps/web/package.json',
  'apps/web/jest.config.ts',
  'apps/web/tsconfig*.json',
  'apps/web/.env*',
  'apps/web/src/tests/setup/**',
  // High-fanout shared web roots: --findRelatedTests can match 150-200 suites
  // and run them all on a single shard (>550s); fan out across all 12 shards.
  'apps/web/src/lib/**',
  'apps/web/src/server/**',
  'apps/web/src/trpc/**',
  'packages/web-shared/package.json',
  'packages/web-shared/src/**',
  'packages/db/**',
  'packages/encryption/**',
  'packages/worker-utils/**',
  'packages/app-shared/**',
  'packages/trpc/**',
  '.github/workflows/ci.yml',
];

const RELATED_WEB_ROOTS = [
  /^apps\/web\/src\/.+\.(ts|tsx|js|jsx|mjs|cjs)$/,
  /^packages\/web-shared\/src\/.+\.(ts|tsx|js|jsx|mjs|cjs)$/,
  /^apps\/ai-gateway\/src\/.+\.(ts|tsx|js|jsx|mjs|cjs)$/,
];

const MAX_RELATED_FILES = 30;
const FULL_WEB_SHARDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

// dorny/paths-filter matched with picomatch `{ dot: true }`; path.matchesGlob
// has no dot option, so rewrite leading dots on both sides before matching.
const undot = value => value.replace(/(^|\/)\./g, '$1\uE000');

export function matchesFilterPattern(file, pattern) {
  const target = undot(file);
  const glob = undot(pattern);
  if (posix.matchesGlob(target, glob)) return true;
  // Leading `**/` also matches root-level files (e.g. `**/package.json` matches `package.json`).
  if (glob.startsWith('**/') && posix.matchesGlob(target, glob.slice(3))) return true;
  return false;
}

export function loadFilters() {
  return JSON.parse(readFileSync(new URL('./ci-path-filters.json', import.meta.url), 'utf8'));
}

export function evaluateFilters({
  changedFiles,
  baseValid,
  mainReused = false,
  eventName = '',
  filters = loadFilters(),
}) {
  const outputs = {};
  if (mainReused) {
    for (const name of Object.keys(filters)) outputs[name] = 'false';
    outputs.manifests = 'false';
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_files = '[]';
    return outputs;
  }

  if (!baseValid) {
    for (const name of Object.keys(filters)) outputs[name] = 'true';
    outputs.manifests = 'true';
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_files = '[]';
    return outputs;
  }

  for (const [name, patterns] of Object.entries(filters)) {
    const hit = changedFiles.some(file =>
      patterns.some(pattern => matchesFilterPattern(file, pattern))
    );
    outputs[name] = hit ? 'true' : 'false';
  }
  outputs.manifests = changedFiles.some(isDependencyInput) ? 'true' : 'false';

  // PRs and merge-queue entries with a valid base may narrow to related tests when every
  // non-neutral change is a web/web-shared/ai-gateway source file and no shared input changed.
  // Every other event and condition fails closed to the twelve full shards.
  const canRunRelated = eventName === 'pull_request' || eventName === 'merge_group';
  const forceFullWeb =
    !canRunRelated ||
    changedFiles.length === 0 ||
    changedFiles.length > MAX_RELATED_FILES ||
    changedFiles.some(file =>
      FULL_WEB_TEST_PATTERNS.some(pattern => matchesFilterPattern(file, pattern))
    );

  const webSourceFiles = changedFiles.filter(file =>
    RELATED_WEB_ROOTS.some(pattern => pattern.test(file))
  );
  // Only narrow web-test to --findRelatedTests when every non-neutral changed
  // file is a web/web-shared/ai-gateway source file (prevents skipping tests
  // that read @cloud-agent-shared/*, other workspace packages, or data files).
  const onlyWebSourcesChanged =
    webSourceFiles.length > 0 &&
    changedFiles.every(
      file => RELATED_WEB_ROOTS.some(pattern => pattern.test(file)) || isNeutral(file)
    );

  if (!forceFullWeb && onlyWebSourcesChanged) {
    outputs.web_test_mode = 'related';
    outputs.web_test_shards = '[1]';
    outputs.web_test_files = JSON.stringify(webSourceFiles);
  } else {
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_files = '[]';
  }
  return outputs;
}

if (import.meta.main) {
  const baseSha = process.env.BASE_SHA ?? '';
  const mainReused = process.env.MAIN_REUSED === 'true' || process.env.SKIP_HEAVY === 'true';
  const eventName = process.env.GITHUB_EVENT_NAME ?? '';

  let baseValid = false;
  let changedFiles = [];
  if (!mainReused && SHA_RE.test(baseSha)) {
    try {
      execFileSync('git', ['cat-file', '-e', `${baseSha}^{commit}`], { stdio: 'ignore' });
      baseValid = true;
      changedFiles = execFileSync(
        'git',
        ['diff', '-z', '--no-renames', '--name-only', baseSha, 'HEAD'],
        {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
        }
      )
        .split('\0')
        .filter(Boolean);
    } catch {
      baseValid = false;
    }
  }

  const outputs = evaluateFilters({ changedFiles, baseValid, mainReused, eventName });
  for (const [key, value] of Object.entries(outputs)) {
    process.stdout.write(`${key}=${value}\n`);
  }
}
