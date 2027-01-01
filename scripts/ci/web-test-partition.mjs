#!/usr/bin/env node
// Shared single-source-of-truth view of the `web-test` Jest partition for the
// native planner. Test discovery mirrors apps/web/jest.config.ts (parsed from
// the tested checkout) and the shard boundary comes from the exact partition
// code Jest's timing sequencer uses.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, posix, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const {
  shardProfiles,
  requiresPostgres,
} = require('../../apps/web/src/tests/setup/timing-sequencer-shards.cjs');

const WEB_ROOT = 'apps/web';
const DB_SUITES_MANIFEST = 'packages/db/database-backed-suites.json';
const SKIPPED_DIRS = new Set(['node_modules', '.git', '.worktrees', '.turbo', 'coverage']);
const CANDIDATE_EXTENSIONS = /\.(?:[cm]?[jt]sx?)$/;

function arrayBody(text, marker) {
  const markerIndex = text.indexOf(marker);
  if (markerIndex < 0) throw new Error(`apps/web/jest.config.ts must declare ${marker}`);
  const open = text.indexOf('[', markerIndex);
  let depth = 0;
  let quote = '';
  for (let index = open; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '/' && text[index + 1] === '/') {
      const newline = text.indexOf('\n', index);
      if (newline < 0) break;
      index = newline;
      continue;
    }
    if (char === '[') depth++;
    else if (char === ']') {
      depth--;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  throw new Error(`apps/web/jest.config.ts ${marker} must close`);
}

function unescapeString(raw) {
  let out = '';
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (char !== '\\' || index + 1 >= raw.length) {
      out += char;
      continue;
    }
    const next = raw[++index];
    if (next === 'n') out += '\n';
    else if (next === 't') out += '\t';
    else if (next === 'r') out += '\r';
    else out += next;
  }
  return out;
}

function parseQuotedLine(line) {
  const match = /^(['"])(.*)\1,?$/.exec(line);
  return match ? unescapeString(match[2]) : null;
}

function configLines(text, marker) {
  const entries = [];
  for (const rawLine of arrayBody(text, marker).split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('/*')) continue;
    entries.push(line);
  }
  return entries;
}

function normalizeRootDirTags(value) {
  const replaced = value.replaceAll('<rootDir>', WEB_ROOT);
  if (!replaced.startsWith('/') && !replaced.includes('*') && !replaced.includes('?')) {
    return posix.normalize(replaced);
  }
  return replaced;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(pattern) {
  let out = '^';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          out += '(?:.*/)?';
          index += 2;
        } else {
          out += '.*';
          index += 1;
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      out += '[^/]';
      continue;
    }
    if (char === '{') {
      const end = pattern.indexOf('}', index);
      if (end > index) {
        const options = pattern
          .slice(index + 1, end)
          .split(',')
          .map(option => globToRegExp(option).slice(1, -1));
        out += `(?:${options.join('|')})`;
        index = end;
        continue;
      }
    }
    out += escapeRegExp(char);
  }
  return new RegExp(`${out}$`);
}

function parseJestDiscoveryConfig(repoDir) {
  const configPath = join(repoDir, WEB_ROOT, 'jest.config.ts');
  if (!existsSync(configPath)) {
    throw new Error('apps/web/jest.config.ts is missing');
  }
  const text = readFileSync(configPath, 'utf8');
  const roots = [];
  for (const line of configLines(text, 'roots: [')) {
    if (line.includes('isDevLocalTestRun')) continue;
    const entry = parseQuotedLine(line);
    if (entry === null) throw new Error(`unparsed jest roots entry: ${line}`);
    const normalized = normalizeRootDirTags(entry);
    if (normalized.startsWith('/') || normalized.startsWith('..')) {
      throw new Error(`jest root escapes repo: ${entry}`);
    }
    roots.push(normalized === '' || normalized === '.' ? '.' : normalized);
  }
  if (roots.length === 0) throw new Error('jest roots list is empty');

  const testMatch = [];
  for (const line of configLines(text, 'testMatch: [')) {
    if (line.includes('isDevLocalTestRun') || line.includes('devLocalJestCompatibleTests')) {
      continue;
    }
    if (line.includes('databaseBackedSuitePaths')) {
      const manifestPath = join(repoDir, DB_SUITES_MANIFEST);
      if (!existsSync(manifestPath)) {
        throw new Error(`${DB_SUITES_MANIFEST} is missing`);
      }
      const suites = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (!Array.isArray(suites)) throw new Error(`${DB_SUITES_MANIFEST} must be an array`);
      for (const suite of suites) {
        testMatch.push(normalizeRootDirTags(`<rootDir>/../../packages/db/${suite}`));
      }
      continue;
    }
    const entry = parseQuotedLine(line);
    if (entry === null) throw new Error(`unparsed jest testMatch entry: ${line}`);
    if (entry.startsWith('!')) {
      testMatch.push(`!${normalizeRootDirTags(entry.slice(1))}`);
    } else {
      testMatch.push(normalizeRootDirTags(entry));
    }
  }
  if (testMatch.length === 0) throw new Error('jest testMatch list is empty');

  const webRootAbs = resolve(repoDir, WEB_ROOT);
  const ignorePatterns = [];
  for (const line of configLines(text, 'testPathIgnorePatterns: [')) {
    const entry = parseQuotedLine(line);
    if (entry === null) throw new Error(`unparsed jest testPathIgnorePatterns entry: ${line}`);
    const regexSource = entry
      .replaceAll('<rootDir>', escapeRegExp(webRootAbs))
      .replaceAll('\\/', '/');
    ignorePatterns.push(new RegExp(regexSource));
  }

  const matchers = testMatch.map(entry => ({
    negative: entry.startsWith('!'),
    regex: globToRegExp(entry.startsWith('!') ? entry.slice(1) : entry),
  }));
  return { roots, matchers, ignorePatterns };
}

function walkFiles(repoDir, root, files) {
  const absolute = resolve(repoDir, root);
  if (!existsSync(absolute)) throw new Error(`jest root is missing: ${root}`);
  const stack = [absolute];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      throw new Error(`cannot read jest root directory ${dir}: ${error.message}`);
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        stack.push(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!CANDIDATE_EXTENSIONS.test(entry.name)) continue;
      files.push(join(dir, entry.name));
    }
  }
}

/**
 * Enumerate the exact Jest test files `web-test` runs in `repoDir`.
 * Throws on any missing config/root or unreadable directory so callers fail closed.
 */
export function discoverWebTestFiles(repoDir) {
  const config = parseJestDiscoveryConfig(repoDir);
  const candidates = new Set();
  const files = [];
  for (const root of config.roots) walkFiles(repoDir, root, files);
  for (const file of files) {
    const relative = posix.normalize(file.slice(resolve(repoDir).length + 1).replaceAll('\\', '/'));
    if (config.ignorePatterns.some(pattern => pattern.test(file))) continue;
    // Jest's globsToMatcher applies testMatch entries in order: a matching
    // negative omits the path, and a later positive can re-include it.
    let kept;
    let negatives = 0;
    for (const matcher of config.matchers) {
      if (matcher.negative) negatives += 1;
      const matched = matcher.regex.test(relative);
      if (matcher.negative) {
        if (matched) kept = false;
      } else if (matched) {
        kept = true;
      }
    }
    const include = negatives === config.matchers.length ? kept !== false : kept === true;
    if (!include) continue;
    candidates.add(file);
  }
  return [...candidates].sort();
}

/**
 * Compute every full-mode web shard's execution profile from the real test tree.
 * Fails closed (throws) whenever discovery or partition integrity cannot be proven.
 */
export function computeWebShardProfiles(repoDir, { shardCount }) {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`invalid web shard count ${shardCount}`);
  }
  const files = discoverWebTestFiles(repoDir);
  if (files.length === 0) throw new Error('no web test files discovered');
  const tests = files.map(path => ({ path }));
  const { profiles, partition } = shardProfiles(tests, shardCount);
  const seen = new Set();
  let covered = 0;
  for (const shard of partition.shards) {
    for (const test of shard) {
      if (seen.has(test.path)) throw new Error(`duplicate web test partition entry ${test.path}`);
      seen.add(test.path);
      covered += 1;
    }
  }
  if (seen.size !== tests.length || covered !== tests.length) {
    throw new Error(
      `web test partition coverage mismatch: ${seen.size}/${tests.length} (${covered})`
    );
  }
  for (let index = 0; index < shardCount; index++) {
    const shard = partition.shards[index];
    if (profiles[index] === 'normal' && shard.some(test => requiresPostgres(test.path))) {
      throw new Error(
        `shard ${index + 1}/${shardCount} classified normal despite Postgres-requiring tests`
      );
    }
    if (index < partition.dbShardCount && profiles[index] !== 'postgres') {
      throw new Error(`DB shard ${index + 1}/${shardCount} must keep the postgres profile`);
    }
  }
  return {
    profiles,
    split: partition.split,
    dbShardCount: partition.dbShardCount,
    pureShardCount: partition.pureShardCount,
    testCount: tests.length,
    files,
  };
}
