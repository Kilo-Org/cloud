#!/usr/bin/env node
/**
 * Fast commit-range secret scanner for TruffleHog on large monorepos.
 *
 * `trufflehog git file://.` clones the entire local repository (including
 * Blacksmith's ~2.5 GB git-mirror alternates) into /tmp before walking a few
 * commits (~78s overhead per job). Instead, this script extracts added lines
 * (stripping leading `+` diff prefixes and ignoring `-` deletions, matching
 * TruffleHog's `pkg/gitparse`), binary blobs, and commit metadata across
 * `base..head` into a temp directory preserving exact repository-relative paths
 * so anchored `^...$` patterns in `.github/trufflehog-exclude-paths.txt` match
 * identically, then runs `trufflehog filesystem .` (~1-3s total).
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
 * Extracts only added hunk lines from unified diff output, stripping the
 * leading `+` marker and ignoring diff headers and removed (`-`) lines so
 * multi-line detectors (PEM private keys, GCP service-account JSON) match
 * identically to `trufflehog git` and secret removals do not false-positive.
 */
export function extractAddedDiffLines(unifiedDiff) {
  const lines = unifiedDiff.split('\n');
  const added = [];
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) {
      added.push(line.slice(1));
    }
  }
  return added.length > 0 ? `${added.join('\n')}\n` : '';
}

/**
 * Drizzle writes a full-schema snapshot for every migration, so a new
 * `NNNN_snapshot.json` repeats the entire previous snapshot plus a handful of
 * changed lines. Extracting the added lines relative to the previous snapshot
 * in the same commit keeps scanning new content without re-reading unchanged
 * schema definitions that are already present in the base tree.
 */
const SNAPSHOT_PATH = /^(.*\/meta\/)(\d{4})_snapshot\.json$/;

function findPreviousSnapshotPath(repoDir, commit, relPath) {
  const match = SNAPSHOT_PATH.exec(relPath);
  if (!match) return null;
  const dir = match[1];
  const idx = Number(match[2]);
  const listing = git(repoDir, ['ls-tree', '-r', '-z', '--name-only', commit, '--', dir]);
  let previous = null;
  let previousIdx = -1;
  for (const candidate of listing.split('\0')) {
    if (!candidate) continue;
    const candidateMatch = SNAPSHOT_PATH.exec(candidate);
    if (!candidateMatch || candidateMatch[1] !== dir) continue;
    const candidateIdx = Number(candidateMatch[2]);
    if (candidateIdx < idx && candidateIdx > previousIdx) {
      previous = candidate;
      previousIdx = candidateIdx;
    }
  }
  return previous;
}

function extractAddedLinesBetween(before, after) {
  if (before === after) return '';
  const diffDir = mkdtempSync(join(tmpdir(), 'th-snapshot-'));
  try {
    const beforePath = join(diffDir, 'before.json');
    const afterPath = join(diffDir, 'after.json');
    writeFileSync(beforePath, before);
    writeFileSync(afterPath, after);
    const result = spawnSync(
      'git',
      ['diff', '--no-index', '--no-color', '--unified=0', '--', beforePath, afterPath],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
    );
    if (result.error) throw result.error;
    if (result.status !== 0 && result.status !== 1) {
      throw new Error(`git diff --no-index failed (exit ${result.status}): ${result.stderr ?? ''}`);
    }
    return extractAddedDiffLines(result.stdout ?? '');
  } finally {
    rmSync(diffDir, { recursive: true, force: true });
  }
}

function extractAddedSnapshotLines(repoDir, commit, relPath) {
  if (!SNAPSHOT_PATH.test(relPath)) return null;
  if (!blobExistsAtCommit(repoDir, commit, relPath)) return null;
  const previousPath = findPreviousSnapshotPath(repoDir, commit, relPath);
  if (!previousPath) return null;
  const previousContent = git(repoDir, ['show', `${commit}:${previousPath}`]);
  const currentContent = git(repoDir, ['show', `${commit}:${relPath}`]);
  return extractAddedLinesBetween(previousContent, currentContent);
}

/**
 * Returns true if creating a file at `targetPath` under `scanDir` would collide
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
 * Checks whether `commit:relPath` exists as a blob in git. Returns true if it
 * exists, false if the path was deleted in `commit`, and throws on unexpected
 * git/spawn errors so scanning fails closed.
 */
function blobExistsAtCommit(repoDir, commit, relPath) {
  const probe = spawnSync('git', ['-C', repoDir, 'cat-file', '-t', `${commit}:${relPath}`], {
    encoding: 'utf8',
  });
  if (probe.error) throw probe.error;
  if (probe.signal) {
    throw new Error(`git cat-file terminated by signal ${probe.signal} for ${commit}:${relPath}`);
  }
  if (probe.status === 0) {
    return probe.stdout.trim() === 'blob';
  }
  const stderr = (probe.stderr ?? '').trim();
  if (/does not exist|Not a valid object name|path .* exists on disk/i.test(stderr)) {
    return false;
  }
  throw new Error(`git cat-file failed (exit ${probe.status}) for ${commit}:${relPath}: ${stderr}`);
}

/**
 * Parses `git diff-tree --root --no-commit-id --numstat -r -z -m --first-parent <commit>`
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

const COMMIT_METADATA_FILE = '.trufflehog-commit-metadata.txt';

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
  const binaryPathsInBatch = new Set();

  const flushBatch = () => {
    const status = stagedCount === 0 ? 0 : runTrufflehogFilesystem(scanDir, args);
    rmSync(scanDir, { recursive: true, force: true });
    stagedCount = 0;
    binaryPathsInBatch.clear();
    batchIndex++;
    scanDir = join(workRoot, `batch-${batchIndex}`);
    return status;
  };

  try {
    mkdirSync(scanDir, { recursive: true });
    for (const commit of commits) {
      // Stage commit author, committer, message, and notes so secrets in
      // commit metadata (including `--allow-empty` commits) are scanned.
      const metadata = git(args.repoDir, [
        'show',
        '-s',
        '--format=%an <%ae>%n%cn <%ce>%n%B%n%N',
        commit,
      ]);
      if (metadata.trim().length > 0) {
        appendFileSync(join(scanDir, COMMIT_METADATA_FILE), `${metadata}\n`);
        stagedCount++;
      }

      const raw = git(args.repoDir, [
        'diff-tree',
        '--root',
        '--no-renames',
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
        let target = join(scanDir, relPath);
        const needsFlush =
          hasPathCollision(scanDir, relPath) ||
          (existsSync(target) && (binary || binaryPathsInBatch.has(relPath)));
        if (needsFlush) {
          const status = flushBatch();
          if (status !== 0) return status;
          mkdirSync(scanDir, { recursive: true });
          target = join(scanDir, relPath);
        }
        if (binary) {
          if (blobExistsAtCommit(args.repoDir, commit, relPath)) {
            const bytes = git(args.repoDir, ['show', `${commit}:${relPath}`], null);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, bytes);
            binaryPathsInBatch.add(relPath);
            stagedCount++;
          }
        } else {
          const addedSnapshotText = extractAddedSnapshotLines(args.repoDir, commit, relPath);
          let addedText = addedSnapshotText;
          if (addedText === null) {
            const patch = git(args.repoDir, [
              'show',
              '--format=',
              '--unified=0',
              '-m',
              '--first-parent',
              commit,
              '--',
              `:(literal)${relPath}`,
            ]);
            addedText = extractAddedDiffLines(patch);
          }
          if (addedText.length > 0) {
            mkdirSync(dirname(target), { recursive: true });
            appendFileSync(target, addedText);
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

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  process.exit(scanCommitRange(args));
}
