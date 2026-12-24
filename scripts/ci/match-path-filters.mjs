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
  // and run them all on a single shard (>550s); fan out across all 24 shards.
  'apps/web/src/lib/**',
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
const FULL_WEB_SHARDS = Array.from({ length: 24 }, (_, index) => index + 1);

const CAN_UNIT_TEST_RE = /^services\/cloud-agent-next\/(?:src|scripts|test\/unit)\/.+\.test\.ts$/;
const CAN_WORKERS_TEST_RE = /^services\/cloud-agent-next\/test\/integration\/[^/]+\.test\.ts$/;
const CAN_WRAPPER_TEST_RE = /^services\/cloud-agent-next\/wrapper\/src\/.+\.test\.ts$/;
const CAN_POSTGRES_TEST_RE = /^services\/cloud-agent-next\/test\/postgres\/.+\.test\.ts$/;
const CAN_TARGETED_TEST_PATTERNS = [
  CAN_UNIT_TEST_RE,
  CAN_WORKERS_TEST_RE,
  CAN_WRAPPER_TEST_RE,
  CAN_POSTGRES_TEST_RE,
];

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
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
    return outputs;
  }

  if (!baseValid) {
    for (const name of Object.keys(filters)) outputs[name] = 'true';
    outputs.manifests = 'true';
    outputs.web_test_mode = 'full';
    outputs.web_test_shards = JSON.stringify(FULL_WEB_SHARDS);
    outputs.web_test_files = '[]';
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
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
  // Every other event and condition fails closed to all 24 full shards.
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

  // On PRs and merge-queue entries where every changed file is a leaf
  // cloud-agent-next test file, run only those exact test files instead of
  // fanning out all 39 shards. push: main and any other file (including
  // workflow/dev/script files that suites read) fail closed to all 39 shards.
  const canTestFiles = changedFiles.filter(file =>
    CAN_TARGETED_TEST_PATTERNS.some(pattern => pattern.test(file))
  );
  const onlyCanTestFiles =
    canRunRelated &&
    changedFiles.length > 0 &&
    changedFiles.length <= MAX_RELATED_FILES &&
    canTestFiles.length === changedFiles.length;
  if (onlyCanTestFiles) {
    const parts = [];
    if (canTestFiles.some(file => CAN_UNIT_TEST_RE.test(file))) parts.push('unit-targeted');
    if (canTestFiles.some(file => CAN_WORKERS_TEST_RE.test(file))) parts.push('workers-targeted');
    if (canTestFiles.some(file => CAN_WRAPPER_TEST_RE.test(file))) parts.push('wrapper-targeted');
    if (canTestFiles.some(file => CAN_POSTGRES_TEST_RE.test(file))) parts.push('other-pg');
    outputs.cloud_agent_next_targeted_parts = JSON.stringify(parts);
    outputs.cloud_agent_next_targeted_files = JSON.stringify(canTestFiles);
  } else {
    outputs.cloud_agent_next_targeted_parts = '[]';
    outputs.cloud_agent_next_targeted_files = '[]';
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
