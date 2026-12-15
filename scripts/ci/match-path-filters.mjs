#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

import { isDependencyInput } from '../affected-workspaces.mjs';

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
  'packages/web-shared/package.json',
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
const FULL_WEB_SHARDS = [1, 2, 3, 4, 5, 6, 7, 8];

export function matchesFilterPattern(file, pattern) {
  if (posix.matchesGlob(file, pattern)) return true;
  // Leading `**/` also matches root-level files (e.g. `**/package.json` matches `package.json`).
  if (pattern.startsWith('**/') && posix.matchesGlob(file, pattern.slice(3))) return true;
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

  const forceFullWeb =
    eventName !== 'pull_request' ||
    changedFiles.length === 0 ||
    changedFiles.length > MAX_RELATED_FILES ||
    changedFiles.some(file =>
      FULL_WEB_TEST_PATTERNS.some(pattern => matchesFilterPattern(file, pattern))
    );

  const webSourceFiles = changedFiles.filter(file =>
    RELATED_WEB_ROOTS.some(pattern => pattern.test(file))
  );
  const allBackendFilesAreWebSources =
    webSourceFiles.length > 0 &&
    changedFiles
      .filter(file => filters.kilocode_backend.some(pattern => matchesFilterPattern(file, pattern)))
      .every(file => RELATED_WEB_ROOTS.some(pattern => pattern.test(file)));

  if (!forceFullWeb && allBackendFilesAreWebSources) {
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
  const mainReused = process.env.MAIN_REUSED === 'true';
  const eventName = process.env.GITHUB_EVENT_NAME ?? '';

  let baseValid = false;
  let changedFiles = [];
  if (!mainReused && SHA_RE.test(baseSha)) {
    try {
      execFileSync('git', ['cat-file', '-e', `${baseSha}^{commit}`], { stdio: 'ignore' });
      baseValid = true;
      changedFiles = execFileSync('git', ['diff', '--no-renames', '--name-only', baseSha, 'HEAD'], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
        .split('\n')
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
