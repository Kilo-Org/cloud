import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExecResult, ProcessOptions } from '../utils.js';
import {
  REVIEW_ALL_HEADS_REFSPEC,
  REVIEW_HISTORY_DEEPEN,
  REVIEW_HISTORY_STEPS,
  verifiedLocalReviewCommit,
} from '../git-review-ref.js';
import { BITMAP_CLONE_HISTORY_DEEPEN } from './repository-preparation.js';
import {
  closePinnedDescriptor,
  openPinnedDirectory,
  openPinnedDirectoryAt,
  openPinnedFileAt,
  pinnedDescriptorPath,
} from './sandbox-files.js';

type Git = (args: string[], options: ProcessOptions) => Promise<ExecResult>;

const SEED_REF_PREFIX = 'refs/kilo/have/';
const SEED_MAX_TIPS = 512;
const LOCAL_OBJECT_ID = /^[0-9a-f]{40}$/;
const LOOSE_DIRECTORY = /^[0-9a-f]{2}$/;
const LOOSE_OBJECT = /^[0-9a-f]{38}$/;
const SNAPSHOT_DIRECTORY_MODE = 0o750;
const SNAPSHOT_FILE_MODE = 0o640;
const SNAPSHOT_YIELD_INTERVAL = 64;
const SNAPSHOT_MAX_ENTRIES = 10_000;
const SNAPSHOT_DIRECTORY_WORKERS = 4;
const SNAPSHOT_FILE_WORKERS = 4;

type LocalSeed = {
  objects: string;
  commits: string[];
};

function yieldSnapshot(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

async function readSnapshotDirectory(fd: number): Promise<string[] | null> {
  const directory = await fs.opendir(pinnedDescriptorPath(fd));
  const entries: string[] = [];
  try {
    for (;;) {
      const entry = await directory.read();
      if (entry === null) return entries;
      if (entries.length >= SNAPSHOT_MAX_ENTRIES) return null;
      entries.push(entry.name);
    }
  } finally {
    await directory.close();
  }
}

async function createSnapshotDirectory(directory: string, gid: number): Promise<void> {
  await fs.mkdir(directory);
  await fs.chown(directory, -1, gid);
  await fs.chmod(directory, SNAPSHOT_DIRECTORY_MODE);
}

async function placeSnapshotFile(
  sourceFd: number,
  destinationDirectory: string,
  name: string,
  gid: number
): Promise<void> {
  const destination = path.join(destinationDirectory, name);
  await fs.copyFile(pinnedDescriptorPath(sourceFd), destination, fsConstants.COPYFILE_FICLONE);
  await fs.chown(destination, -1, gid);
  await fs.chmod(destination, SNAPSHOT_FILE_MODE);
}

/**
 * Runs a fixed number of workers over the items. A failing or invalid item
 * stops new work from being scheduled, but every worker already in flight is
 * awaited before the failure is reported so descriptors and partial copies are
 * settled before callers fall back or remove the scratch directory.
 */
async function runSnapshotPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<boolean>,
  stop: { stopped: boolean } = { stopped: false }
): Promise<boolean> {
  let next = 0;
  let invalid = false;
  let processed = 0;
  const runnerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: runnerCount }, async () => {
    while (!stop.stopped) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      try {
        if (!(await worker(items[index]))) {
          invalid = true;
          stop.stopped = true;
          return;
        }
      } catch (error) {
        stop.stopped = true;
        throw error;
      }
      processed += 1;
      if (processed % SNAPSHOT_YIELD_INTERVAL === 0) await yieldSnapshot();
    }
  });
  let hasError = false;
  let firstError: unknown;
  for (const result of await Promise.allSettled(runners)) {
    if (result.status === 'rejected' && !hasError) {
      hasError = true;
      firstError = result.reason;
    }
  }
  if (hasError) throw firstError;
  return !invalid;
}

async function snapshotInfoDirectory(infoFd: number): Promise<boolean> {
  const entries = await readSnapshotDirectory(infoFd);
  if (entries === null) return false;
  return !entries.includes('alternates') && !entries.includes('http-alternates');
}

async function snapshotFiles(
  sourceFd: number,
  destinationDirectory: string,
  entries: string[],
  gid: number,
  reject: (entry: string) => boolean,
  copy: (entry: string) => boolean,
  stop: { stopped: boolean }
): Promise<boolean> {
  return runSnapshotPool(
    entries,
    SNAPSHOT_FILE_WORKERS,
    async entry => {
      if (reject(entry)) return false;
      const fileFd = openPinnedFileAt(sourceFd, entry);
      if (fileFd === null) return false;
      try {
        const stat = await fs.stat(pinnedDescriptorPath(fileFd));
        if (!stat.isFile()) return false;
        if (copy(entry)) await placeSnapshotFile(fileFd, destinationDirectory, entry, gid);
        return true;
      } finally {
        closePinnedDescriptor(fileFd);
      }
    },
    stop
  );
}

async function snapshotPackDirectory(
  sourceFd: number,
  destinationDirectory: string,
  gid: number,
  stop: { stopped: boolean }
): Promise<boolean> {
  await createSnapshotDirectory(destinationDirectory, gid);
  const entries = await readSnapshotDirectory(sourceFd);
  if (entries === null) return false;
  return snapshotFiles(
    sourceFd,
    destinationDirectory,
    entries,
    gid,
    entry => entry.endsWith('.promisor'),
    () => true,
    stop
  );
}

async function snapshotLooseDirectory(
  parentFd: number,
  name: string,
  destinationObjects: string,
  gid: number,
  stop: { stopped: boolean }
): Promise<boolean> {
  const sourceFd = openPinnedDirectoryAt(parentFd, name);
  if (sourceFd === null) return false;
  try {
    const destinationDirectory = path.join(destinationObjects, name);
    await createSnapshotDirectory(destinationDirectory, gid);
    const entries = await readSnapshotDirectory(sourceFd);
    if (entries === null) return false;
    return await snapshotFiles(
      sourceFd,
      destinationDirectory,
      entries,
      gid,
      () => false,
      entry => LOOSE_OBJECT.test(entry),
      stop
    );
  } finally {
    closePinnedDescriptor(sourceFd);
  }
}

type SnapshotDirectoryTask = { kind: 'pack' } | { kind: 'loose'; name: string };

/**
 * Snapshot the checkout's object store through descriptor-pinned, no-follow
 * traversal. The wrapper's Git only ever opens the root-owned snapshot, so a
 * workload racing the checkout path cannot redirect it to another directory.
 */
async function snapshotObjectStore(
  workspace: string,
  relativeSegments: string[],
  destination: string,
  gid: number
): Promise<boolean> {
  const objectsFd = openPinnedDirectory(workspace, relativeSegments.join('/'));
  if (objectsFd === null) return false;
  try {
    await createSnapshotDirectory(destination, gid);
    const entries = await readSnapshotDirectory(objectsFd);
    if (entries === null) return false;
    let sawInfo = false;
    let sawPack = false;
    const directories: SnapshotDirectoryTask[] = [];
    for (const entry of entries) {
      if (entry === 'info') {
        sawInfo = true;
      } else if (entry === 'pack') {
        sawPack = true;
        directories.push({ kind: 'pack' });
      } else if (LOOSE_DIRECTORY.test(entry)) {
        directories.push({ kind: 'loose', name: entry });
      } else {
        return false;
      }
    }
    if (!sawInfo || !sawPack) return false;
    const infoFd = openPinnedDirectoryAt(objectsFd, 'info');
    if (infoFd === null) return false;
    try {
      if (!(await snapshotInfoDirectory(infoFd))) return false;
    } finally {
      closePinnedDescriptor(infoFd);
    }
    const stop = { stopped: false };
    return await runSnapshotPool(
      directories,
      SNAPSHOT_DIRECTORY_WORKERS,
      async task => {
        if (task.kind === 'pack') {
          const packFd = openPinnedDirectoryAt(objectsFd, 'pack');
          if (packFd === null) return false;
          try {
            return await snapshotPackDirectory(packFd, path.join(destination, 'pack'), gid, stop);
          } finally {
            closePinnedDescriptor(packFd);
          }
        }
        return await snapshotLooseDirectory(objectsFd, task.name, destination, gid, stop);
      },
      stop
    );
  } finally {
    closePinnedDescriptor(objectsFd);
  }
}

async function readLocalSeed(
  input: IsolatedWorkspaceGit,
  scratch: string
): Promise<LocalSeed | null> {
  const local = async (args: string[]): Promise<string | null> => {
    const result = await input.runLocal(args, input.options);
    return result.exitCode === 0 ? result.stdout.trim() : null;
  };
  try {
    if (input.options.cwd === undefined) return null;
    const workspace = await fs.realpath(input.options.cwd);
    const layout = await local([
      'rev-parse',
      '--is-shallow-repository',
      '--path-format=absolute',
      '--git-path',
      'objects',
    ]);
    const [shallow, objects, ...extra] = layout?.split('\n') ?? [];
    if (shallow !== 'false' || !objects || extra.length > 0) return null;
    if (!path.isAbsolute(objects)) return null;
    const relative = path.relative(workspace, objects);
    if (
      relative === '' ||
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      return null;
    const segments = relative.split(path.sep);
    if (segments.some(segment => segment === '' || segment === '.' || segment === '..'))
      return null;
    const refs = await local([
      'for-each-ref',
      '--sort=-creatordate',
      `--count=${SEED_MAX_TIPS}`,
      '--format=%(objecttype) %(objectname) %(*objecttype) %(*objectname)',
    ]);
    if (refs === null) return null;
    const commits: string[] = [];
    const seen = new Set<string>();
    for (const line of refs.split('\n')) {
      const [type, name, peeledType, peeled] = line.trim().split(/\s+/);
      const commit = type === 'commit' ? name : peeledType === 'commit' ? peeled : undefined;
      if (commit === undefined || !LOCAL_OBJECT_ID.test(commit) || seen.has(commit)) continue;
      seen.add(commit);
      commits.push(commit);
    }
    if (commits.length === 0) return null;
    const snapshot = path.join(scratch, 'workload-objects');
    if (!(await snapshotObjectStore(workspace, segments, snapshot, input.workloadGid))) {
      return null;
    }
    return { objects: snapshot, commits };
  } catch {
    return null;
  }
}

async function createBareRepository(bare: string): Promise<void> {
  await fs.mkdir(path.join(bare, 'objects', 'info'), { recursive: true });
  await fs.mkdir(path.join(bare, 'objects', 'pack'), { recursive: true });
  await fs.mkdir(path.join(bare, 'refs', 'heads'), { recursive: true });
  await fs.mkdir(path.join(bare, 'refs', 'tags'), { recursive: true });
  await fs.writeFile(path.join(bare, 'HEAD'), 'ref: refs/heads/master\n');
  await fs.writeFile(
    path.join(bare, 'config'),
    '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n'
  );
}

async function seedBareRepository(bare: string, seed: LocalSeed): Promise<void> {
  await fs.writeFile(path.join(bare, 'objects', 'info', 'alternates'), `${seed.objects}\n`);
  const lines = ['# pack-refs with: peeled fully-peeled sorted '];
  const width = String(SEED_MAX_TIPS).length;
  for (const [index, commit] of seed.commits.entries()) {
    lines.push(`${commit} ${SEED_REF_PREFIX}${String(index + 1).padStart(width, '0')}`);
  }
  await fs.writeFile(path.join(bare, 'packed-refs'), `${lines.join('\n')}\n`);
}

async function grantWorkloadReadAccess(scratch: string, bare: string, gid: number): Promise<void> {
  const visit = async (directory: string): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        await fs.unlink(child);
        continue;
      }
      if (entry.isDirectory()) {
        await visit(child);
        await fs.chown(child, -1, gid);
        await fs.chmod(child, SNAPSHOT_DIRECTORY_MODE);
      } else if (entry.isFile()) {
        await fs.chown(child, -1, gid);
        await fs.chmod(child, SNAPSHOT_FILE_MODE);
      }
    }
  };
  await visit(bare);
  await fs.chown(bare, -1, gid);
  await fs.chmod(bare, SNAPSHOT_DIRECTORY_MODE);
  await fs.chown(scratch, -1, gid);
  await fs.chmod(scratch, SNAPSHOT_DIRECTORY_MODE);
}

type IsolatedWorkspaceGit = {
  remoteUrl: string;
  expectedHeadSha?: string;
  reviewHistoryStep?: (typeof REVIEW_HISTORY_STEPS)[number];
  remoteConfig: string[];
  remoteEnv: Record<string, string>;
  options: ProcessOptions;
  workloadGid: number;
  runRemote: Git;
  runLocal: Git;
};

// Workload Git has no remote credentials. Supply just the verified commit's
// tree in a second bundle, leaving historical and unrelated blobs behind.
async function bundleReviewTree(
  input: IsolatedWorkspaceGit,
  remoteOptions: ProcessOptions,
  bare: string,
  bundle: string
): Promise<ExecResult | undefined> {
  if (input.expectedHeadSha === undefined) return undefined;
  const commit = await verifiedLocalReviewCommit(
    {
      workspacePath: bare,
      signal: remoteOptions.signal,
      runGit: (args, options) => input.runRemote(args, { ...remoteOptions, ...options }),
    },
    input.expectedHeadSha
  );
  if (!commit) return undefined;
  const options = { ...remoteOptions, cwd: bare };
  const treeRef = 'refs/kilo/review-tree';
  const ref = await input.runRemote(
    ['--no-lazy-fetch', 'update-ref', treeRef, `${commit}^{tree}`],
    options
  );
  if (ref.exitCode !== 0) return ref;
  return input.runRemote(
    [...input.remoteConfig, 'bundle', 'create', '--progress', bundle, treeRef],
    options
  );
}

/**
 * Fetches into a fresh wrapper-owned repository and imports its refs as the
 * workload. The wrapper never opens Git configuration from the checkout and
 * the workload only gets read access to the fetched objects and refs.
 */
export async function fetchIsolatedWorkspace(
  input: IsolatedWorkspaceGit,
  ref: string | undefined
): Promise<ExecResult> {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo-git-fetch-'));
  const bare = path.join(scratch, 'repository');
  const bundle = path.join(scratch, 'transfer.bundle');
  const remoteOptions = {
    ...input.options,
    cwd: scratch,
    env: { ...input.remoteEnv, GIT_CEILING_DIRECTORIES: path.dirname(scratch) },
  };
  // An unstamped review retry may need the advertised refs of a normal clone.
  // Only recognize the fixed refspec, never forward an arbitrary mapping.
  const expandReview = ref === REVIEW_ALL_HEADS_REFSPEC;
  const historyStep = input.reviewHistoryStep;
  const branches = ref === undefined || expandReview;
  // Git suppresses progress over pipes unless forced. Rebuilding the command
  // must not leave an inactivity-bounded transfer silent until it completes.
  const progress =
    input.options.inactivityTimeoutMs !== undefined || historyStep || expandReview
      ? ['--progress']
      : [];
  const localFetchFlags = [...progress, ref === undefined ? '--prune' : '--no-tags'];
  const branch = ref === undefined || ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
  const fetchRef = branches ? '+refs/heads/*:refs/heads/*' : `${branch}:refs/kilo/fetched`;
  try {
    let blobless = false;
    if (expandReview || historyStep) {
      const filter = await input.runLocal(
        ['config', '--get', 'remote.origin.partialclonefilter'],
        input.options
      );
      if (filter.terminationReason || (filter.exitCode !== 0 && filter.exitCode !== 1))
        return filter;
      blobless = filter.exitCode === 0 && filter.stdout.trim() === 'blob:none';
    }
    // A promisor pack cannot serve as a complete local seed.
    const seed = blobless || historyStep ? null : await readLocalSeed(input, scratch);
    await createBareRepository(bare);
    if (seed !== null) await seedBareRepository(bare, seed);
    // The scratch repository is discarded after the import; prevent fetch from
    // starting a detached maintenance process that could repack it concurrently.
    const fetched = await input.runRemote(
      [
        '-c',
        'maintenance.auto=false',
        ...input.remoteConfig,
        'fetch',
        '--no-write-fetch-head',
        ...progress,
        // The scratch repository starts empty, so use an absolute window.
        ...(historyStep === REVIEW_HISTORY_STEPS[0]
          ? [`--depth=${1 + BITMAP_CLONE_HISTORY_DEEPEN + REVIEW_HISTORY_DEEPEN}`]
          : []),
        ...(blobless ? ['--filter=blob:none'] : []),
        ...(ref === undefined ? [] : ['--no-tags']),
        '--',
        input.remoteUrl,
        fetchRef,
      ],
      { ...remoteOptions, cwd: bare }
    );
    if (fetched.exitCode !== 0) return fetched;
    if (historyStep) {
      // Bundle import cannot move an existing shallow boundary. Serve the
      // scratch history locally, without changing FETCH_HEAD, the pinned
      // target ref or the workload's persistent promisor configuration.
      await grantWorkloadReadAccess(scratch, bare, input.workloadGid);
      const remote = path.basename(scratch);
      return await input.runLocal(
        [
          '-c',
          'protocol.file.allow=always',
          '-c',
          `remote.${remote}.url=${bare}`,
          ...(blobless
            ? [
                '-c',
                `remote.${remote}.promisor=true`,
                '-c',
                `remote.${remote}.partialclonefilter=blob:none`,
              ]
            : []),
          'fetch',
          '--progress',
          '--no-tags',
          '--no-write-fetch-head',
          '--refmap=',
          historyStep,
          '--upload-pack',
          "git --no-lazy-fetch -c safe.directory='*' -c uploadpack.allowFilter=true upload-pack",
          '--',
          remote,
          'refs/kilo/fetched',
        ],
        input.options
      );
    }
    const localRef = branches
      ? REVIEW_ALL_HEADS_REFSPEC
      : branch?.startsWith('refs/heads/')
        ? `+refs/kilo/fetched:refs/remotes/origin/${branch.slice('refs/heads/'.length)}`
        : 'refs/kilo/fetched';
    if (seed === null) {
      const packed = await input.runRemote(
        [
          ...(blobless ? ['--no-lazy-fetch'] : []),
          'bundle',
          'create',
          ...progress,
          bundle,
          ...(blobless ? ['--filter=blob:none'] : []),
          ...(branches ? ['--branches', '--tags'] : ['refs/kilo/fetched']),
        ],
        { ...remoteOptions, cwd: bare }
      );
      if (packed.exitCode !== 0) return packed;
      const treeBundle = path.join(scratch, 'tree.bundle');
      const tree = blobless
        ? await bundleReviewTree(input, remoteOptions, bare, treeBundle)
        : undefined;
      if (tree && tree.exitCode !== 0) return tree;
      await fs.chmod(bare, 0o700);
      for (const file of tree ? [bundle, treeBundle] : [bundle]) {
        await fs.chown(file, -1, input.workloadGid);
        await fs.chmod(file, SNAPSHOT_FILE_MODE);
      }
      await fs.chown(scratch, -1, input.workloadGid);
      await fs.chmod(scratch, SNAPSHOT_DIRECTORY_MODE);
      if (tree) {
        // Import the objects directly: fetch can skip a tree it already knows
        // from the partial clone, even if its blobs are still missing.
        const imported = await input.runLocal(['bundle', 'unbundle', treeBundle], input.options);
        if (imported.exitCode !== 0) return imported;
      }
      return await input.runLocal(
        ['-c', 'protocol.file.allow=always', 'fetch', ...localFetchFlags, '--', bundle, localRef],
        input.options
      );
    }
    await grantWorkloadReadAccess(scratch, bare, input.workloadGid);
    return await input.runLocal(
      [
        '-c',
        'protocol.file.allow=always',
        'fetch',
        ...localFetchFlags,
        '--upload-pack',
        "git -c safe.directory='*' -c uploadpack.hideRefs=refs/kilo/have/ upload-pack",
        '--',
        bare,
        localRef,
      ],
      input.options
    );
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

/** Discovers the default branch without loading the checkout's remote config. */
export async function setIsolatedWorkspaceHead(input: IsolatedWorkspaceGit): Promise<ExecResult> {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'kilo-git-head-'));
  try {
    const result = await input.runRemote(
      [...input.remoteConfig, 'ls-remote', '--symref', '--', input.remoteUrl, 'HEAD'],
      {
        ...input.options,
        cwd: scratch,
        env: { ...input.remoteEnv, GIT_CEILING_DIRECTORIES: path.dirname(scratch) },
      }
    );
    if (result.exitCode !== 0) return result;
    const branch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(result.stdout)?.[1];
    if (!branch) return { ...result, exitCode: 1, stderr: 'Remote default branch is unavailable' };
    return await input.runLocal(['remote', 'set-head', '--', 'origin', branch], input.options);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
