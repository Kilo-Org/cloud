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
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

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

function readBaseBlob(repoDir, baseSha, relPath) {
  const result = spawnSync('git', ['-C', repoDir, 'cat-file', 'blob', `${baseSha}:${relPath}`], {
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error || result.signal != null || result.status !== 0) return null;
  return result.stdout;
}

const GENERATED_SNAPSHOT_NAME = /^(\d+)_snapshot\.json$/u;

/**
 * Finds the closest numbered Drizzle migration snapshot predecessor in the same
 * `meta` directory at base, such as `0591_snapshot.json` for a newly added
 * `0592_snapshot.json`. Generated snapshots copy the whole schema from the
 * previous snapshot, so an unverified finding inherited unchanged from the
 * predecessor already existed in the base tree. Restricting the lookup to
 * `meta/<digits>_snapshot.json` keeps arbitrary digit-bearing files from
 * inheriting suppression.
 */
function findBaseSequencePredecessor(repoDir, baseSha, relPath) {
  const slash = relPath.lastIndexOf('/');
  if (slash === -1) return null;
  const dir = relPath.slice(0, slash);
  if (dir.split('/').at(-1) !== 'meta') return null;
  const name = relPath.slice(slash + 1);
  const match = GENERATED_SNAPSHOT_NAME.exec(name);
  if (!match) return null;
  const current = Number(match[1]);
  if (!Number.isSafeInteger(current)) return null;
  const tree = `${baseSha}:${dir}`;
  const result = spawnSync('git', ['-C', repoDir, 'ls-tree', '-z', tree], {
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0) return null;
  let best = null;
  let bestValue = -1;
  for (const record of result.stdout.split('\0')) {
    if (record.length === 0) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const [, type] = record.slice(0, tab).split(' ');
    if (type !== 'blob') continue;
    const entry = record.slice(tab + 1);
    const candidate = GENERATED_SNAPSHOT_NAME.exec(entry);
    if (candidate === null) continue;
    const value = Number(candidate[1]);
    if (!Number.isSafeInteger(value) || value >= current || value < bestValue) continue;
    if (value === bestValue && best !== null && entry >= best) continue;
    bestValue = value;
    best = entry;
  }
  if (best === null) return null;
  return `${dir}/${best}`;
}

function normalizeFindingPath(finding) {
  const relPath = finding?.SourceMetadata?.Data?.Filesystem?.file;
  if (typeof relPath !== 'string') return null;
  const normalized = relPath.replace(/^\.\//u, '');
  if (
    normalized === COMMIT_METADATA_FILE ||
    normalized.length === 0 ||
    normalized.startsWith('/') ||
    normalized.includes('\0') ||
    normalized.includes('\\') ||
    normalized.split('/').includes('..')
  ) {
    return null;
  }
  return normalized;
}

function findingKey(finding) {
  if (typeof finding?.Raw !== 'string' || finding.Raw.length === 0) return null;
  if (finding.RawV2 !== undefined && finding.RawV2 !== null && typeof finding.RawV2 !== 'string') {
    return null;
  }
  const detector =
    typeof finding.DetectorName === 'string' && finding.DetectorName.length > 0
      ? finding.DetectorName
      : typeof finding.DetectorType === 'number'
        ? String(finding.DetectorType)
        : '';
  if (detector.length === 0) return null;
  const decoder = typeof finding.DecoderName === 'string' ? finding.DecoderName : '';
  const rawV2 = typeof finding.RawV2 === 'string' ? finding.RawV2 : '';
  return JSON.stringify([detector, decoder, finding.Raw, rawV2]);
}

/**
 * Loads base-blob findings for every uncached path in `relPaths` with a single
 * staged tree and one filesystem scan, then records each path's set in `cache`.
 * Paths that are missing or non-blob at base keep an empty set.
 */
function loadBaseFindings(args, baseSha, relPaths, cache) {
  const pending = [];
  for (const relPath of relPaths) {
    if (cache.has(relPath)) continue;
    pending.push(relPath);
    cache.set(relPath, new Set());
  }
  if (pending.length === 0) return;

  const baseDir = mkdtempSync(join(tmpdir(), 'th-base-'));
  try {
    const resolvedBase = resolve(baseDir);
    const stagedOwners = new Map();
    for (const relPath of pending) {
      let basePath = relPath;
      let content = readBaseBlob(args.repoDir, baseSha, relPath);
      if (content === null) {
        const predecessor = findBaseSequencePredecessor(args.repoDir, baseSha, relPath);
        if (predecessor === null) continue;
        basePath = predecessor;
        content = readBaseBlob(args.repoDir, baseSha, predecessor);
      }
      if (content === null) continue;
      const target = join(baseDir, basePath);
      if (!resolve(target).startsWith(`${resolvedBase}${sep}`)) continue;
      if (hasPathCollision(baseDir, basePath)) continue;
      if (!stagedOwners.has(basePath)) {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
        stagedOwners.set(basePath, []);
      }
      stagedOwners.get(basePath).push(relPath);
    }
    if (stagedOwners.size === 0) return;

    const thArgs = ['filesystem', '.', '--no-update', '--no-verification', '--json'];
    if (args.excludePaths) {
      thArgs.push(`--exclude-paths=${resolve(args.repoDir, args.excludePaths)}`);
    }
    const result = spawnSync(args.trufflehogBin, thArgs, {
      cwd: baseDir,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    if (result.error || result.signal != null || result.status !== 0) return;
    for (const line of (result.stdout ?? '').split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const stagedPath = normalizeFindingPath(parsed);
      const owners = stagedPath === null ? undefined : stagedOwners.get(stagedPath);
      if (owners === undefined) continue;
      const key = findingKey(parsed);
      if (key === null) continue;
      for (const owner of owners) cache.get(owner).add(key);
    }
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

/**
 * Legacy keyword-scoped detectors can report pre-existing identifiers again
 * when a commit touches lines in that file. An unverified finding is only
 * suppressed when scanning the base blob of the same path with TruffleHog
 * produces the exact same detector, decoder, Raw, and RawV2 tuple. Verified
 * results, commit metadata, multi-part findings whose RawV2 differs from base,
 * and paths absent (or non-blob) at base are never suppressed.
 */
function findingAlreadyInBase(finding, baseFindingsCache) {
  if (finding?.Verified === true) return false;
  const relPath = normalizeFindingPath(finding);
  if (relPath === null) return false;
  const key = findingKey(finding);
  if (key === null) return false;
  return baseFindingsCache.get(relPath)?.has(key) === true;
}

function runTrufflehogFilesystem(scanDir, args, baseSha, baseFindingsCache) {
  const thArgs = ['filesystem', '.', '--no-update', '--fail', '--json'];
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
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.stderr) process.stderr.write(result.stderr);
  const status = result.signal != null ? 1 : (result.status ?? 1);
  const scanCompleted = result.signal == null && (status === 0 || status === 183);
  const lines = (result.stdout ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.length > 0);
  if (lines.length === 0) return status;
  const entries = lines.map(line => {
    try {
      return { line, finding: JSON.parse(line) };
    } catch {
      return { line, finding: null };
    }
  });
  if (scanCompleted) {
    const neededPaths = new Set();
    for (const { finding } of entries) {
      if (finding === null || finding.Verified === true) continue;
      const relPath = normalizeFindingPath(finding);
      if (relPath === null || findingKey(finding) === null) continue;
      if (!baseFindingsCache.has(relPath)) neededPaths.add(relPath);
    }
    if (neededPaths.size > 0) {
      loadBaseFindings(args, baseSha, neededPaths, baseFindingsCache);
    }
  }
  let unsuppressed = 0;
  for (const { line, finding } of entries) {
    if (finding !== null && scanCompleted && findingAlreadyInBase(finding, baseFindingsCache)) {
      continue;
    }
    process.stdout.write(`${line}\n`);
    unsuppressed++;
  }
  if (unsuppressed === 0) {
    return scanCompleted ? 0 : status;
  }
  return status === 0 ? 1 : status;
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

const INITIAL_DEEPEN_DEPTH = 64;

function readShallowBoundaries(repoDir) {
  const shallowFile = git(repoDir, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'shallow',
  ]).trim();
  if (!existsSync(shallowFile)) return new Set();
  return new Set(readFileSync(shallowFile, 'utf8').split('\n').filter(Boolean));
}

function sameCommitSet(left, right) {
  return left.size === right.size && [...left].every(commit => right.has(commit));
}

function rootCommits(repoDir, rev) {
  return git(repoDir, ['rev-list', '--max-parents=0', rev]).trim().split('\n').filter(Boolean);
}

/**
 * Returns true when every commit in `commits` descends from `ancestor`.
 * Callers only check commits reachable from `headSha`, so any commit missing
 * from the ancestry path could be an ancestor of a shallow boundary commit.
 */
function ancestorOfEveryCommit(repoDir, ancestor, headSha, commits) {
  const descendants = new Set(
    git(repoDir, ['rev-list', '--ancestry-path', `${ancestor}..${headSha}`])
      .trim()
      .split('\n')
      .filter(Boolean)
  );
  return commits.every(commit => descendants.has(commit));
}

function rangeNeedsDeepening(repoDir, baseSha, headSha, commits, cutOff) {
  if (cutOff.size === 0) return false;
  if (commits.some(commit => cutOff.has(commit))) return true;
  if (commits.length === 0) return false;
  const baseBoundaries = rootCommits(repoDir, baseSha).filter(commit => cutOff.has(commit));
  if (baseBoundaries.length === 0) return false;
  // A shallow boundary on the base path hides its parents. If any range commit
  // does not descend from that boundary, it may actually be one of those hidden
  // ancestors of base and must be excluded by deepening the base history.
  return baseBoundaries.some(
    boundary => !ancestorOfEveryCommit(repoDir, boundary, headSha, commits)
  );
}

/**
 * In a shallow clone, git reports a cut-off commit as a root commit, so its diff
 * is the whole repository. If the range holds one, or a shallow base hides the
 * fork point, deepen both endpoints in bounded steps until the range is complete,
 * without old file contents: git loads the few old blobs the range needs.
 */
function ensureCompleteRange(repoDir, baseSha, headSha, commits) {
  let cutOff = readShallowBoundaries(repoDir);
  if (!rangeNeedsDeepening(repoDir, baseSha, headSha, commits, cutOff)) return commits;
  const endpoints = baseSha === headSha ? [headSha] : [baseSha, headSha];
  let depth = INITIAL_DEEPEN_DEPTH;
  for (;;) {
    git(repoDir, [
      'fetch',
      `--deepen=${depth}`,
      '--filter=blob:none',
      '--no-tags',
      '--quiet',
      'origin',
      ...endpoints,
    ]);
    depth *= 2;
    const nextCutOff = readShallowBoundaries(repoDir);
    const nextCommits = listCommits(repoDir, baseSha, headSha);
    if (!rangeNeedsDeepening(repoDir, baseSha, headSha, nextCommits, nextCutOff)) {
      return nextCommits;
    }
    if (sameCommitSet(nextCutOff, cutOff)) {
      throw new Error('shallow history stopped deepening before reaching the scan range');
    }
    cutOff = nextCutOff;
  }
}

function listCommits(repoDir, baseSha, headSha) {
  return git(repoDir, ['rev-list', '--reverse', `${baseSha}..${headSha}`])
    .trim()
    .split('\n')
    .filter(Boolean);
}

const COMMIT_METADATA_FILE = '.trufflehog-commit-metadata.txt';

export function scanCommitRange(args) {
  const baseSha = git(args.repoDir, ['rev-parse', args.base]).trim();
  const headSha = git(args.repoDir, ['rev-parse', args.head]).trim();
  if (baseSha === headSha) {
    console.log('Base equals head; nothing to scan.');
    return 0;
  }

  const commits = ensureCompleteRange(
    args.repoDir,
    baseSha,
    headSha,
    listCommits(args.repoDir, baseSha, headSha)
  );

  if (commits.length === 0) {
    console.log('No commits in range; nothing to scan.');
    return 0;
  }

  const workRoot = mkdtempSync(join(tmpdir(), 'th-range-'));
  let scanDir = join(workRoot, 'batch-0');
  let batchIndex = 0;
  let stagedCount = 0;
  const binaryPathsInBatch = new Set();
  const baseFindingsCache = new Map();

  const flushBatch = () => {
    const status =
      stagedCount === 0 ? 0 : runTrufflehogFilesystem(scanDir, args, baseSha, baseFindingsCache);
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
          const addedText = extractAddedDiffLines(patch);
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
