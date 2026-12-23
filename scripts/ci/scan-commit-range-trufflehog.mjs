#!/usr/bin/env node
/**
 * Fast commit-range secret scanner for TruffleHog on large monorepos.
 *
 * `trufflehog git file://.` clones the entire local repository (including
 * Blacksmith's ~2.5 GB git-mirror alternates) into /tmp before walking a few
 * commits (~78s overhead per job). Instead, this script extracts every commit's
 * per-file diff (and raw blob bytes for binary files) across `base..head` into
 * a temporary directory preserving exact repository-relative paths so anchored
 * `^...$` patterns in `.github/trufflehog-exclude-paths.txt` match identically,
 * then runs `trufflehog filesystem .` (~1-3s total).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

function parseArgs(argv) {
  const args = {
    base: '',
    head: 'HEAD',
    excludePaths: '.github/trufflehog-exclude-paths.txt',
    results: 'verified,unknown',
    noVerification: false,
    trufflehogBin: 'trufflehog',
    repoDir: process.cwd(),
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--base') args.base = argv[++i] ?? '';
    else if (flag === '--head') args.head = argv[++i] ?? 'HEAD';
    else if (flag === '--exclude-paths') args.excludePaths = argv[++i] ?? '';
    else if (flag === '--results') args.results = argv[++i] ?? 'verified,unknown';
    else if (flag === '--no-verification') args.noVerification = true;
    else if (flag === '--trufflehog-bin') args.trufflehogBin = argv[++i] ?? 'trufflehog';
    else if (flag === '--repo') args.repoDir = argv[++i] ?? process.cwd();
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (!args.base) throw new Error('--base is required');
  return args;
}

function git(repoDir, args, encoding = 'utf8') {
  return execFileSync('git', ['-C', repoDir, ...args], {
    encoding,
    maxBuffer: 256 * 1024 * 1024,
  });
}

function runTrufflehogFilesystem(scanDir, args) {
  const thArgs = ['filesystem', '.', '--no-update', '--fail'];
  if (args.noVerification) {
    thArgs.push('--no-verification');
  } else {
    thArgs.push(`--results=${args.results}`);
  }
  if (args.excludePaths) {
    thArgs.push(`--exclude-paths=${resolve(args.repoDir, args.excludePaths)}`);
  }
  const result = spawnSync(args.trufflehogBin, thArgs, {
    cwd: scanDir,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

/**
 * Returns true if creating a file at `targetPath` under `scanDir` would collide
 * with an existing directory at `targetPath` or an existing non-directory along
 * any ancestor segment (e.g., when one commit had file `foo` and another had
 * directory `foo/bar`).
 */
function hasPathCollision(scanDir, relPath) {
  const parts = relPath.split('/');
  let cur = scanDir;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    if (existsSync(cur) && !lstatSync(cur).isDirectory()) return true;
  }
  const full = join(cur, parts[parts.length - 1]);
  if (existsSync(full) && lstatSync(full).isDirectory()) return true;
  return false;
}

/**
 * Parses `git diff-tree --no-commit-id --numstat -r -z -m --first-parent <commit>`
 * output into `{ path, binary }` records.
 */
export function parseNumstatZ(raw) {
  const entries = [];
  let i = 0;
  while (i < raw.length) {
    const nul = raw.indexOf('\0', i);
    if (nul === -1) break;
    const entry = raw.slice(i, nul);
    i = nul + 1;
    if (!entry) continue;
    const firstTab = entry.indexOf('\t');
    const secondTab = entry.indexOf('\t', firstTab + 1);
    if (firstTab === -1 || secondTab === -1) continue;
    const added = entry.slice(0, firstTab);
    const removed = entry.slice(firstTab + 1, secondTab);
    const path = entry.slice(secondTab + 1);
    if (!path) continue;
    entries.push({ path, binary: added === '-' && removed === '-' });
  }
  return entries;
}

export function scanCommitRange(args) {
  const baseSha = git(args.repoDir, ['rev-parse', args.base]).trim();
  const headSha = git(args.repoDir, ['rev-parse', args.head]).trim();
  if (baseSha === headSha) {
    console.log('Base equals head; nothing to scan.');
    return 0;
  }

  const commits = git(args.repoDir, ['rev-list', '--reverse', `${baseSha}..${headSha}`])
    .trim()
    .split('\n')
    .filter(Boolean);

  if (commits.length === 0) {
    console.log('No commits in range; nothing to scan.');
    return 0;
  }

  const workRoot = mkdtempSync(join(tmpdir(), 'th-range-'));
  let scanDir = join(workRoot, 'batch-0');
  let batchIndex = 0;
  let stagedCount = 0;

  const flushBatch = () => {
    if (stagedCount === 0) return 0;
    const status = runTrufflehogFilesystem(scanDir, args);
    rmSync(scanDir, { recursive: true, force: true });
    stagedCount = 0;
    batchIndex++;
    scanDir = join(workRoot, `batch-${batchIndex}`);
    return status;
  };

  try {
    mkdirSync(scanDir, { recursive: true });
    for (const commit of commits) {
      const raw = git(args.repoDir, [
        'diff-tree',
        '--no-commit-id',
        '--numstat',
        '-r',
        '-z',
        '-m',
        '--first-parent',
        commit,
      ]);
      const files = parseNumstatZ(raw);
      for (const { path: relPath, binary } of files) {
        if (hasPathCollision(scanDir, relPath)) {
          const status = flushBatch();
          if (status !== 0) return status;
          mkdirSync(scanDir, { recursive: true });
        }
        const target = join(scanDir, relPath);
        mkdirSync(dirname(target), { recursive: true });
        if (binary) {
          // For binary files, extract the blob at `commit` if it exists (not deleted).
          const blob = spawnSync('git', [
            '-C',
            args.repoDir,
            'cat-file',
            '-e',
            `${commit}:${relPath}`,
          ]);
          if (blob.status === 0) {
            const bytes = git(args.repoDir, ['show', `${commit}:${relPath}`], null);
            writeFileSync(target, bytes);
            stagedCount++;
          }
        } else {
          const patch = git(args.repoDir, [
            'show',
            '--format=',
            '--unified=0',
            '-m',
            '--first-parent',
            commit,
            '--',
            relPath,
          ]);
          if (patch.length > 0) {
            appendFileSync(target, `${patch}\n`);
            stagedCount++;
          }
        }
      }
    }
    return flushBatch();
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = parseArgs(process.argv.slice(2));
  process.exit(scanCommitRange(args));
}
