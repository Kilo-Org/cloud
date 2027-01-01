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

type Git = (args: string[], options: ProcessOptions) => Promise<ExecResult>;

const SNAPSHOT_DIRECTORY_MODE = 0o750;
const SNAPSHOT_FILE_MODE = 0o640;
const TAG_REFSPEC_BATCH_BYTES = 32 * 1024;
const TAG_LIST_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

function chunkRefspecs(refspecs: string[], maxBytes: number): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let bytes = 0;
  for (const refspec of refspecs) {
    const size = Buffer.byteLength(refspec) + 1;
    if (batch.length > 0 && bytes + size > maxBytes) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(refspec);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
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
  const localFetchFlags = [...progress, '--no-tags', ...(ref === undefined ? ['--prune'] : [])];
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
    await createBareRepository(bare);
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
        ...(ref === undefined ? ['--tags'] : ['--no-tags']),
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
    const localRefs = [localRef];
    if (ref === undefined) {
      // Import only tags that do not exist locally. Fetching --tags would add a
      // non-forced refspec for every remote tag and fail when a local tag has
      // the same name, while dropping tags would skip tags not reachable from
      // the fetched branches. Also skip tags that collide with an existing tag
      // path, where Git cannot store both refs/tags/v1 and refs/tags/v1/extra.
      const listOptions = { ...input.options, maxOutputBytes: TAG_LIST_MAX_OUTPUT_BYTES };
      const existing = await input.runLocal(
        ['for-each-ref', '--format=%(refname)', 'refs/tags'],
        listOptions
      );
      if (existing.exitCode !== 0) return existing;
      if (existing.stdoutTruncated)
        return { ...existing, exitCode: 1, stderr: 'Unable to list all local tags' };
      const existingTags = existing.stdout.split('\n').filter(Boolean).sort();
      const existingTagSet = new Set(existingTags);
      const tagPrefix = 'refs/tags/';
      const collidesWithLocalTag = (tagRef: string): boolean => {
        if (existingTagSet.has(tagRef)) return true;
        for (
          let slash = tagRef.indexOf('/', tagPrefix.length);
          slash !== -1;
          slash = tagRef.indexOf('/', slash + 1)
        ) {
          if (existingTagSet.has(tagRef.slice(0, slash))) return true;
        }
        const descendantPrefix = `${tagRef}/`;
        let low = 0;
        let high = existingTags.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (existingTags[middle] < descendantPrefix) low = middle + 1;
          else high = middle;
        }
        return existingTags[low]?.startsWith(descendantPrefix) ?? false;
      };
      const heads = await input.runLocal(['bundle', 'list-heads', bundle], listOptions);
      if (heads.exitCode !== 0) return heads;
      if (heads.stdoutTruncated)
        return { ...heads, exitCode: 1, stderr: 'Unable to list all bundled tags' };
      for (const line of heads.stdout.split('\n')) {
        const tagRef = line.trim().split(/\s+/)[1];
        if (tagRef?.startsWith(tagPrefix) && !collidesWithLocalTag(tagRef))
          localRefs.push(`${tagRef}:${tagRef}`);
      }
    }
    if (tree) {
      // Import the objects directly: fetch can skip a tree it already knows
      // from the partial clone, even if its blobs are still missing.
      const imported = await input.runLocal(['bundle', 'unbundle', treeBundle], input.options);
      if (imported.exitCode !== 0) return imported;
    }
    // Keep argv bounded for repositories with many tags by fetching refspecs
    // in byte-sized batches. Pruning only applies to the first batch.
    const batches = chunkRefspecs(localRefs, TAG_REFSPEC_BATCH_BYTES);
    let result = await input.runLocal(
      [
        '-c',
        'protocol.file.allow=always',
        'fetch',
        ...localFetchFlags,
        '--',
        bundle,
        ...batches[0],
      ],
      input.options
    );
    if (result.exitCode !== 0) return result;
    for (let index = 1; index < batches.length; index++) {
      result = await input.runLocal(
        [
          '-c',
          'protocol.file.allow=always',
          'fetch',
          ...progress,
          '--no-tags',
          '--',
          bundle,
          ...batches[index],
        ],
        input.options
      );
      if (result.exitCode !== 0) return result;
    }
    return result;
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
