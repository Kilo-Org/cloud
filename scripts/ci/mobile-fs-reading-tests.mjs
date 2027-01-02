import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { MOBILE_TEST_FILE_RE } from './mobile-related-input.mjs';

// Tests that read non-imported mobile source files via `node:fs` are invisible
// to Vitest's static import graph, so `vitest related` would skip them unless
// they are passed explicitly. Keep this discovery in one place so the
// Blacksmith dependency map and related-mode selection cannot drift.
export const MOBILE_FS_READ_TEST_RE =
  /\b(?:readFileSync|readdirSync|existsSync|statSync|lstatSync|readFile|readdir)\b|from\s+['"](?:node:)?fs(?:\/promises)?['"]/;

const MOBILE_GUARD_DIRS = Object.freeze(['e2e', 'modules', 'plugins', 'scripts']);

function repoRelative(rootDir, fullPath) {
  return relative(rootDir, fullPath).replaceAll('\\', '/');
}

function stackDirectories(rootDir, directory, { ignoreMissing = false } = {}) {
  const stack = [join(rootDir, directory)];
  const found = [];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (ignoreMissing && error && error.code === 'ENOENT') return found;
      throw error;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (MOBILE_TEST_FILE_RE.test(entry.name)) {
        found.push({ name: entry.name, path: repoRelative(rootDir, fullPath), fullPath });
      }
    }
  }
  return found;
}

function srcFsReadingTests(rootDir) {
  return stackDirectories(rootDir, 'src')
    .filter(entry => MOBILE_FS_READ_TEST_RE.test(readFileSync(entry.fullPath, 'utf8')))
    .map(entry => entry.path);
}

/**
 * Exact Blacksmith dependency map: all tests under the script/module/plugin/e2e
 * trees plus every `src/**` test whose own source reads files through `node:fs`.
 */
export function buildMobileFsReadingDependencies(rootDir) {
  const deps = {
    'e2e/**/*.test.ts': ['e2e/**'],
    'modules/**/*.test.ts': ['src/**', 'modules/**', 'plugins/**', 'scripts/**'],
    'plugins/**/*.test.ts': ['src/**', 'modules/**', 'plugins/**', 'scripts/**'],
    'scripts/**/*.test.ts': [
      'src/**',
      'modules/**',
      'plugins/**',
      'scripts/**',
      'tools/**',
      'metro.config.js',
    ],
  };
  for (const path of srcFsReadingTests(rootDir)) {
    deps[path] = ['src/**'];
  }
  return deps;
}

/**
 * Concrete test paths relative to the mobile app root for every mobile
 * fs-reading guard test. Missing optional directories are ignored; a missing
 * `src` tree throws so the planner can fail closed instead of silently
 * dropping guards.
 */
export function discoverMobileFsReadingTestPaths(rootDir) {
  const guards = new Set();
  for (const directory of MOBILE_GUARD_DIRS) {
    for (const entry of stackDirectories(rootDir, directory, { ignoreMissing: true })) {
      if (MOBILE_TEST_FILE_RE.test(entry.name)) guards.add(entry.path);
    }
  }
  for (const path of srcFsReadingTests(rootDir)) guards.add(path);
  return [...guards].sort();
}
